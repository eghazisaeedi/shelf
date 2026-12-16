// Talk (Settings > Talk): a spoken conversation in a window of the app or on the phone page. It sends its microphone's sound,
// Amazon Nova Sonic (a speech model of Amazon Bedrock) hears it, speaks, and uses Shelf through tools (see "talk" in
// phoneConn, main.js). The AWS account is the user's own: a profile of their AWS config (or the machine's default
// credentials) and a region; Shelf keeps no key.
//
// This file needs the AWS SDK. In the source folder it is in node_modules; a built app, the headless package and an
// update carry this file and the SDK as one file (talk.bundle.js: see build-app.sh).
"use strict";
const crypto = require("crypto");

// The sound, both ways: 16-bit samples, one channel, in base64. The phone sends 16 kHz and plays 24 kHz.
const AUDIO_IN = { audioType: "SPEECH", encoding: "base64", mediaType: "audio/lpcm", sampleRateHertz: 16000, sampleSizeBits: 16, channelCount: 1 };
const AUDIO_OUT = { ...AUDIO_IN, sampleRateHertz: 24000 };
const TEXT = { mediaType: "text/plain" };
const WAITING_MAX = 400; // events not sent yet (the network is slow): sound beyond this is dropped, the rest waits

// One client for a profile and region (it keeps the credentials and the connection).
const clients = new Map();
function client(profile, region) {
  const key = profile + "|" + region;
  if (!clients.has(key)) {
    const { BedrockRuntimeClient } = require("@aws-sdk/client-bedrock-runtime");
    const { NodeHttp2Handler } = require("@smithy/node-http-handler");
    const { fromNodeProviderChain } = require("@aws-sdk/credential-providers");
    clients.set(key, new BedrockRuntimeClient({
      region,
      credentials: fromNodeProviderChain(profile ? { profile } : {}),
      requestHandler: new NodeHttp2Handler({ requestTimeout: 300000, sessionTimeout: 300000, disableConcurrentStreams: false, maxConcurrentStreams: 20 }),
    }));
  }
  return clients.get(key);
}
// After a change of the settings, or an error of the credentials: the next conversation reads them again.
function forget() {
  for (const c of clients.values()) try { c.destroy(); } catch {}
  clients.clear();
}

// What AWS billed for Nova Sonic (Settings > Talk > Bill), from AWS Cost Explorer, by month: from start (a month's
// first day, "2026-09-01") to end (the first day after the last month). The role of the profile needs
// ce:GetCostAndUsage. Cost Explorer cannot filter the usage types of one model, so it gives those of Amazon Bedrock,
// and only Nova Sonic's (its speech and text tokens, in and out: "USE1-NovaSonic2.0-speech-input-tokens") are kept.
// Returns [{ month: "2026-11", estimated (the month is not over), total, lines: [{ type, cost, qty, unit }] }], the
// newest month first. Costs are in US dollars.
async function bill(profile, start, end) {
  const { CostExplorerClient, GetCostAndUsageCommand } = require("@aws-sdk/client-cost-explorer");
  const { fromNodeProviderChain } = require("@aws-sdk/credential-providers");
  // (Cost Explorer has one endpoint, in us-east-1, whatever the region of Talk.)
  const ce = new CostExplorerClient({ region: "us-east-1", credentials: fromNodeProviderChain(profile ? { profile } : {}) });
  const months = new Map();
  try {
    let token;
    for (let page = 0; page < 5; page++) { // (a page has up to 2000 usage types: one is always enough)
      const r = await ce.send(new GetCostAndUsageCommand({
        TimePeriod: { Start: start, End: end }, Granularity: "MONTHLY", Metrics: ["UnblendedCost", "UsageQuantity"],
        Filter: { Dimensions: { Key: "SERVICE", Values: ["Amazon Bedrock"] } }, GroupBy: [{ Type: "DIMENSION", Key: "USAGE_TYPE" }],
        NextPageToken: token,
      }));
      for (const p of r.ResultsByTime || []) {
        const month = String((p.TimePeriod && p.TimePeriod.Start) || "").slice(0, 7);
        if (!months.has(month)) months.set(month, { month, estimated: !!p.Estimated, total: 0, lines: [] });
        const m = months.get(month);
        for (const g of p.Groups || []) {
          const type = String((g.Keys && g.Keys[0]) || ""), cost = (g.Metrics && g.Metrics.UnblendedCost) || {}, qty = (g.Metrics && g.Metrics.UsageQuantity) || {};
          if (!/sonic/i.test(type)) continue;
          m.total += Number(cost.Amount) || 0;
          m.lines.push({ type, cost: Number(cost.Amount) || 0, qty: Number(qty.Amount) || 0, unit: String(qty.Unit || "") });
        }
      }
      token = r.NextPageToken;
      if (!token) break;
    }
  } finally {
    ce.destroy();
  }
  return [...months.values()].sort((a, b) => (a.month < b.month ? 1 : -1));
}

// One conversation. o:
//   profile, region, model, voice   the account and the model (Settings)
//   prompt                          what the model is told it is
//   history                         what was said before: [{ who: "you" | "voice", text }], oldest first (optional)
//   tools                           [{ name, description, schema }] (schema: a JSON schema of its input)
//   onTool(name, input)             runs a tool: its result (an object), or a promise of it
//   onAudio(base64)                 sound to play
//   onText(who, text)               what was heard ("you"), what it says ("voice"), and what it says that is not
//                                   played ("thought")
//   thought(text, fresh)            is this sentence of the model its own reasoning, not words for the user? fresh:
//                                   it answers the user directly (no tool's result or note since the user spoke)
//   onInterrupt()                   the user spoke over it: stop the sound that plays
//   onClose(error)                  it ended ("" when closed here)
// Returns { audio(base64), text(t), close() }.
function talkSession(o) {
  const { InvokeModelWithBidirectionalStreamCommand } = require("@aws-sdk/client-bedrock-runtime");
  const promptName = crypto.randomUUID(), audioName = crypto.randomUUID();
  const queue = [];
  let wake = null, ending = false, over = false, sent = false, error = ""; // (sent: the request side ended, see body)
  // muted: the model says its reasoning now, and its sound is not played (see o.thought). fresh: the user spoke, and
  // nothing went to the model since (a tool's result, a note): what it says is its own answer to the user.
  let muted = false, fresh = false;
  const push = (event, sound) => {
    if (ending || over || sent || (sound && queue.length > WAITING_MAX)) return;
    queue.push({ event });
    if (wake) { const w = wake; wake = null; w(); }
  };
  const part = (name, start, body) => {
    push({ contentStart: { promptName, contentName: name, ...start } });
    if (body) push(body(name));
    if (body) push({ contentEnd: { promptName, contentName: name } });
  };
  const sendText = (role, interactive, content) => part(crypto.randomUUID(), { type: "TEXT", interactive, role, textInputConfiguration: TEXT },
    (contentName) => ({ textInput: { promptName, contentName, content } }));
  const finish = (err) => {
    if (over) return;
    over = true;
    error = err || "";
    if (wake) { const w = wake; wake = null; w(); }
    try { o.onClose(error); } catch {}
  };

  // What goes to the model: the events of the queue, as they come, until the conversation ends.
  const body = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        while (!queue.length) {
          if (ending || over || sent) return { done: true, value: undefined };
          await new Promise((r) => { wake = r; });
        }
        return { done: false, value: { chunk: { bytes: Buffer.from(JSON.stringify(queue.shift())) } } };
      },
      // (Its stream destroyed, a dropped connection say: only the sending ends; finish still tells onClose.)
      return: async () => { sent = true; if (wake) { const w = wake; wake = null; w(); } return { done: true, value: undefined }; },
    }),
  };

  // (How long a pause ends the user's turn is the model's own: with the shortest one, "HIGH", 1.5 s, it took a
  // pause in the middle of a sentence as its end, and answered half of what the user said.)
  push({ sessionStart: { inferenceConfiguration: { maxTokens: 1024, topP: 0.9, temperature: 0.7 }, ...(o.turn ? { turnDetectionConfiguration: { endpointingSensitivity: o.turn } } : {}) } });
  push({ promptStart: {
    promptName,
    textOutputConfiguration: TEXT,
    audioOutputConfiguration: { ...AUDIO_OUT, voiceId: o.voice },
    toolUseOutputConfiguration: { mediaType: "application/json" },
    toolConfiguration: { tools: o.tools.map((t) => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: JSON.stringify(t.schema) } } })) },
  } });
  sendText("SYSTEM", false, o.prompt);
  // What was said before (a conversation that goes on over a new connection): the model takes it only here, before
  // the sound starts.
  for (const m of o.history || []) if (m && m.text) sendText(m.who === "you" ? "USER" : "ASSISTANT", false, String(m.text));
  part(audioName, { type: "AUDIO", interactive: true, role: "USER", audioInputConfiguration: AUDIO_IN });

  // A tool the model calls: not waited for here (it can take minutes, and the model talks in that time), but the
  // model needs a result for each call, so an error is a result too.
  const runTool = (use) => {
    let input = {};
    try { input = JSON.parse(use.content || "{}") || {}; } catch {}
    Promise.resolve().then(() => o.onTool(use.toolName, input)).catch((e) => ({ error: String((e && e.message) || e) })).then((result) => {
      fresh = false; muted = false; // (what it says next is about this result)
      part(crypto.randomUUID(), { type: "TOOL", interactive: false, role: "TOOL", toolResultInputConfiguration: { toolUseId: use.toolUseId, type: "TEXT", textInputConfiguration: TEXT } },
        (contentName) => ({ toolResult: { promptName, contentName, content: JSON.stringify(result === undefined ? {} : result) } }));
    });
  };

  (async () => {
    let now = { role: "", final: false }, use = null;
    try {
      const response = await client(o.profile, o.region).send(new InvokeModelWithBidirectionalStreamCommand({ modelId: o.model, body }));
      for await (const item of response.body) {
        if (over) break;
        if (!item.chunk || !item.chunk.bytes) {
          const k = Object.keys(item)[0] || "error";
          throw Object.assign(new Error((item[k] && item[k].message) || k), { name: k });
        }
        let e;
        try { e = JSON.parse(Buffer.from(item.chunk.bytes).toString("utf8")).event; } catch { continue; }
        if (!e) continue;
        if (e.contentStart) {
          // What it will say comes first ("SPECULATIVE"), then again as it says it ("FINAL"): shown once.
          let stage = "";
          try { stage = JSON.parse(e.contentStart.additionalModelFields || "{}").generationStage || ""; } catch {}
          now = { role: e.contentStart.role || "", final: stage === "FINAL" };
        } else if (e.textOutput) {
          const t = String(e.textOutput.content || "");
          if (/^\s*\{\s*"interrupted"\s*:\s*true\s*\}\s*$/.test(t)) o.onInterrupt();
          else if (now.role === "USER") { fresh = true; muted = false; o.onText("you", t); }
          else if (now.role === "ASSISTANT" && !now.final) {
            // A sentence's text comes before its sound. The model now and then says its own reasoning ("Okay, the
            // user said… I should…"): that sentence's sound, and the rest of what it says then, is not played.
            if (!muted && o.thought && o.thought(t, fresh)) muted = true;
            o.onText(muted ? "thought" : "voice", t);
          }
        } else if (e.audioOutput) {
          if (e.audioOutput.content && !muted) o.onAudio(e.audioOutput.content);
        } else if (e.toolUse) {
          use = e.toolUse;
        } else if (e.contentEnd) {
          if (e.contentEnd.type === "TOOL" && use) { runTool(use); use = null; }
          else if (String(e.contentEnd.stopReason || "").toUpperCase() === "INTERRUPTED") o.onInterrupt();
        }
      }
      finish(ending ? "" : "The conversation ended."); // (its connection stays open for 8 minutes at most)
    } catch (e) {
      const name = (e && e.name) || "Error";
      if (/Credential|Token|Expired|AccessDenied|UnrecognizedClient/i.test(name)) forget();
      finish(ending ? "" : `${name}: ${String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 300)}`);
    }
  })();

  return {
    audio: (base64) => push({ audioInput: { promptName, contentName: audioName, content: base64 } }, true),
    // Text from the app's side, between the user's words (the model takes it as said to it).
    text: (t) => { fresh = false; muted = false; sendText("USER", true, String(t)); },
    close: () => {
      if (ending || over) return;
      push({ contentEnd: { promptName, contentName: audioName } });
      push({ promptEnd: { promptName } });
      push({ sessionEnd: {} });
      ending = true;
      if (wake) { const w = wake; wake = null; w(); }
      setTimeout(() => finish(""), 3000); // (if the model does not end its side)
    },
  };
}

module.exports = { talkSession, forget, bill };
