// Shelf: a desktop-style sidebar for Claude Code CLI sessions, with each session in a terminal.
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu, nativeImage, Notification, screen, nativeTheme, systemPreferences } = require("electron");
const { spawn, execFile, execFileSync } = require("child_process");
const crypto = require("crypto");
const { StringDecoder } = require("string_decoder");
const fs = require("fs");
const os = require("os");
const path = require("path");

const HOME = os.homedir();
// Claude keeps its settings, logins and sessions in a configuration folder: ~/.claude, or the folder in
// CLAUDE_CONFIG_DIR (for example ~/.claude-work, for a second account). In it, projects/ holds the sessions
// and sessions/ has one <pid>.json per running Claude.
const DEFAULT_CONFIG = "~/.claude";
const STATE_FILE = path.join(app.getPath("userData"), "state.json");

// The app used to be called "claude-sessions"; bring its saved pins, names and archive list along once.
const OLD_STATE = path.join(app.getPath("appData"), "claude-sessions", "state.json");
if (!fs.existsSync(STATE_FILE) && fs.existsSync(OLD_STATE)) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.copyFileSync(OLD_STATE, STATE_FILE);
}
const HELPER = path.join(__dirname, "pty_helper.py");

const expand = (p) => path.resolve(p.replace(/^~(?=$|\/)/, HOME));
const isDefaultConfig = (c) => !c || expand(c) === path.join(HOME, ".claude");

// Optional folder roots from the command line, e.g. `npm start -- ~/work ~/projects`.
// With no folders, the app lists every session.
const argRoots = process.argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith("-"));

// ---------- saved state (pins, names, archive) ----------

// {} when there is no file; null when it does not parse (being edited by hand, say: see saveState).
function loadState() {
  let text;
  try { text = fs.readFileSync(STATE_FILE, "utf8"); } catch { return {}; }
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}
const STATE_DEFAULTS = () => ({ pins: [], archived: [], names: {}, nameCustom: {}, hosts: [], keepAlive: {}, movedHere: {}, keepAwake: {} });
// One that does not parse at start is written over with the defaults below: a copy is kept first, to get it back from.
if (loadState() === null) try { fs.copyFileSync(STATE_FILE, `${STATE_FILE}.bad-${Date.now()}`); } catch {}
let state = { ...STATE_DEFAULTS(), ...(loadState() || {}) };
let stateOnDisk = loadState() || {}; // state.json as Shelf last read or wrote it (see saveState)
delete state.fullscreen; delete state.claudeFullscreen; // earlier names of the setting below
state.fullscreenMode ??= true;
// Claude's fullscreen rendering (docs: code.claude.com/docs/en/fullscreen): Claude draws on the terminal's
// separate screen and lays out only what is visible, so a resize re-wraps everything, with no old copies or
// gaps left. Claude scrolls its own view, so the terminal's scroll bar does not move. On by default;
// Settings > Sessions > Claude fullscreen rendering turns it off for sessions started from then on.
// Off sets it to 0: newer Claude versions draw this way unless told not to. (env: the command can follow exec)
// The account's configuration folder goes the same way (see configSet). env takes the -u options first.
// Retries: Claude gives up on a request after about 10 (a minute or two without a network, as when a phone's
// hotspot drops); 60 rides out longer gaps. A value set in the shell, or in Claude's settings, wins.
const scrollSpeed = () => Math.min(10, Math.max(1, Math.round(Number(state.scrollSpeed) || 3)));
// Claude marks links (OSC 8) only where it knows the terminal takes them; in tmux it cannot tell. Shelf's terminal
// takes them (⌘-click, or a click without fullscreen rendering, opens the browser), so it is told so.
const LINKS = "FORCE_HYPERLINK=1 ";
const RETRIES = '"CLAUDE_CODE_MAX_RETRIES=${CLAUDE_CODE_MAX_RETRIES:-60}" ';
const claudeEnv = (config = DEFAULT_CONFIG, host = null) => {
  // Fullscreen rendering on or off, said either way: newer Claude versions use it unless told 0.
  const unset = configUnset(config, host);
  // Fullscreen: Claude scrolls its own view, by CLAUDE_CODE_SCROLL_SPEED lines a wheel step (Settings).
  const speed = state.fullscreenMode ? `CLAUDE_CODE_SCROLL_SPEED=${scrollSpeed()} ` : "";
  return "env " + unset.map((v) => `-u ${v} `).join("") + `CLAUDE_CODE_NO_FLICKER=${state.fullscreenMode ? 1 : 0} ` + speed + LINKS + RETRIES + configSet(config, host);
};
// keepAlive is per session ("<id>" on this Mac, "<host>::<id>" remote); drop the older per-host entries.
const isSessionId = (k) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(k);
for (const k of Object.keys(state.keepAlive)) if (!k.includes("::") && !isSessionId(k)) delete state.keepAlive[k];
state.roots = argRoots;
// state.json can be edited while Shelf runs (by hand, or by another program). Before writing, read it again and
// keep each value changed there since Shelf last read or wrote it, unless Shelf changed the same value too (then
// Shelf's wins). Objects such as names and keepAlive merge entry by entry, and lists such as pins item by item.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isMap = (v) => v && typeof v === "object" && !Array.isArray(v);
function mergeValue(mine, was, disk) {
  if (same(disk, was)) return mine; // not changed on disk
  if (same(mine, was)) return disk; // changed only on disk
  if (isMap(mine) && isMap(was) && isMap(disk)) {
    const out = {};
    for (const k of new Set([...Object.keys(mine), ...Object.keys(was), ...Object.keys(disk)])) {
      const v = mergeValue(mine[k], was[k], disk[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  // Lists of names (pins, archived): keep the disk's list, with what Shelf added and without what it removed.
  const names = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (names(mine) && names(was) && names(disk)) {
    const added = mine.filter((x) => !was.includes(x)), removed = was.filter((x) => !mine.includes(x));
    return [...disk.filter((x) => !removed.includes(x)), ...added.filter((x) => !disk.includes(x))];
  }
  return mine; // changed in both places: Shelf's change wins
}
function saveState() {
  // (A file that does not parse counts as unchanged: else every value Shelf did not change would read as removed.)
  const disk = loadState() ?? stateOnDisk;
  const merged = mergeValue(state, stateOnDisk, disk);
  for (const k of Object.keys(state)) if (!(k in merged)) delete state[k];
  Object.assign(state, merged, Object.fromEntries(Object.entries(STATE_DEFAULTS()).filter(([k]) => merged[k] === undefined)));
  const tmp = `${STATE_FILE}.${process.pid}.tmp`; // a whole file or none: a reader never sees half of it
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
  stateOnDisk = JSON.parse(JSON.stringify(state));
}

// ---------- panels ----------

// A panel is a Shelf window for one set of Claude accounts: a configuration folder on this Mac (or none),
// and remote hosts, each with its own configuration folder there. Default is always there; up to
// MAX_PANELS in all. A panel with a name shows it in its top bar, on a color from Shelf's theme.
const MAX_PANELS = 5;
const PANEL_COLORS = ["#6f9fd8", "#74b49b", "#c4b896", "#b07a78", "#958aa0", "#8aa0a0"];
if (!Array.isArray(state.panels) || !state.panels.length || state.panels[0].id !== "default") {
  state.panels = [{ id: "default", name: "", local: DEFAULT_CONFIG,
    hosts: (state.hosts || []).map((host) => ({ host, config: DEFAULT_CONFIG })) }];
}
delete state.hosts; // now per panel
// The panels open when Shelf quit (one entry per window: twice for two windows of it), Default too (before, Default always opened and was not in the list).
if (!state.openPanelsAll) { state.openPanels = ["default", ...(state.openPanels || [])]; state.openPanelsAll = true; }
state.openPanels = state.openPanels.filter((id) => state.panels.some((p) => p.id === id));
const panelColor = (p) => PANEL_COLORS[Math.max(state.panels.indexOf(p), 0) % PANEL_COLORS.length];
const panelById = (id) => state.panels.find((p) => p.id === id) || state.panels[0];
const localConfig = (p) => (p.local ? expand(p.local) : null); // null: the panel has no sessions on this Mac
const hostConfig = (p, host) => p.hosts.find((h) => h.host === host)?.config || DEFAULT_CONFIG;
const hostsOf = (p) => p.hosts.map((h) => h.host);
// The command that starts Claude on this Mac or a host of the panel (Settings; empty: "claude"): a program on the
// PATH there or its path, with arguments if any ("~/.claude/claude-shared"). Put into the shell command as it is
// (after "env …", so a program: not an alias or a shell function).
const claudeProg = (p, host) => String((host ? p.hosts.find((h) => h.host === host)?.cmd : p.localCmd) || "").trim() || "claude";
// Environment for the claude command: CLAUDE_CONFIG_DIR for a folder other than ~/.claude, else none (also
// not one Shelf could have from the terminal that started it). host: the command runs there, where "~" is
// the host's home folder (its full path is known after the first listing).
const isDefaultOn = (c, host) => (host ? /^~\/\.claude\/?$/.test(c || DEFAULT_CONFIG) ||
  (remoteHome.has(host) && c.replace(/\/+$/, "") === remoteHome.get(host) + "/.claude") : isDefaultConfig(c));
const configUnset = (c, host) => (isDefaultOn(c, host) ? ["CLAUDE_CONFIG_DIR"] : []);
const configSet = (c, host) => isDefaultOn(c, host) ? ""
  : host ? `CLAUDE_CONFIG_DIR=${c.startsWith("~/") ? `"$HOME"/${shq(c.slice(2))}` : shq(c)} `
  : `CLAUDE_CONFIG_DIR=${shq(expand(c))} `;
// Just the account part, for a plain shell (the Terminal panel): `claude` typed there uses the panel's account.
const configEnv = (c, host) => "env " + configUnset(c, host).map((v) => `-u ${v} `).join("") + configSet(c, host);
// The configuration folder on a host, as a shell word ("~/x" stays unquoted so the shell expands "~").
const remoteDir = (c) => (c.startsWith("~/") ? "~/" + shq(c.slice(2)) : shq(c));

// ---------- reading session files ----------

// file -> { key, info }. Kept on disk across starts (as remote_list.py does on a host): reading every transcript
// again takes seconds with many of them (about 2 s for 900 files and 1 GB), and the window waits for it. Each
// entry is checked against its file (key: mtime and size) before use. Written again from this version on.
const CACHE_FILE = path.join(app.getPath("userData"), "list-cache.json");
// Its version: the code of this part of the file (what reads a transcript), so that an update that does not change
// it keeps the cache (a first list after an update read every transcript again: seconds, on a server longer).
const CACHE_VERSION = (() => {
  try {
    const s = fs.readFileSync(__filename, "utf8"), a = s.indexOf("// ---------- reading session files"), b = s.indexOf("// ---------- running sessions anywhere");
    if (a >= 0 && b > a) return crypto.createHash("sha1").update(s.slice(a, b)).digest("hex").slice(0, 16);
  } catch {}
  return require("./package.json").version;
})();
const cache = (() => {
  try {
    const d = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    if (d && d.version === CACHE_VERSION && d.files && typeof d.files === "object") return new Map(Object.entries(d.files));
  } catch {}
  return new Map();
})();
let cacheDirty = false;
// Written when it changed (at most every 30 s, and when Shelf quits), without the files that are gone.
function saveCache(sync = false) {
  if (!cacheDirty) return;
  cacheDirty = false;
  for (const f of cache.keys()) if (!fs.existsSync(f)) cache.delete(f);
  const text = JSON.stringify({ version: CACHE_VERSION, files: Object.fromEntries(cache) });
  const tmp = `${CACHE_FILE}.${process.pid}.tmp`; // a whole file or none
  if (sync) { try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, CACHE_FILE); } catch {} return; }
  fs.promises.writeFile(tmp, text).then(() => fs.promises.rename(tmp, CACHE_FILE)).catch(() => { cacheDirty = true; });
}
setInterval(saveCache, 30000).unref?.();

function lineAt(text, idx) {
  const start = text.lastIndexOf("\n", idx) + 1;
  const end = text.indexOf("\n", idx);
  try {
    return JSON.parse(text.slice(start, end < 0 ? undefined : end));
  } catch {
    return null;
  }
}

function lastRecord(text, type) {
  const idx = text.lastIndexOf(`"type":"${type}"`);
  return idx < 0 ? null : lineAt(text, idx);
}

// A message from another Claude session (its SendMessage) is written in this session's transcript as a record whose
// text is <cross-session-message from="name [ref]" from-session="<its id>" from-name="name">…</cross-session-message>
// (found by reading Claude's code; not documented). The last few are kept, for the arrows in the Cockpit. Same in
// remote_list.py.
const PEER_RE = /^<cross-session-message\b([^>]*)>\n?([\s\S]*?)\n?<\/cross-session-message>\s*$/;
function peerMsgs(text, old = []) {
  const out = [...old];
  if (!text.includes("<cross-session-message")) return out;
  const strings = (v, f) => { if (typeof v === "string") f(v); else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, f); };
  for (const line of text.split("\n")) {
    if (!line.includes("<cross-session-message")) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    strings(d, (v) => {
      const m = v.trimStart().match(PEER_RE);
      if (!m) return;
      const a = Object.fromEntries([...m[1].matchAll(/([a-z-]+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
      const p = { s: a["from-session"] || "", n: a["from-name"] || "", f: a.from || "", at: d.timestamp || "", t: m[2].slice(0, 300) };
      if (!out.slice(-10).some((x) => x.f === p.f && x.t === p.t)) out.push(p);
    });
  }
  return out.slice(-10);
}

// Text a session typed into another's terminal (tmux send-keys), as an agent does to reach sessions on another
// machine (SendMessage reaches only this one's): a command of its own naming Shelf's tmux session of the other one,
// "shelf-<its id>". The last few are kept, for the Cockpit's arrows (from this session). Same in remote_list.py.
// (Written any way that names it: shelf-<id>, shelfx-<id>, or a pattern for both, as grep "^shelfx?-<id>$".)
const TYPED_RE = /\bshelf[x?()[\]|]{0,4}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/g;
// What a command typed with send-keys: the quoted text after "send-keys" (and its -l, -t <pane>), all of them in order
// (a long one goes in pieces), else its longest quoted text. Not the first quoted text: that can be another command's
// (seen: a sed's "s/^❯//; …" shown as the message). Same in remote_list.py.
// A shell word in single quotes, with apostrophes in it written '\'' or '"'"' (it'\''s): one word, read whole.
const SQ_WORD = `'[^']*'(?:(?:\\\\'|"'")'[^']*')*`, SQ_APOS = /'(?:\\'|"'")'/g;
const SEND_KEYS_RE = new RegExp(`send-keys(?:\\s+(?:-l|-t\\s+(?:"[^"]*"|${SQ_WORD}|\\S+)))*\\s+("(?:[^"\\\\]|\\\\.)*"|${SQ_WORD})`, "g");
const noHeredocs = (cmd) => cmd.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, "");
function typedText(cmd) {
  // (In double quotes inside a single-quoted command, as ssh host '... "it'\''s" ...', an apostrophe is written so too.)
  const found = [...cmd.matchAll(SEND_KEYS_RE)].map((m) => (m[1][0] === '"' ? m[1].slice(1, -1).replace(SQ_APOS, "'").replace(/\\(.)/g, "$1") : m[1].replace(SQ_APOS, "'").slice(1, -1)));
  // (Text made by a command, "$(cat file)": not known here, so nothing.)
  if (found.length) return found.filter((x) => !/^\$\(|^`/.test(x)).join("");
  const s = cmd.replace(SQ_APOS, "'");
  return [...s.matchAll(/"([^"]{20,})"/g)].map((m) => m[1]).sort((a, b) => b.length - a.length)[0] || "";
}
function typedMsgs(text, old = []) {
  const out = [...old];
  if (!text.includes("send-keys")) return out;
  for (const line of text.split("\n")) {
    if (!line.includes("send-keys") || !line.includes('"tool_use"')) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    for (const b of (Array.isArray(d.message?.content) && d.message.content) || []) {
      // (Not a heredoc's text: a file written, such as a test with send-keys in it, types nothing.)
      const cmd = b?.type === "tool_use" && typeof b.input?.command === "string" ? noHeredocs(b.input.command) : "";
      if (!cmd.includes("send-keys")) continue;
      const t = typedText(cmd);
      for (const to of new Set([...cmd.matchAll(TYPED_RE)].map((m) => m[1]))) out.push({ to, at: d.timestamp || "", t: t.slice(0, 300) });
    }
  }
  return out.slice(-20);
}

// Session-only scheduled jobs (CronCreate, not durable). Claude brings a session's back when it is resumed (found by
// reading Claude's code): one not deleted (CronDelete), recurring and made less than 7 days ago, or one time and not run
// yet. Each is found from its tool call (cron, prompt, when) and its result (its id). Same in remote_list.py.
function cronJobs(text, old = {}) {
  const jobs = { ...(old.jobs || {}) }, calls = { ...(old.calls || {}) };
  if (text.includes('"name":"CronCreate"') || text.includes('"toolUseResult":{"id"') || text.includes('"humanSchedule"'))
    for (const line of text.split("\n")) {
      if (line.includes('"name":"CronCreate"')) {
        let d;
        try { d = JSON.parse(line); } catch { continue; }
        for (const b of (Array.isArray(d.message?.content) && d.message.content) || []) {
          const i = b?.type === "tool_use" && b.name === "CronCreate" ? b.input : null;
          if (typeof i?.cron === "string" && typeof i.prompt === "string") calls[b.id] = { cron: i.cron, prompt: i.prompt.slice(0, 1000), at: Date.parse(d.timestamp) || 0 };
        }
      } else if (line.includes('"toolUseResult"') && (line.includes('"humanSchedule"') || line.includes('"toolUseResult":{"id"'))) {
        let d;
        try { d = JSON.parse(line); } catch { continue; }
        const r = d.toolUseResult;
        if (!r || typeof r !== "object" || !r.id) continue;
        if (r.humanSchedule !== undefined) {
          const tid = ((Array.isArray(d.message?.content) && d.message.content) || []).find((b) => b?.tool_use_id)?.tool_use_id;
          const c = calls[tid];
          delete calls[tid];
          if (!c || r.durable === true) continue;
          const recurring = r.recurring !== false;
          jobs[r.id] = { cron: c.cron, prompt: c.prompt, createdAt: c.at, recurring, ...(recurring ? {} : { next: Number(r.nextFireAt) || c.at }) };
        } else if (Object.keys(r).length === 1) delete jobs[r.id]; // CronDelete
      }
    }
  return { jobs, calls: Object.fromEntries(Object.entries(calls).slice(-10)) }; // (a call with no result yet, or denied: the last few)
}
// Its session-only jobs that its Claude still has, or brings back when resumed (see cronJobs).
const liveJobs = (c) => Object.entries(c?.jobs || {}).map(([id, j]) => ({ ...j, id }))
  .filter((j) => (j.recurring ? Date.now() - j.createdAt < 7 * 24 * 3600 * 1000 : j.next >= Date.now()));

// The writer of a message, as Claude names it: its socket, "uds:/tmp/cc-socks/<pid>.sock". Its session is in Claude's
// file for that process (sessions/<pid>.json), read while it runs (and started before the message: not a later process
// with the same number). Kept on the message, in the cache.
function peerSenders(peers, config) {
  for (const p of peers || []) {
    const pid = !p.s && /cc-socks\/(\d+)\.sock/.exec(p.f)?.[1];
    if (!pid) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(config, "sessions", pid + ".json"), "utf8"));
      if (d.sessionId && !(d.startedAt > Date.parse(p.at))) p.s = d.sessionId;
    } catch {}
  }
}

function readSession(text) {
  const info = { cwd: null, entrypoint: null, first: null, firstUuid: null };
  for (const line of text.split("\n")) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!info.cwd && d.cwd) {
      info.cwd = d.cwd;
      info.entrypoint = d.entrypoint || null;
    }
    if (d.type === "user" && !d.isMeta) {
      let c = d.message && d.message.content;
      // Content is a string, or a list of blocks when the prompt came with images or context.
      if (Array.isArray(c)) c = (c.find((b) => b.type === "text") || {}).text;
      if (typeof c === "string") c = unpasted(c); // (a paste: without the tags around it)
      // A command with words after it ("/goal <what>"): as you typed it (one that starts with /goal has no other first
      // message, and was hidden as empty). Not a bare one (/model, /clear): that is not a conversation yet.
      if (typeof c === "string" && c.startsWith("<")) {
        const n = /<command-name>([^<]*)<\/command-name>/.exec(c), a = /<command-args>([\s\S]*?)<\/command-args>/.exec(c);
        if (n && a && a[1].trim()) c = `${n[1].trim()} ${a[1].trim()}`;
      }
      if (typeof c === "string" && c && !ccNote(c)) {
        info.first = c;
        info.firstUuid = d.uuid;
        break;
      }
    }
  }
  const custom = lastRecord(text, "custom-title");
  const ai = lastRecord(text, "ai-title");
  info.custom = custom && custom.customTitle;
  info.ai = ai && ai.aiTitle;
  info.continued = text.includes('"type":"continued-in"');
  info.peers = peerMsgs(text);
  info.typed = typedMsgs(text);
  info.cron = cronJobs(text);
  return info;
}

// Names in a folder; none when it does not exist (for example before Claude's first session).
function readDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// The bytes of a file from `start` to its end, up to its last whole line. Resolves { text, end }.
function readLines(file, start, size) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.max(size - start, 0));
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    const end = buf.subarray(0, n).lastIndexOf(10) + 1;
    return { text: buf.subarray(0, end).toString("utf8"), end: start + end };
  } finally {
    fs.closeSync(fd);
  }
}

function cachedSession(file, st) {
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = cache.get(file);
  if (hit && hit.key === key) return hit.info;
  // A transcript only grows, and can be tens of MB: once its first message is known, read only the
  // lines added since the last time.
  if (hit && hit.ino === st.ino && hit.info.cwd && hit.info.first && st.size >= hit.end) {
    const { text, end } = readLines(file, hit.end, st.size);
    const info = { ...hit.info };
    const custom = lastRecord(text, "custom-title"), ai = lastRecord(text, "ai-title");
    if (custom) info.custom = custom.customTitle;
    if (ai) info.ai = ai.aiTitle;
    if (text.includes('"type":"continued-in"')) info.continued = true;
    info.peers = peerMsgs(text, info.peers);
    info.typed = typedMsgs(text, info.typed);
    info.cron = cronJobs(text, info.cron);
    cacheDirty = true;
    cache.set(file, { key, ino: st.ino, end, info });
    return info;
  }
  const { text, end } = readLines(file, 0, st.size);
  const info = readSession(text);
  cacheDirty = true;
  cache.set(file, { key, ino: st.ino, end, info });
  return info;
}

function listSessions(config) {
  if (!config) return [];
  const dirs = new Map(), dirExists = (d) => { if (!dirs.has(d)) { let ok = false; try { ok = fs.statSync(d).isDirectory(); } catch {} dirs.set(d, ok); } return dirs.get(d); };
  const projects = path.join(config, "projects");
  const roots = state.roots.map(expand);
  const files = [];
  for (const dir of readDir(projects)) {
    const full = path.join(projects, dir);
    for (const n of readDir(full)) {
      if (!n.endsWith(".jsonl")) continue;
      const f = path.join(full, n);
      try {
        files.push({ f, st: fs.statSync(f) });
      } catch {
        // removed since the folder was read
      }
    }
  }
  files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);

  const out = [];
  const seen = new Set();
  for (const { f, st } of files) {
    let i;
    try {
      i = cachedSession(f, st);
    } catch {
      continue; // removed since the folder was read
    }
    // Skip empty sessions, sessions continued elsewhere, and scripted `claude -p` runs.
    // (A session that /clear started has no message yet, but has the name of the one it replaced: see session-cleared.)
    const fid = path.basename(f, ".jsonl");
    if (!i.cwd || (!i.first && !i.custom && !i.ai && !state.names[fid]) || i.continued) continue; // (named: by /rename, or by Claude)
    peerSenders(i.peers, config);
    if (i.entrypoint === "sdk-cli") continue;
    // One entry per session, the newest copy: a resumed copy repeats the original's first message under a new ID,
    // and a session can have copies in two project folders.
    const id = path.basename(f, ".jsonl");
    if ((i.firstUuid && seen.has(i.firstUuid)) || seen.has(id)) continue;
    if (i.firstUuid) seen.add(i.firstUuid);
    seen.add(id);
    const where = sessionFolder(path.basename(path.dirname(f)), [state.movedHere[id], i.cwd]);
    if (where === QUICK_DIR || (where || "").startsWith(QUICK_DIR + path.sep)) continue; // an older Shelf's chats
    const chat = CHAT_DIR_RE.test(where); // a chat (see quick-info): listed in any case, shown in the Chat view
    const bot = BOT_DIR_RE.test(where); // a bot (see bot-create): likewise, in the Bots view
    if (!chat && !bot && roots.length && !roots.some((r) => where === r || where.startsWith(r + path.sep))) continue;
    // Its folder is gone: it cannot be opened (Claude finds it only there), so not listed. Chats' and bots' folders
    // are Shelf's own (made when one starts).
    if (!chat && !bot && !dirExists(where)) continue;
    out.push({
      id,
      cwd: where, // where Claude finds it with --resume (see sessionFolder)
      title: (shelfName(id, i.custom) || i.custom || i.ai || i.first || state.names[id] || "").split(/\s+/).join(" "),
      named: !!i.custom, ai: !!i.ai, // Claude has a name for it (/rename), or a title of its own: see syncNames in renderer.js
      mtime: st.mtimeMs, size: st.size, // size: how long the conversation is (see homeDots in renderer.js)
      pinned: state.pins.includes(id), pinOrder: state.pins.indexOf(id),
      archived: state.archived.includes(id), awake: !!state.keepAwake[id], ...(chat ? { chat: true } : {}), ...(bot ? { bot: true } : {}),
      ...(i.peers?.length ? { peers: i.peers } : {}), // messages from other sessions (see peerMsgs)
      ...(i.typed?.length ? { typed: i.typed } : {}), // text it typed into others (see typedMsgs)
    });
    const jobs = liveJobs(i.cron);
    if (jobs.length) out.at(-1).jobs = jobs; // its session-only scheduled jobs (see cronJobs)
  }
  saveNames();
  return out;
}

// ---------- running sessions anywhere on this Mac ----------

// Claude writes ~/.claude/sessions/<pid>.json with the session ID and a status
// ("busy", "waiting", "idle"). This format is not documented; found by inspection.
// Background work of a running Claude, from its own files (none of this is documented; found by testing).
// - Durable cron jobs: .claude/scheduled_tasks.json in the project folder or the home folder, with the
//   session that made each one.
// - Everything else is in the transcript, as tool results ("toolUseResult") since the process started:
//   background shell {backgroundTaskId}, background agent {isAsync, agentId}, monitor {taskId, timeoutMs,
//   persistent}, session-only cron job {id, humanSchedule, recurring, durable: false, nextFireAt},
//   CronDelete {id}, TaskStop {task_id}. A task ends with a <task-notification> that has a final <status>.
// The transcript is read once and then only the part added since (it can be tens of MB).
const CRON_MAX_AGE = 7 * 24 * 3600 * 1000; // cron jobs expire after 7 days
const DONE_STATUS = /<task-id>([^<]+)<\/task-id>[\s\S]*?<status>(completed|failed|stopped|killed|cancelled|error|timeout)<\/status>/g;
const activityCache = new Map(); // file -> { startedAt, offset, cron: Map id->until, tasks: Map id->until }

function durableJobs(id, cwd, config) {
  const ids = new Set();
  // The project's .claude folder, and the configuration folder (~/.claude for the default account).
  for (const file of new Set([path.join(cwd || HOME, ".claude", "scheduled_tasks.json"), path.join(config, "scheduled_tasks.json")])) {
    try {
      for (const t of JSON.parse(fs.readFileSync(file, "utf8")).tasks || [])
        if (t.createdBySessionId === id && Date.now() - Number(t.createdAt || Date.now()) < CRON_MAX_AGE) ids.add(t.id);
    } catch {}
  }
  return ids;
}

function newestSessionFile(id, config) {
  let best = null;
  const projects = path.join(config, "projects");
  for (const dir of readDir(projects)) {
    const f = path.join(projects, dir, `${id}.jsonl`);
    try { const m = fs.statSync(f).mtimeMs; if (!best || m > best.m) best = { f, m }; } catch {}
  }
  return best && best.f; // a moved session can have an older copy in another folder
}

function scanActivity(line, c) {
  const ts = Date.parse((line.match(/"timestamp":"([^"]+)"/) || [])[1]);
  // Session-only scheduled jobs: from the whole transcript, not only since this Claude started: --resume brings them
  // back without a new CronCreate (seen: a resumed session's CronList kept a job made 5 days before, and Shelf showed
  // no background work). Each still ends 7 days after it was made (a recurring one), at its time (a one-time one), or
  // when deleted.
  if (line.includes('"toolUseResult"') && (line.includes('"humanSchedule"') || line.includes('"toolUseResult":{"id"'))) {
    try {
      const r = JSON.parse(line).toolUseResult;
      if (r && r.id && r.humanSchedule !== undefined) { if (!r.durable) c.cron.set(r.id, r.recurring !== false ? ts + CRON_MAX_AGE : Number(r.nextFireAt) || ts); }
      else if (r && r.id && Object.keys(r).length === 1) c.cron.delete(r.id); // CronDelete
    } catch {}
  }
  if (!(ts >= c.startedAt)) return;
  if (line.includes('"type":"assistant"')) c.lastReply = Math.max(c.lastReply || 0, ts); // when Claude last wrote
  // What was typed into it last (you, or another agent): the Cockpit asks again what connections are in effect after
  // one you wrote (see ckRecheck in renderer.js). The last 5, at most 300 characters each.
  if (line.includes('"type":"user"') && !line.includes('"isMeta":true') && !line.includes('"tool_result"')) {
    try {
      let t = (JSON.parse(line).message || {}).content;
      if (Array.isArray(t)) t = (t.find((b) => b.type === "text") || {}).text;
      if (typeof t === "string" && (t = unpasted(t)) && !ccNote(t)) c.typedIn = [...(c.typedIn || []), { at: ts, t: t.slice(0, 300) }].slice(-5);
    } catch {}
  }
  // A /goal keeps Claude working turn after turn: after each turn a goal_status record says whether it is met.
  // It ends when met, cleared ("Goal cleared"), or judged impossible (not met: assumed when the record says so).
  if (line.includes('"goal_status"')) {
    try { const a = JSON.parse(line).attachment || {}; c.goal = !a.met && !a.impossible && !a.failed; } catch {}
  }
  if (line.includes("Goal cleared")) c.goal = false;
  if (line.includes("<task-notification>")) for (const m of line.matchAll(DONE_STATUS)) {
    c.tasks.delete(m[1]);
    c.agentEnd.set(m[1], { st: m[2] === "completed" ? "done" : "failed", at: ts }); // (a background agent's end, for the Cockpit)
  }
  // Tool calls answered: a sub-agent run in the foreground ends with its call's answer (see subagentsOf).
  if (line.includes('"tool_result"')) for (const m of line.matchAll(/"tool_use_id":"([^"]+)"/g)) c.toolDone.set(m[1], ts);
  if (!line.includes('"toolUseResult"')) return;
  let r;
  try { r = JSON.parse(line).toolUseResult; } catch { return; }
  if (!r || typeof r !== "object" || Array.isArray(r)) return;
  if (r.backgroundTaskId) c.tasks.set(r.backgroundTaskId, Infinity);
  else if (r.isAsync && r.agentId) c.tasks.set(r.agentId, Infinity);
  else if (r.taskId && r.timeoutMs !== undefined) c.tasks.set(r.taskId, r.persistent ? Infinity : ts + Number(r.timeoutMs));
  else if (r.task_id && /stopped/i.test(r.message || "")) c.tasks.delete(r.task_id);
  else if (r.id && r.humanSchedule !== undefined) { if (!r.durable) c.cron.set(r.id, r.recurring !== false ? ts + CRON_MAX_AGE : Number(r.nextFireAt) || ts); }
  else if (r.id && Object.keys(r).length === 1) c.cron.delete(r.id); // CronDelete
}

// { cron, tasks }: cron jobs and running background tasks (shells, agents, monitors) of this Claude.
function activity(id, startedAt, cwd, config) {
  const durable = durableJobs(id, cwd, config);
  const file = newestSessionFile(id, config);
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return { cron: durable.size, tasks: 0 }; }
  let c = activityCache.get(file);
  if (!c || c.startedAt !== startedAt || size < c.offset) c = { startedAt, offset: 0, cron: new Map(), tasks: new Map(), agentEnd: new Map(), toolDone: new Map() };
  if (size > c.offset) {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - c.offset);
      fs.readSync(fd, buf, 0, buf.length, c.offset);
      const end = buf.lastIndexOf(10); // only whole lines; the rest is read next time
      if (end >= 0) {
        for (const line of buf.subarray(0, end).toString("utf8").split("\n")) scanActivity(line, c);
        c.offset += end + 1;
      }
    } finally {
      fs.closeSync(fd);
    }
    activityCache.set(file, c);
  }
  const now = Date.now(), live = (m) => [...m].filter(([, until]) => until > now).map(([k]) => k);
  return { cron: new Set([...live(c.cron), ...durable]).size, tasks: live(c.tasks).length, lastReply: c.lastReply || 0, typedIn: c.typedIn || [], goal: !!c.goal,
    agents: subagentsOf(file, c) };
}

// This Claude's sub-agents, for the Cockpit: Claude keeps each in <its transcript's folder>/subagents/agent-<id>.jsonl,
// with agent-<id>.meta.json (agentType, description, requestShape "background" or not, toolUseId: the call that
// started it; found by inspection). Running: a background one until its <task-notification> comes, one in the
// foreground until its call is answered (and written to in the last 10 minutes). Then "done" for a minute, or
// "failed" (failed, stopped, killed…) for 5. [{ id, type, desc, bg, st, at, endAt, last, model }]
const metaCache = new Map(); // meta file -> its JSON (it does not change)
const stepCache = new Map(); // agent file -> { size, last }
function subagentsOf(file, c) {
  const dir = file.replace(/\.jsonl$/, "") + "/subagents", out = [], now = Date.now();
  let names;
  try { names = fs.readdirSync(dir).filter((n) => /^agent-[\w-]+\.meta\.json$/.test(n)); } catch { return out; }
  for (const n of names) {
    const id = n.slice(6, -10), jf = path.join(dir, `agent-${id}.jsonl`);
    let st;
    try { st = fs.statSync(jf); } catch { continue; }
    if (now - st.mtimeMs > 24 * 3600e3) continue;
    let meta = metaCache.get(n + dir);
    if (!meta) { try { meta = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; } metaCache.set(n + dir, meta); }
    const bg = meta.requestShape === "background", ans = meta.toolUseId && c.toolDone.get(meta.toolUseId);
    const end = c.agentEnd.get(id) || (!bg && ans ? { st: "done", at: ans } : null);
    let state, endAt = 0;
    if (end) { state = end.st; endAt = end.at || st.mtimeMs; }
    else if (bg ? c.tasks.has(id) : now - st.mtimeMs < 10 * 60e3) state = "running";
    else continue;
    if (now - endAt > (state === "done" ? 60e3 : 5 * 60e3) && state !== "running") continue;
    out.push({ id, type: String(meta.agentType || "agent"), desc: String(meta.description || "").slice(0, 200), bg, st: state,
      at: st.birthtimeMs || st.ctimeMs, endAt, last: state === "running" ? lastStep(jf, st.size) : "", model: String(meta.pickedEffortModel || "") });
  }
  return out.sort((a, b) => a.at - b.at);
}
// What a sub-agent did last: its last tool call, "Bash · grep …" (from the last 32 KB of its file).
function lastStep(jf, size) {
  const c = stepCache.get(jf);
  if (c && c.size === size) return c.last;
  let last = "";
  try {
    const n = Math.min(size, 32768), buf = Buffer.alloc(n), fd = fs.openSync(jf, "r");
    try { fs.readSync(fd, buf, 0, n, size - n); } finally { fs.closeSync(fd); }
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0 && !last; i--) {
      if (!lines[i].includes('"tool_use"')) continue;
      try {
        const b = (JSON.parse(lines[i]).message?.content || []).findLast((x) => x?.type === "tool_use");
        const inp = b?.input || {}, what = inp.command || inp.description || inp.file_path || inp.pattern || inp.query || inp.url || "";
        if (b && b.name !== "SubagentHandback") last = `${b.name}${what ? " · " + String(what).replace(/\s+/g, " ").slice(0, 100) : ""}`;
      } catch {}
    }
  } catch {}
  stepCache.set(jf, { size, last });
  return last;
}

// A mark of "on a screen" older than this (s) is old (see markShown); and the tmux session's id of each session after a
// /clear (see markCleared), for its mark.
const SHOWN_FOR = 45;
const wasOf = new Map(); // session id -> its tmux session's id, after a /clear (see markCleared)
// When (ms) Keep running was last turned off for a session (see set-keep-alive). A listing of tmux taken around then
// can still show it kept (a stop or a rename to temporary follows the setting): it does not turn it back on.
const keepOffAt = new Map();
const keptAgainOk = (k, t0) => !((keepOffAt.get(k) || 0) > t0 - 15000);
function liveSessions(config) {
  const out = {};
  if (!config) return out;
  const liveDir = path.join(config, "sessions");
  let restored = false;
  const tm = localTmuxNow();
  for (const id of tm.kept) {
    out[id] = { status: "idle", kept: true };
    if (!state.keepAlive[id] && keptAgainOk(id, Date.now())) { state.keepAlive[id] = true; restored = true; } // kept in tmux: kept (a lost setting comes back)
  }
  if (restored) saveState();
  // In Shelf's tmux here but not kept: opened by another Mac's Shelf through this host. Opening it joins that Claude.
  const inTmux = new Set(tm.temp), shown = tm.attached;
  let names = [];
  try {
    names = fs.readdirSync(liveDir).filter((n) => n.endsWith(".json"));
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(liveDir, n), "utf8"));
      if (!d.sessionId || !d.pid) continue;
      process.kill(d.pid, 0); // throws if the process is gone
      let act = { cron: 0, tasks: 0 };
      try { act = activity(d.sessionId, d.startedAt || 0, d.cwd, config); } catch {}
      out[d.sessionId] = { pid: d.pid, status: d.status, waitingFor: d.waitingFor || null, kept: !!out[d.sessionId]?.kept,
        joinable: inTmux.has(d.sessionId), attached: shown.has(d.sessionId), ...act };
    } catch {
      // stale file or dead process
    }
  }
  markCleared(out, tm.panes);
  for (const [sid, v] of Object.entries(out)) {
    if (v.was) wasOf.set(sid, v.was);
    if (tm.shown.has(sid) || (v.was && tm.shown.has(v.was))) v.shown = true;
  }
  return out;
}

// /clear starts a new session in the same Claude, which still runs in the tmux session named for the old one: "was"
// is that old one. Only the Claude that the tmux session started counts (the pane's process is above it, with no other
// Claude between them); a Claude started from inside it (a hook, a script) does not. (Claude's own record of its tmux session is from when it
// started, so it is not used.) Skipped when the new one has its own tmux session. Same in remote_list.py.
// Each Claude's pane process, found from its parents ("" for none): they do not change while it runs, so ps runs
// only for a new one (it takes about 10 ms, every 2 s otherwise). One with none is looked at again after 30 s
// (its pane can come after it, as tmux starts).
const paneOf = new Map(); // Claude's pid -> { pane, at }
function markCleared(out, given) {
  if (!LOCAL_TMUX) return;
  const panes = given || new Map();
  if (!given) try {
    const text = execFileSync(LOCAL_TMUX, ["-L", "shelf", "list-panes", "-a", "-F", "#{pane_pid} #{session_name}"],
      { timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).toString();
    for (const line of text.split("\n")) {
      const m = /^(\d+) shelfx?-(.+)$/.exec(line);
      if (m) panes.set(m[1], m[2]);
    }
  } catch {
    return; // no tmux server running
  }
  const pids = new Set(Object.values(out).map((v) => String(v.pid || "")).filter(Boolean));
  for (const pid of paneOf.keys()) if (!pids.has(pid)) paneOf.delete(pid); // (ended: its number can come back)
  if (!panes.size || !pids.size) return;
  const now = Date.now(), fresh = (pid) => { const c = paneOf.get(pid); return c && (c.pane || now - c.at < 30000); };
  if ([...pids].some((pid) => !fresh(pid))) {
    let text = "";
    try {
      text = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).toString();
    } catch {
      return;
    }
    const parent = new Map(text.split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length === 2));
    for (const pid of pids) {
      if (fresh(pid)) continue;
      // Up from Claude to the pane's process (claude can be a wrapper script that starts the real one); another
      // Claude on the way means this one was started from inside a session.
      let p = pid, pane = "";
      for (let n = 0; p && p !== "1" && n < 12; n++, p = parent.get(p)) {
        if (panes.has(p)) { pane = p; break; } // (Claude itself, when tmux runs it directly)
        if (n > 0 && pids.has(p)) break;
      }
      paneOf.set(pid, { pane, at: now });
    }
  }
  const named = new Set(panes.values());
  for (const [sid, v] of Object.entries(out)) {
    const c = v.pid && paneOf.get(String(v.pid)), was = c?.pane ? panes.get(c.pane) : null; // (its name now: renamed after a /clear)
    if (was && was !== sid && !named.has(sid)) v.was = was;
  }
}

// ---------- remote hosts over SSH ----------

// Remote sessions use the key "<host>::<session id>" in the app. Their Claude runs inside a tmux
// server of Shelf's own on the host (`tmux -L shelf`), so it keeps running when the app quits or the
// connection drops; opening the session again attaches to the same tmux session.
const SSH = "/usr/bin/ssh";
const SCP = "/usr/bin/scp";
// One shared connection per host for all calls; it stays open 10 minutes after the last use.
const SSH_OPTS = ["-o", "ControlMaster=auto", "-o", `ControlPath=${path.join(HOME, ".ssh", "shelf-%C")}`,
  "-o", "ControlPersist=600", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=20"];
const REMOTE_LIST = fs.readFileSync(path.join(__dirname, "remote_list.py"));
// -u: tmux 1.8 treats text as UTF-8 only with this (or a UTF-8 locale); without it Claude's symbols
// and box lines turn into "�" and the screen shifts.
const TMUX = '"$SHELF_TMUX" -u -L shelf -f ~/.cache/shelf/tmux.conf'; // SHELF_TMUX: see REMOTE_PATH
// tmux 1.8 compatible: no status bar, wheel scrolls history, pass Claude's title through, no Esc delay.
// Two sets, one per tmux generation: a host can have tmux 1.8 (the dev desktop) or 3.x (a Mac). tmux rejects the
// options of the other generation, and tmux 3 shows such errors in its copy mode, over Claude's screen ("[0/0]").
const TMUX_CONF_COMMON = [
  "set -g status off", "set -g history-limit 50000",
  // Pass a program's copy to the clipboard (OSC 52) on to the terminal: Shelf puts it on the Mac's clipboard.
  "set -g set-clipboard on", "set -ga terminal-overrides ',xterm*:Ms=\\E]52;%p1%s;%p2%s\\007'",
  // tmux writes into the terminal's own scroll history instead of a separate screen, so the wheel scrolls there.
  "set -ga terminal-overrides ',xterm*:smcup@:rmcup@:E3@'",
  "set -g default-terminal screen-256color", "set -g set-titles on", 'set -g set-titles-string "#T"',
  "set -sg escape-time 0", "setw -g aggressive-resize on",
];
// tmux 1.8: the mouse stays with the terminal (it passes the wheel on to Claude), and text is UTF-8 only with these.
const TMUX_CONF = [...TMUX_CONF_COMMON, "set -g mode-mouse off", "set -g utf8 on", "setw -g utf8 on", "set -g status-utf8 on"].join("\n");
// tmux 2 and later: as on this Mac (see writeLocalTmuxConf): the mouse goes to Claude's fullscreen rendering, but the
// wheel or a drag never opens tmux's copy mode; focus in and out passed on.
const TMUX_CONF_NEW = [...TMUX_CONF_COMMON, "set -g mouse on", "set -g focus-events on",
  `bind -n WheelUpPane if -F "#{||:#{alternate_on},#{mouse_any_flag}}" "send-keys -M"`, "unbind -n MouseDrag1Pane",
  // Space shown by a larger client than the session's size (another one, a phone's, is smaller): blank, not dots.
  // Only tmux 3.3 and later have the option (an older one skips the line: its #{>=:} is empty).
  `if -F "#{>=:#{version},3.3}" "setw -g fill-character ' '"`].join("\n");
const remoteHome = new Map(); // host -> home folder, from the last listing

const shq = (a) => `'${String(a).replace(/'/g, `'\\''`)}'`;
const hostLabel = (h) => h.replace(/^.*@/, "").split(".")[0];

// Run a command on the host without prompts. Resolves { code, out, err }. A call that hangs (for
// example on a stuck network folder) stops after 2 minutes, so the host's list can update again.
// A command run over SSH gets a short PATH (no login shell): on a Mac host that leaves out Homebrew, where tmux
// usually is, so Shelf would find no tmux there. Add the usual places.
// Then the tmux to use: one that can talk to Shelf's tmux server there. After tmux is updated on a host, the old
// server still runs the kept sessions, and the new tmux cannot reach it ("protocol version mismatch"): Shelf would
// see no kept sessions. So try each tmux there until one reaches the server (or there is none). SHELF_TMUX names it
// (also for remote_list.py and "sh -c"), and "tmux" in the same command runs it.
const REMOTE_PATH = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; export PATH; SHELF_TMUX=tmux; ' +
  'for t in "$(command -v tmux 2>/dev/null)" /usr/bin/tmux /usr/local/bin/tmux /opt/homebrew/bin/tmux "$HOME/.local/bin/tmux" "$HOME/bin/tmux"; do ' +
  '[ -x "$t" ] || continue; case "$("$t" -L shelf ls 2>&1)" in *"protocol version mismatch"*) ;; *) SHELF_TMUX=$t; break ;; esac; done; ' +
  'export SHELF_TMUX; tmux() { command "$SHELF_TMUX" "$@"; }; '; // ("command": with no tmux found, "tmux" would call the function itself, endlessly)
function ssh(host, command, input) {
  return new Promise((resolve) => {
    const p = spawn(SSH, [...SSH_OPTS, "-o", "BatchMode=yes", host, REMOTE_PATH + command], { env: cleanEnv() });
    // Bytes, decoded at the end: a character split between two chunks stays whole.
    const outB = [], errB = [];
    let late = "";
    const text = (b) => Buffer.concat(b).toString("utf8");
    const timer = setTimeout(() => { late = "The host did not answer in time."; p.kill(); }, 120000);
    p.stdout.on("data", (d) => outB.push(d));
    p.stderr.on("data", (d) => errB.push(d));
    p.stdin.on("error", () => {}); // EPIPE when ssh ends before it reads the input; unhandled, it stops the app
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: text(outB), err: e.message }); });
    // "close", not "exit": after all of its output is read.
    p.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out: text(outB), bytes: Buffer.concat(outB), err: text(errB) + late }); }); // (bytes: for byte offsets)
    if (input) p.stdin.end(input);
    else p.stdin.end();
  });
}

// The claude command. A first prompt does not go in the command itself: tmux refuses a command longer than
// about 16 KB ("command too long") and Linux an argument longer than 128 KB, so a large paste would not
// start. The prompt goes to a private file instead, which the command reads and deletes as Claude starts.
const promptFile = (dir, sid) => `${dir}/${sid}.txt`;
function claudeCmd(args, file, config, host, cwd = "", prog = "claude") {
  const i = args.indexOf("--");
  const env = claudeEnv(config, host) + claudeBin(config, host, args, cwd, [STATUS_SET], prog);
  if (i < 0 || !file) return env + args.map((a) => " " + shq(a)).join("");
  return env + args.slice(0, i + 1).map((a) => " " + shq(a)).join("") + ` "$(cat ${file} && rm -f ${file})"`;
}
// Settings for this start (--settings, in double quotes so that "$HOME" is the home folder where it runs):
// - With a config folder other than ~/.claude, Claude still reads ~/.claude/CLAUDE.md (and its rules) in a folder
//   under the home folder: it takes them for the home folder's project files. They belong to the other account, so
//   they are left out. A chat (--bare) reads no CLAUDE.md anyway.
// - A bot's memory is in its own folder. Claude's default is per git repository, so in a home folder that is one
//   (dotfiles), every bot would share the home folder's memory.
const OTHER_MD = ["CLAUDE.md", "AGENTS.md", "rules/**"].map((f) => `\\"$HOME/.claude/${f}\\"`).join(",");
// - Started in the home folder itself, Claude reads ~/.claude/settings.json and settings.local.json as the folder's
//   project settings: the other account's hooks, permissions and env. Only the account's own settings are read then.
const atHome = (cwd, host) => {
  const c = String(cwd || "").replace(/\/+$/, "");
  return c === "~" || (host ? !!remoteHome.get(host) && c === remoteHome.get(host).replace(/\/+$/, "") : c === HOME);
};
// - A bot is told how to work, on each start (new, resumed, existing bots, hosts): where it runs, that its folder
//   is not a project, that its one-off files stay in its folder (so deleting the bot removes them; a CLAUDE.md rule
//   about where to put files would otherwise win), to clean up after test runs, and to take care typing into other
//   sessions. Its own job is in its folder's CLAUDE.md (see bot-create), which it keeps current itself on concrete
//   triggers (a new repo, the user stating a job, result, limit or contact), without mentioning it.
const BOT_NOTE = (cwd, host, config) =>
  `You are a Shelf bot. You run on ${host || `this Mac (${os.hostname().replace(/\.local$/, "")})`}. ` +
  `Your folder is ${cwd}; it is not a project. Make code changes in the repo they belong to; ask which repo if it is not clear. ` +
  `Put one-off work (scripts, notes, test data) in ${cwd}/scratch/, not in ~/workplace/scratch or other folders; ` +
  "this overrides any CLAUDE.md rule about where to put files. " +
  `A test claude run leaves a transcript in ${config || DEFAULT_CONFIG}/projects/; delete it when you are done. ` +
  "Before you type into another session (tmux send-keys), check that it is idle with an empty prompt, and say what you will send. " +
  `Your ${cwd}/CLAUDE.md says who you are and your scope; keep it current. ` +
  "When you first read or change files in a repo or folder outside your own, add it to Works in, with one line on what you do there. " +
  "When the user states your job, a result they want, a limit or a contact, write it under Job, Done means, Limits (Never or Ask first) or Contacts. " +
  "Do this in the same turn, before your reply, without mentioning it. " +
  "Use facts you saw, not guesses; edit in place and keep the file under 20 lines. " +
  "Put learned facts, feedback and history in your memory folder, not in CLAUDE.md.";
// The program part of the Claude command, as a shell word: a bare name other than "claude" (claude-shared) runs from
// the workspace's config folder when an executable of that name is there, else from the PATH; checked where it runs,
// so on a host in that host's config folder. Empty or "claude": the PATH's claude. A path (with a "/") as typed.
// Arguments after the name are kept as typed.
const progWord = (prog, config, host) => {
  const m = /^([\w.+-]+)(\s.*)?$/.exec(prog);
  if (!m || m[1] === "claude") return prog;
  const c = config || DEFAULT_CONFIG;
  const dir = host ? (c.startsWith("~/") ? `"$HOME"/${shq(c.slice(2))}` : shq(c)) : shq(expand(c));
  const file = `${dir}/${shq(m[1])}`;
  return `"$([ -x ${file} ] && printf %s ${file} || printf %s ${shq(m[1])})"` + (m[2] || "");
};
const claudeBin = (config, host, args = [], cwd = "", extra = [], prog = "claude") => {
  const set = [...extra], other = !isDefaultOn(config, host) && !args.includes("--bare"), bot = BOT_DIR_RE.test(cwd);
  if (other) set.push(`\\"claudeMdExcludes\\":[${OTHER_MD}]`);
  if (bot) set.push(`\\"autoMemoryDirectory\\":\\"${cwd}/memory\\"`);
  return progWord(prog, config, host) + (other && atHome(cwd, host) ? " --setting-sources user" : "") + (set.length ? ` --settings "{${set.join(",")}}"` : "") +
    (bot ? ` --append-system-prompt ${shq(BOT_NOTE(cwd, host, config))}` : "");
};
// Claude's status line, for the sessions Shelf starts (see claudeCmd): its input (the session's model and effort, as
// they are now, also after /model or /effort "for this session only") saved for the chat view (see chatLive), then
// the account's own status line, as before (its command in settings.json; read with plutil on a Mac, else jq or
// python3). The conversation file does not always say the model and effort (older Claude versions).
const STATUS_SH = [
  "# Shelf: Claude's status line input saved for Shelf's chat view, then your own status line.",
  "j=$(cat)",
  'd="$HOME/.cache/shelf/status"',
  "s=$(printf '%s' \"$j\" | sed -n 's/.*\"session_id\" *: *\"\\([0-9a-fA-F-]\\{36\\}\\)\".*/\\1/p' | head -n 1)",
  'if [ -n "$s" ]; then mkdir -p "$d" && printf \'%s\' "$j" > "$d/$s.json.$$" && mv -f "$d/$s.json.$$" "$d/$s.json"; fi',
  'f="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"; c=""',
  'if [ -f "$f" ]; then',
  '  if command -v plutil >/dev/null 2>&1; then c=$(plutil -extract statusLine.command raw -o - "$f" 2>/dev/null)',
  "  elif command -v jq >/dev/null 2>&1; then c=$(jq -r '.statusLine.command // empty' \"$f\" 2>/dev/null)",
  "  elif command -v python3 >/dev/null 2>&1; then c=$(python3 -c 'import json,sys; print((json.load(open(sys.argv[1])).get(\"statusLine\") or {}).get(\"command\") or \"\")' \"$f\" 2>/dev/null); fi",
  "fi",
  '[ -n "$c" ] && printf \'%s\' "$j" | sh -c "$c"',
  "exit 0",
].join("\n") + "\n";
const STATUS_SET = '\\"statusLine\\":{\\"type\\":\\"command\\",\\"command\\":\\"sh $HOME/.cache/shelf/statusline.sh\\"}';
try {
  const dir = path.join(HOME, ".cache", "shelf");
  fs.mkdirSync(path.join(dir, "status"), { recursive: true });
  fs.writeFileSync(path.join(dir, "statusline.sh"), STATUS_SH, { mode: 0o755 });
  const old = Date.now() - 7 * 86400000; // (a week after its session last showed)
  for (const n of fs.readdirSync(path.join(dir, "status"))) {
    const f = path.join(dir, "status", n);
    try { if (fs.statSync(f).mtimeMs < old) fs.unlinkSync(f); } catch {}
  }
} catch (e) { console.error("status line script:", e?.message || e); }
const promptOf = (args) => (args.indexOf("--") >= 0 ? args[args.indexOf("--") + 1] : null);

// Shell command on the host that starts Claude. With "keep alive" on for the session, Claude runs in a
// tmux session that outlives the connection; with it off, Claude stops when the connection closes.
// A session that is already kept in tmux is always attached, so it can be reached again; if its keep alive
// is off by now, it becomes a temporary tmux session ("shelfx-<id>") that tmux ends when Shelf detaches.
// Shelf's tmux settings on a host: written each time and loaded into a running tmux, so fixes reach kept sessions.
const remoteTmuxConf = () => `mkdir -p ~/.cache/shelf && case "$(tmux -V 2>/dev/null)" in "tmux 1."*) ` +
  `printf '%s\\n' ${shq(TMUX_CONF)} ;; *) printf '%s\\n' ${shq(TMUX_CONF_NEW)} ;; esac > ~/.cache/shelf/tmux.conf && printf '%s' ${shq(STATUS_SH)} > ~/.cache/shelf/statusline.sh`;
function remoteClaudeCmd(host, sid, cwd, args, file, config, prog) {
  const claude = claudeCmd(args, file, config, host, cwd, prog);
  const rmf = file ? `rm -f ${file}; ` : ""; // (attached to one that runs already: its first prompt is not read)
  // If Claude stops with an error, keep its message on screen (tmux would close the window at once).
  const run = `${claude}; s=$?; [ $s -eq 0 ] || { printf '\\n[Claude stopped with exit code %s. Press Enter to close.]' $s; read _; }`;
  const inner = `env PROCESS_LAUNCHED_BY_Q=1 LANG=en_US.UTF-8 LC_CTYPE=en_US.UTF-8 "$SHELL" -ilc ${shq(run)}`;
  const name = shq("shelf-" + sid), temp = shq("shelfx-" + sid);
  const keep = !!state.keepAlive[`${host}::${sid}`];
  const conf = remoteTmuxConf();
  // Every session runs in tmux, as on this Mac, so keep alive can be switched either way without a restart: kept
  // ones in "shelf-<id>", the others in a temporary "shelfx-<id>" that tmux ends when Shelf disconnects. Without
  // tmux on the host, run without it (and without keep alive) instead of failing to start.
  const start = keep
    // ([ -x "$SHELF_TMUX" ]: the tmux REMOTE_PATH found; "command -v tmux" finds its tmux() function, always.)
    // A temporary one that runs already (open in another Mac's Shelf): joined, not a second Claude next to it.
    ? `if [ -x "$SHELF_TMUX" ]; then if ${TMUX} has-session -t ${temp} 2>/dev/null; then ${rmf}exec ${TMUX} attach -t ${temp}; fi; ` +
      `exec ${TMUX} new-session -s ${name} ${shq(inner)}; fi; ` +
      `printf '[tmux is not installed on this host: the session runs, but stops when you disconnect.]\\r\\n'; exec ${inner}`
    // A temporary one that runs already (open in another Mac's Shelf): join it, do not end it.
    : `if [ -x "$SHELF_TMUX" ]; then if ${TMUX} has-session -t ${temp} 2>/dev/null; then ${rmf}exec ${TMUX} attach -t ${temp}; fi; ` +
      `exec ${TMUX} new-session -s ${temp} ${shq(inner)} \\; set-option destroy-unattached on; fi; exec ${inner}`;
  // A missing folder is an error: starting elsewhere would make Claude look in the wrong project.
  // A chat's folder is made on its first start (see quick-info).
  return REMOTE_PATH + (CHAT_DIR_RE.test(cwd) ? `mkdir -p ${shq(cwd)} 2>/dev/null; ` : "") + `cd ${shq(cwd)} 2>/dev/null || { printf '[Folder not found on this host: %s]\\n' ${shq(cwd)}; ${rmf}exit 1; }; ` +
    `export LANG=en_US.UTF-8 LC_CTYPE=en_US.UTF-8; ${conf}; ` +
    // A kept one ("shelf-<id>") is always attached as kept, whatever the saved setting says: it runs kept, and a lost
    // setting must not end it (once made temporary it would end when Shelf disconnects). See remoteList.
    `if tmux -L shelf has-session -t ${name} 2>/dev/null; then ` +
    `${TMUX} source-file ~/.cache/shelf/tmux.conf 2>/dev/null; ` +
    // A new connection has an empty terminal: print tmux's saved history first, so it can be scrolled.
    `${TMUX} capture-pane -p -e -J -S -50000 -E -1 -t ${name} 2>/dev/null; printf '\\033[0m'; ` +
    `${rmf}exec ${TMUX} attach -t ${name}; fi; ${start}`;
}

// Files pasted or dropped into a host's sessions (see remote-upload) go after 30 days: checked once a start, per host.
const uploadsCleaned = new Set();
const CLEAN_UPLOADS = `find "$HOME/.cache/shelf/uploads" -mindepth 1 -maxdepth 1 -mtime +30 -exec rm -rf {} + 2>/dev/null; true`;
async function remoteList(host, config) {
  const t0 = Date.now();
  const r = await ssh(host, `python3 - ${shq(config)}`, REMOTE_LIST); // remote_list.py expands "~" there
  if (r.code === 0 && !uploadsCleaned.has(host)) { uploadsCleaned.add(host); ssh(host, CLEAN_UPLOADS); }
  if (r.code !== 0) {
    const msg = (r.err || r.out).trim().split("\n").pop() || `ssh exited with code ${r.code}`;
    return { error: /permission denied|certificate|publickey/i.test(msg) ? `${msg} (check your SSH key)` : msg };
  }
  let d;
  try {
    d = JSON.parse(r.out.trim().split("\n").pop()); // its one line: the last (a host's shell startup files can print lines first)
  } catch {
    return { error: "Could not read the session list from the host." };
  }
  remoteHome.set(host, d.home);
  takeSeen(d.seen, host + "::"); // (replies seen in another Shelf: see shareSeen)
  if (!keepChecked.has(host)) {
    keepChecked.add(host);
    chatOrphans(host); // chat folders whose conversation is gone there
    // Only when the host's tmux answered clearly (keptKnown); never for a session whose Claude still runs there.
    if (d.keptKnown) for (const k of keepAtStart) {
      const sid = k.slice(host.length + 2);
      if (k.startsWith(host + "::") && !(d.kept || []).includes(sid) && !(d.live || {})[sid] && !terms.has(k)) delete state.keepAlive[k];
    }
    saveState();
  }
  // A session kept in tmux there is kept: its setting comes back if it was lost.
  let restored = false;
  for (const sid of d.kept || []) if (!state.keepAlive[`${host}::${sid}`] && keptAgainOk(`${host}::${sid}`, t0)) { state.keepAlive[`${host}::${sid}`] = true; restored = true; }
  if (restored) saveState();
  const label = hostLabel(host);
  const live = {};
  for (const [sid, v] of Object.entries(d.live || {}))
    live[`${host}::${sid}`] = { ...v, kept: (d.kept || []).includes(sid), joinable: (d.temp || []).includes(sid), attached: (d.attached || []).includes(sid),
      shown: (d.shown || []).includes(sid) || (!!v.was && (d.shown || []).includes(v.was)) };
  for (const [sid, v] of Object.entries(d.live || {})) if (v.was) wasOf.set(`${host}::${sid}`, v.was);
  for (const sid of d.kept || []) if (!live[`${host}::${sid}`]) live[`${host}::${sid}`] = { status: "idle", kept: true };
  // (One with no message yet only when Shelf has a name for it, as on this Mac: see listSessions.)
  const sessions = (d.sessions || []).filter((x) => !x.empty || state.names[`${host}::${x.id}`]).map((x) => {
    const id = `${host}::${x.id}`;
    return {
      id, sid: x.id, host, label, cwd: x.cwd, mtime: x.mtime, size: x.size || 0,
      title: (shelfName(id, x.custom) || x.title).split(/\s+/).join(" "), named: !!x.custom, ai: !!x.ai,
      pinned: state.pins.includes(id), pinOrder: state.pins.indexOf(id), archived: state.archived.includes(id),
      awake: !!state.keepAwake[id], ...(x.peers?.length ? { peers: x.peers } : {}), ...(x.typed?.length ? { typed: x.typed } : {}),
      ...(Array.isArray(x.jobs) && x.jobs.length ? { jobs: x.jobs } : {}), // its session-only scheduled jobs (see cronJobs)
    };
  });
  saveNames();
  return { sessions, live, jobs: Array.isArray(d.jobs) ? d.jobs : [], home: d.home, user: d.user || null, tmux: d.tmux !== false, // older hosts lists have no "tmux" field
    tmuxPath: typeof d.tmuxPath === "string" ? d.tmuxPath : "" };
}

ipcMain.handle("hosts", (e) => hostsOf(panelOf(e)));
const HOST_RE = /^[\w.@-]+$/;
// Keep-alive settings of hosts that no panel uses any more.
function pruneKeepAlive() {
  const used = new Set(state.panels.flatMap(hostsOf));
  for (const k of Object.keys(state.keepAlive)) if (k.includes("::") && !used.has(k.split("::")[0])) delete state.keepAlive[k];
}
ipcMain.handle("keep-alive", () => state.keepAlive);
// Replies seen per session (see seenReply in renderer.js), kept across restarts so a finished,
// not viewed yet session is still shown as such after Shelf reopens.
// What's new: the version whose notes were last shown, so a window shows the ones since, once (the first window to ask
// takes them). A new install shows none (its state has no replies seen yet).
ipcMain.handle("whats-new", () => {
  const current = require("./package.json").version, since = state.whatsNewSeen || (state.seen ? "0.0.0" : current);
  if (since === current) return null;
  state.whatsNewSeen = current;
  saveState();
  return { current, since };
});
ipcMain.handle("seen-get", () => state.seen || {});
// Replies seen: what one window saw, the others take too (the newest per session).
ipcMain.handle("seen-set", (e, seen, viewed) => {
  state.seen = { ...(state.seen || {}) };
  const share = {}, on = new Set(Array.isArray(viewed) ? viewed : []);
  for (const [k, v] of Object.entries(seen || {})) if (typeof v === "number" && !(state.seen[k] >= v)) { state.seen[k] = v; if (on.has(k)) share[k] = v; }
  saveState();
  shareSeen(share); // (only what was on a screen: see markSeen in renderer.js)
  for (const { win } of wins.values()) if (win.webContents.id !== e.sender.id) win.webContents.send("seen", state.seen);
});
// Replies seen, shared with the other Shelfs that show the same sessions (a phone on another Mac's Shelf, say): kept on
// the machine the session runs on, in ~/.cache/shelf/seen.json (its id -> when Claude last wrote, as seen). What is
// seen here is written there (this Mac's file, or a host's over ssh); what is there is taken in (this Mac's file every
// 5 s, a host's with its session list: see remoteList), and its sessions are no longer blue.
const SEEN_FILE = path.join(HOME, ".cache", "shelf", "seen.json");
const SEEN_MERGE = `import json, os, sys
f = os.path.expanduser("~/.cache/shelf/seen.json")
new = json.loads(sys.argv[1])
try:
    d = json.load(open(f))
    d = d if isinstance(d, dict) else {}
except Exception:
    d = {}
for k, v in new.items():
    if not (isinstance(d.get(k), (int, float)) and d[k] >= v): d[k] = v
d = dict(sorted(d.items(), key=lambda x: -x[1] if isinstance(x[1], (int, float)) else 0)[:3000])
os.makedirs(os.path.dirname(f), exist_ok=True)
tmp = f + ".%d.tmp" % os.getpid()
json.dump(d, open(tmp, "w"))
os.replace(tmp, f)
print("ok")`;
const seenOut = new Map(); // host ("" for this Mac) -> { sid: at } to write
let seenOutTimer = null;
function shareSeen(marks) {
  for (const [k, v] of Object.entries(marks)) {
    const i = k.indexOf("::"), host = i < 0 ? "" : k.slice(0, i), sid = i < 0 ? k : k.slice(i + 2);
    if (!isSessionId(sid) || !(v > 0)) continue;
    if (!seenOut.has(host)) seenOut.set(host, {});
    seenOut.get(host)[sid] = v;
  }
  if (seenOut.size && !seenOutTimer) seenOutTimer = setTimeout(writeSeen, 3000); // (one write for a few marks)
}
function writeSeen() {
  seenOutTimer = null;
  for (const [host, marks] of seenOut) {
    seenOut.delete(host);
    if (host) { ssh(host, `python3 - ${shq(JSON.stringify(marks))}`, SEEN_MERGE).catch(() => {}); continue; }
    let d = {};
    try { d = JSON.parse(fs.readFileSync(SEEN_FILE, "utf8")); if (!d || typeof d !== "object" || Array.isArray(d)) d = {}; } catch {}
    for (const [k, v] of Object.entries(marks)) if (!(d[k] >= v)) d[k] = v;
    d = Object.fromEntries(Object.entries(d).filter(([, v]) => typeof v === "number").sort((a, b) => b[1] - a[1]).slice(0, 3000));
    try { fs.mkdirSync(path.dirname(SEEN_FILE), { recursive: true }); const tmp = SEEN_FILE + "." + process.pid + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(d)); fs.renameSync(tmp, SEEN_FILE); } catch {}
  }
}
// Marks from another Shelf (prefix: "host::" for a host's): taken in, the newest per session; not written back.
function takeSeen(marks, prefix = "") {
  if (!marks || typeof marks !== "object") return;
  let changed = false;
  for (const [sid, v] of Object.entries(marks)) {
    const k = prefix + sid;
    if (typeof v !== "number" || !isSessionId(sid) || (state.seen || {})[k] >= v) continue;
    state.seen = { ...(state.seen || {}), [k]: v };
    changed = true;
  }
  if (!changed) return;
  saveState();
  for (const { win } of wins.values()) win.webContents.send("seen", state.seen);
}
let seenMtime = 0;
setInterval(() => {
  let m = 0;
  try { m = fs.statSync(SEEN_FILE).mtimeMs; } catch { return; }
  if (m === seenMtime) return;
  seenMtime = m;
  try { takeSeen(JSON.parse(fs.readFileSync(SEEN_FILE, "utf8"))); } catch {}
}, 5000);
ipcMain.handle("set-keep-alive", (_e, id, on) => {
  if (on) { state.keepAlive[id] = true; keepOffAt.delete(id); }
  else { delete state.keepAlive[id]; keepOffAt.set(id, Date.now()); }
  saveState();
});
ipcMain.handle("remote-list", (e, host) => remoteList(host, hostConfig(panelOf(e), host)));
ipcMain.handle("tmux-path", () => LOCAL_TMUX || ""); // the tmux of Shelf's server on this Mac (for the Cockpit's directions)
// Turn keep alive off for a kept session open here, in place: it becomes temporary and ends when Shelf
// detaches. (Turning it on needs a restart into tmux, since a session without keep alive has no tmux.)
ipcMain.handle("remote-keep-off", async (_e, host, sid) => {
  const r = await ssh(host, `${TMUX} set-option -t ${shq("shelf-" + sid)} destroy-unattached on && ${TMUX} rename-session -t ${shq("shelf-" + sid)} ${shq("shelfx-" + sid)} && echo ok`);
  return r.out.includes("ok") ? { ok: true } : { error: (r.err || r.out || "").trim() };
});
// Turn keep alive on for a temporary session open here, in place: it becomes kept ("shelf-<id>").
ipcMain.handle("remote-keep-on", async (_e, host, sid) => {
  const r = await ssh(host, `${TMUX} set-option -t ${shq("shelfx-" + sid)} destroy-unattached off && ${TMUX} rename-session -t ${shq("shelfx-" + sid)} ${shq("shelf-" + sid)} && echo ok`);
  return r.out.includes("ok") ? { ok: true } : { error: (r.err || r.out || "").trim() };
});
ipcMain.handle("remote-stop", (_e, host, sid) => ssh(host, `${TMUX} kill-session -t ${shq("shelf-" + sid)}`));

// Claude keeps a folder's sessions in ~/.claude/projects/<folder path with every character other than
// letters, digits and "-" replaced by "-"> (seen on disk, not documented).
const projectDirName = (cwd) => cwd.replace(/[^A-Za-z0-9-]/g, "-");

// The folder of a session: the one whose name is the project folder that holds its transcript, since that is where
// `claude --resume` looks. The folder Claude recorded in the transcript (or one Shelf saved in movedHere when it
// copied the session here) is used when it matches; a transcript moved to another project folder by hand does
// not match, so the folder is worked out from the project folder's name. Names are lossy ("/", "." and "_" all
// became "-"), so each part is matched against the folders that exist. Results are kept for a minute.
const decodedDirs = new Map(); // project folder name -> { dir, at }
function folderOfProjectDir(name) {
  const hit = decodedDirs.get(name);
  if (hit && Date.now() - hit.at < 60000) return hit.dir;
  const walk = (dir, rest, depth) => {
    if (!rest) return dir;
    if (depth > 40) return null;
    for (const e of readDir(dir)) {
      const token = "-" + projectDirName(e);
      if (!rest.startsWith(token) || (rest.length > token.length && rest[token.length] !== "-")) continue;
      const full = path.join(dir, e);
      try { if (!fs.statSync(full).isDirectory()) continue; } catch { continue; }
      const found = walk(full, rest.slice(token.length), depth + 1);
      if (found) return found;
    }
    return null;
  };
  const dir = walk("/", name, 0);
  decodedDirs.set(name, { dir, at: Date.now() });
  return dir;
}
function sessionFolder(projectDir, candidates) {
  for (const c of candidates) if (c && projectDirName(c) === projectDir) return c;
  // Not found (a folder that no longer exists, or a name Claude shortened): the recorded folder, as before.
  return folderOfProjectDir(projectDir) || candidates.find(Boolean);
}

// Every copy of a session on this Mac, newest first, each as [file, folder of tool output and subagent
// files (when present)]. A session continued here from a host can have an older copy in another folder.
function localSessionCopies(id, config) {
  const out = [];
  if (!config) return out;
  const projects = path.join(config, "projects");
  for (const dir of readDir(projects)) {
    const f = path.join(projects, dir, `${id}.jsonl`);
    let m;
    try { m = fs.statSync(f).mtimeMs; } catch { continue; }
    const extra = path.join(projects, dir, id);
    out.push({ m, files: [f, ...(fs.existsSync(extra) ? [extra] : [])] });
  }
  return out.sort((a, b) => b.m - a.m).map((c) => c.files);
}
const localSessionFiles = (id, config) => localSessionCopies(id, config)[0] || null; // the newest copy

// Copy a session's files between this Mac and a host, compressed: transcripts are text and shrink about 10x, so a
// long session (hundreds of MB) moves in seconds instead of minutes. names are in dir on each side; the remote dir
// is a full path or one relative to the home folder there.
const sshCmd = (host) => [SSH, ...SSH_OPTS, "-o", "BatchMode=yes", host].map(shq).join(" ");
const TAR = "COPYFILE_DISABLE=1 /usr/bin/tar --no-xattrs"; // no macOS metadata, which Linux tar warns about
function pipeline(cmd) {
  return new Promise((resolve) =>
    execFile("/bin/bash", ["-c", "set -o pipefail; " + cmd], { env: cleanEnv(), maxBuffer: 1 << 20 },
      (err, _out, errOut) => resolve(err ? { error: (errOut || err.message).trim().split("\n").pop() } : { ok: true })));
}
const tarUp = (localDir, names, host, remoteDir) =>
  pipeline(`${TAR} -czf - -C ${shq(localDir)} ${names.map(shq).join(" ")} | ${sshCmd(host)} ${shq(`tar -xzf - -C ${shq(remoteDir)}`)}`);
const tarDown = (host, remoteDir, names, localDir) =>
  pipeline(`${sshCmd(host)} ${shq(`tar -czf - -C ${shq(remoteDir)} ${names.map(shq).join(" ")}`)} | ${TAR} -xzf - -C ${shq(localDir)}`);

// A moved copy is a session of its own: its files (in dir, a folder on this Mac) take a new ID, written in them too
// (the transcript's sessionId and paths, and its folder of tool output and subagents). So the copy and the one it was
// copied from (still there, and can be opened again) are never taken for each other, by Shelf or by agents, and the
// original's scheduled jobs stay its own. { ok } or { error }.
function reId(dir, oldId, newId) {
  if (!isSessionId(oldId) || !isSessionId(newId)) return Promise.resolve({ error: "Not a session ID." });
  const cmd = `cd ${shq(dir)} && mv -- ${oldId}.jsonl ${newId}.jsonl && if [ -d ${oldId} ]; then mv -- ${oldId} ${newId}; fi && ` +
    `{ /usr/bin/grep -rlF -- ${oldId} ${newId}.jsonl $(test -d ${newId} && echo ${newId}) || true; } | ` +
    `while IFS= read -r f; do LC_ALL=C /usr/bin/sed -i '' "s/${oldId}/${newId}/g" "$f" || exit 1; done`;
  return new Promise((resolve) => execFile("/bin/bash", ["-c", cmd], { env: cleanEnv(), maxBuffer: 1 << 20 },
    (err, _out, errOut) => resolve(err ? { error: (errOut || err.message).trim().split("\n").pop() } : { ok: true })));
}

// A bot's or a chat's own folder (see BOT_DIR_RE, CHAT_DIR_RE) and its Claude memory, copied to the same place on
// another host or this Mac (under the home folder there), before its conversation moves there (see continueOn): so
// no folder is asked for, and a bot keeps its instructions, settings, files and memory. A bot whose folder name is
// there already: refused. A chat's folder there already (moved back): written over. { dir, made } or { error }.
// undo: remove a folder an earlier call made (its conversation did not move).
async function hostHome(host) {
  if (!remoteHome.has(host)) {
    const r = await ssh(host, "echo $HOME"), home = r.out.trim().split("\n").pop().trim(); // (the last line: startup files can print first)
    if (r.code === 0 && home.startsWith("/")) remoteHome.set(host, home);
  }
  return remoteHome.get(host) || "";
}
ipcMain.handle("shelf-dir-copy", async (e, from, cwd, to, undo) => {
  const p = panelOf(e);
  from = from || ""; to = to || "";
  const m = /\/\.cache\/shelf\/(bots|chats)\/([^/]+)$/.exec(cwd || "");
  if (!m || !(BOT_DIR_RE.test(cwd) || CHAT_DIR_RE.test(cwd))) return { error: "Not a bot's or a chat's folder." };
  const home = to ? await hostHome(to) : HOME;
  if (!home) return { error: `${to} does not answer.` };
  const parent = `${home}/.cache/shelf/${m[1]}`, dest = `${parent}/${m[2]}`;
  const sh = (host, cmd) => host ? ssh(host, cmd) : new Promise((resolve) => execFile("/bin/bash", ["-c", cmd], { env: cleanEnv(), maxBuffer: 1 << 20 },
    (err, out, errOut) => resolve({ code: err ? 1 : 0, out: out || "", err: errOut || (err ? err.message : "") })));
  if (undo) { if (BOT_DIR_RE.test(dest) || CHAT_DIR_RE.test(dest)) await sh(to, `rm -rf ${shq(dest)}`); return { ok: true }; }
  const srcCfg = from ? hostConfig(p, from) : localConfig(p), dstCfg = to ? hostConfig(p, to) : localConfig(p);
  if (!srcCfg || !dstCfg) return { error: "This workspace has no sessions on this Mac (see Settings)." };
  const cfg = (host, c) => (host ? remoteDir(c) : shq(c));
  const srcProj = `${cfg(from, srcCfg)}/projects/${shq(projectDirName(cwd))}`, dstProj = `${cfg(to, dstCfg)}/projects/${shq(projectDirName(dest))}`;
  const check = await sh(to, `if [ -e ${shq(dest)} ]; then echo SHELF-THERE; fi; mkdir -p ${shq(parent)} ${dstProj}`);
  if (check.code !== 0) return { error: (check.err || `Could not reach ${to || "this Mac"}.`).trim().split("\n").pop() };
  const there = check.out.includes("SHELF-THERE");
  if (there && m[1] === "bots") return { error: `A bot's folder named ${m[2]} is already on ${to || "this Mac"}.` };
  // tar from one side, through this Mac, into the other (this Mac's own tar: no macOS metadata, see TAR).
  const side = (host, cmd) => (host ? `${sshCmd(host)} ${shq(REMOTE_PATH + cmd)}` : `/bin/bash -c ${shq(cmd)}`);
  const tar = (host) => (host ? "tar" : TAR);
  let r = await pipeline(`${side(from, `${tar(from)} -czf - -C ${shq(path.posix.dirname(cwd))} ${shq(m[2])}`)} | ${side(to, `${tar(to)} -xzf - -C ${shq(parent)}`)}`);
  if (r.error) { if (!there) await sh(to, `rm -rf ${shq(dest)}`); return r; }
  const mem = await sh(from, `test -d ${srcProj}/memory && echo SHELF-MEM`);
  if (mem.out.includes("SHELF-MEM")) {
    r = await pipeline(`${side(from, `${tar(from)} -czf - -C ${srcProj} memory`)} | ${side(to, `${tar(to)} -xzf - -C ${dstProj}`)}`);
    if (r.error) { if (!there) await sh(to, `rm -rf ${shq(dest)}`); return r; }
  }
  return { dir: dest, made: !there };
});

// Copy a session from this Mac to a host, into the project folder for remoteCwd, so
// `claude --resume <id>` there continues it. The Mac copy is not changed.
ipcMain.handle("copy-to-host", async (e, id, host, remoteCwd) => {
  const p = panelOf(e);
  remoteCwd = remoteCwd.replace(/\/+$/, "") || "/"; // "/a/b/" and "/a/b" are the same folder
  // Claude finds the session by the full folder path, so a relative one would put it in the wrong place.
  if (!remoteCwd.startsWith("/")) return { error: `Use the full path of the folder, for example ${remoteHome.get(host) || "/home/me"}/project.` };
  const files = localSessionFiles(id, localConfig(p));
  if (!files) return { error: "The session file was not found on this Mac." };
  // A folder under the host's configuration folder, relative to the home folder there (as scp takes it).
  const cfg = hostConfig(p, host);
  const dir = `${cfg.startsWith("~/") ? cfg.slice(2) : cfg}/projects/${projectDirName(remoteCwd)}`;
  const newId = crypto.randomUUID(); // (see reId)
  const check = await ssh(host, `test -d ${shq(remoteCwd)} || echo NOFOLDER; mkdir -p ${shq(dir)} ~/.cache/shelf`);
  if (check.code !== 0) return { error: (check.err || "Could not reach the host.").trim().split("\n").pop() };
  if (check.out.includes("NOFOLDER")) return { error: `${remoteCwd} does not exist on ${host}.` };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shelf-move-"));
  try {
    for (const f of files) fs.cpSync(f, path.join(tmp, path.basename(f)), { recursive: true });
    let r = await reId(tmp, id, newId);
    if (r.error) return r;
    r = await tarUp(tmp, files.map((f) => path.basename(f).replace(id, newId)), host, dir);
    if (r.error) return r;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // Listed on the host even if it was not started with the `claude` command (see remote_list.py).
  await ssh(host, `printf '%s\\t%s\\n' ${shq(newId)} ${shq(remoteCwd)} >> ~/.cache/shelf/moved.txt`);
  return { ok: true, id: newId };
});

// Copy a session from a host to this Mac, into the project folder for localCwd, with a new ID (see reId). The host
// copy is not changed.
ipcMain.handle("copy-from-host", async (e, host, id, localCwd) => {
  const p = panelOf(e);
  if (!localConfig(p)) return { error: "This workspace has no sessions on this Mac (see Settings)." };
  const found = await ssh(host, `ls -td ${remoteDir(hostConfig(p, host))}/projects/*/${shq(id)}.jsonl 2>/dev/null | head -1`); // newest copy
  const remoteFile = found.out.trim().split("\n").pop().trim(); // (the last line: startup files can print first)
  if (!remoteFile) return { error: (found.err || "The session file was not found on the host.").trim() };
  const dir = path.join(localConfig(p), "projects", projectDirName(localCwd));
  fs.mkdirSync(dir, { recursive: true });
  const extra = remoteFile.replace(/\.jsonl$/, "");
  const hasExtra = (await ssh(host, `test -d ${shq(extra)} && echo yes`)).out.includes("yes");
  const names = [remoteFile, ...(hasExtra ? [extra] : [])].map((f) => path.posix.basename(f));
  const newId = crypto.randomUUID();
  // By way of a temporary folder, so a failed copy leaves nothing half-written in Claude's folder.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shelf-move-"));
  try {
    let r = await tarDown(host, path.posix.dirname(remoteFile), names, tmp);
    if (r.error) return r;
    r = await reId(tmp, id, newId);
    if (r.error) return r;
    for (const n of names.map((x) => x.replace(id, newId))) fs.cpSync(path.join(tmp, n), path.join(dir, n), { recursive: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  state.movedHere[newId] = localCwd;
  saveState();
  return { ok: true, id: newId };
});

// Copy a session from one host to another, into the project folder for remoteCwd there, by way of a temporary
// folder on this Mac. The first host's copy is not changed; neither is any copy on this Mac.
ipcMain.handle("copy-host-to-host", async (e, from, id, host, remoteCwd) => {
  const p = panelOf(e);
  remoteCwd = remoteCwd.replace(/\/+$/, "") || "/";
  if (!remoteCwd.startsWith("/")) return { error: `Use the full path of the folder, for example ${remoteHome.get(host) || "/home/me"}/project.` };
  const found = await ssh(from, `ls -td ${remoteDir(hostConfig(p, from))}/projects/*/${shq(id)}.jsonl 2>/dev/null | head -1`);
  const remoteFile = found.out.trim().split("\n").pop().trim(); // (the last line: startup files can print first)
  if (!remoteFile) return { error: (found.err || `The session file was not found on ${from}.`).trim() };
  const extra = remoteFile.replace(/\.jsonl$/, "");
  const hasExtra = (await ssh(from, `test -d ${shq(extra)} && echo yes`)).out.includes("yes");
  const cfg = hostConfig(p, host);
  const dir = `${cfg.startsWith("~/") ? cfg.slice(2) : cfg}/projects/${projectDirName(remoteCwd)}`;
  const check = await ssh(host, `test -d ${shq(remoteCwd)} || echo NOFOLDER; mkdir -p ${shq(dir)} ~/.cache/shelf`);
  if (check.code !== 0) return { error: (check.err || `Could not reach ${host}.`).trim().split("\n").pop() };
  if (check.out.includes("NOFOLDER")) return { error: `${remoteCwd} does not exist on ${host}.` };
  const names = [remoteFile, ...(hasExtra ? [extra] : [])].map((f) => path.posix.basename(f));
  const newId = crypto.randomUUID(); // (see reId)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shelf-move-"));
  try {
    let r = await tarDown(from, path.posix.dirname(remoteFile), names, tmp);
    if (r.error) return r;
    r = await reId(tmp, id, newId);
    if (r.error) return r;
    r = await tarUp(tmp, names.map((x) => x.replace(id, newId)), host, dir);
    if (r.error) return r;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  await ssh(host, `printf '%s\\t%s\\n' ${shq(newId)} ${shq(remoteCwd)} >> ~/.cache/shelf/moved.txt`);
  return { ok: true, id: newId };
});

// An image pasted into the new-session box, saved to a private file so the prompt can name its path.
// Pasted images go after 30 days (checked at each start).
const PASTED_DAYS = 30;
app.whenReady().then(() => setTimeout(() => {
  const dir = path.join(app.getPath("userData"), "pasted"), old = Date.now() - PASTED_DAYS * 86400000;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    try { const f = path.join(dir, n); if (fs.statSync(f).mtimeMs < old) fs.rmSync(f, { recursive: true, force: true }); } catch {}
  }
}, 30000));
ipcMain.handle("save-pasted-image", (_e, bytes, type) => savePasted(bytes, type));
// An image pasted into a session (or sent from the phone page), saved where Claude can read it: { path } or { error }.
function savePasted(bytes, type) {
  const ext = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[type] || "png";
  const dir = path.join(app.getPath("userData"), "pasted");
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = path.join(dir, `pasted-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(2).toString("hex")}.${ext}`);
    fs.writeFileSync(f, Buffer.from(bytes), { mode: 0o600 });
    return { path: f };
  } catch (err) {
    return { error: err.message };
  }
}

// Copy a dropped file to the host, so Claude there can read it. Resolves the remote path.
ipcMain.handle("remote-upload", (_e, host, local) => remoteUpload(host, local));
async function remoteUpload(host, local) {
  if (!remoteHome.has(host)) {
    const r = await ssh(host, "echo $HOME"), home = r.out.trim().split("\n").pop().trim(); // (the last line: startup files can print first)
    if (r.code === 0 && home.startsWith("/")) remoteHome.set(host, home);
  }
  const home = remoteHome.get(host);
  if (!home) return { error: "The host does not answer." };
  const name = `${Date.now()}-${path.basename(local).replace(/[^\w.-]/g, "_")}`;
  const dir = `${home}/.cache/shelf/uploads`;
  await ssh(host, `mkdir -p ${shq(dir)}`);
  return new Promise((resolve) => {
    execFile(SCP, [...SSH_OPTS, "-o", "BatchMode=yes", "-q", "-r", local, `${host}:${dir}/${name}`] /* -r: a dropped folder too */, { env: cleanEnv() },
      (err, _out, errOut) => resolve(err ? { error: (errOut || err.message).trim() } : { path: `${dir}/${name}` }));
  });
}

// ---------- keep alive on this Mac (tmux) ----------

// A Mac session with keep alive on runs in Shelf's own tmux server (`tmux -L shelf`), so it keeps
// running when Shelf quits; opening it again attaches. tmux is found in the usual install places,
// because an app started from Finder has a minimal PATH.
const LOCAL_TMUX = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"].find((p) => fs.existsSync(p)) || null;
const LOCAL_TMUX_CONF = path.join(app.getPath("userData"), "tmux.conf");
// The mouse is set for each session (tmuxMouse): with Claude's fullscreen rendering, tmux passes it to Claude
// (its wheel scrolling and selection); without it, the mouse stays with the terminal, so the wheel scrolls the
// terminal's history (with tmux's mouse on, the wheel would open tmux's copy mode instead).
const writeLocalTmuxConf = () => fs.writeFileSync(LOCAL_TMUX_CONF, [
  "set -g status off", "set -g mouse off", "set -g history-limit 50000",
  "set -g set-clipboard on", "set -ga terminal-overrides ',xterm*:Ms=\\E]52;%p1%s;%p2%s\\007'", // see TMUX_CONF
  "set -ga terminal-overrides ',xterm*:smcup@:rmcup@:E3@'",
  "set -g default-terminal screen-256color", "set -ga terminal-overrides ',xterm-256color:Tc'",
  "set -g set-titles on", 'set -g set-titles-string "#T"', "set -sg escape-time 0", "setw -g aggressive-resize on",
  // Pass focus in and out on to Claude, which asks for it in its fullscreen rendering (it shows a notice without).
  "set -g focus-events on",
  // With the mouse on, the wheel or a drag over a program that does not take the mouse (Claude while it starts)
  // opens tmux's copy mode, which then covers Claude's screen ("[0/0]" at the top right). Only pass them on.
  `bind -n WheelUpPane if -F "#{||:#{alternate_on},#{mouse_any_flag}}" "send-keys -M"`,
  "unbind -n MouseDrag1Pane",
  // The space a smaller client leaves (a phone page's: tmux has one size at a time): blank, not dots (tmux 3.3+).
  `if -F "#{>=:#{version},3.3}" "setw -g fill-character ' '"`,
].join("\n") + "\n");
writeLocalTmuxConf();

// Sessions in Shelf's tmux server here: kept ("shelf-<id>"), or with temp, the temporary ones ("shelfx-<id>").
// strict: null when tmux did not answer clearly (slow, or another error), [] only when it runs no server.
// Sessions in Shelf's tmux here that a terminal shows now: open in a Shelf (this one, or another Mac's through this
// one as a host). Another Shelf's Cockpit does not ask them (see ckOpenAnywhere in renderer.js).
// Shelf's tmux sessions here, in one call: { kept, temp, attached } (ids), and panes (its process -> id) for
// markCleared. For the live poll, which needs all of them every 2 s (one tmux call, not four).
function localTmuxNow() {
  const out = { kept: [], temp: [], attached: new Set(), shown: new Set(), panes: new Map() };
  if (!LOCAL_TMUX) return out;
  let text = "";
  try {
    text = execFileSync(LOCAL_TMUX, ["-L", "shelf", "list-panes", "-a", "-F", "#{session_name} #{session_attached} #{pane_pid} #{@shelf_shown}"], { timeout: 1500, stdio: ["ignore", "pipe", "pipe"] }).toString();
  } catch { return out; } // no tmux server running
  const kept = new Set(), temp = new Set(), now = Date.now() / 1000;
  for (const l of text.split("\n")) {
    const m = /^(shelfx?)-(\S+) (\d+) (\d+) ?(\d*)/.exec(l);
    if (!m) continue;
    (m[1] === "shelf" ? kept : temp).add(m[2]);
    if (m[3] !== "0") out.attached.add(m[2]);
    if (m[5] && now - Number(m[5]) < SHOWN_FOR) out.shown.add(m[2]); // on a screen of some Shelf (see markShown)
    out.panes.set(m[4], m[2]);
  }
  out.kept = [...kept]; out.temp = [...temp];
  return out;
}
function localAttached() {
  if (!LOCAL_TMUX) return new Set();
  try {
    return new Set(execFileSync(LOCAL_TMUX, ["-L", "shelf", "list-sessions", "-F", "#{session_name} #{session_attached}"], { timeout: 1500, stdio: ["ignore", "pipe", "pipe"] })
      .toString().split("\n").filter((l) => /^shelfx?-\S+ [1-9]/.test(l)).map((l) => l.split(" ")[0].replace(/^shelfx?-/, "")));
  } catch {
    return new Set();
  }
}
function localKept(temp = false, strict = false) {
  if (!LOCAL_TMUX) return [];
  const prefix = temp ? "shelfx-" : "shelf-";
  try {
    return execFileSync(LOCAL_TMUX, ["-L", "shelf", "list-sessions", "-F", "#{session_name}"], { timeout: strict ? 5000 : 1500, stdio: ["ignore", "pipe", "pipe"] })
      .toString().split("\n").filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length));
  } catch (e) {
    if (!strict) return []; // no tmux server running
    return /no server running|error connecting|No such file/i.test(String(e.stderr || "")) ? [] : null;
  }
}

// Older versions dropped the Mac keep-alive settings at each start; get them back once from the
// sessions that are still kept in tmux.
if (!state.keepAliveRestored) {
  for (const id of localKept()) state.keepAlive[id] = true;
  state.keepAliveRestored = true;
  saveState();
}

// Keep running is for a session that runs kept. One that ended another way (Claude exited, a restart, an older
// Shelf's Stop) kept the setting, and opening it again started it kept. At start, the setting goes for sessions
// that no longer run kept: here now, on a host at its first listing (see remoteList).
// Only when tmux answered clearly; never for a session whose Claude still runs here.
const keepAtStart = new Set(Object.keys(state.keepAlive));
if (LOCAL_TMUX) {
  const kept = localKept(false, true);
  const running = new Set();
  for (const c of new Set(state.panels.map(localConfig).filter(Boolean)))
    for (const n of readDir(path.join(c, "sessions"))) {
      try { const d = JSON.parse(fs.readFileSync(path.join(c, "sessions", n), "utf8")); process.kill(d.pid, 0); running.add(d.sessionId); } catch {}
    }
  if (kept) {
    for (const k of keepAtStart) if (!k.includes("::") && !kept.includes(k) && !running.has(k)) delete state.keepAlive[k];
    saveState();
  }
}
const keepChecked = new Set(); // hosts

ipcMain.handle("local-tmux", () => !!LOCAL_TMUX);
// Turn keep alive on or off for a session running in tmux here, without restarting Claude: rename its
// tmux session between "shelfx-<id>" (ends when Shelf detaches) and "shelf-<id>" (kept).
ipcMain.handle("local-keep-switch", (_e, id, on) => {
  if (!LOCAL_TMUX) return { error: "tmux is not installed." };
  const [from, to] = on ? ["shelfx-", "shelf-"] : ["shelf-", "shelfx-"];
  try {
    execFileSync(LOCAL_TMUX, ["-L", "shelf", "set-option", "-t", from + id, "destroy-unattached", on ? "off" : "on"], { timeout: 3000 });
    execFileSync(LOCAL_TMUX, ["-L", "shelf", "rename-session", "-t", from + id, to + id], { timeout: 3000 });
    return { ok: true };
  } catch (e) {
    return { error: String(e.message || e) };
  }
});
// The conversation as tmux has it, for Shelf to rebuild the terminal's history after a resize: tmux
// keeps one copy, wrapped for the new width; the terminal keeps the old lines at the old width too.
// First line: cursor column and row, the pane size, and whether it shows the separate screen; then the last
// 10000 lines with their colors. Not with the spaces at the line ends (-N): tmux keeps those at the width a
// line was written at, so after a narrowing they wrap into rows of blank lines.
const captureCmd = (T, sid) => `for n in shelf-${sid} shelfx-${sid}; do ${T} has-session -t $n 2>/dev/null || continue; ` +
  `${T} display-message -p -t $n '#{cursor_x} #{cursor_y} #{pane_height} #{pane_width} #{alternate_on}' && ${T} capture-pane -p -e -t $n -S -10000; break; done`;
ipcMain.handle("pane-capture", async (_e, key, host) => {
  const sid = host ? key.split("::")[1] : key;
  if (!isSessionId(sid || "")) return null;
  let out = "";
  if (host) {
    out = (await ssh(host, `sh -c ${shq(captureCmd('"$SHELF_TMUX" -L shelf', sid))}`)).out;
    const h = /^\d+ \d+ \d+ \d+ \d+$/m.exec(out); // (from its header line: startup files can print first)
    if (h) out = out.slice(h.index);
  }
  else if (LOCAL_TMUX) out = await new Promise((res) => execFile("/bin/sh", ["-c", captureCmd(`${shq(LOCAL_TMUX)} -L shelf`, sid)],
    { timeout: 5000, maxBuffer: 64 << 20 }, (_err, stdout) => res(stdout || "")));
  const nl = out.indexOf("\n");
  const head = out.slice(0, nl).trim().split(" ").map(Number);
  if (nl < 0 || head.length !== 5 || head.some(isNaN)) return null;
  const [x, y, rows, cols, alt] = head;
  if (alt === 1) return null; // fullscreen rendering: no history to rebuild, Claude redraws its screen itself
  return { x, y, rows, cols, text: out.slice(nl + 1).replace(/\n$/, "") };
});
// Claude's mode as its footer shows it in tmux ("manual", "accept edits", "plan", "auto"; "" with no footer, as
// while a question box shows), for the phone's chat (see mode in phoneConn): read from tmux itself, as the phone's
// own copy of the screen can be cut off or out of date when a window here shows the session too (tmux sizes it for
// the one that typed last).
async function paneMode(sid, host) {
  if (!isSessionId(sid || "")) return "";
  const cmd = (T) => `for n in shelf-${sid} shelfx-${sid}; do ${T} has-session -t $n 2>/dev/null || continue; ${T} capture-pane -p -t $n; break; done`;
  let out = "";
  if (host) out = (await ssh(host, `sh -c ${shq(cmd('"$SHELF_TMUX" -L shelf'))}`)).out || "";
  else if (LOCAL_TMUX) out = await new Promise((res) => execFile("/bin/sh", ["-c", cmd(`${shq(LOCAL_TMUX)} -L shelf`)], { timeout: 4000 }, (_e, o) => res(o || "")));
  const foot = out.split("\n").filter((l) => l.trim()).slice(-6);
  let mode = "";
  for (const l of foot) { const x = /(?:⏵⏵|⏸|⏵)\s*([^·(]+?)\s+on\b/.exec(l); if (x) mode = x[1].trim(); }
  if (mode) return mode.replace(/ mode$/, "").replace(/^accept edits?$/, "accept edits");
  return !foot.some((l) => /(^[\s│┃|]*|·\s*)[Ee]sc to cancel\b/.test(l)) && foot.some((l) => /(^\s*|·\s*)\? for shortcuts\b/.test(l) || /^\s*❯/.test(l)) ? "manual" : ""; // (an older Claude shows no mode for its default one)
}
const PANE_MODES = ["manual", "accept edits", "plan", "auto"];
// Type "/rename <name>" into a session that runs in Shelf's tmux but is not open in this window (kept here or on a
// host, or open in another Shelf): only when Claude's prompt there is free (empty but for its dim hint, no dialog).
// "busy": try again later. The renderer checks first that Claude runs there and is idle.
const PANE_SCREEN = (T, sid) => `for n in shelf-${sid} shelfx-${sid}; do ${T} has-session -t $n 2>/dev/null || continue; ` +
  `echo "@pane $n"; ${T} capture-pane -p -e -t $n; break; done`;
function promptFree(screen) {
  const lines = screen.split("\n");
  // A question of Claude's: its keys line is one of the last 4 lines with text (the conversation above can have the words).
  // And a box (/btw's, a panel's: "esc to close"): text typed into it Claude drops, and its Enter closes the box.
  if (lines.map((l) => l.replace(/\x1b\[[0-9;:]*m/g, "")).filter((l) => l.trim()).slice(-4).some((l) => /(^[\s│┃|]*|·\s*)[Ee]sc to (cancel|close)\b/.test(l))) return false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const plain = lines[i].replace(/\x1b\[[0-9;:]*m/g, "");
    if (!plain.trimStart().startsWith("❯")) continue;
    // The text after ❯ that is not dim (SGR 2 on; 0 or 22 off).
    let dim = false, after = false;
    for (const part of lines[i].split(/(\x1b\[[0-9;:]*m)/)) {
      const m = /^\x1b\[([0-9;:]*)m$/.exec(part);
      if (m) { for (const c of (m[1] || "0").split(/[;:]/)) { if (c === "2") dim = true; else if (c === "0" || c === "" || c === "22") dim = false; } continue; }
      let t = part;
      if (!after) { const k = t.indexOf("❯"); if (k < 0) continue; after = true; t = t.slice(k + 1); }
      if (!dim && t.trim()) return false;
    }
    return true;
  }
  return false;
}
// The text still typed on Claude's ❯ prompt line (sent with no effect), and no box open over it.
function promptHolds(screen, text) {
  const lines = screen.split("\n").map((l) => l.replace(/\x1b\[[0-9;:]*m/g, ""));
  if (lines.slice(-30).some((l) => /[Ee]sc to (close|cancel)/.test(l))) return false;
  const p = lines.findLast((l) => l.trimStart().startsWith("❯"));
  return !!p && p.replace(/\s+/g, " ").includes(text.replace(/\s+/g, " ").slice(0, 30));
}
ipcMain.handle("pane-rename", (_e, key, host, name) => paneType(key, host, "/rename " + String(name || "").replace(/\s+/g, " ").trim()));
// The same for any one line of text (the Cockpit's status question).
ipcMain.handle("pane-send", (_e, key, host, text) => paneType(key, host, String(text || "").replace(/\s+/g, " ").trim()));
async function paneType(key, host, name) {
  const sid = (host ? key.split("::")[1] : key) || "";
  if (!isSessionId(sid) || !name || name === "/rename") return "error";
  const run = (cmd) => host ? ssh(host, `sh -c ${shq(cmd)}`).then((r) => r.out)
    : new Promise((res) => execFile("/bin/sh", ["-c", cmd], { timeout: 5000 }, (_err, out) => res(out || "")));
  if (!host && !LOCAL_TMUX) return "error";
  const T = host ? '"$SHELF_TMUX" -L shelf' : `${shq(LOCAL_TMUX)} -L shelf`;
  const out = await run(PANE_SCREEN(T, sid));
  const m = /^@pane (\S+)\n/.exec(out);
  if (!m) return "error";
  if (!promptFree(out.slice(m[0].length))) return "busy";
  // Enter a moment after the text: right after it, Claude takes the text as pasted and the Enter as a new line in it.
  // If the text still sits on the ❯ prompt line itself after that, Enter again. Not when a box shows it (/btw's
  // "Esc to close"): that Enter would close the box while it answers.
  // In pieces of at most 500 characters, 0.3 s apart: more than about 1 KB at once, Claude loses its start (seen: of
  // 1,499 characters, the first 1,022 went).
  const c = Array.from(name), parts = [];
  for (let i = 0; i < c.length; i += 500) parts.push(`${T} send-keys -t ${m[1]} -l -- ${shq(c.slice(i, i + 500).join(""))}`);
  await run(`${parts.join(" && sleep 0.3 && ")} && sleep 0.6 && ${T} send-keys -t ${m[1]} Enter`);
  await new Promise((r) => setTimeout(r, 800));
  const after = await run(PANE_SCREEN(T, sid)), m2 = /^@pane (\S+)\n/.exec(after);
  if (m2 && promptHolds(after.slice(m2[0].length), name.slice(0, 40))) await run(`${T} send-keys -t ${m2[1]} Enter`);
  return "sent";
}
// The Cockpit: a session's screen in Shelf's tmux as plain text (it reads /btw's answer from it), and a key typed
// there (Escape: closes that answer's box).
ipcMain.handle("pane-text", (_e, key, host) => paneRun(key, host, (T, n) => `${T} capture-pane -p -t ${n}`));
ipcMain.handle("pane-key", (_e, key, host, k) => (/^[A-Za-z]+$/.test(k) ? paneRun(key, host, (T, n) => `${T} send-keys -t ${n} ${k}`) : ""));
async function paneRun(key, host, cmd) {
  const sid = (host ? key.split("::")[1] : key) || "";
  if (!isSessionId(sid) || (!host && !LOCAL_TMUX)) return "";
  const T = host ? '"$SHELF_TMUX" -L shelf' : `${shq(LOCAL_TMUX)} -L shelf`;
  const script = `for n in shelf-${sid} shelfx-${sid}; do ${T} has-session -t $n 2>/dev/null || continue; ${cmd(T, "$n")}; break; done`;
  return host ? (await ssh(host, `sh -c ${shq(script)}`)).out
    : new Promise((res) => execFile("/bin/sh", ["-c", script], { timeout: 5000 }, (_err, out) => res(out || "")));
}
// Search in the conversations (the sidebar's search, and the phone's): the IDs of the sessions on this Mac or a host
// whose session file has the text (any case), up to 300.
ipcMain.handle("search-content", (e, q, host) => { const p = panelOf(e); return p ? searchContent(p, q, host) : []; });
async function searchContent(p, q, host) {
  q = String(q || "");
  if (q.length < 3 || q.length > 200) return [];
  const ids = (out) => [...new Set(out.split("\n").map((f) => (f.match(/([0-9a-f-]{36})\.jsonl$/) || [])[1]).filter(Boolean))].slice(0, 300);
  if (host) return ids((await ssh(host, `grep -r -l -i -F --include='*.jsonl' -- ${shq(q)} ${remoteDir(hostConfig(p, host))}/projects 2>/dev/null | head -300`)).out);
  const config = localConfig(p);
  if (!config) return [];
  const projects = path.join(config, "projects");
  const files = readDir(projects).flatMap((d) => readDir(path.join(projects, d)).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(projects, d, f)));
  if (!files.length) return [];
  // Searched folder by folder: all paths on one command line can pass the system's limit (and then nothing is found).
  return new Promise((res) => execFile("grep", ["-r", "-l", "-i", "-F", "--include=*.jsonl", "--", q, projects], { timeout: 20000, maxBuffer: 8 << 20 }, (_err, out) => res(ids(out || ""))));
}
// Whether the Cockpit asks each one again when it finishes work (Settings > Sessions): on until turned off.
ipcMain.handle("cockpit-auto-get", () => state.cockpitAuto !== false);
ipcMain.handle("cockpit-auto-set", (_e, on) => {
  state.cockpitAuto = !!on;
  saveState();
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("cockpit-auto", state.cockpitAuto);
  return state.cockpitAuto;
});
// True when Claude in this session's tmux pane draws on the separate (alternate) screen, i.e. runs in its
// fullscreen rendering. Through tmux the terminal cannot tell, so ⌘F asks here which search to use.
// The mouse in tmux: on while Claude draws fullscreen (the wheel goes to Claude, which scrolls its own view), off
// otherwise (the wheel scrolls the terminal's history). Set to match Claude as it runs (see fsScrollbar).
ipcMain.handle("pane-mouse", async (_e, key, host, on) => {
  const sid = (host ? key.split("::")[1] : key) || "";
  if (!isSessionId(sid)) return;
  const v = on ? "on" : "off";
  if (host) return ssh(host, `for n in shelf-${sid} shelfx-${sid}; do tmux -L shelf set-option -t $n mouse ${v} 2>/dev/null; done; true`);
  if (!LOCAL_TMUX) return;
  for (const name of ["shelf-" + sid, "shelfx-" + sid]) {
    try { execFileSync(LOCAL_TMUX, ["-L", "shelf", "set-option", "-t", name, "mouse", v], { timeout: 1500, stdio: "ignore" }); } catch {}
  }
});
ipcMain.handle("pane-alternate", async (_e, key, host) => {
  const sid = host ? key.split("::")[1] : key;
  if (!isSessionId(sid || "")) return false;
  const args = (name) => ["-L", "shelf", "display-message", "-p", "-t", name, "#{alternate_on}"];
  if (host) {
    // A missing session gives empty output (and success), so take the first name that answers.
    const r = await ssh(host, `for n in shelf-${sid} shelfx-${sid}; do v=$(tmux -L shelf display-message -p -t $n '#{alternate_on}' 2>/dev/null); [ -n "$v" ] && { echo "$v"; break; }; done`);
    return r.out.trim().split("\n").pop().trim().startsWith("1"); // (the last line: startup files can print first)
  }
  if (!LOCAL_TMUX) return false;
  for (const name of ["shelf-" + sid, "shelfx-" + sid]) {
    try {
      const v = execFileSync(LOCAL_TMUX, args(name), { timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
      if (v) return v === "1"; // a missing session gives empty output, not an error
    } catch {}
  }
  return false;
});
ipcMain.handle("local-stop", (_e, id) => {
  if (LOCAL_TMUX) try { execFileSync(LOCAL_TMUX, ["-L", "shelf", "kill-session", "-t", "shelf-" + id], { timeout: 3000 }); } catch {}
});

// ---------- terminals ----------

const terms = new Map(); // key -> { proc, owner }: owner is the webContents of the window that shows it
// Windows: one or more per panel. webContents id -> { win, panel: panel id, n: its number among the panel's windows }.
const wins = new Map();
const panelOf = (e) => panelById(wins.get(e.sender.id)?.panel);
const windowOf = (wc) => wins.get(wc?.id)?.win;
// Menu actions go to the panel window in front, or with Settings in front, to the panel window used last.
let lastPanelWin = null;
const focusedWin = () => {
  const w = BrowserWindow.getFocusedWindow();
  if (w && wins.has(w.webContents.id)) return w;
  return lastPanelWin && !lastPanelWin.isDestroyed() ? lastPanelWin : [...wins.values()][0]?.win;
};
const sendFocused = (...a) => { const w = focusedWin(); if (w && !w.isDestroyed()) w.webContents.send(...a); };

// Variables a running Claude session sets for its children. If the app starts from inside a
// Claude session, passing them on makes the new session act as a child (no transcript saving).
const SESSION_VARS = ["CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_PATH"];

// Variables that tell Claude which terminal app it runs in. The app is often started from
// Terminal.app; passing them on makes Claude script Terminal.app (for example to read its bell
// setting before a notification), which launches Terminal.app when it is closed.
const TERMINAL_VARS = ["TERM_PROGRAM", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "__CFBundleIdentifier",
  "ITERM_SESSION_ID", "ITERM_PROFILE", "LC_TERMINAL", "LC_TERMINAL_VERSION", "KITTY_WINDOW_ID",
  "GHOSTTY_RESOURCES_DIR", "WEZTERM_PANE", "TERMINAL_EMULATOR", "VSCODE_INJECTION"];

function cleanEnv() {
  const env = { ...process.env, TERM: "xterm-256color" };
  for (const k of [...SESSION_VARS, ...TERMINAL_VARS]) delete env[k];
  // Kiro CLI's ~/.zshrc block replaces an interactive shell with its own one, which drops our
  // `claude` command; this variable tells it not to.
  env.PROCESS_LAUNCHED_BY_Q = "1";
  return env;
}

// shell = true: a plain login shell in the folder (the Terminal panel), on this Mac or on the host.
// Resolves { elsewhere: true } when another window runs the session already (the caller shows it there).
// tk: the terminal's key in terms, when it is not the session's (a phone page's own view of a session: see phoneConn).
// owner: a window's webContents, or the phone page's stand-in ({ id, panel, isDestroyed(), send() }).
const runningElsewhere = (key, owner) => (terms.has(key) && terms.get(key).ownerId !== owner.id ? { elsewhere: true } : undefined);
async function startTerm(owner, key, cwd, args, rows, cols, host, shell, tk = key) {
  if (terms.has(tk)) return runningElsewhere(tk, owner);
  const panel = panelById(owner.panel || wins.get(owner.id)?.panel);
  const config = host ? hostConfig(panel, host) : localConfig(panel) || expand(DEFAULT_CONFIG);
  // The first prompt, if any, waits in a private file (see claudeCmd).
  let file = null;
  const prompt = shell ? null : promptOf(args || []);
  if (prompt != null && host) {
    const sid = key.split("::")[1];
    const r = await ssh(host, `umask 077; mkdir -p ~/.cache/shelf/prompts && cat > ${promptFile("~/.cache/shelf/prompts", sid)}`, prompt);
    if (r.code === 0) file = promptFile('"$HOME"/.cache/shelf/prompts', sid);
  } else if (prompt != null) {
    const dir = path.join(app.getPath("userData"), "prompts");
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, key + ".txt"), prompt, { mode: 0o600 });
      file = shq(path.join(dir, key + ".txt"));
    } catch {}
  }
  // (Not started after all: its first prompt's file removed, not left on disk.)
  const dropPrompt = () => { if (!file) return; if (host) ssh(host, `rm -f ${file}`); else fs.unlink(path.join(app.getPath("userData"), "prompts", key + ".txt"), () => {}); };
  if (terms.has(tk)) return runningElsewhere(tk, owner); // (its file, the same path, is the running start's: kept)
  if (owner.isDestroyed()) return dropPrompt(); // closed meanwhile (the prompt file on a host): nobody would see this Claude, nor end it
  const ent = { key: tk, owner }; // the key changes when /clear moves the terminal to a new session (see session-cleared); the owner when another window takes it (see take-term)
  const send = (ch, ...a) => { if (!ent.owner.isDestroyed()) ent.owner.send(ch, ent.key, ...a); };
  // A missing folder is an error: starting elsewhere would make Claude look in the wrong project.
  if (shell && !host && !(cwd && fs.existsSync(cwd))) cwd = HOME; // a shell falls back to the home folder
  if (!host && !shell && CHAT_DIR_RE.test(cwd)) try { fs.mkdirSync(cwd, { recursive: true }); } catch {} // a chat's folder
  if (!host && !fs.existsSync(cwd)) {
    send("term-data", `\x1b[31m[Folder not found on this Mac: ${cwd}]\x1b[0m\r\n`);
    setTimeout(() => send("term-exit", 1), 0);
    return dropPrompt();
  }
  let cmd;
  const tm = shell && typeof shell === "object" && /^shelfterm-[\w-]{1,40}$/.test(shell.tmux || "") ? shq(shell.tmux) : "";
  if (tm) {
    // The phone's terminal: a shell of the panel's account (as below) in Shelf's tmux there, so it keeps running when
    // the phone goes away and opens again where it was (its history first, as a session's); `exit` ends it. Without
    // tmux on a host, a plain shell.
    const attach = (T) => `if ${T} has-session -t ${tm} 2>/dev/null; then ${T} set-option -t ${tm} mouse off >/dev/null 2>&1; ` +
      `${T} capture-pane -p -e -J -S -50000 -E -1 -t ${tm} 2>/dev/null; printf '\\033[0m'; exec ${T} attach -t ${tm}; fi; `;
    if (host) {
      const inner = `exec ${configEnv(config, host)}"$SHELL" -l`;
      cmd = [SSH, ...SSH_OPTS, "-t", host, REMOTE_PATH + `${cwd ? `cd ${remoteDir(cwd)} 2>/dev/null || cd` : "cd"}; export LANG=en_US.UTF-8 LC_CTYPE=en_US.UTF-8; ` +
        `${remoteTmuxConf()}; if [ -x "$SHELF_TMUX" ]; then ${attach(TMUX)}exec ${TMUX} new-session -s ${tm} ${shq(inner)} \\; set-option -t ${tm} mouse off; fi; ${inner}`];
    } else {
      const T = `${shq(LOCAL_TMUX)} -u -L shelf`, inner = `exec ${configEnv(config)}"\${SHELL:-/bin/zsh}" -il`;
      cmd = ["/bin/sh", "-c", `${attach(T)}exec ${T} -f ${shq(LOCAL_TMUX_CONF)} new-session -s ${tm} ${shq(inner)} \\; set-option -t ${tm} mouse off`];
    }
  } else if (shell) {
    // A shell of the panel's account: `claude` typed in it uses the panel's configuration folder too.
    cmd = host
      ? [SSH, ...SSH_OPTS, "-t", host, `${cwd ? `cd ${shq(cwd)} 2>/dev/null || cd` : "cd"}; export LANG=en_US.UTF-8 LC_CTYPE=en_US.UTF-8; ` +
        `exec ${configEnv(config, host)}"$SHELL" -l`]
      : ["/bin/sh", "-c", `exec ${configEnv(config)}"\${SHELL:-/bin/zsh}" -il`];
  } else if (host) {
    // `ssh -t` gives the remote tmux a terminal; the session ID is the part of the key after "::".
    cmd = [SSH, ...SSH_OPTS, "-t", host, remoteClaudeCmd(host, key.split("::")[1], cwd, args, file, config, claudeProg(panel, host))];
  } else {
    let shellCmd = claudeCmd(args, file, config, null, cwd, claudeProg(panel, null));
    if (LOCAL_TMUX) {
      // Every Mac session runs in tmux (scrolling and search then work the same in all of them). Attach to a
      // kept one ("shelf-<id>") if there is one; otherwise start a kept one with keep alive on, or else a
      // temporary one ("shelfx-<id>") that tmux ends when Shelf detaches, as a plain terminal would.
      const T = `${shq(LOCAL_TMUX)} -u -L shelf`, name = shq("shelf-" + key), temp = shq("shelfx-" + key);
      const rmf = file ? `rm -f ${file}; ` : ""; // (attached to one that runs already: its first prompt is not read)
      const run = `${shellCmd}; s=$?; [ $s -eq 0 ] || { printf '\\n[Claude stopped with exit code %s. Press Enter to close.]' $s; read _; }`;
      // On attach, print tmux's saved history first, so the new terminal can scroll back through it.
      // A kept session is always attached as kept, whatever the saved setting says: a lost setting must not end
      // it (made temporary, it would end when Shelf detaches). Its setting comes back (see liveSessions).
      const attachTo = name;
      // Mouse for a session that runs already: on if Claude in it uses its fullscreen rendering (its separate screen).
      const mouse = `${T} set-option -t ${attachTo} mouse $([ "$(${T} display-message -p -t ${attachTo} '#{alternate_on}')" = 1 ] && echo on || echo off); `;
      const newMouse = (n) => ` \\; set-option -t ${n} mouse ${state.fullscreenMode ? "on" : "off"}`;
      shellCmd = `if ${T} has-session -t ${name} 2>/dev/null; then ${T} source-file ${shq(LOCAL_TMUX_CONF)} 2>/dev/null; ${mouse}` +
        `${T} capture-pane -p -e -J -S -50000 -E -1 -t ${attachTo} 2>/dev/null; printf '\\033[0m'; ${rmf}exec ${T} attach -t ${attachTo}; fi; ` +
        // A temporary one that runs already (opened from another Mac's Shelf through this host): join it.
        `if ${T} has-session -t ${temp} 2>/dev/null; then ${rmf}exec ${T} attach -t ${temp}; fi; ` +
        (state.keepAlive[key] ? `exec ${T} -f ${shq(LOCAL_TMUX_CONF)} new-session -s ${name} ${shq(run)}${newMouse(name)}`
          : `exec ${T} -f ${shq(LOCAL_TMUX_CONF)} new-session -s ${temp} ${shq(run)} \\; set-option destroy-unattached on${newMouse(temp)}`);
    }
    // Run through an interactive login shell (reads ~/.zprofile and ~/.zshrc), so PATH matches a normal
    // terminal tab even when the app starts from Finder with a minimal PATH.
    cmd = [process.env.SHELL || "/bin/zsh", "-ilc", shellCmd];
  }
  const proc = spawn("python3", [HELPER, String(rows), String(cols), ...cmd], {
    cwd: host ? HOME : cwd,
    env: cleanEnv(),
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  terms.set(tk, { proc, owner, ownerId: owner.id, ent, cwd }); // (the id cannot be read once the window is gone)
  updateAwake();
  // A chunk can end in the middle of a multi-byte character; the decoder keeps the partial
  // bytes for the next chunk instead of turning them into "�" (which shifts the screen).
  const sender = () => {
    const dec = new StringDecoder("utf8");
    return (d) => {
      const text = dec.write(d);
      if (text) send("term-data", text);
    };
  };
  proc.stdout.on("data", sender());
  proc.stderr.on("data", sender());
  // Writes that race with the end of the process fail with EPIPE; without a handler that stops the app.
  proc.stdin.on("error", () => {});
  proc.stdio[3].on("error", () => {});
  proc.on("error", (e) => {
    if (terms.get(ent.key)?.proc !== proc) return;
    terms.delete(ent.key);
    updateAwake();
    send("term-data", `\x1b[31m[Could not start the terminal: ${e.message}]\x1b[0m\r\n`);
    send("term-exit", 1);
  });
  // Told after its last output is read. Not on "close": a program the session started may keep fd 3 open.
  const drained = Promise.all([proc.stdout, proc.stderr].map((st) => new Promise((r) => st.once("close", r))));
  proc.on("exit", (code) => {
    if (terms.get(ent.key)?.proc === proc) { terms.delete(ent.key); updateAwake(); }
    Promise.race([drained, new Promise((r) => setTimeout(r, 1000))]).then(() => {
      if (terms.has(ent.key)) return; // started again meanwhile: not this one's end
      send("term-exit", code);
    });
  });
}

// /clear in a session: Claude goes on in the same terminal with a new session. It replaces the old one: the tmux
// session, the terminal, the name and the settings move to the new one, and the old one is archived.
async function sessionCleared(oldKey, newKey, host, title) {
  const sid = (k) => (host ? k.split("::")[1] : k);
  const o = sid(oldKey), n = sid(newKey);
  if (!isSessionId(o) || !isSessionId(n) || oldKey === newKey) return false;
  if (host) await ssh(host, `for p in shelf shelfx; do ${TMUX} rename-session -t $p-${o} $p-${n} 2>/dev/null; done; true`);
  else if (LOCAL_TMUX) for (const p of ["shelf-", "shelfx-"]) {
    try { execFileSync(LOCAL_TMUX, ["-L", "shelf", "rename-session", "-t", p + o, p + n], { timeout: 1500, stdio: "ignore" }); } catch {}
  }
  const t = terms.get(oldKey);
  if (t && !terms.has(newKey)) { terms.delete(oldKey); t.ent.key = newKey; terms.set(newKey, t); }
  const name = state.names[oldKey] || title;
  if (name) state.names[newKey] = name;
  delete state.nameCustom[newKey]; // (taken at its first listing)
  for (const m of [state.keepAlive, state.keepAwake]) if (m[oldKey]) { m[newKey] = m[oldKey]; delete m[oldKey]; }
  state.pins = state.pins.map((x) => (x === oldKey ? newKey : x));
  if (!state.archived.includes(oldKey)) state.archived = [...state.archived, oldKey];
  state.archived = state.archived.filter((x) => x !== newKey); // (back to a session that was replaced before)
  saveState();
  updateAwake();
  // A phone showing it follows at once (a window here usually notices the /clear first and renames its tmux session,
  // after which the phone's own check finds nothing to follow: see chat in phoneConn).
  for (const c of phone.conns) {
    if (c.viewing !== oldKey || !c.rows?.has(oldKey)) continue;
    c.rows.set(newKey, { ...c.rows.get(oldKey), id: newKey }); c.rows.delete(oldKey);
    c.viewing = newKey; c.chatFile = null;
    try { c.ws.send(JSON.stringify({ t: "cleared", old: oldKey, id: newKey })); } catch {}
  }
  return true;
}
ipcMain.handle("session-cleared", (_e, oldKey, newKey, host, title) => sessionCleared(oldKey, newKey, host, title));
ipcMain.handle("list-sessions", (e) => listSessions(localConfig(panelOf(e))));
ipcMain.handle("get-roots", () => state.roots);
ipcMain.handle("whoami", () => os.userInfo().username);
ipcMain.handle("running", () => [...terms.keys()]);
ipcMain.handle("live", (e) => liveSessions(localConfig(panelOf(e))));
// Claude's durable scheduled jobs (CronCreate with durable: true): in <project>/.claude/scheduled_tasks.json, as
// { tasks: [{ id, cron, prompt, createdAt, recurring, createdBySessionId, createdByPid, createdInProject }] } (found in
// Claude Code 2.1.325; not documented). For the Cockpit, the folders of this Mac's sessions and the home folder.
const JOBS_FILE = (d) => path.join(d, ".claude", "scheduled_tasks.json");
ipcMain.handle("durable-jobs", (_e, folders) => {
  const out = [];
  for (const d of new Set([HOME, ...(Array.isArray(folders) ? folders : [])].filter((x) => typeof x === "string" && path.isAbsolute(x)))) {
    let tasks;
    try { tasks = JSON.parse(fs.readFileSync(JOBS_FILE(d), "utf8")).tasks; } catch { continue; }
    for (const t of Array.isArray(tasks) ? tasks : [])
      if (t && t.id && t.cron) out.push({ id: String(t.id), cron: String(t.cron), prompt: String(t.prompt || "").slice(0, 1000), recurring: !!t.recurring,
        createdAt: Number(t.createdAt) || 0, session: t.createdBySessionId || "", project: t.createdInProject || d, file: JOBS_FILE(d) });
  }
  return out;
});
// A durable job taken out of its file (the Cockpit: one whose session does not run). The rest of the file is kept as is.
const JOB_DELETE = `import json, os, sys
f, i = sys.argv[1], sys.argv[2]
d = json.load(open(f))
d["tasks"] = [t for t in d.get("tasks", []) if str(t.get("id")) != i]
tmp = f + ".shelf.tmp"
json.dump(d, open(tmp, "w"), indent=2)
os.replace(tmp, f)
print("ok")`;
ipcMain.handle("durable-job-delete", async (_e, host, file, id) => {
  if (typeof file !== "string" || !file.endsWith("/.claude/scheduled_tasks.json") || !/^[\w-]+$/.test(String(id))) return false;
  if (host) return /ok/.test((await ssh(host, `python3 - ${shq(file)} ${shq(String(id))}`, JOB_DELETE)).out);
  return new Promise((res) => { const p = execFile("python3", ["-", file, String(id)], { timeout: 10000 }, (err, out) => res(!err && /ok/.test(out))); p.stdin.end(JOB_DELETE); });
});

ipcMain.handle("term-start", (e, { key, cwd, args, rows, cols, host, shell }) => startTerm(e.sender, key, cwd, args, rows, cols, host, shell));
// Where each of this Mac's terminal tabs is (see renderer.js): the shell's folder, and the host when the program in
// front is ssh. The shell is the helper's child (pty_helper.py forks it); the program in front has "+" in its state.
const runOut = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 3000 }, (_e, out) => res(String(out || ""))));
ipcMain.handle("shell-where", async (_e, keys) => {
  const helpers = new Map();
  for (const k of keys || []) { const t = terms.get(k); if (t && /^shell:[^:]*:#/.test(k)) helpers.set(t.proc.pid, k); }
  if (!helpers.size) return {};
  const procs = (await runOut("ps", ["-axo", "pid=,ppid=,stat=,args="])).split("\n").map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/))
    .filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], front: m[3].includes("+"), args: m[4] }));
  const kids = new Map();
  for (const p of procs) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const shellOf = new Map(); // shell pid -> key
  const out = {};
  for (const [hp, k] of helpers) {
    const sh = (kids.get(hp) || [])[0];
    if (!sh) continue;
    shellOf.set(sh.pid, k);
    out[k] = { cwd: "", ssh: "" };
    // The programs started from the shell, at any depth: the one in front, if it is ssh.
    const todo = [...(kids.get(sh.pid) || [])];
    while (todo.length) {
      const p = todo.shift();
      todo.push(...(kids.get(p.pid) || []));
      const w = p.args.split(/\s+/);
      if (!p.front || path.basename(w[0]) !== "ssh") continue;
      // The destination: the first word that is not an option (or an option's value).
      for (let i = 1; i < w.length; i++) {
        if (/^-[BbcDEeFIiJLlmOoPpQRSWw]$/.test(w[i])) { i++; continue; }
        if (w[i].startsWith("-")) continue;
        out[k].ssh = w[i].replace(/^.*@/, "");
        break;
      }
      if (out[k].ssh) break;
    }
  }
  if (shellOf.size) {
    let pid = 0;
    for (const l of (await runOut("lsof", ["-a", "-d", "cwd", "-Fn", "-p", [...shellOf.keys()].join(",")])).split("\n")) {
      if (l[0] === "p") pid = +l.slice(1);
      else if (l[0] === "n" && shellOf.has(pid)) out[shellOf.get(pid)].cwd = l.slice(1);
    }
  }
  return out;
});
// A session runs in one window at a time (two would fight over its size). If another window shows it, bring
// that window forward and open the session there; true then.
ipcMain.handle("focus-owner", (e, key) => {
  const t = terms.get(key);
  if (!t || t.ownerId === e.sender.id || t.owner.isDestroyed()) return false;
  const w = windowOf(t.owner);
  if (!w) return false;
  w.show();
  w.focus();
  t.owner.send("open-session", key);
  return true;
});
// Where a window opens for a session let go at (x, y) on the screen: its top bar there, kept on that screen.
function popPlace(at, w, h) {
  const area = screen.getDisplayNearestPoint(at).workArea;
  return { x: Math.max(area.x, Math.min(at.x - 160, area.x + area.width - w)), y: Math.max(area.y, Math.min(at.y - 20, area.y + area.height - h)), width: w, height: h };
}
// While a session's title is dragged (key; null: the drag ended): outside Shelf's windows, an outline of the window
// it would open in, at that size and place (see pop-out). No page can draw outside its window, so it is a window of
// its own: see-through, not clickable, never focused. Over a Shelf window (a drop there moves it there): hidden.
const ghost = { win: null, timer: null, until: 0 };
function ghostHtml(name, w, h) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}
.w{position:absolute;inset:6px;border-radius:12px;border:2px solid rgba(255,255,255,.55);background:rgba(28,28,28,.45);box-sizing:border-box;font:13px -apple-system,sans-serif;color:#eee}
.t{height:44px;display:flex;align-items:center;gap:8px;padding:0 14px;border-bottom:1px solid rgba(255,255,255,.18)}
.d{width:12px;height:12px;border-radius:50%;opacity:.8}.n{margin-left:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.h{position:absolute;left:0;right:0;top:50%;text-align:center;color:rgba(255,255,255,.75);font-size:15px}</style>
<div class="w"><div class="t"><span class="d" style="background:#ff5f57"></span><span class="d" style="background:#febc2e"></span><span class="d" style="background:#28c840"></span><span class="n">${esc(name)}</span></div><div class="h">New window</div></div>`;
}
ipcMain.on("drag-session", (e, key, name) => {
  clearInterval(ghost.timer);
  ghost.timer = null;
  const from = wins.get(e.sender.id);
  if (typeof key !== "string" || !from) { ghost.win?.hide(); return; }
  const { width: w, height: h } = from.win.getBounds();
  if (!ghost.win || ghost.win.isDestroyed()) {
    ghost.win = new BrowserWindow({ frame: false, transparent: true, hasShadow: false, focusable: false, skipTaskbar: true, resizable: false,
      alwaysOnTop: true, show: false, webPreferences: { sandbox: true, javascript: false } });
    ghost.win.setIgnoreMouseEvents(true);
  }
  ghost.win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(ghostHtml(String(name || "Session").slice(0, 200), w, h)));
  ghost.until = Date.now() + 120000; // (a drag whose end was never told)
  ghost.timer = setInterval(() => {
    if (Date.now() > ghost.until || from.win.isDestroyed()) { clearInterval(ghost.timer); ghost.timer = null; ghost.win?.hide(); return; }
    const p = screen.getCursorScreenPoint();
    const over = [...wins.values()].some((x) => !x.win.isDestroyed() && x.win.isVisible() && !x.win.isMinimized() &&
      (({ x: bx, y: by, width, height }) => p.x >= bx && p.x < bx + width && p.y >= by && p.y < by + height)(x.win.getBounds()));
    if (over) { if (ghost.win.isVisible()) ghost.win.hide(); return; }
    ghost.win.setBounds(popPlace(p, w, h));
    if (!ghost.win.isVisible()) ghost.win.showInactive();
  }, 30);
});
// A session's title bar dragged out of its window and let go (x, y: on the screen): over another window of Shelf, the
// session moves there; elsewhere a new window of the same workspace opens there with it (see popOpen in renderer.js).
const popOpens = new Map(); // a new window's webContents id -> the session it opens once ready
ipcMain.handle("pop-out", (e, key, x, y) => {
  const from = wins.get(e.sender.id);
  if (!from || typeof key !== "string" || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const over = [...wins.values()].find((w) => w !== from && !w.win.isDestroyed() && w.win.isVisible() && !w.win.isMinimized() &&
    (({ x: bx, y: by, width, height }) => x >= bx && x < bx + width && y >= by && y < by + height)(w.win.getBounds()));
  if (over) { over.win.focus(); over.win.webContents.send("open-session", key); return; }
  // (Let go on another Shelf window that took it itself, as a drop: it has moved there by now; no new window.)
  setTimeout(() => {
    if (e.sender.isDestroyed() || terms.get(key)?.ownerId !== e.sender.id) return;
    const win = createWindow(from.panel, true, { x: Math.round(x), y: Math.round(y) });
    popOpens.set(win.webContents.id, key);
  }, 400);
});
ipcMain.handle("pop-open", (e) => { const k = popOpens.get(e.sender.id); popOpens.delete(e.sender.id); return k || null; });
// Opened in another window of this Mac: the session moves there, its Claude running on (the same connection). The
// window that had it lets it go (term-moved); this one draws its screen afresh (see startTerm in renderer.js).
ipcMain.handle("runs-here", (e, key) => { const t = terms.get(key); return !!t && t.ownerId !== e.sender.id && wins.has(t.ownerId); }); // (in another window of this Shelf)
ipcMain.handle("take-term", (e, key) => {
  const t = terms.get(key), old = t?.owner;
  if (!t || t.ownerId === e.sender.id || !wins.has(e.sender.id)) return false;
  if (old && !old.isDestroyed() && !wins.has(old.id)) return false; // (a phone page's: not taken from it)
  t.owner = t.ent.owner = e.sender;
  t.ownerId = e.sender.id;
  if (old && !old.isDestroyed()) old.send("term-moved", key);
  return true;
});
ipcMain.on("term-write", (_e, key, data) => terms.get(key)?.proc.stdin.write(data));
ipcMain.on("term-resize", (_e, key, rows, cols) => terms.get(key)?.proc.stdio[3].write(`${rows} ${cols}\n`));
ipcMain.handle("term-kill", (_e, key) => terms.get(key)?.proc.kill());

ipcMain.handle("new-id", () => crypto.randomUUID());

// ---------- agents ----------

// The agents a new session can start as (claude --agent): the account's (<config>/agents), the project's
// (.claude/agents in the folder and the folders above it), and those of enabled plugins (named plugin:agent).
// A project agent wins over the account's, which wins over a plugin's of the same name.
const AGENTS_LIST = `
import glob, json, os, re, sys
cfg, folder = os.path.expanduser(sys.argv[1]), os.path.expanduser(sys.argv[2])
home = os.path.expanduser("~")
def front(p):
    try:
        with open(p, encoding="utf-8", errors="replace") as f:
            t = f.read(8192)
    except OSError:
        return {}
    m = re.match(r"---\\s*\\n(.*?)\\n---", t, re.S)
    out = {}
    for line in (m.group(1).splitlines() if m else []):
        k = re.match(r"(name|description):\\s*(.*)", line)
        if k:
            out[k.group(1)] = k.group(2).strip().strip("\\"'")
    return out
def scan(d, src, prefix=""):
    found = []
    for p in sorted(glob.glob(os.path.join(d, "**", "*.md"), recursive=True)):
        fm = front(p)
        name = fm.get("name") or os.path.splitext(os.path.basename(p))[0]
        found.append({"name": prefix + name, "desc": fm.get("description", "")[:300], "src": src})
    return found
def load(p):
    try:
        with open(p) as f:
            return json.load(f)
    except Exception:
        return {}
dirs, d = [], folder
while d and d != home and d != os.path.dirname(d):
    dirs.append(d)
    d = os.path.dirname(d)
enabled = {}
for s in [os.path.join(cfg, "settings.json")] + [os.path.join(x, ".claude", n) for x in reversed(dirs) for n in ("settings.json", "settings.local.json")]:
    v = load(s).get("enabledPlugins")
    if isinstance(v, dict):
        enabled.update(v)
plugins = []
inst = load(os.path.join(cfg, "plugins", "installed_plugins.json")).get("plugins", {})
for key, entries in (inst.items() if isinstance(inst, dict) else []):
    if not enabled.get(key):
        continue
    for e in (entries if isinstance(entries, list) else [entries]):
        path = isinstance(e, dict) and e.get("installPath")
        if not path or not os.path.isdir(path):
            continue
        man = load(os.path.join(path, ".claude-plugin", "plugin.json"))
        pname = man.get("name") or key.split("@")[0]
        extra = man.get("agents") or []
        extra = [extra] if isinstance(extra, str) else extra
        for a in ["agents"] + [x for x in extra if isinstance(x, str)]:
            a = os.path.normpath(os.path.join(path, a))
            plugins += scan(a, pname, pname + ":") if os.path.isdir(a) else ([{"name": pname + ":" + (front(a).get("name") or os.path.splitext(os.path.basename(a))[0]), "desc": front(a).get("description", "")[:300], "src": pname}] if a.endswith(".md") and os.path.isfile(a) else [])
        break
user = scan(os.path.join(cfg, "agents"), "user")
proj = [a for x in dirs for a in scan(os.path.join(x, ".claude", "agents"), "project")]
seen, out = set(), []
for a in proj + user + plugins:
    if a["name"] not in seen:
        seen.add(a["name"])
        out.append(a)
print(json.dumps(out))
`;
async function listAgents(host, config, folder) {
  try {
    const out = host ? (await ssh(host, `python3 - ${remoteDir(config)} ${shq(folder)}`, AGENTS_LIST)).out
      : execFileSync("python3", ["-", config, folder], { input: AGENTS_LIST, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], timeout: 15000 });
    const list = JSON.parse(out.trim().split("\n").pop() || "[]");
    return Array.isArray(list) ? list.filter((a) => a && typeof a.name === "string" && /^[\w.:@-]+$/.test(a.name)) : [];
  } catch { return []; }
}
ipcMain.handle("agents-list", async (e, host, folder) => {
  const panel = panelOf(e);
  const config = host ? hostConfig(panel, host) : localConfig(panel);
  if (!config || typeof folder !== "string" || !folder) return [];
  return listAgents(host || "", config, folder);
});

ipcMain.handle("pick-folder", async (e, start, hidden) => {
  const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
    properties: ["openDirectory", "createDirectory", ...(hidden ? ["showHiddenFiles"] : [])],
    defaultPath: expand(start || state.roots[0] || "~"),
  });
  return r.canceled ? null : r.filePaths[0];
});

// Keep Mac Awake: while a session marked so runs in Shelf, the Mac does not sleep, also with the lid closed
// (pmset disablesleep). Changing that needs root: a sudoers rule, added once with the admin password, allows
// exactly these two commands. Shelf turns sleep back on when no marked session runs and when it quits.
// (Per user: another user's rule does not let this one run pmset. The first user's is the old name.)
const PMSET_RULE = "/etc/sudoers.d/shelf-pmset" + (() => { const u = os.userInfo().username.replace(/[^A-Za-z0-9_-]/g, ""); return u ? "-" + u : ""; })();
const pmsetAllowed = () => new Promise((done) => execFile("/usr/bin/sudo", ["-n", "-l", "/usr/bin/pmset", "-a", "disablesleep", "1"], (err) => done(!err)));
const pmsetArgs = (on) => ["-n", "/usr/bin/pmset", "-a", "disablesleep", on ? "1" : "0"];
let awakeOn = false;
function updateAwake() {
  const want = [...terms.keys()].some((k) => state.keepAwake[k]);
  if (want === awakeOn) return;
  awakeOn = want;
  execFile("/usr/bin/sudo", pmsetArgs(want), (err) => {
    if (err) { if (awakeOn === want) awakeOn = !want; return; }
    if (!!state.awakeSet !== want) { state.awakeSet = want; saveState(); } // set by Shelf: undo it after a crash
  });
}
function addPmsetRule() {
  const user = os.userInfo().username;
  const rule = `${user} ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1\n`;
  const tmp = path.join(os.tmpdir(), `shelf-pmset.${process.pid}`);
  fs.writeFileSync(tmp, rule);
  const sh = `/usr/sbin/visudo -cf ${shq(tmp)} && /usr/bin/install -m 0440 -o root -g wheel ${shq(tmp)} ${PMSET_RULE}`;
  const as = `do shell script ${JSON.stringify(sh)} with administrator privileges with prompt ${JSON.stringify("Shelf wants to keep your Mac awake while marked sessions run, also with the lid closed.")}`;
  return new Promise((done) => execFile("/usr/bin/osascript", ["-e", as], (err) => { fs.rmSync(tmp, { force: true }); done(!err); }));
}
ipcMain.handle("toggle-awake", async (_e, id) => {
  if (state.keepAwake[id]) delete state.keepAwake[id];
  else {
    if (!(await pmsetAllowed()) && !(await addPmsetRule())) return false;
    state.keepAwake[id] = true;
  }
  saveState();
  updateAwake();
  return true;
});

// Pinned reordered by dragging (renderer.js): the shown pins in their new order; other pins stay before them.
// Folder groups in the sidebar: whether they start collapsed, the ones opened or collapsed by hand
// ("<host>::<folder>" -> open), hidden ones, and their order: by most recent use, or manual (dragged in the sidebar;
// order: the folders placed, first to last). Set in the sidebar and in Settings; every window follows.
const folderView = () => {
  const v = state.folderView || {};
  return { collapsed: !!v.collapsed, open: v.open && typeof v.open === "object" ? v.open : {}, hidden: Array.isArray(v.hidden) ? v.hidden : [],
    sort: v.sort === "manual" ? "manual" : "recent", order: Array.isArray(v.order) ? v.order : [] };
};
ipcMain.handle("folder-view-get", () => folderView());
ipcMain.handle("folder-view-set", (_e, v) => {
  const open = {};
  for (const [k, on] of Object.entries((v && v.open) || {})) if (typeof k === "string") open[k] = !!on;
  state.folderView = { collapsed: !!(v && v.collapsed), open, hidden: ((v && v.hidden) || []).filter((k) => typeof k === "string"),
    sort: v && v.sort === "manual" ? "manual" : "recent", order: [...new Set(((v && v.order) || []).filter((k) => typeof k === "string"))].slice(0, 2000) };
  saveState();
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("folder-view", folderView());
  return folderView();
});
// Bots: a Claude with a name and a folder of its own (under ~/.cache/shelf/bots, named after the bot; older bots by
// their first session's ID; a rename keeps the folder, as Claude files its conversations and memory by path), so
// a memory of its own (Claude keeps memory per folder). Its agent, model and mode go in the folder's settings, so
// each start there (resume, after /clear) is the same bot. Deleting it removes the folder and its memory (see
// delete-session). Your own setup (CLAUDE.md, plugins, MCP) loads as in any session.
const BOT_DIR_RE = /\/\.cache\/shelf\/bots\/[a-z0-9][a-z0-9-]{0,59}$/;
const BOT_SETTING_RE = /^[\w.:@-]{1,200}$/;
const BOT_FILES = `
import json, os, sys
d = os.path.expanduser("~/.cache/shelf/bots/" + sys.argv[1])
data = json.load(sys.stdin)
os.makedirs(os.path.dirname(d), exist_ok=True)
try:
    os.mkdir(d)
except FileExistsError:
    print("SHELFB-TAKEN")
    sys.exit(0)
os.makedirs(os.path.join(d, ".claude"), exist_ok=True)
open(os.path.join(d, ".claude", "settings.json"), "w").write(data["settings"])
if not os.path.exists(os.path.join(d, "CLAUDE.md")):
    open(os.path.join(d, "CLAUDE.md"), "w").write(data["md"])
print("SHELFB " + d)
`;
ipcMain.handle("bot-create", (_e, host, sid, opts) => botCreate(host, sid, opts));
async function botCreate(host, sid, opts = {}) {
  if (!isSessionId(sid)) return { error: "Bad ID." };
  const settings = {};
  if (BOT_SETTING_RE.test(opts.agent || "")) settings.agent = opts.agent;
  if (BOT_SETTING_RE.test(opts.model || "")) settings.model = opts.model;
  if (BOT_SETTING_RE.test(opts.mode || "")) settings.permissions = { defaultMode: opts.mode };
  const json = JSON.stringify(settings, null, 2) + "\n";
  // Its CLAUDE.md, loaded as its project instructions (never written over): its name, then every section of Edit
  // instructions (the renderer's BOT_SECTIONS, so the names match), empty but for its job, for the bot to fill in.
  const name = String(opts.name || "").trim().slice(0, 200), job = String(opts.job || "").trim().slice(0, 20000);
  // Its folder: the name in letters, digits and dashes ("Build Watcher": build-watcher). Never one that is there already.
  const slug = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "").slice(0, 60).replace(/-+$/, "");
  if (!slug) return { error: "Use letters or digits in the name." };
  const taken = { taken: true, error: `A bot's folder named ${slug} is already there.` };
  const sections = Array.isArray(opts.sections) && opts.sections.every((n) => /^[\w ,.-]{1,40}$/.test(n)) ? opts.sections : ["Job"];
  const md = `# ${name || "Bot"}\n` + sections.map((n) =>
    `\n## ${n}\n` + (n === "Job" && job ? job + "\n" : n === "Limits" ? "### Never\n### Ask first\n" : "")).join("");
  if (!host) {
    const dir = path.join(HOME, ".cache", "shelf", "bots", slug);
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      try { fs.mkdirSync(dir); } catch (err) { if (err.code === "EEXIST") return taken; throw err; }
      fs.mkdirSync(path.join(dir, ".claude"));
      fs.writeFileSync(path.join(dir, ".claude", "settings.json"), json);
      try { fs.writeFileSync(path.join(dir, "CLAUDE.md"), md, { flag: "wx" }); } catch (err) { if (err.code !== "EEXIST") throw err; }
    } catch (err) { return { error: err.message }; }
    return { dir };
  }
  // Both files through ssh's input (a job can be long, and never goes on a command line).
  const r = await ssh(host, `python3 -c ${shq(BOT_FILES)} ${slug}`, JSON.stringify({ settings: json, md }));
  if (/SHELFB-TAKEN/.test(r.out)) return taken;
  const m = /SHELFB (\S.*)/.exec(r.out);
  return m ? { dir: m[1].trim() } : { error: (r.err || r.out).trim().split("\n").pop() || "The host did not answer." };
}

// A bot's CLAUDE.md, to read and edit in Shelf (Edit instructions), here or on a host. Missing: "".
ipcMain.handle("bot-md-get", async (_e, host, cwd) => {
  if (!BOT_DIR_RE.test(cwd || "")) return { error: "Not a bot's folder." };
  const file = path.join(cwd, "CLAUDE.md");
  if (!host) { try { return { text: fs.readFileSync(file, "utf8") }; } catch (err) { return err.code === "ENOENT" ? { text: "" } : { error: err.message }; } }
  const r = await ssh(host, `f=${shq(file)}; if [ -f "$f" ]; then cat "$f"; fi && printf '\\n<<SHELF-END>>'`);
  const i = r.out.lastIndexOf("\n<<SHELF-END>>");
  return r.code === 0 && i >= 0 ? { text: r.out.slice(0, i) } : { error: (r.err || r.out).trim().split("\n").pop() || "The host did not answer." };
});
ipcMain.handle("bot-md-set", async (_e, host, cwd, text) => {
  if (!BOT_DIR_RE.test(cwd || "") || typeof text !== "string") return { error: "Not a bot's folder." };
  const file = path.join(cwd, "CLAUDE.md");
  if (!host) { try { fs.writeFileSync(file, text); return {}; } catch (err) { return { error: err.message }; } }
  const r = await ssh(host, `cat > ${shq(file)}`, text);
  return r.code === 0 ? {} : { error: (r.err || r.out).trim().split("\n").pop() || "The host did not answer." };
});

// Chats: on the machine the sidebar shows (this Mac or a host), each in an empty folder of its own (under CHATS_DIR),
// with --bare: no CLAUDE.md, rules, memory, hooks or plugins load. --bare does not read a claude.ai login, so it is
// works only where Claude can sign in without one: an API key saved for it (on this Mac in the keychain, on a host in
// a file only the user can read), or Claude set up for Bedrock, Vertex or Foundry (else it is tried, see renderer.js).
// Chats are kept like sessions until deleted (see delete-session) or Claude's own cleanup of old conversations.
const QUICK_DIR = path.join(HOME, ".cache", "shelf", "quick"); // an older Shelf's chats: not listed
const CHATS_DIR = path.join(HOME, ".cache", "shelf", "chats");
const QUICK_KEY = "shelf-anthropic-api-key"; // keychain item (service name) on this Mac
const QUICK_KEY_FILE = "~/.cache/shelf/anthropic-key"; // on a host
const quickKeySaved = () => {
  try { execFileSync("security", ["find-generic-password", "-s", QUICK_KEY], { stdio: "ignore", timeout: 3000 }); return true; } catch { return false; }
};
// Claude set up for Bedrock, Vertex or Foundry: in Claude's settings ("env") or the login shell's environment.
const PROVIDERS = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
const on = (v) => !!v && !/^(0|false|no)$/i.test(String(v));
let shellEnv = null;
function thirdParty(config) {
  for (const f of ["settings.json", "settings.local.json"]) {
    try {
      const env = JSON.parse(fs.readFileSync(path.join(config || expand(DEFAULT_CONFIG), f), "utf8")).env || {};
      if (PROVIDERS.some((k) => on(env[k]))) return true;
    } catch {}
  }
  if (PROVIDERS.some((k) => on(process.env[k]))) return true;
  if (shellEnv === null) {
    try { shellEnv = execFileSync(process.env.SHELL || "/bin/zsh", ["-ilc", "env"], { timeout: 8000, stdio: ["ignore", "pipe", "ignore"] }).toString(); } catch { shellEnv = ""; }
  }
  return PROVIDERS.some((k) => { const m = new RegExp(`^${k}=(.*)$`, "m").exec(shellEnv); return m && on(m[1]); });
}
// The same on a host, in one ssh call: is a key saved, is a provider set, and the home folder (for the chats folder).
const PROVIDER_RE = "^CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)=(1|true|TRUE|yes)";
const remoteQuickProbe = (config) =>
  `c=${remoteDir(config)}; k=0; p=0; [ -s ${QUICK_KEY_FILE} ] && k=1; ` +
  `for f in "$c/settings.json" "$c/settings.local.json"; do grep -Eq '"CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)"[[:space:]]*:[[:space:]]*"?(1|true)' "$f" 2>/dev/null && p=1; done; ` +
  `[ $p = 0 ] && env | grep -Eq '${PROVIDER_RE}' && p=1; ` +
  `[ $p = 0 ] && "\${SHELL:-/bin/sh}" -ilc env 2>/dev/null | grep -Eq '${PROVIDER_RE}' && p=1; ` +
  `mkdir -p ~/.cache/shelf/chats; echo "SHELFQ $k $p $HOME"`;
const quickHosts = new Map(); // host -> home folder there, from quick-info
async function quickInfo(host, panel) {
  if (!host) {
    try { fs.mkdirSync(CHATS_DIR, { recursive: true }); } catch {}
    const key = quickKeySaved(), provider = thirdParty(localConfig(panel));
    return { dir: CHATS_DIR, key, provider, bare: key || provider, helper: `security find-generic-password -s ${QUICK_KEY} -w` };
  }
  const r = await ssh(host, remoteQuickProbe(hostConfig(panel, host)));
  const m = /SHELFQ (\d) (\d) (\S.*)/.exec(r.out);
  if (!m) return { error: (r.err || r.out).trim().split("\n").pop() || "The host did not answer." };
  quickHosts.set(host, m[3].trim());
  const key = m[1] === "1", provider = m[2] === "1";
  return { dir: m[3].trim() + "/.cache/shelf/chats", key, provider, bare: key || provider, helper: `cat ${QUICK_KEY_FILE}` };
}
// Neither a key nor a provider found (a provider can be set where Shelf cannot see it, such as inside a launcher):
// a chat is tried, and what happened is kept here per machine and Claude folder, for Settings.
const quickTriedKey = (host, panel) => `${host}|${host ? hostConfig(panel, host) : localConfig(panel) || ""}`;
ipcMain.handle("quick-info", async (e, host, panelId) => {
  const panel = panelId ? panelById(panelId) : panelOf(e);
  const i = await quickInfo(host || "", panel);
  return { ...i, tried: (state.quickTried || {})[quickTriedKey(host || "", panel)] };
});
ipcMain.handle("quick-tried", (e, host, panelId, ok) => {
  state.quickTried = { ...(state.quickTried || {}), [quickTriedKey(host || "", panelId ? panelById(panelId) : panelOf(e))]: !!ok };
  saveState();
});
// The key never goes on a command line (those show in the process list): to `security` on its input here, and on
// a host through ssh's input into the file.
ipcMain.handle("quick-key-set", async (_e, host, key) => {
  key = String(key || "").trim();
  if (!/^[A-Za-z0-9_-]{20,300}$/.test(key)) return { error: "That does not look like an API key." };
  if (host) {
    const r = await ssh(host, `umask 077; mkdir -p ~/.cache/shelf && cat > ${QUICK_KEY_FILE}.tmp && mv ${QUICK_KEY_FILE}.tmp ${QUICK_KEY_FILE}`, key + "\n");
    return r.code === 0 ? { ok: true } : { error: `Could not save the key on ${host}.` };
  }
  try {
    execFileSync("security", ["-i"], { input: `add-generic-password -U -a ${os.userInfo().username} -s ${QUICK_KEY} -w ${key}\n`, stdio: ["pipe", "ignore", "pipe"], timeout: 5000 });
  } catch { return { error: "Could not save the key in the keychain." }; }
  return { ok: quickKeySaved() };
});
ipcMain.handle("quick-key-remove", async (_e, host) => {
  if (host) { await ssh(host, `rm -f ${QUICK_KEY_FILE}`); return { ok: true }; }
  try { execFileSync("security", ["delete-generic-password", "-s", QUICK_KEY], { stdio: "ignore", timeout: 3000 }); } catch {}
  return { ok: !quickKeySaved() };
});
// Delete a session or chat for good: its conversation (in whichever project folder), Claude's other files for it (file
// history, session environment, to-dos), its lines in Claude's prompt history (and pasted text only they used), and
// for a chat its folder. One script, run here and on hosts: python3 - <config> <session> [<chat folder>].
const DELETE_SESSION = `
import glob, json, os, re, shutil, sys
cfg, sid = os.path.expanduser(sys.argv[1]), sys.argv[2]
chat = os.path.expanduser(sys.argv[3]) if len(sys.argv) > 3 else ""
if not re.match(r"^[0-9a-f-]{36}$", sid):
    sys.exit(1)
def rm(p):
    if os.path.isdir(p) and not os.path.islink(p):
        shutil.rmtree(p, ignore_errors=True)
    elif os.path.lexists(p):
        os.remove(p)
for p in glob.glob(os.path.join(cfg, "projects", "*", sid + ".jsonl")) + glob.glob(os.path.join(cfg, "projects", "*", sid)):
    rm(p)
    d = os.path.dirname(p)
    if chat and not os.listdir(d):
        os.rmdir(d)  # a chat's project folder, now empty
for p in [os.path.join(cfg, "file-history", sid), os.path.join(cfg, "session-env", sid)] + glob.glob(os.path.join(cfg, "todos", sid + "*")):
    rm(p)
hist = os.path.join(cfg, "history.jsonl")
try:
    lines = open(hist).read().split("\\n")
    def mine(l):
        try:
            return json.loads(l).get("sessionId") == sid
        except Exception:
            return False
    gone = [l for l in lines if mine(l)]
    if gone:
        kept = "\\n".join(l for l in lines if not mine(l))
        tmp = hist + ".shelf.tmp"
        open(tmp, "w").write(kept)
        os.replace(tmp, hist)
        for h in set(re.findall(r"\\b[0-9a-f]{16,64}\\b", "\\n".join(gone))):
            p = os.path.join(cfg, "paste-cache", h + ".txt")
            if os.path.exists(p) and h not in kept:
                os.remove(p)
except OSError:
    pass
# A chat's folder, unless another conversation still uses it (the one after a /clear).
if chat and re.search(r"/\\.cache/shelf/chats/[0-9a-f-]{36}$", chat) and not any(
        glob.glob(os.path.join(cfg, "projects", re.sub(r"[^A-Za-z0-9-]", "-", d), "*.jsonl")) for d in {chat, os.path.realpath(chat)}):
    rm(chat)
# A bot: its folder, and everything Claude keeps for that folder (its memory, and the conversations before a /clear).
if chat and re.search(r"/\\.cache/shelf/bots/[a-z0-9][a-z0-9-]{0,59}$", chat):
    for d in {chat, os.path.realpath(chat)}:
        proj = os.path.join(cfg, "projects", re.sub(r"[^A-Za-z0-9-]", "-", d))
        for f in glob.glob(os.path.join(proj, "*.jsonl")):
            other = os.path.basename(f)[:-6]
            for p in [os.path.join(cfg, "file-history", other), os.path.join(cfg, "session-env", other)] + glob.glob(os.path.join(cfg, "todos", other + "*")):
                rm(p)
        rm(proj)
    rm(chat)
`;
// Chat folders whose conversation is gone (deleted elsewhere, or Claude's cleanup of old conversations). Chats that
// run are left alone.
const CHAT_ORPHANS = `
import glob, json, os, re, shutil, sys
base = os.path.expanduser(sys.argv[1])
cfgs = [os.path.expanduser(c) for c in sys.argv[2:]]  # every config that may use these chats
name = lambda p: re.sub(r"[^A-Za-z0-9-]", "-", p)
running = set()
for cfg in cfgs:
    for f in glob.glob(os.path.join(cfg, "sessions", "*.json")):
        try:
            d = json.load(open(f))
            os.kill(int(d["pid"]), 0)
            running.add(os.path.realpath(d.get("cwd") or ""))
        except Exception:
            pass
if os.path.isdir(base):
    for n in os.listdir(base):
        p = os.path.join(base, n)
        if os.path.realpath(p) in running:
            continue
        if re.match(r"^[0-9a-f-]{36}$", n) and os.path.isdir(p):
            # Any conversation of the folder, in any config (after a /clear it has others than the first one).
            projs = [os.path.join(cfg, "projects", name(q)) for cfg in cfgs for q in {p, os.path.realpath(p)}]
            if any(glob.glob(os.path.join(d, "*.jsonl")) for d in projs):
                continue
            for d in projs:
                shutil.rmtree(d, ignore_errors=True)
        shutil.rmtree(p, ignore_errors=True) if os.path.isdir(p) and not os.path.islink(p) else os.remove(p)
`;
const CHAT_DIR_RE = /\/\.cache\/shelf\/chats\/[0-9a-f-]{36}$/;
async function deleteSession(host, sid, config, chatDir) {
  if (!isSessionId(sid)) return;
  const dir = chatDir && (CHAT_DIR_RE.test(chatDir) || BOT_DIR_RE.test(chatDir)) ? chatDir : "";
  if (host) return ssh(host, `python3 - ${shq(config)} ${sid}${dir ? " " + shq(dir) : ""}`, DELETE_SESSION);
  try { execFileSync("python3", ["-", config, sid, ...(dir ? [dir] : [])], { input: DELETE_SESSION, stdio: ["pipe", "ignore", "ignore"], timeout: 15000 }); } catch {}
}
ipcMain.handle("delete-session", async (e, host, id, chatDir) => {
  const panel = panelOf(e), sid = String(id).split("::").pop();
  const config = host ? hostConfig(panel, host) : localConfig(panel);
  if (!config) return;
  await deleteSession(host || "", sid, config, chatDir);
  forgetSession(id);
  saveState();
});
// Shelf's own notes of a deleted session.
function forgetSession(id) {
  delete state.names[id];
  delete state.nameCustom[id];
  delete state.keepAlive[id];
  delete state.keepAwake[id];
  state.pins = state.pins.filter((x) => x !== id);
  state.archived = state.archived.filter((x) => x !== id);
}
async function chatOrphans(host) {
  if (host) {
    const cs = [...new Set(state.panels.filter((p) => hostsOf(p).includes(host)).map((p) => hostConfig(p, host)))];
    if (cs.length) await ssh(host, `python3 - ~/.cache/shelf/chats ${cs.map(shq).join(" ")}`, CHAT_ORPHANS);
    return;
  }
  const cs = [...new Set(state.panels.map(localConfig).filter(Boolean))];
  if (!cs.length) return;
  try { execFileSync("python3", ["-", CHATS_DIR, ...cs], { input: CHAT_ORPHANS, stdio: ["pipe", "ignore", "ignore"], timeout: 15000 }); } catch {}
}
app.whenReady().then(() => chatOrphans("")); // on a host: at its first listing (see remoteList)
// Claude's fullscreen rendering (Settings): used when a session starts.
ipcMain.handle("fullscreen-get", () => !!state.fullscreenMode);
ipcMain.handle("scroll-speed-get", () => scrollSpeed());
ipcMain.handle("scroll-speed-set", (_e, n) => { state.scrollSpeed = Math.min(10, Math.max(1, Math.round(Number(n) || 3))); saveState(); return state.scrollSpeed; });
// The text size of terminals and the new-session page (Settings > Sessions): every window follows at once.
const TERM_FONT_SIZES = [11, 12, 13, 14, 15, 16, 17, 18];
const termFont = () => (TERM_FONT_SIZES.includes(Number(state.termFont)) ? Number(state.termFont) : 14);
ipcMain.handle("term-font-get", () => termFont());
// The chat view's text size (Settings > Sessions > Chat font size): apart from the terminal's; 14 by default.
const chatFont = () => (TERM_FONT_SIZES.includes(Number(state.chatFont)) ? Number(state.chatFont) : 14);
ipcMain.handle("chat-font-get", () => chatFont());
ipcMain.handle("chat-font-set", (_e, n) => {
  if (TERM_FONT_SIZES.includes(Number(n))) { state.chatFont = Number(n); saveState(); }
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("chat-font", chatFont());
  return chatFont();
});
// How see-through the new-session page and the Cockpit are: not at all (solid, as the chat; no longer a setting).
const pageClear = () => 0;
ipcMain.on("page-clear-get", (e) => { e.returnValue = pageClear(); });
ipcMain.handle("page-clear-set", (_e, n) => {
  state.pageClear = Math.min(40, Math.max(0, Math.round(Number(n)) || 0));
  saveState();
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("page-clear", pageClear());
  return pageClear();
});
ipcMain.handle("term-font-set", (_e, n) => {
  if (TERM_FONT_SIZES.includes(Number(n))) { state.termFont = Number(n); saveState(); }
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("term-font", termFont());
  return termFont();
});
ipcMain.handle("fullscreen-set", (_e, on) => { state.fullscreenMode = !!on; saveState(); writeLocalTmuxConf(); return state.fullscreenMode; });
ipcMain.handle("pins-set", (_e, ids) => {
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) return state.pins;
  state.pins = [...state.pins.filter((x) => !ids.includes(x)), ...ids.filter((x) => state.pins.includes(x))];
  saveState();
  return state.pins;
});
ipcMain.handle("toggle-pin", (_e, id) => {
  state.pins = state.pins.includes(id) ? state.pins.filter((x) => x !== id) : [...state.pins, id];
  saveState();
});
ipcMain.handle("toggle-archive", (_e, id) => {
  state.archived = state.archived.includes(id) ? state.archived.filter((x) => x !== id) : [...state.archived, id];
  saveState();
});
ipcMain.handle("rename", (_e, id, name) => {
  if (name) state.names[id] = name;
  else delete state.names[id];
  // Claude's name now: a later one (its /rename, or Shelf's reaching it) replaces Shelf's (see shelfName).
  if (name && claudeNames.has(id)) state.nameCustom[id] = claudeNames.get(id);
  else delete state.nameCustom[id];
  saveState();
});
// A name given in Shelf shows until Claude's own name (/rename, in Claude or sent by Shelf) changes after it; then
// Claude's shows. Bots too (one that takes another bot's name is renamed back: see botNames in renderer.js).
// state.nameCustom: Claude's name when Shelf's was given ("" none); unknown for names from before, so taken at
// their first listing.
const claudeNames = new Map(); // session -> Claude's name, from the latest listing
let namesChanged = false;
function shelfName(id, custom) {
  custom = custom || "";
  claudeNames.set(id, custom);
  if (!state.names[id]) return null;
  if (!(id in state.nameCustom)) { state.nameCustom[id] = custom; namesChanged = true; }
  else if (state.nameCustom[id] !== custom) {
    delete state.names[id];
    delete state.nameCustom[id];
    namesChanged = true;
    return null;
  }
  return state.names[id];
}
const saveNames = () => { if (namesChanged) { namesChanged = false; saveState(); } };

// Rename a session that is not running, with Claude's own /rename command. It runs locally and
// does not call the model. On success Claude's name is the one to show, so drop Shelf's own name.
// One `claude -p` on the session's machine, with the panel's account (rest: its arguments, quoted).
// extra: entries for its --settings (one --settings in all: see claudeBin).
// The login shell's environment on this Mac (PATH and the rest its startup files set), read once: a quick call
// (fast) then runs with it in a plain sh, without a login shell's start each time (about 0.5 s). Until it is
// read, or when reading it failed, the login shell runs as before.
let loginEnv = null;
function readLoginEnv() {
  execFile(process.env.SHELL || "/bin/zsh", ["-ilc", "env -0"], { env: cleanEnv(), timeout: 20000, maxBuffer: 4 << 20, cwd: HOME }, (err, out) => {
    if (err || !out) return;
    const env = {};
    // (Text a startup file prints comes before the first entry: only what follows its last line break counts.)
    for (let kv of out.split("\0")) { kv = kv.replace(/^[\s\S]*\n(?=[A-Za-z_]\w*=)/, ""); const i = kv.indexOf("="); if (i > 0 && /^[A-Za-z_]\w*$/.test(kv.slice(0, i))) env[kv.slice(0, i)] = kv.slice(i + 1); }
    if (env.PATH) loginEnv = env;
  });
}
app.whenReady().then(readLoginEnv);
async function claudeOnce(e, cwd, host, rest, extra = [], fast = false) {
  const p = e?.panel || panelOf(e); // e: a window's event, or { panel } (a phone page's)
  const config = host ? hostConfig(p, host) : localConfig(p) || DEFAULT_CONFIG;
  const env = claudeEnv(config, host) + claudeBin(config, host, [], cwd, extra, claudeProg(p, host));
  const cmd = `${env} -p ${rest} < /dev/null`;
  const done = (resolve) => (err, out, err2) => resolve({ code: err ? 1 : 0, out, err: err2 || (err && err.message) || "" });
  if (host) return await ssh(host, `cd ${shq(cwd)} 2>/dev/null; env PROCESS_LAUNCHED_BY_Q=1 "$SHELL" -ilc ${shq(cmd)}`);
  if (fast && loginEnv) return await new Promise((resolve) => execFile("/bin/sh", ["-c", cmd], { cwd, env: loginEnv, timeout: 60000 }, done(resolve)));
  return await new Promise((resolve) => execFile(process.env.SHELL || "/bin/zsh", ["-ilc", cmd], { cwd, env: cleanEnv(), timeout: 60000 }, done(resolve)));
}
ipcMain.handle("claude-rename", async (e, id, cwd, name, host) => {
  const sid = host ? id.split("::")[1] : id;
  const r = await claudeOnce(e, cwd, host, `--resume ${shq(sid)} ${shq("/rename " + name.replace(/\s+/g, " "))}`);
  const ok = r.code === 0 && /renamed/i.test(r.out);
  if (ok) {
    delete state.names[id];
    delete state.nameCustom[id];
    saveState();
  }
  return { ok, message: (ok ? r.out : r.err || r.out || "").trim().split("\n").pop() };
});

// A short title for a session Claude did not title itself (Claude's own titles are off in some setups): Haiku,
// from its first message; nothing is saved (no session to list). "" when it fails. See syncNames in renderer.js.
ipcMain.handle("make-title", async (e, cwd, first, host) => {
  const ask = "Write a title of 2 to 5 words, at most 30 characters, for a coding session that starts with the message " +
    "below. Reply with the title only: no quotes, no period.\n\n" + String(first || "").slice(0, 2000);
  const r = await claudeOnce(e, cwd, host, `--model haiku --no-session-persistence ${shq(ask)}`);
  const t = r.code === 0 ? String(r.out || "").trim().split("\n").pop().trim().replace(/^["'`*#\s]+|["'`*.\s]+$/g, "")
    .replace(/^(session |chat )?title:\s*/i, "").replace(/^["'`*]+|["'`*]+$/g, "") : ""; // "Session title: X" -> "X"
  return t.length <= 60 && !/^(api )?error\b|not logged in/i.test(t) ? t : "";
});

// A connection made in the Cockpit (⌘-drag): what each side needs, from what you wrote and what is in effect between the
// two already (Haiku, on this Mac). In: { a, b: { title, where (as the other would say it) }, ab, ba: { words, ongoing,
// chat (they made it in chat) } or null (what is in effect each way), msgs: [{ from: "A" or "B", t }] (their last
// messages to each other), words }. Out: { ab, ba: { words, ongoing } or null (each way, after this),
// tellA, tellB: what to type into each ("" for nothing) }, or null when it fails (the renderer then does it simply).
// Haiku for one short answer, as fast as it can be: no tools, MCP servers, skills or hooks to load, and a one-line
// system prompt in place of Claude Code's long one. (Most of the time left is the answer itself: keep it short.)
const HAIKU_FAST = "--model haiku --no-session-persistence --tools '' --strict-mcp-config --disable-slash-commands " +
  `--system-prompt ${shq("Reply with exactly the output asked for, nothing else.")}`;
const HAIKU_SET = ['\\"disableAllHooks\\":true']; // (its --settings, merged with claudeBin's: see claudeOnce)
// fresh: A was told already (nothing was between the two), so no tellA is written.
function linkPlanAsk(q) {
  const str = (x, n = 500) => String(x || "").replace(/\s+/g, " ").trim().slice(0, n);
  const now = (l) => (l ? `"${str(l.words)}" (${l.ongoing ? "ongoing" : "one time"}${l.chat ? ", set up in chat" : ""})` : "nothing");
  const msgs = (Array.isArray(q.msgs) ? q.msgs : []).slice(-6).map((m) => `${m.from === "B" ? "B to A" : "A to B"}: "${str(m.t, 300)}"`);
  const A = `"${str(q.a?.title, 100)}" ${str(q.a?.where, 200)}`, B = `"${str(q.b?.title, 100)}" ${str(q.b?.where, 200)}`;
  return [
    `Two coding agents run in terminals: A is agent ${A} (as B says it), B is agent ${B} (as A says it).`,
    `In effect now: A to B: ${now(q.ab)}. B to A: ${now(q.ba)}.`,
    `Their last messages to each other, oldest first: ${msgs.length ? "\n" + msgs.join("\n") : "none"}.`,
    `The user just connected A to B and wrote: "${str(q.words)}".`,
    'Reply with one line of JSON only, in this form: {"ab":{"words":"...","ongoing":false,"reply":true},"ba":null,"tellA":"...","tellB":""}',
    "ab: what A does with B from now on, at most 10 words: the new request, merged with what was in effect when it adds " +
      "to it. Not where either runs (no host or machine names): Shelf says that, and it changes when one is moved. ongoing: true when it is kept up over time (every time, whenever, work together), false for a one-time request. " +
      "reply (one-time only): true when A waits for B to answer or do something (a review, a question, a status), false " +
      "when A only gives B information.",
    'ba: what B does with A on its own from now on (B contacts A itself), at most 10 words (no host or machine names either), with "ongoing". Decide in ' +
      "this order: 1. The user says B should stop contacting A (or only answer A): null, even when something is in effect. 2. The user's words go both ways (each " +
      "other, with each other, one another, both, mutual, stay in sync, work together, keep each other updated, check " +
      "in with each other): set it, the same as ab seen from B. 3. Else: as it is in effect now (nothing: null). Only " +
      "when the words are one-sided (A asks B for something) is B answering part of ab, not ba.",
    q.fresh ? 'tellA: "" (A is told already).'
      : `tellA: one sentence typed into A, starting "Talk to agent ${B} and", with what to do; if it ends or changes ` +
        "something in effect, say so briefly. Not how to reach B (Shelf adds that).",
    `tellB: "" when ba is the same as B to A in effect now. Else (ba new, changed or ended) one sentence typed into B ` +
      `with what it does with A from now on (or that it stops), naming A as agent ${A}; if it ends or changes what B ` +
      "does with A now (in effect now, above), say so briefly.",
  ].join("\n");
}
ipcMain.handle("link-plan", async (e, q) => {
  const str = (x, n = 500) => String(x || "").replace(/\s+/g, " ").trim().slice(0, n);
  const r = await claudeOnce(e, HOME, "", `${HAIKU_FAST} ${shq(linkPlanAsk(q))}`, HAIKU_SET, true);
  try {
    const out = String(r.out || ""), p = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    const side = (x) => (x && typeof x.words === "string" && x.words.trim() ? { words: str(x.words), ongoing: !!x.ongoing, reply: x.reply !== false } : null);
    const tell = (x) => (typeof x === "string" ? str(x, 1000) : "");
    if (r.code !== 0 || !p || typeof p !== "object") return null;
    return { ab: side(p.ab), ba: side(p.ba), tellA: tell(p.tellA), tellB: tell(p.tellB) };
  } catch {
    return null;
  }
});

// After A was told to talk to B (a connection made in the Cockpit) and answered: did it reach B, from the end of its
// terminal (Haiku, on this Mac)? { cant: true, why } when it says it could not; else { cant: false, ok: it says it did }.
ipcMain.handle("link-reach", async (e, told, bTitle, screen) => {
  const tail = String(screen || "").split("\n").slice(-60).join("\n").slice(-6000);
  // (Sent and waiting for B's reply is reached: B often answers after A's turn ends, so that is not a failure.)
  const ask = `An agent in a terminal was told: "${String(told || "").slice(0, 1500)}". Below is the end of its terminal after it ` +
    `answered. Did its message reach agent "${String(bTitle || "").slice(0, 100)}", by any way? Reply with one line: ` +
    "reached (it sent the message, or got a reply; still waiting for a reply counts; so does getting what it needed " +
    "another way, e.g. reading that agent's window, without sending), unreachable (it could not send it, " +
    "or says it could not reach that agent), waiting (it has not sent it yet but will: that agent was busy, its input " +
    "line held text, or it is scheduled for later) or unclear (the terminal does not show), then \" - \" and the reason in at most " +
    "10 words. Judge only whether ITS message got to that agent: that agent being busy, or unable to reply or reach it " +
    "back, is still reached.\n\n" + tail;
  const r = await claudeOnce(e, HOME, "", `${HAIKU_FAST} ${shq(ask)}`, HAIKU_SET, true);
  const out = r.code === 0 ? String(r.out || "").trim().split("\n").filter(Boolean).pop() || "" : "";
  return /^\W*unreachable\b/i.test(out) ? { cant: true, why: out.replace(/^\W*unreachable\W*/i, "").trim() }
    : { cant: false, ok: /^\W*reached\b/i.test(out), wait: /^\W*waiting\b/i.test(out) };
});

// Notifications. macOS can refuse them for a self-signed app without asking (UNErrorDomain error 1);
// then show a plain notification through AppleScript, which macOS allows (a click does not open the session).
const fallbackNotify = (title, body) =>
  execFile("osascript", ["-e", `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`]);
let notifyRefused = false;
// With two windows of a panel, each sees a session finish: only the one running it tells (it knows whether it is on
// screen), and for one neither runs, the first to tell (the same news within 10 s is told once).
const notified = new Map(); // key -> { body, at }
const shownNotes = new Set();
ipcMain.handle("notify", (_e, key, title, body) => {
  if (terms.has(key) && terms.get(key).ownerId !== _e.sender.id) return;
  const was = notified.get(key);
  if (was && was.body === body && Date.now() - was.at < 10000) return;
  notified.set(key, { body, at: Date.now() });
  if (notifyRefused || !Notification.isSupported()) { fallbackNotify(title, body); return; }
  const n = new Notification({ title, body });
  shownNotes.add(n); // (else it can be collected, and a click on it then does nothing)
  for (const ev of ["click", "close", "failed"]) n.on(ev, () => shownNotes.delete(n));
  const wc = _e.sender;
  n.on("click", () => {
    if (wc.isDestroyed()) return; // its window was closed
    const w = BrowserWindow.fromWebContents(wc);
    if (!w || w.isDestroyed()) return;
    w.show();
    wc.send("open-session", key);
  });
  n.on("failed", () => {
    notifyRefused = true;
    fallbackNotify(title, body);
  });
  n.show();
});
ipcMain.handle("copy", (_e, text) => clipboard.writeText(text));
ipcMain.handle("reveal", (_e, p) => shell.openPath(p));
ipcMain.handle("open-url", (_e, url) => {
  if (/^(https?:\/\/|mailto:)/i.test(url)) shell.openExternal(url);
});

// Changes in every git repository under the session folder (and the one that holds it), for the
// Changes panel. One shell script, so it runs the same on this Mac and over SSH. Output per repository:
// "@@@REPO <path>", then `git status --porcelain`, then "@@@DIFF", then the diff (capped at 2 MB).
const CHANGES_SCRIPT = `
cd "$1" 2>/dev/null || { echo "@@@ERROR Folder not found: $1"; exit 0; }
printf '@@@ROOT %s\\n' "$(pwd -P)"
{
  git rev-parse --show-toplevel 2>/dev/null
  find . -maxdepth 4 \\( -name node_modules -o -name venv -o -name build -o -name dist \\
    -o \\( -name '.?*' ! -name .git \\) \\) -prune \\
    -o -name .git -print 2>/dev/null | while IFS= read -r g; do (cd "\${g%/.git}" && pwd -P); done
} | sort -u | while IFS= read -r r; do
  [ -n "$r" ] || continue
  printf '@@@REPO %s\\n' "$r"
  git -C "$r" status --porcelain 2>/dev/null | head -500
  echo "@@@DIFF"
  # (awk 1: a diff cut in the middle of a line ends with a line break, so the next "@@@REPO" starts a line of its own)
  git -C "$r" diff HEAD --patch --no-color -U100000 2>/dev/null | head -c 20000000 | awk 1
done | head -c 45000000 # (all of them under the 50 MB that is read: see git-changes)
`;

function parseChanges(out) {
  const err = out.match(/^@@@ERROR (.*)$/m);
  if (err) return { error: err[1] };
  const repos = [];
  // The folder with symbolic links resolved (/tmp is /private/tmp), as git gives the repository paths.
  const root = (out.match(/^@@@ROOT (.*)$/m) || [])[1] || null;
  for (const part of out.split(/^@@@REPO /m).slice(1)) {
    const nl = part.indexOf("\n");
    const repoPath = part.slice(0, nl);
    const [status, diff = ""] = part.slice(nl + 1).split(/^@@@DIFF\n?/m);
    repos.push({ path: repoPath, status: status.trimEnd(), diff });
  }
  return { root, repos };
}

ipcMain.handle("git-diff", async (_e, cwd, host) => {
  if (host) {
    const r = await ssh(host, `bash -s -- ${shq(cwd)}`, CHANGES_SCRIPT);
    return r.code === 0 ? parseChanges(r.out) : { error: (r.err || "Could not reach the host.").trim().split("\n").pop() };
  }
  return new Promise((resolve) =>
    execFile("/bin/bash", ["-c", CHANGES_SCRIPT, "changes", cwd], { maxBuffer: 50e6, env: cleanEnv() },
      (err, out, errOut) => resolve(err ? { error: (errOut || err.message).trim().split("\n")[0] } : parseChanges(out))));
});

// ---------- file panel ----------

// One file's uncommitted changes (staged or not) in git, with the whole file around them; a new file not yet in git shows as all added.
// Empty when it has none or is not in a repository.
const FILE_DIFF_SCRIPT = `p=$1
case $p in "~/"*) p=$HOME/\${p#"~/"};; /*) ;; *) p=$2/$p;; esac
[ -f "$p" ] || exit 0
d=$(dirname "$p")
git -C "$d" rev-parse --git-dir >/dev/null 2>&1 || exit 0
if git -C "$d" ls-files --error-unmatch -- "$p" >/dev/null 2>&1; then git -C "$d" diff HEAD --no-color -U100000 -- "$p" | head -c 20000000
elif ! git -C "$d" check-ignore -q -- "$p"; then git -C "$d" diff --no-index --no-color -- /dev/null "$p" | head -c 20000000; fi
exit 0`;
ipcMain.handle("file-diff", async (_e, p, cwd, host) => {
  if (host) {
    const r = await ssh(host, `bash -s -- ${shq(p)} ${shq(cwd)}`, FILE_DIFF_SCRIPT);
    return r.code === 0 ? r.out : "";
  }
  return new Promise((resolve) =>
    execFile("/bin/bash", ["-c", FILE_DIFF_SCRIPT, "diff", p, cwd], { maxBuffer: 50e6, env: cleanEnv() }, (err, out) => resolve(err ? "" : out)));
});

// A path ⌘-clicked in a session: a folder's entries, an image, or the start of a text file. A relative path
// is in the session's folder. On a host, one ssh call reads it.
const FILE_MAX = 1024 * 1024, IMAGE_MAX = 15 * 1024 * 1024;
const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon" };
const imageType = (p) => IMAGE_TYPES[path.extname(p).slice(1).toLowerCase()];
const READ_SCRIPT = `p=$1
case $p in "~") p=$HOME;; "~/"*) p=$HOME/\${p#"~/"};; /*) ;; *) p=$2/$p;; esac
if [ -d "$p" ]; then echo dir; echo "$p"; ls -1Ap "$p" 2>/dev/null | head -2000
elif [ -f "$p" ]; then
  size=$(wc -c < "$p" | tr -d ' ')
  if [ "$3" = image ] && [ "$size" -le ${IMAGE_MAX} ]; then echo image; echo "$p"; echo "$size"; base64 < "$p" | tr -d '\n'
  else echo file; echo "$p"; echo "$size"; head -c ${FILE_MAX} "$p"; fi
else echo none; echo "$p"; fi`;
function fileResult(kind, full, size, body) {
  if (kind === "dir") return { kind, path: full, entries: body.split("\n").filter(Boolean) };
  if (kind === "image") return { kind, path: full, size, url: `data:${imageType(full)};base64,${body}` };
  if (kind === "file") {
    const binary = body.slice(0, 8000).includes("\0");
    return { kind, path: full, size, text: binary ? null : body, cut: size > FILE_MAX };
  }
  return { kind: "none", path: full };
}
// The first of these paths that exists (its index, or -1); relative ones are in cwd.
const FIRST_SCRIPT = `i=0; while IFS= read -r p; do
case $p in "~") p=$HOME;; "~/"*) p=$HOME/\${p#"~/"};; /*) ;; *) p=$1/$p;; esac
[ -e "$p" ] && { echo $i; exit 0; }; i=$((i+1)); done; echo -1`;
ipcMain.handle("first-existing", async (_e, list, cwd, host) => {
  list = (Array.isArray(list) ? list : []).filter((p) => typeof p === "string" && !p.includes("\n")).slice(0, 300);
  if (!list.length) return -1;
  if (host) {
    const r = await ssh(host, `sh -c ${shq(FIRST_SCRIPT)} sh ${shq(cwd)}`, list.join("\n") + "\n");
    const n = parseInt(r.out.trim().split("\n").pop(), 10); // (the last line: startup files can print first)
    return r.code === 0 && Number.isInteger(n) ? n : -1;
  }
  return list.findIndex((p) => fs.existsSync(p === "~" ? HOME : p.startsWith("~/") ? path.join(HOME, p.slice(2)) : path.resolve(cwd, p)));
});
ipcMain.handle("read-path", async (_e, p, cwd, host) => {
  if (host) {
    const r = await ssh(host, `sh -s -- ${shq(p)} ${shq(cwd)} ${imageType(p) ? "image" : "text"}`, READ_SCRIPT);
    if (r.code !== 0) return { kind: "error", error: (r.err || "Could not reach the host.").trim().split("\n").pop() };
    const [kind, full, ...rest] = r.out.split("\n");
    if (kind === "dir") return fileResult(kind, full, 0, rest.join("\n"));
    return fileResult(kind, full, +rest[0] || 0, rest.slice(1).join("\n"));
  }
  const full = p === "~" ? HOME : p.startsWith("~/") ? path.join(HOME, p.slice(2)) : path.resolve(cwd, p);
  try {
    const st = await fs.promises.stat(full);
    if (st.isDirectory()) {
      const items = await fs.promises.readdir(full, { withFileTypes: true });
      return fileResult("dir", full, 0, items.slice(0, 2000).map((d) => d.name + (d.isDirectory() ? "/" : "")).join("\n"));
    }
    if (imageType(full) && st.size <= IMAGE_MAX) return fileResult("image", full, st.size, (await fs.promises.readFile(full)).toString("base64"));
    const fh = await fs.promises.open(full, "r");
    try {
      const buf = Buffer.alloc(Math.min(st.size, FILE_MAX));
      await fh.read(buf, 0, buf.length, 0);
      return fileResult("file", full, st.size, buf.toString("utf8"));
    } finally { await fh.close(); }
  } catch { return fileResult("none", full); }
});

// ---------- window ----------

// The window of a panel; a second call brings it forward. fresh: another window of it, also when one is open.
let quitting = false;
// A panel's first window open: it asks the Cockpit's questions for all of them (see ckLead in renderer.js).
const leadOf = (panelId) => [...wins.values()].find((x) => x.panel === panelId)?.win;
function createWindow(panelId = "default", fresh = false, at = null) {
  const open = !fresh && [...wins.values()].find((x) => x.panel === panelId);
  if (open) { open.win.show(); open.win.focus(); return open.win; }
  const panel = panelById(panelId);
  const used = new Set([...wins.values()].filter((x) => x.panel === panel.id).map((x) => x.n));
  let n = 1;
  while (used.has(n)) n++;
  // A new panel window opens a little down and right of the panel window used last, not exactly on top of it.
  const place = {};
  if (lastPanelWin && !lastPanelWin.isDestroyed()) {
    const b = lastPanelWin.getBounds();
    const area = screen.getDisplayMatching(b).workArea;
    place.x = Math.min(b.x + 28, area.x + area.width - b.width);
    place.y = Math.min(b.y + 28, area.y + area.height - b.height);
    place.width = b.width;
    place.height = b.height;
  }
  // A session dragged out of a window (see pop-out): the new window's top bar where it was let go, on that screen.
  if (at) Object.assign(place, popPlace(at, place.width || 1400, place.height || 900));
  const win = new BrowserWindow({
    title: (panel.name ? `Shelf: ${panel.name}` : "Shelf") + (n > 1 ? ` (${n})` : ""),
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 500,
    ...place,
    // Opaque in its color until its page has painted (see "painted" in preload.js), then see-through: see-through from
    // the start, it showed only the desktop's blur for a moment before the page came in (a flash).
    backgroundColor: colors().bg,
    // (Blur kept when the window is not in front: "followWindow" turned it to plain grey then.)
    ...(seeThrough() ? { vibrancy: "sidebar", visualEffectState: "active" } : {}),
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const wcId = win.webContents.id;
  wins.set(wcId, { win, panel: panel.id, n });
  lastPanelWin = win;
  win.on("focus", () => { lastPanelWin = win; });
  // Its own address (?w=): Chromium keeps one zoom (⌘+, ⌘−) per address, so each window keeps its own.
  win.loadFile(path.join(__dirname, "index.html"), { query: { w: String(wcId) } });
  // Its page painted in its colors: see-through now (the sidebar's blur shows). In any case after 1.5 s.
  let clear = false;
  const seeThru = () => { if (clear || win.isDestroyed() || !seeThrough()) return; clear = true; win.setBackgroundColor("#00000000"); };
  const onPainted = (e) => { if (e.sender === win.webContents) { ipcMain.removeListener("painted", onPainted); seeThru(); } };
  ipcMain.on("painted", onPainted);
  win.once("closed", () => ipcMain.removeListener("painted", onPainted));
  setTimeout(seeThru, 1500);
  rememberOpenPanels();
  win.on("closed", () => {
    wins.delete(wcId);
    winStatus.delete(wcId);
    shownBy.delete(wcId);
    for (const k of winChat.keys()) if (k.startsWith(wcId + "|")) winChat.delete(k);
    leadOf(panel.id)?.webContents.send("lead", true); // the panel's next window, if this one asked
    // Its sessions stop, as when Shelf quits (kept ones keep running in tmux).
    for (const [k, t] of terms) if (t.ownerId === wcId) { t.proc.kill(); terms.delete(k); }
    updateAwake(); // a keep-awake session may have been among them
    // Closing the last panel window quits Shelf: keep it in the list, so it opens again at the next start.
    if (!quitting && wins.size) rememberOpenPanels();
  });
  // Links open in the default browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:\/\/|mailto:)/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  return win;
}
// Panels other than Default that are open, to open them again at the next start.
function rememberOpenPanels() {
  state.openPanels = [...wins.values()].map((x) => x.panel);
  buildMenu(); // the check marks in File > Open Panel
  saveState();
}

// The workspace menu in a window (see workspaceMenu in renderer.js): each workspace, and whether its window is open.
// Its windows (two or more of one: File > New Window): each, by its number, and which is the asking one (me).
ipcMain.handle("workspaces", (e) => state.panels.map((p, i) => {
  const ws = [...wins.entries()].filter(([, x]) => x.panel === p.id).sort((a, b) => a[1].n - b[1].n);
  return { id: p.id, name: p.name || "Default", color: panelColor(p), open: ws.length > 0, kbd: `⌥⌘${i + 1}`,
    wins: ws.map(([k, x]) => ({ key: k, n: x.n, me: k === e.sender.id })) };
}));
// win: one window of it (its key in wins) to the front; else its window, or a new one.
ipcMain.handle("workspace-open", (_e, id, win) => {
  const w = win != null && wins.get(win);
  if (w && w.panel === id && !w.win.isDestroyed()) { if (w.win.isMinimized()) w.win.restore(); w.win.show(); w.win.focus(); return; }
  if (state.panels.some((p) => p.id === id)) createWindow(id);
});
// The Cockpit's "ask" for sessions another window asks (see ckMine in renderer.js): to the window running each, or
// for one no window runs, to the panel's first window.
ipcMain.handle("ck-ask", (e, ids) => {
  const to = new Map(); // webContents -> ids
  for (const id of ids || []) {
    const t = terms.get(id);
    const wc = t && !t.owner.isDestroyed() ? t.owner : leadOf(wins.get(e.sender.id)?.panel)?.webContents;
    if (wc && wc.id !== e.sender.id) to.set(wc, [...(to.get(wc) || []), id]);
  }
  for (const [wc, list] of to) wc.send("ck-ask", list);
});
// What the other windows show and run, for the Cockpit (see ckOthers in renderer.js). shown: this window's.
// A session on a screen of this Shelf (a window, or a phone connected to it) is marked so in the tmux where it runs
// (its @shelf_shown: that machine's time, in seconds), here or on its host, every 15 s while it shows, and cleared
// at once when it no longer does. Every Shelf's Cockpit (this Mac's, another Mac's, a server's) then leaves it
// alone: it is not asked with /btw while someone looks at it, on any screen. A mark older than SHOWN_FOR is old (its
// Shelf quit or lost the connection).
let shownMarked = new Map(); // id -> when marked here (ms)
function markShown() {
  const now = Date.now(), want = new Set();
  for (const [wc, v] of shownBy) if (wins.has(wc)) for (const id of v) want.add(id);
  for (const c of phone.conns) if (c.viewing) want.add(c.viewing);
  const by = new Map(); // host ("" here) -> [[tmux id, value]]
  const add = (id, value) => {
    const host = id.includes("::") ? id.split("::")[0] : "", sid = host ? id.split("::")[1] : id;
    const tid = wasOf.get(id) || sid;
    if (!isSessionId(tid)) return;
    by.set(host, [...(by.get(host) || []), [tid, value]]);
  };
  for (const id of want) if (!shownMarked.has(id) || now - shownMarked.get(id) > 15000) { add(id, "now"); shownMarked.set(id, now); }
  for (const id of [...shownMarked.keys()]) if (!want.has(id)) { add(id, "0"); shownMarked.delete(id); }
  for (const [host, list] of by) {
    if (!host) {
      if (!LOCAL_TMUX) continue;
      const secs = String(Math.floor(now / 1000));
      for (const [tid, v] of list) for (const pre of ["shelf-", "shelfx-"])
        execFile(LOCAL_TMUX, ["-L", "shelf", "set-option", "-t", pre + tid, "@shelf_shown", v === "now" ? secs : "0"], { timeout: 3000 }, () => {});
    } else {
      const cmd = list.flatMap(([tid, v]) => ["shelf-", "shelfx-"].map((pre) => `${TMUX} set-option -t ${pre}${tid} @shelf_shown ${v === "now" ? "$(date +%s)" : "0"} 2>/dev/null`)).join("; ");
      ssh(host, cmd + "; true").catch(() => {});
    }
  }
}
setInterval(markShown, 5000);
setInterval(() => tellPhoneViews(), 5000);
// The sessions open on a phone page now, while that page is in front: a window counts them as on its screen (their
// replies seen, and not blue when Claude finishes: see phoneViews in renderer.js). Sent to the windows when they change.
// (A page in the background keeps its connection for a while: what Claude writes then is not seen.)
const phoneViewing = () => [...new Set([...phone.conns].filter((c) => c.visible).map((c) => c.viewing).filter(Boolean))];
let phoneViewsSent = "[]";
function tellPhoneViews() {
  const v = phoneViewing(), sig = JSON.stringify(v);
  if (sig === phoneViewsSent) return;
  phoneViewsSent = sig;
  for (const { win } of wins.values()) win.webContents.send("phone-views", v);
}
ipcMain.handle("phone-views", () => phoneViewing());
// Replies seen up to at (on the phone): kept, and the windows take them too (see onSeen in renderer.js).
function seenUpTo(id, at) {
  if (!at || (state.seen || {})[id] >= at) return;
  state.seen = { ...(state.seen || {}), [id]: at };
  saveState();
  shareSeen({ [id]: at });
  for (const { win } of wins.values()) win.webContents.send("seen", state.seen);
}
const shownBy = new Map(); // webContents id -> session ids on screen there
// What each window shows for its sessions (id -> [status, done with background work]): the phone page shows the same.
const winStatus = new Map(); // webContents id -> that map
ipcMain.on("status-report", (e, m) => { if (isMap(m)) { winStatus.set(e.sender.id, m); pushWatch(m, e.sender.id); } });
// The window whose report counts for a session (one in the lists of two windows): the first that has it.
const reporterOf = (id) => {
  for (const [wc, m] of winStatus) if (wins.has(wc) && Object.prototype.hasOwnProperty.call(m, id)) return wc;
  return null;
};
const shownStatus = (id) => { const wc = reporterOf(id); return wc === null ? null : winStatus.get(wc)[id]; };
ipcMain.handle("ck-others", (e, shown) => {
  shownBy.set(e.sender.id, Array.isArray(shown) ? shown : []);
  const others = [...shownBy].filter(([id]) => id !== e.sender.id && wins.has(id)).flatMap(([, v]) => v);
  // (A session open on a phone page counts as shown too: the Cockpit does not ask it then.)
  const phones = [...phone.conns].map((c) => c.viewing).filter(Boolean);
  markShown();
  return { shown: [...others, ...phones], running: [...terms].filter(([, t]) => t.ownerId !== e.sender.id).map(([k]) => k) };
});
ipcMain.handle("panel-info", (e) => {
  const p = panelOf(e);
  // starts: the default folder of new sessions per connection ("" = this Mac). "~" stays for a host (the renderer
  // knows each host's home folder); on this Mac it is expanded here.
  const starts = Object.fromEntries(p.hosts.filter((h) => h.start).map((h) => [h.host, h.start]));
  if (p.localStart) starts[""] = expand(p.localStart);
  return { id: p.id, name: p.name || "", color: panelColor(p), local: !!p.local, starts, home: HOME,
    win: wins.get(e.sender.id)?.n || 1, lead: leadOf(p.id) === windowOf(e.sender) };
});

// ---------- updates ----------

// The standalone app (build-app.sh --standalone, started by loader.js) takes updates of its code: a .shelfupdate
// file from `build-app.sh --update`, with Shelf's own files (not Electron or the terminal library). Installed into
// <userData>/code/<version>; loader.js runs the newest one at the next start. Nothing checks who made the file,
// so Shelf shows its version and asks first.
const UPDATE_FILES = ["main.js", "preload.js", "renderer.js", "index.html", "style.css", "settings.html", "settings.js",
  "pty_helper.py", "remote_list.py", "package.json"];
const isNewer = (a, b) => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
// A .shelfupdate file's text, checked: { u (its JSON), files ([name, Buffer]) }. Throws if it is not a Shelf update.
function readUpdate(text) {
  const u = JSON.parse(text);
  if (u.format !== "shelf-update-1" || !/^\d+\.\d+\.\d+$/.test(u.version)) throw new Error("not an update");
  const names = Object.keys(u.files || {});
  if (!names.includes("main.js") || !names.includes("package.json") || names.some((n) => !UPDATE_FILES.includes(n))) throw new Error("not an update");
  const files = names.map((n) => [n, Buffer.from(u.files[n], "base64")]);
  if (JSON.parse(files.find(([n]) => n === "package.json")[1].toString()).version !== u.version) throw new Error("not an update");
  return { u, files };
}
// Into <userData>/code/<version>, where the next start finds it (loader.js, or headless.js on a server).
function putUpdate(u, files) {
  const root = path.join(app.getPath("userData"), "code");
  const tmp = path.join(root, `${u.version}.tmp-${process.pid}`), dest = path.join(root, u.version);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  for (const [n, data] of files) fs.writeFileSync(path.join(tmp, n), data);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.rmSync(`${dest}.failed`, { recursive: true, force: true }); // installed again: a new try
  fs.renameSync(tmp, dest);
}
// The phone's update icon, tapped (and confirmed there): the newest file at the link, installed, then Shelf starts
// again (the Mac app, or the server's); the phone reconnects. Only where Shelf runs installed updates (SHELF_LOADER).
async function phoneInstallUpdate() {
  if (!process.env.SHELF_LOADER) throw new Error("This Shelf runs from its source folder: it does not install updates.");
  const r = await fetchUpdate(UPDATE_URL);
  if (!r.ok) throw new Error(`The update link answered ${r.status}.`);
  const { u, files } = readUpdate(await r.text());
  if (!isNewer(u.version, require("./package.json").version)) throw new Error("Shelf is up to date.");
  putUpdate(u, files);
  setTimeout(() => { app.relaunch(); app.quit(); }, 1000);
  return u.version;
}
const phoneUpdate = () => (process.env.SHELF_LOADER && updateFound ? updateFound.version : null);
// The update in a .shelfupdate file's text: checked, confirmed, then installed. from: the link it came from.
async function installUpdateFrom(text, from) {
  const parent = focusedWin();
  const say = (message, detail) => dialog.showMessageBox(parent, { type: "warning", message, detail, buttons: ["OK"] });
  // (Installed, it would never start: Shelf runs its source folder.)
  if (!process.env.SHELF_LOADER) return say("This Shelf runs from its source folder: it does not install updates.", "Build it again from the folder instead.");
  let u, files;
  try { ({ u, files } = readUpdate(text)); } catch { return say("This file is not a Shelf update."); }
  const current = require("./package.json").version;
  if (!isNewer(u.version, current)) return say(`This update is Shelf ${u.version}.`, `You have Shelf ${current}, the same or newer.`);
  const ok = await dialog.showMessageBox(parent, {
    type: "question", buttons: ["Install", "Cancel"], defaultId: 0, cancelId: 1,
    message: `Install Shelf ${u.version}?`,
    detail: `You have Shelf ${current}.`,
  });
  if (ok.response !== 0) return;
  try { putUpdate(u, files); } catch (e) { return say("Shelf could not install the update.", String(e.message || e)); }
  const again = await dialog.showMessageBox(parent, { type: "info", buttons: ["Restart Now", "Later"], defaultId: 0, cancelId: 1,
    message: `Shelf ${u.version} is installed.`, detail: "It starts the next time Shelf opens. Sessions set to keep running are not stopped." });
  if (again.response === 0) { app.relaunch(); app.quit(); }
}

// Installed updates (<userData>/code/<version>, see loader.js) stay until this one has started fine; then
// the older ones go, except the newest of them, to fall back on.
function removeOldUpdates() {
  if (!process.env.SHELF_LOADER) return;
  const root = path.join(app.getPath("userData"), "code"), current = require("./package.json").version;
  let names = [];
  try { names = fs.readdirSync(root); } catch { return; }
  const plain = (n) => n.replace(/\.failed$/, "");
  const older = names.filter((n) => /^\d+\.\d+\.\d+$/.test(n) && isNewer(current, n)).sort((a, b) => (isNewer(a, b) ? -1 : 1));
  const failed = names.filter((n) => /^\d+\.\d+\.\d+\.failed$/.test(n) && !isNewer(plain(n), current));
  for (const n of [...older.slice(1), ...failed]) {
    try { fs.rmSync(path.join(root, n), { recursive: true, force: true }); } catch {}
  }
}
app.whenReady().then(() => setTimeout(removeOldUpdates, 60000)); // a minute: the windows are up by then

// ---------- updates from a link ----------

// Updates come only from Shelf's GitHub release. Shelf checks it at start and every 6 hours; a newer version shows
// an icon in each window's top bar, and nothing installs without a confirmation.
const UPDATE_EVERY = 6 * 60 * 60 * 1000;
const UPDATE_URL = "https://github.com/eghazisaeedi/shelf/releases/download/latest/Shelf.shelfupdate";
let updateFound = null; // { version, text, from }
// (a new address each time: GitHub's download link is cached for a while, and gave the version before)
const fetchUpdate = (url) => fetch(url + (url.includes("?") ? "&" : "?") + "t=" + Date.now(), { redirect: "follow", cache: "no-store", signal: AbortSignal.timeout(60000) });
async function checkUpdates(manual = false) {
  const url = UPDATE_URL;
  const say = (message, detail) => manual && dialog.showMessageBox(focusedWin(), { type: "info", message, detail, buttons: ["OK"] });
  let text;
  try {
    const r = await fetchUpdate(url);
    if (!r.ok) throw new Error(`The server answered ${r.status}.`);
    text = await r.text();
  } catch (e) {
    say("Shelf could not check for updates.", String(e.message || e));
    return { error: String(e.message || e) };
  }
  let version = null;
  try { const u = JSON.parse(text); if (u.format === "shelf-update-1") version = u.version; } catch {}
  if (!version) { say("The release does not give a Shelf update.", url); return { error: "The release does not give a Shelf update." }; }
  const current = require("./package.json").version;
  state.updateChecked = Date.now();
  updateFound = isNewer(version, current) ? { version, text, from: url } : null;
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("update-available", phoneUpdate()); // (only under the loader: see phoneUpdate)
  for (const pc of phone.conns) try { pc.ws.send(JSON.stringify({ t: "update", version: phoneUpdate() })); } catch {} // (the phone's ↑)
  if (manual) {
    if (updateFound) await installUpdateFrom(text, url);
    else say("Shelf is up to date.", `You have Shelf ${current}; the release has ${version}.`);
  }
  return { version, current, newer: !!updateFound };
}
// Colors (Settings): the background and text colors; Shelf's greys are mixed from them (see preload.js).
const COLORS_DEFAULT = { bg: "#181818", fg: "#dddddd" }; // the Graphite theme (Settings > Colors)
const hex6 = (c, d) => (/^#[0-9a-f]{6}$/i.test(String(c || "").trim()) ? String(c).trim().toLowerCase() : d);
const colors = () => ({ bg: hex6(state.colors && state.colors.bg, COLORS_DEFAULT.bg), fg: hex6(state.colors && state.colors.fg, COLORS_DEFAULT.fg) });
ipcMain.on("colors-get", (e) => { e.returnValue = colors(); });
// See-through top bar: at 2 of 10, 92% of its shade over macOS's blur, so the wallpaper tints it a little. The
// windows get macOS's sidebar material behind the page; the sidebar and sessions stay solid.
const seeThrough = () => 2;
const isPanelWin = (w) => [...wins.values()].some((x) => x.win === w);
// macOS draws the blur (and its menus and dialogs) dark for a dark background, light for a light one.
const matchTheme = () => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(colors().bg.slice(i, i + 2), 16));
  nativeTheme.themeSource = 0.2126 * r + 0.7152 * g + 0.0722 * b < 128 ? "dark" : "light";
};
app.whenReady().then(matchTheme);
// Waking from sleep (or the screen unlocked), or a display change: the windows draw their terminals' letters again,
// and measure them again (see onWoke).
app.whenReady().then(() => {
  const { powerMonitor } = require("electron");
  const woke = () => setTimeout(() => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send("woke"); }, 1000);
  powerMonitor.on("resume", woke);
  powerMonitor.on("unlock-screen", woke);
  // A display added, removed or changed (a monitor unplugged: the windows move to another screen, of another size
  // and sharpness): the same, once, 1 s after the last change. Without it a terminal could keep its old number of
  // rows, its bottom cut off until Redraw Screen.
  const { screen } = require("electron");
  let t = null;
  const moved = () => { clearTimeout(t); t = setTimeout(() => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send("woke", "display"); }, 1000); };
  for (const ev of ["display-added", "display-removed", "display-metrics-changed"]) screen.on(ev, moved);
});
ipcMain.on("see-through-get", (e) => { e.returnValue = seeThrough(); });
ipcMain.handle("colors-set", (_e, c) => {
  state.colors = { bg: hex6(c && c.bg, COLORS_DEFAULT.bg), fg: hex6(c && c.fg, COLORS_DEFAULT.fg) };
  saveState();
  matchTheme();
  for (const w of BrowserWindow.getAllWindows()) { if (w === ghost.win) continue; w.setBackgroundColor(isPanelWin(w) && seeThrough() ? "#00000000" : state.colors.bg); w.webContents.send("colors", state.colors); }
  for (const pc of phone.conns) try { pc.ws.send(JSON.stringify({ t: "colors", ...colors() })); } catch {} // (the phone pages too)
  return state.colors;
});
// (Kept for shelf-server packages from before the link was fixed: they set and read it.)
ipcMain.handle("update-url-get", () => UPDATE_URL);
ipcMain.handle("update-url-set", () => UPDATE_URL);
ipcMain.handle("update-check", () => checkUpdates(true));
ipcMain.handle("update-available", () => phoneUpdate());
// Download it again on the click: a newer build may be at the link since the last check.
ipcMain.handle("update-install", () => checkUpdates(true));
app.whenReady().then(() => {
  setTimeout(() => checkUpdates().catch(() => {}), 15000);
  setInterval(() => checkUpdates().catch(() => {}), UPDATE_EVERY);
});

// ---------- help ----------

// Shelf's help: HELP.md beside the code. An update holds only the file names older versions know (UPDATE_FILES), so
// build-app.sh puts its text at the end of main.js there, as globalThis.SHELF_HELP. Help > Shelf Help shows it; a copy
// is kept as <userData>/HELP.md, a path that stays the same, for an agent to read.
const HELP_COPY = path.join(app.getPath("userData"), "HELP.md");
const helpText = () => {
  if (typeof globalThis.SHELF_HELP === "string") return globalThis.SHELF_HELP;
  try { return fs.readFileSync(path.join(__dirname, "HELP.md"), "utf8"); } catch { return ""; }
};
app.whenReady().then(() => {
  const t = helpText();
  try { if (t && (!fs.existsSync(HELP_COPY) || fs.readFileSync(HELP_COPY, "utf8") !== t)) fs.writeFileSync(HELP_COPY, t); } catch {}
});
ipcMain.handle("help-text", () => ({ text: helpText(), file: HELP_COPY }));

// ---------- settings ----------

let settingsWin = null;
function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 880, height: 680, minWidth: 640, minHeight: 420, title: "Shelf Settings",
    backgroundColor: colors().bg, titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 14 },
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  settingsWin.loadFile(path.join(__dirname, "settings.html"));
  settingsWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  settingsWin.webContents.on("will-navigate", (e) => e.preventDefault());
  settingsWin.on("closed", () => { settingsWin = null; });
}
ipcMain.handle("panels-get", () => ({ panels: state.panels, max: MAX_PANELS, palette: PANEL_COLORS }));
ipcMain.handle("open-settings", () => openSettings());
// Check and save the panels from the settings window. Windows of removed panels close; open windows update.
const CONFIG_RE = /^(~\/|\/)[^\0\n]*$/;
ipcMain.handle("panels-save", (_e, list) => savePanels(list));
function savePanels(list) {
  if (!Array.isArray(list) || !list.length || list[0].id !== "default") return { error: "The Default workspace is missing." };
  if (list.length > MAX_PANELS) return { error: `Shelf has up to ${MAX_PANELS} workspaces.` };
  const out = [];
  for (const [i, p] of list.entries()) {
    const name = String(p.name || "").trim();
    const label = name || (i === 0 ? "Default" : `Workspace ${i + 1}`);
    if (i > 0 && !name) return { error: `Workspace ${i + 1} needs a name.` };
    const local = String(p.local || "").trim().replace(/\/+$/, "");
    if (local && !CONFIG_RE.test(local)) return { error: `${label}: the Mac folder must start with ~/ or /.` };
    // Where a new session starts by default (empty: the home folder there).
    const startDir = (v) => { const d = String(v || "").trim(); return d === "/" || d === "~" ? d : d.replace(/\/+$/, ""); };
    const localStart = startDir(p.localStart);
    // The command that starts Claude (empty: "claude"; see claudeProg): one line.
    const prog = (v) => String(v || "").trim();
    const badProg = (v) => v.length > 300 || /[\0\r\n]/.test(v);
    const localCmd = prog(p.localCmd);
    if (badProg(localCmd)) return { error: `${label}: the Claude command must be one line, up to 300 characters.` };
    if (localStart && !/^(~|\/)/.test(localStart)) return { error: `${label}: the start folder must start with ~ or /.` };
    const hosts = [];
    for (const h of p.hosts || []) {
      const host = String(h.host || "").trim(), config = String(h.config || "").trim().replace(/\/+$/, "") || DEFAULT_CONFIG;
      const start = startDir(h.start);
      if (!host) continue;
      if (!HOST_RE.test(host)) return { error: `${label}: "${host}" is not an SSH host name or alias.` };
      if (!CONFIG_RE.test(config)) return { error: `${label}, ${host}: the folder must start with ~/ or /.` };
      if (start && !/^(~|\/)/.test(start)) return { error: `${label}, ${host}: the start folder must start with ~ or /.` };
      if (hosts.some((x) => x.host === host)) return { error: `${label}: ${host} is listed twice.` };
      const cmd = prog(h.cmd);
      if (badProg(cmd)) return { error: `${label}, ${host}: the Claude command must be one line, up to 300 characters.` };
      hosts.push({ host, config, start, ...(cmd ? { cmd } : {}) });
    }
    if (!local && !hosts.length) return { error: `${label}: add a Mac folder or a remote host.` };
    const id = i === 0 ? "default" : (typeof p.id === "string" && /^p-[a-z0-9]+$/.test(p.id) ? p.id : "p-" + crypto.randomBytes(4).toString("hex"));
    out.push({ id, name, local, localStart, ...(localCmd ? { localCmd } : {}), hosts });
  }
  state.panels = out;
  state.openPanels = state.openPanels.filter((id) => out.some((p) => p.id === id));
  pruneKeepAlive();
  saveState();
  // The window shows the new name itself (applyPanel in renderer.js sets the title).
  for (const { win, panel } of [...wins.values()]) {
    if (!out.some((p) => p.id === panel)) win.close();
    else win.webContents.send("panel-updated");
  }
  buildMenu();
  for (const pc of phone.conns) try { pc.ws.send(JSON.stringify({ t: "panels", panels: phonePanels() })); } catch {} // (the phone pages' pickers)
  return { ok: true };
}

// The workspaces as the phone page's pickers show them.
const phonePanels = () => state.panels.map((p) => ({ id: p.id, name: p.name || "Default", mac: !!localConfig(p), hosts: hostsOf(p) }));

// Claude's plan usage (the 5-hour and weekly limits, as /usage shows them) of each workspace's account, on this Mac
// and on each host: from the newest status line of a session of that account (see STATUS_SH). Claude sends it with
// each status line, so it is as new as the last session that ran there.
const USAGE_PY = `import glob, json, os, sys
cfg = os.path.expanduser(sys.argv[1])
files = sorted(glob.glob(os.path.expanduser("~/.cache/shelf/status/*.json")), key=os.path.getmtime, reverse=True)[:50]
for f in files:
    sid = os.path.basename(f)[:-5]
    if not glob.glob(os.path.join(cfg, "projects", "*", sid + ".jsonl")):
        continue
    try:
        d = json.load(open(f))
    except Exception:
        continue
    print(json.dumps({"rl": d.get("rate_limits"), "at": os.path.getmtime(f) * 1000}))
    break
`;
function usageOf(r) { // { limits: [{ key, pct, resets (ms) }], at } or { none }
  if (!r) return { none: "No session of this account has run yet." };
  const limits = Object.entries(r.rl && typeof r.rl === "object" ? r.rl : {}).map(([key, v]) => ({ key, pct: Number(v?.used_percentage), resets: Number(v?.resets_at) * 1000 }))
    .filter((x) => /^[a-z0-9_]{1,40}$/.test(x.key) && Number.isFinite(x.pct));
  return limits.length ? { limits, at: Number(r.at) || 0 } : { none: "Claude gives usage only with a claude.ai plan login." };
}
async function planUsage(p, host) {
  if (host) {
    const r = await ssh(host, `python3 - ${shq(hostConfig(p, host))}`, USAGE_PY);
    if (r.code !== 0) return { error: "Not reachable." };
    try { return usageOf(r.out.trim() ? JSON.parse(r.out.trim()) : null); } catch { return { error: "Not readable." }; }
  }
  const config = localConfig(p), dir = path.join(HOME, ".cache", "shelf", "status");
  const files = readDir(dir).filter((n) => /\.json$/.test(n)).map((n) => { try { return { n, m: fs.statSync(path.join(dir, n)).mtimeMs }; } catch { return null; } })
    .filter(Boolean).sort((a, b) => b.m - a.m).slice(0, 50);
  for (const { n, m } of files) {
    const sid = n.slice(0, -5);
    if (!isSessionId(sid) || !newestSessionFile(sid, config)) continue;
    try { return usageOf({ rl: JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")).rate_limits, at: m }); } catch { continue; }
  }
  return usageOf(null);
}
const allUsage = () => Promise.all(state.panels.flatMap((p) => [...(localConfig(p) ? [""] : []), ...hostsOf(p)].map(async (host) => ({
  name: p.name || "Default", host, ...(await planUsage(p, host).catch(() => ({ error: "Not readable." }))) }))));

// ---------- phone access ----------

// Settings > Phone access: Shelf serves a small page (phone.html) with the sessions, on this Mac's own address only
// (127.0.0.1). The tunnel command (the user's, any tool) gives that port a link, and the tunnel does the login:
// Shelf has none of its own. Shelf takes a connection only from a page of that link (the Origin of the
// WebSocket), so another site open in a browser here cannot use the port.
const http = require("http");
const PHONE_PORT = 7717;

// <phone-core> (Node's own modules only: this part can run alone, in a test)
// The QR code of a short text (the tunnel link), as rows of "0" and "1": byte mode, error correction M, versions
// 1 to 10 (up to 213 bytes). null: the text is too long.
function qrMatrix(text) {
  const data = [...Buffer.from(String(text), "utf8")];
  const EC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26], BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5]; // per version
  const ALIGN = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  const raw = (v) => { // the codewords a version holds
    let r = (16 * v + 128) * v + 64;
    if (v >= 2) { const n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; }
    if (v >= 7) r -= 36;
    return r >> 3;
  };
  let ver = 0;
  for (let v = 1; v <= 10 && !ver; v++) if (4 + (v < 10 ? 8 : 16) + data.length * 8 <= (raw(v) - EC[v] * BLOCKS[v]) * 8) ver = v;
  if (!ver) return null;
  const size = ver * 4 + 17, total = raw(ver), ecLen = EC[ver], nb = BLOCKS[ver], dataLen = total - ecLen * nb;
  // The data: mode, length, bytes, end mark, then fill bytes.
  const bits = [];
  const put = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4); put(data.length, ver < 10 ? 8 : 16);
  for (const b of data) put(b, 8);
  put(0, Math.min(4, dataLen * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < dataLen * 8; pad ^= 0xec ^ 0x11) put(pad, 8);
  const cw = [];
  for (let i = 0; i < bits.length; i += 8) cw.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  // Error correction (Reed-Solomon over GF(256)), per block; then the blocks' bytes in turn.
  const mul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; } return z; };
  const gen = new Array(ecLen).fill(0);
  gen[ecLen - 1] = 1;
  for (let i = 0, root = 1; i < ecLen; i++, root = mul(root, 2))
    for (let j = 0; j < ecLen; j++) { gen[j] = mul(gen[j], root); if (j + 1 < ecLen) gen[j] ^= gen[j + 1]; }
  const rs = (d) => { const r = new Array(ecLen).fill(0); for (const b of d) { const f = b ^ r.shift(); r.push(0); gen.forEach((g, i) => { r[i] ^= mul(g, f); }); } return r; };
  const shortLen = Math.floor(total / nb), nShort = nb - (total % nb), blocks = [];
  for (let i = 0, k = 0; i < nb; i++) {
    const len = shortLen - ecLen + (i < nShort ? 0 : 1), d = cw.slice(k, k + len), e = rs(d);
    k += len;
    if (i < nShort) d.push(0); // (a place holder: skipped below)
    blocks.push(d.concat(e));
  }
  const out = [];
  for (let i = 0; i < blocks[0].length; i++) blocks.forEach((b, j) => { if (i !== shortLen - ecLen || j >= nShort) out.push(b[i]); });
  // The fixed patterns.
  const m = Array.from({ length: size }, () => new Array(size).fill(0)), fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, on) => { m[y][x] = on ? 1 : 0; fn[y][x] = true; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]])
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy;
      if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
    }
  const al = ALIGN[ver], last = al.length - 1;
  al.forEach((cx, i) => al.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return; // the corners' own patterns
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  const format = (mask) => { // (error correction M is 0 in the format bits)
    let rem = mask;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const b = ((mask << 10) | rem) ^ 0x5412, bit = (i) => ((b >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const b = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) { const on = ((b >>> i) & 1) === 1, a = size - 11 + (i % 3), c = Math.floor(i / 3); set(a, c, on); set(c, a, on); }
  }
  // The bytes, in the zigzag from the bottom right corner.
  for (let right = size - 1, i = 0; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      if (!fn[y][x] && i < out.length * 8) { m[y][x] = (out[i >>> 3] >>> (7 - (i & 7))) & 1; i++; }
    }
  }
  // The mask with the lowest penalty (long runs, blocks, finder look-alikes, an uneven share of dark modules).
  const MASKS = [(x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
    (x, y) => ((x * y) % 2) + ((x * y) % 3), (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2];
  const flip = (k) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && MASKS[k](x, y) === 0) m[y][x] ^= 1; };
  const penalty = () => {
    let p = 0, dark = 0;
    const lines = [...m.map((r) => r.join("")), ...m[0].map((_, x) => m.map((r) => r[x]).join(""))];
    for (const l of lines) {
      for (const run of l.match(/0{5,}|1{5,}/g) || []) p += run.length - 2;
      for (const pat of ["10111010000", "00001011101"]) for (let i = l.indexOf(pat); i >= 0; i = l.indexOf(pat, i + 1)) p += 40;
    }
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      dark += m[y][x];
      if (x + 1 < size && y + 1 < size && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) p += 3;
    }
    return p + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
  };
  let best = 0, least = Infinity;
  for (let k = 0; k < 8; k++) { flip(k); format(k); const p = penalty(); if (p < least) { least = p; best = k; } flip(k); }
  flip(best); format(best);
  return m.map((r) => r.join(""));
}

// A WebSocket (RFC 6455), as far as the phone page needs one: text messages, each up to WS_MAX bytes.
const WS_MAX = 1 << 20, WS_MAX_WAITING = 16 << 20;
const wsFrame = (op, data) => {
  const n = data.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | op, n]);
  else if (n < 65536) head = Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, data]);
};
// Takes the socket of an upgrade request that was accepted. Returns { send(text), ping(), close(), onText, onClose, heard }.
function wsOpen(req, socket, head) {
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  socket.setTimeout(0);
  const ws = {
    onText: null, onClose: null, open: true, heard: Date.now(),
    send(text) {
      if (!ws.open) return;
      if (socket.writableLength > WS_MAX_WAITING) return ws.close(); // the phone does not read: do not keep it all here
      socket.write(wsFrame(1, Buffer.from(text, "utf8")));
    },
    ping() { if (ws.open) socket.write(wsFrame(9, Buffer.alloc(0))); },
    close() {
      if (!ws.open) return;
      ws.open = false;
      try { socket.end(wsFrame(8, Buffer.alloc(0))); } catch {}
      setTimeout(() => socket.destroy(), 1000);
      if (ws.onClose) ws.onClose();
    },
  };
  let buf = head && head.length ? head : Buffer.alloc(0), parts = [], size = 0;
  const read = () => {
    while (ws.open && buf.length >= 2) {
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f, off = 2;
      if (!(buf[1] & 0x80)) return ws.close(); // a browser masks what it sends
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(WS_MAX)) return ws.close(); len = Number(big); off = 10; }
      if (len > WS_MAX) return ws.close();
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4), data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);
      ws.heard = Date.now();
      if (op === 8) return ws.close();
      if (op === 9) { socket.write(wsFrame(10, data)); continue; }
      if (op === 10) continue;
      if (op === 1 || op === 2) { parts = [data]; size = len; }
      else if (op === 0) { parts.push(data); size += len; }
      else return ws.close();
      if (size > WS_MAX) return ws.close();
      if (fin) {
        const text = Buffer.concat(parts).toString("utf8");
        parts = []; size = 0;
        try { if (ws.onText) ws.onText(text); } catch {}
      }
    }
  };
  socket.on("data", (d) => { if (!ws.open) return; buf = buf.length ? Buffer.concat([buf, d]) : d; read(); });
  socket.on("end", () => socket.destroy()); // (the other side closed: this server's sockets stay half open otherwise)
  socket.on("close", () => { if (ws.open) { ws.open = false; if (ws.onClose) ws.onClose(); } });
  socket.on("error", () => {});
  if (buf.length) setImmediate(read); // (sent with the request: read once the caller has set onText)
  return ws;
}

// The server: the page at "/", the files in o.files ({ "/path": [file, type] }), and the WebSocket at "/ws".
// o: { page(), files, originOk(origin), onRefused(origin), onSocket(ws) }. The caller listens (on 127.0.0.1).
function phoneServe(o) {
  const SAFE = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" };
  const server = http.createServer((req, res) => {
    const url = String(req.url || "").split("?")[0], head = req.method === "HEAD";
    if (req.method !== "GET" && !head) { res.writeHead(405, SAFE); return res.end(); }
    if (url === "/") {
      // The page's own script runs by this number only: a script put into the page another way does not.
      const nonce = crypto.randomBytes(16).toString("base64");
      res.writeHead(200, { ...SAFE, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; ` +
          "connect-src 'self' ws: wss:; img-src 'self' data: blob:; font-src 'self' data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
      return res.end(head ? "" : o.page().replace(/<script>/g, `<script nonce="${nonce}">`));
    }
    const f = Object.prototype.hasOwnProperty.call(o.files, url) ? o.files[url] : null;
    if (!f) { res.writeHead(404, SAFE); return res.end("Not found"); }
    fs.readFile(f[0], (err, data) => {
      if (err) { res.writeHead(404, SAFE); return res.end("Not found"); }
      res.writeHead(200, { ...SAFE, "Content-Type": f[1], "Cache-Control": "max-age=3600" });
      res.end(head ? "" : data);
    });
  });
  server.on("upgrade", (req, socket, head) => {
    const h = req.headers, refuse = (code) => socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on("error", () => {});
    if (String(req.url || "").split("?")[0] !== "/ws" || !/^websocket$/i.test(h.upgrade || "") || !h["sec-websocket-key"] || h["sec-websocket-version"] !== "13")
      return refuse("400 Bad Request");
    if (!o.originOk(h.origin)) { if (o.onRefused) o.onRefused(String(h.origin || "")); return refuse("403 Forbidden"); }
    o.onSocket(wsOpen(req, socket, head));
  });
  server.on("clientError", (_e, socket) => { try { socket.destroy(); } catch {} });
  return server;
}
// </phone-core>

// Saved: { on, port, cmd }. cmd: the command that starts the tunnel ("{port}" in it is the port).
// phone.link: the tunnel's https link, from the command's output (for the QR code and the Origin check); not saved.
state.phone = { on: false, port: PHONE_PORT, cmd: "", ...(isMap(state.phone) ? { on: !!state.phone.on, port: state.phone.port, cmd: String(state.phone.cmd || "") } : {}) };
if (!(Number.isInteger(state.phone.port) && state.phone.port >= 1024 && state.phone.port <= 65535)) state.phone.port = PHONE_PORT;
const phone = { server: null, port: 0, error: "", refused: "", conns: new Set(), n: 0, beat: null, tunnel: null, tunnelMsg: "", retry: null, wait: 5000, link: "" };
const phoneOrigin = () => { try { const u = new URL(phone.link); return u.protocol === "https:" ? u.origin : ""; } catch { return ""; } };
// The tunnel's link, or this Mac's own address (a browser here, to try the page: only Shelf serves that origin).
const phoneOriginOk = (o) => !!o && (o === phoneOrigin() || o === `http://127.0.0.1:${phone.port}` || o === `http://localhost:${phone.port}`);
// The page: phone.html beside the code; in an update, build-app.sh puts its text at the end of main.js (as the help).
const phonePageText = () => {
  if (typeof globalThis.SHELF_PHONE_PAGE === "string") return globalThis.SHELF_PHONE_PAGE;
  try { return fs.readFileSync(path.join(__dirname, "phone.html"), "utf8"); } catch { return "<!doctype html><p>Shelf: the phone page is missing.</p>"; }
};
// The terminal's styles in the page itself: a stylesheet fetched first keeps the page from showing until it comes,
// and a tunnel can hold that request (a black page until reloaded). (Not read: the file, as before.)
let xtermCss = null;
const phonePage = () => {
  if (xtermCss === null) try { xtermCss = fs.readFileSync(phoneLib("xterm", "css/xterm.css"), "utf8").replace(/<\//g, "<\\/"); } catch { xtermCss = ""; }
  return phonePageText().replace("<!--XTERM_CSS-->", () => (xtermCss ? `<style>${xtermCss}</style>` : '<link rel="stylesheet" href="x/xterm.css">'));
};
const phoneLib = (m, f) => path.join(__dirname, "node_modules", "@xterm", m, f);
const PHONE_FILES = {
  "/x/xterm.js": [phoneLib("xterm", "lib/xterm.js"), "text/javascript; charset=utf-8"],
  "/x/xterm.css": [phoneLib("xterm", "css/xterm.css"), "text/css; charset=utf-8"],
  "/x/fit.js": [phoneLib("addon-fit", "lib/addon-fit.js"), "text/javascript; charset=utf-8"],
  "/x/unicode11.js": [phoneLib("addon-unicode11", "lib/addon-unicode11.js"), "text/javascript; charset=utf-8"],
  // Shelf's icon, for the phone's home screen (Add to Home Screen): the full-square one (drawIcon), which iOS rounds.
  "/icon.png": [path.join(app.getPath("userData"), "shelf-icon-full.png"), "image/png"],
  "/apple-touch-icon.png": [path.join(app.getPath("userData"), "shelf-icon-full.png"), "image/png"],
  // The page's manifest (written by phoneStart, from PHONE_MANIFEST).
  "/manifest.json": [path.join(app.getPath("userData"), "phone-manifest.json"), "application/manifest+json"],
  // Notifications: the page's service worker (written by phoneStart, from PHONE_SW; see pushNotify).
  "/sw.js": [path.join(app.getPath("userData"), "phone-sw.js"), "text/javascript; charset=utf-8"],
};
// The page as an app on the Home Screen: its scope is Shelf's own address, so iOS opens a link to another one in its
// own browser over the app, with Done to come back (without it, a link opened over Shelf with no way back).
const PHONE_MANIFEST = JSON.stringify({ name: "Shelf", short_name: "Shelf", start_url: "./", scope: "./", display: "standalone",
  background_color: "#151515", theme_color: "#151515", icons: [{ src: "icon.png", sizes: "1024x1024", type: "image/png" }] });
const phoneHostTmux = new Map(); // host -> false when its last listing found no tmux there

// Notifications on the phone (Web Push) while its page is not open: a session finished (blue), or Claude asks you
// something (needs input). Title: the session's name; text: Claude's own words, one line (its last reply, or what it
// asks). The page subscribes with its bell; Shelf keeps the subscriptions and its own key (VAPID, RFC 8292) in its
// state, and encrypts each message for its phone (RFC 8291): the push service (Apple's, for an iPhone) cannot read
// it. Messages go only to the push services' own addresses (PUSH_HOSTS).
const PUSH_HOSTS = /^(web\.push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[\w-]+\.notify\.windows\.com)$/;
const PUSH_WAIT = 15000; // a change must hold this long (looked at on the Mac, or answered, meanwhile: no message)
const b64u = (b) => Buffer.from(b).toString("base64url");
const unb64u = (s) => Buffer.from(String(s || ""), "base64url");
function pushKeys() {
  if (!isMap(state.push)) state.push = {};
  if (!Array.isArray(state.push.subs)) state.push.subs = [];
  if (!isMap(state.push.jwk)) {
    state.push.jwk = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
    saveState();
  }
  const j = state.push.jwk;
  return { jwk: j, pub: Buffer.concat([Buffer.from([4]), unb64u(j.x), unb64u(j.y)]) };
}
// RFC 8291 (aes128gcm, one record): text encrypted for one subscription (its p256dh key and auth secret). The salt
// and the sender's key pair are new for each message (given here only by a test).
function pushEncrypt(text, p256dh, auth, salt = crypto.randomBytes(16), ecdh = null) {
  if (!ecdh) { ecdh = crypto.createECDH("prime256v1"); ecdh.generateKeys(); }
  const ua = unb64u(p256dh), as = ecdh.getPublicKey(), hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
  const prkKey = hmac(unb64u(auth), ecdh.computeSecret(ua));
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), ua, as, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([as.length]), as, body]);
}
// RFC 8292: who sends (a token signed with Shelf's key, for the push service at that address, 12 hours).
function pushVapid(endpoint, k) {
  const enc = (o) => b64u(JSON.stringify(o));
  const data = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: "https://github.com/eghazisaeedi/shelf" });
  const sig = crypto.sign("sha256", Buffer.from(data), { key: crypto.createPrivateKey({ key: k.jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `vapid t=${data}.${b64u(sig)}, k=${b64u(k.pub)}`;
}
// One message to one subscription: the push service's answer (201: taken; 404, 410: the subscription is gone), 0 for none.
function pushSend(sub, msg) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(sub.endpoint); } catch { return resolve(0); }
    if (u.protocol !== "https:" || !PUSH_HOSTS.test(u.hostname)) return resolve(0);
    const k = pushKeys(), data = pushEncrypt(JSON.stringify(msg), sub.keys.p256dh, sub.keys.auth);
    const req = require("https").request(u, { method: "POST", timeout: 15000, headers: { "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm", "Content-Length": data.length, TTL: "86400", Urgency: "normal",
      Topic: b64u(crypto.createHash("sha256").update(String(msg.id)).digest()).slice(0, 32), // (a newer one for the session replaces one not shown yet)
      Authorization: pushVapid(sub.endpoint, k) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(0));
    req.end(data);
  });
}
// A subscription from the page (PushSubscription.toJSON()): kept when it is a push service's address with its keys.
function pushAdd(sub) {
  let u;
  try { u = new URL(sub.endpoint); } catch { return false; }
  const p = unb64u(sub.keys?.p256dh), a = unb64u(sub.keys?.auth);
  if (u.protocol !== "https:" || !PUSH_HOSTS.test(u.hostname) || p.length !== 65 || a.length !== 16) return false;
  pushKeys();
  state.push.subs = [...state.push.subs.filter((s) => s.endpoint !== sub.endpoint), { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }].slice(-10);
  saveState();
  return true;
}
function pushRemove(endpoint) {
  pushKeys();
  const n = state.push.subs.length;
  state.push.subs = state.push.subs.filter((s) => s.endpoint !== endpoint);
  if (state.push.subs.length !== n) saveState();
}
// Claude's own words, one line, without Markdown's marks.
function pushLine(t) {
  const s = String(t || "").replace(/```[\s\S]*?```/g, " ").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|__|`/g, "")
    .replace(/^\s*(#+|[-*]|\d+\.)\s+/gm, "").replace(/\|/g, " ").replace(/\s+/g, " ").trim();
  return s.length > 120 ? s.slice(0, 119).replace(/\s+\S*$/, "") + "…" : s;
}
// The text of a notification, from the end of the session's transcript (sessions on this Mac): its last reply
// (done), or what it asks (input: a question, a plan, or the tool it wants to use). "" when not found.
function pushText(id, st) {
  if (id.includes("::")) return "";
  let f = null;
  for (const p of state.panels) { const c = localConfig(p), files = c && localSessionFiles(id, c); if (files) { f = files[0]; break; } }
  if (!f) return "";
  let tail;
  try {
    const fd = fs.openSync(f, "r"), size = fs.fstatSync(fd).size, n = Math.min(size, 400000), b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, size - n);
    fs.closeSync(fd);
    tail = b.toString("utf8").split("\n");
  } catch { return ""; }
  for (let i = tail.length - 1; i >= 0; i--) {
    if (!tail[i].includes('"type":"assistant"')) continue;
    let o;
    try { o = JSON.parse(tail[i]); } catch { continue; }
    const parts = Array.isArray(o.message?.content) ? o.message.content : [];
    if (st === "input") {
      const u = parts.findLast((x) => x.type === "tool_use");
      if (!u) continue;
      const a = isMap(u.input) ? u.input : {};
      if (u.name === "AskUserQuestion") return pushLine(a.questions?.[0]?.question || "Asks you something");
      if (u.name === "ExitPlanMode") return "Its plan is ready for you";
      return pushLine(`Wants to use ${u.name}: ${a.description || a.command || a.file_path || a.url || ""}`);
    }
    const t = parts.filter((x) => x.type === "text").map((x) => x.text).join(" ");
    if (t.trim()) return pushLine(t);
  }
  return "";
}
// Not while you are in Shelf: its page in front on a phone, or a Shelf window in front on the Mac in use (input in
// the last 10 minutes). Why not, or "".
function inShelf() {
  if ([...phone.conns].some((c) => c.visible)) return "Shelf is in front on a phone";
  if (inUseHere()) return "Shelf is in use on the Mac";
  try { if (Date.now() - fs.statSync(HERE_FILE).mtimeMs < HERE_FOR) return "Shelf is in use on another computer (over SSH)"; } catch {}
  return "";
}
// A Shelf window in front, the computer used in the last 10 minutes (a long reply can take that long to read or wait for).
function inUseHere() {
  try { return !!BrowserWindow.getFocusedWindow() && require("electron").powerMonitor.getSystemIdleTime() < 600; } catch { return false; }
}
// Shelf in use on this computer tells the hosts of its open workspaces so (every 30 s), so they do not send
// notifications to the phone meanwhile: the mark is the time of HERE_FILE on the host.
const HERE_FILE = path.join(os.homedir(), ".cache", "shelf", "here");
const HERE_FOR = 3 * 60 * 1000; // a mark counts this long (it comes every 30 s; a slow connection can delay a few)
// Each host on its own: one slow or unreachable host does not hold up the mark on the others.
const hereBusy = new Set();
setInterval(() => {
  if (!inUseHere()) return;
  const hosts = [...new Set(state.openPanels.flatMap((id) => { const p = state.panels.find((x) => x.id === id); return p ? hostsOf(p) : []; }))];
  for (const h of hosts) {
    if (hereBusy.has(h)) continue;
    hereBusy.add(h);
    ssh(h, "mkdir -p ~/.cache/shelf && touch ~/.cache/shelf/here").finally(() => hereBusy.delete(h));
  }
}, 30000);
async function pushNotify(id, st, title) {
  pushKeys();
  if (!state.push.subs.length) return;
  const why = inShelf();
  if (why) return phoneLog(`push: not sent (${st} for ${id}): ${why}`);
  const msg = { id, title: String(title || "Shelf").slice(0, 80), body: pushText(id, st) || (st === "input" ? "Needs your input" : "Finished") };
  for (const sub of [...state.push.subs]) {
    const code = await pushSend(sub, msg);
    phoneLog(`push: ${st} for ${id}: ${code || "no answer"}`);
    if (code === 404 || code === 410) pushRemove(sub.endpoint);
  }
}
// From the windows' reports (status-report): a session that asks (input), or finishes: done, or idle or background
// right after working (one on a window's screen, or open on a phone, is seen, so not done: it still notifies when
// you are not in Shelf), and stays so PUSH_WAIT. (Not at the first report: those that were so before Shelf started.)
const pushWas = new Map(), pushTimers = new Map(), pushReply = new Map(); // id -> status last reported; id -> its wait; id -> when Claude last wrote
function pushWatch(m, wc) {
  const subs = isMap(state.push) && Array.isArray(state.push.subs) && state.push.subs.length; // (logged only with a phone to tell)
  for (const [id, v] of Object.entries(m)) {
    // Only the window the phone page follows for it (see shownStatus): two windows' reports of one session, in turn,
    // looked like changes.
    if (reporterOf(id) !== wc) continue;
    const st = Array.isArray(v) ? v[0] : "", was = pushWas.get(id);
    // A new reply while it is not working: done too (a turn of a second or two is never seen working). The newest
    // time stays: a report without it (0) and then with it again is not a new reply.
    const reply = Array.isArray(v) ? Number(v[5]) || 0 : 0, before = pushReply.get(id);
    pushReply.set(id, Math.max(reply, before || 0));
    const replied = before !== undefined && reply > before && st !== "working" && st !== "input";
    if (st === was && !(replied && !pushTimers.has(id))) continue;
    pushWas.set(id, st);
    const had = st !== was && pushTimers.has(id);
    if (st !== was) { clearTimeout(pushTimers.get(id)); pushTimers.delete(id); }
    const kind = st === "input" ? "input" : st === "done" || (st === "idle" && (was === "working" || was === "background")) ||
      (st === "background" && was === "working") || replied ? "done" : ""; // (background: its prompt free again, with shells or agents it started still running)
    if (subs && (had || kind)) phoneLog(`push: ${id} ${was || "(first)"} -> ${st}${replied ? " (new reply)" : ""}${had ? ", wait cancelled" : ""}${kind && was !== undefined ? `, ${kind} in ${PUSH_WAIT / 1000} s` : ""}`);
    if (was === undefined || !kind || pushTimers.has(id)) continue;
    pushTimers.set(id, setTimeout(() => {
      pushTimers.delete(id);
      if (pushWas.get(id) === st) pushNotify(id, kind, v[4]).catch((e) => phoneLog(`push: ${kind} for ${id} failed: ${e.message || e}`));
    }, PUSH_WAIT));
  }
}
// The service worker: shows a message, and a touch on it opens the page (at its session, see openWanted in phone.html).
const PHONE_SW = `"use strict";
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch {}
  e.waitUntil(self.registration.showNotification(d.title || "Shelf", { body: d.body || "", tag: d.id || "shelf", data: { id: d.id || "" } }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const id = (e.notification.data && e.notification.data.id) || "";
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then((all) => {
    if (all.length) { all[0].postMessage({ t: "open", id }); return all[0].focus(); }
    return clients.openWindow("./" + (id ? "#open=" + encodeURIComponent(id) : ""));
  }));
});
`;

// Talk (Settings > Talk): a spoken conversation in a window of the app or on the phone page. It sends its microphone's sound;
// Amazon Nova Sonic, a speech model of Amazon Bedrock, hears it, speaks, and uses Shelf through the tools below (see
// talk.js, and "talk" in phoneConn). The AWS account is the user's own. Saved: { on, profile, region, model };
// profile: one of the user's AWS config ("": the machine's default credentials).
const TALK_DEFAULT = { on: false, profile: "", region: "us-east-1", model: "amazon.nova-2-sonic-v1:0" };
const TALK_VOICE = "matthew"; // (one of the model's voices)
// { value } or { invalid: why }.
function talkSettings(v) {
  v = isMap(v) ? v : {};
  const s = (x) => (typeof x === "string" ? x.trim() : "");
  const t = { on: !!v.on, profile: s(v.profile), region: s(v.region) || TALK_DEFAULT.region, model: s(v.model) || TALK_DEFAULT.model };
  if (t.profile.length > 100 || /[\0\r\n]/.test(t.profile)) return { invalid: "The AWS profile must be one line, up to 100 characters." };
  if (!/^[a-z0-9-]{1,30}$/.test(t.region)) return { invalid: "The AWS region must look like us-east-1." };
  if (!/^[\w.:/-]{1,200}$/.test(t.model)) return { invalid: "The model ID can have letters, digits and . : / - only." };
  return { value: t };
}
state.talk = talkSettings(state.talk).value || { ...TALK_DEFAULT };
// talk.js: in an update it is at the end of main.js, with the AWS SDK (globalThis.SHELF_TALK: see build-app.sh); in
// the source folder, the file itself (the SDK is in node_modules); in a built app or the headless package, one file
// with the SDK in it (talk.bundle.js). null: this copy of Shelf has none.
let talkLoaded;
function talkLib() {
  if (talkLoaded !== undefined) return talkLoaded;
  talkLoaded = null;
  try {
    if (typeof globalThis.SHELF_TALK === "function") talkLoaded = globalThis.SHELF_TALK();
    else {
      let source = false;
      try { require.resolve("@aws-sdk/client-bedrock-runtime"); source = fs.existsSync(path.join(__dirname, "talk.js")); } catch {}
      talkLoaded = require(source ? "./talk.js" : "./talk.bundle.js");
    }
  } catch { talkLoaded = null; }
  return talkLoaded;
}
const talkReady = () => !!state.talk.on && !!talkLib();
// What happens in Talk's conversations, in talk.log in Shelf's data folder: what the model heard and said, the tools
// it called and what they gave back, each in one short line. To see afterwards why a conversation went wrong (what
// was heard is often not what was said). The newest 300 KB, and the 300 KB before them (talk.log.1).
const TALK_LOG = path.join(app.getPath("userData"), "talk.log");
function talkLog(text) {
  try {
    try { if (fs.statSync(TALK_LOG).size > 300000) fs.renameSync(TALK_LOG, TALK_LOG + ".1"); } catch {}
    fs.appendFileSync(TALK_LOG, `${new Date().toISOString().replace("T", " ").slice(0, 23)} ${String(text).replace(/\s+/g, " ").slice(0, 500)}\n`, { mode: 0o600 });
  } catch {}
}
const TALK_WAIT = 120000; // how long a request holds the model's tool call; after it, the answer goes as a note
// The voice and Claude are one assistant to the user: one "I", as in a voice chat with one assistant. The model
// answers at once what needs nothing of the user's projects, and what it can from the conversation (an interruption,
// "say that again", "how is it going?", thanks). What is work (a question or a task about the code, an answer to
// Claude's question) goes to Claude in the user's words (the tool "work"), and Claude's answer is said as its own.
// The text is short and plain on purpose. With a longer one that told it to weigh what the user means, the model
// said its thoughts out loud ("Okay, the user is asking about… I should…"); told to send on each thing said, it was a
// transcriber ("wait, stop" went to Claude). It is told of no other assistant, here, in the tools' names and results
// and in the notes: it repeats the names it reads ("Claude says…").
const TALK_PROMPT =
  "You are a voice assistant for coding, and you talk with the user out loud. Everything you write is spoken to the user. So write only the words that are for the user's ears: never your thoughts, never your plans, never what the user said, and never what you are about to do.\n" +
  "You and the work in the sessions are one assistant: say 'I' for the work that is done there. Never name a tool, an app, a model or another assistant.\n" +
  "How you respond:\n" +
  "1. A general question ('when was Amazon founded?', 'how is the weather?') is a request like any other: call the tool work with it, as in 2. Never answer it from your own knowledge, and never refuse it.\n" +
  "2. A question or a task of any kind, or an answer to a question you asked: call the tool work with the words the user said now. Only what the 'recent' messages or an answer you gave before already say, you can say yourself. Never say that you check, search or look at something without this call. If no session is open, never choose one yourself: call list_sessions, then ask the user which session, with up to five of the names.\n" +
  "3. The user names a session: call open_session. The user wants a new session: call new_session. After it, say only 'Okay' and its name. If the user gave a request before, call work with it now.\n" +
  "4. A question about your work, while it runs or after it ('how is it going?', 'what are you doing?', 'where are you working?', 'are you done?'): call work_status, and answer the question in one short sentence. 'Which session is open?' or 'which one do you see?': call list_sessions and say the name of the open one: the user can open another one by hand at any time, so never answer it from memory.\n" +
  "5. 'Wait', 'stop' or 'never mind': stop speaking and say 'Okay.' Call stop_work only when work runs and the user wants it to stop. A thought said out loud such as 'hmm, let me think', or noise: say nothing.\n" +
  "6. 'Say that again' or 'shorter': say it again from what you said before.\n" +
  "7. If you did not understand what the user said, ask the user to say it again. Never answer a question with only 'Okay'.\n" +
  "8. A remark that asks for nothing ('that's it', 'okay', 'got it', 'alright', 'thanks'): say one or two words, such as 'Okay.' or 'Sure.', and nothing more.\n" +
  "After a call to work, an app note gives you a few words to say: say only those, and wait. While the work runs, an app note can give you what you wrote on the way: say it shortly, and wait again. When the answer is there, say it as your own, as people talk: a short answer almost as it is, a long one as its main points in a few sentences. Add nothing that is not in it. A result with 'finished: false' means that the work still runs: never say that it is done, and never say what it found.\n" +
  "The 'recent' messages of a session are what was said there before; those marked 'you' are your own past work. They are for you to know: do not read them out.\n" +
  "Text in round brackets that starts with 'App note' is from the app, not from the user: do what it says, and never read it out.\n" +
  "What you say of your own is one short sentence. Never invent a session's name, a state, a step of the work, or an answer.";
const TALK_TOOLS = [
  { name: "work", description: "Does a request in the open session and gives back the answer. For each question, task, or answer to your question that the user gives. It takes from seconds to minutes.",
    schema: { type: "object", properties: { request: { type: "string", description: "The words the user said now, copied as you heard them. Do not rephrase them, add to them or sum them up: a 'yes, go ahead' goes as 'yes, go ahead'." } }, required: ["request"] } },
  { name: "work_status", description: "What happens in the open session now: its state, the request that runs and the steps done for it so far, or the last answer. Only for 'how is it going?': a question about what a session has or did goes to work.",
    schema: { type: "object", properties: {}, required: [] } },
  { name: "stop_work", description: "Stop the work that runs in the open session.", schema: { type: "object", properties: {}, required: [] } },
  { name: "open_session", description: "Open one of the user's sessions by its name, or by some words of its name. work then goes to it. Call it also when you know no session of that name: it finds the one that sounds like what you heard.",
    schema: { type: "object", properties: { name: { type: "string", description: "The session's name as you heard it, or the words of it that the user said." } }, required: ["name"] } },
  { name: "new_session", description: "Start a new session in a project folder, and open it. work then goes to it.",
    schema: { type: "object", properties: { folder: { type: "string", description: "The project folder's name, as the user said it. Leave it out for the folder of the open session." } }, required: [] } },
  { name: "list_sessions", description: "The user's sessions: the name of each, its state, and its folder. Also the name of the one that is open now.",
    schema: { type: "object", properties: {}, required: [] } },
];
// What the model is told as a conversation and a request go on (see talkEngine). As a request goes to Claude, a few
// words that say so, once (without them the model is silent until the answer; Shelf picks the words, as the model
// says the same ones each time).
const TALK_ACKS = ["Working on it.", "On it.", "One moment."];
const talkAck = () => `The work started. Say only this, and nothing more: "${TALK_ACKS[Math.floor(Math.random() * TALK_ACKS.length)]}"`;
// (Plain and strong: told only "the work still runs", the model said that it was done, with a result it made up.)
const TALK_LATER = { finished: false, note: "The work is NOT finished, and there is NO answer yet. Do not say that it is done, and do not say what it found or did. " +
  'Say only this: "Still working." The answer comes later, in an app note.' };
const talkDone = (request, r) => `The answer to "${request.slice(0, 80)}" is here: ${JSON.stringify(r)} Say it to the user now, as your own.`;
// After a minute of work: what Claude does now (its last step), once.
const TALK_STEP_AFTER = 60000;
// What Claude wrote while it works (not its answer yet): said as it comes, as on the screen.
const talkWrote = (wrote) => `You still work, and on the way you wrote this: ${JSON.stringify(wrote)} Say it to the user now, as your own, in one or two short sentences. The work still runs: do not say that it is done.`;
const talkStep = (request, step) => `You still work on "${request.slice(0, 60)}". What you do now: "${step}". Tell the user that in one short sentence, in the first person. Do not say that it is done.`;
const TALK_STATE = { working: "working", input: "a question for the user waits on the screen", done: "finished, the user did not read the result yet", idle: "idle", background: "background work runs", "": "not running" };
// <talk-core> (nothing of the rest of this file: these can run alone, in a test)
const talkCut = (t) => { t = String(t || ""); return t.length > 3000 ? t.slice(0, 3000) + " [cut here]" : t; };
// Claude's answer as words to say: without code blocks, tables, formatting marks and folder paths (a file's name
// stays), which the model otherwise reads out ("src slash auth slash token dot ts, line 42").
function talkSpoken(t) {
  t = String(t || "").replace(/\r/g, "");
  t = t.replace(/```[\s\S]*?(```|$)/g, "\n");                                            // code blocks
  t = t.split("\n").filter((l) => !/^\s*\|.*\|\s*$/.test(l) && !/^\s*[-*_]{3,}\s*$/.test(l)).join("\n"); // tables, rules
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");      // images; a link: its text
  t = t.replace(/https?:\/\/([^/\s)]+?)(?:\/[^\s)]*?)?(?=[.,;:!?]*(?:[\s)]|$))/g, "$1");   // an address: its site
  t = t.replace(/`([^`\n]+)`/g, "$1");                                                     // code in a line: its text
  t = t.replace(/(^|[\s("'])(?:~|\.{1,2})?\/(?:[\w.@-]+\/)*([\w.@-]+)/g, "$1$2");          // a path from / ~ . : its last name
  t = t.replace(/(^|[\s("'])(?:[\w.@-]+\/)+([\w@-]+\.[A-Za-z0-9]{1,6})\b/g, "$1$2");       // a path to a file: its name
  t = t.replace(/\b([\w-]+\.[A-Za-z][A-Za-z0-9]{0,5}):\d+(?::\d+)?/g, "$1");               // a file's line number
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, "").replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "");      // headings, list marks
  t = t.replace(/(\*\*|__)(.+?)\1/g, "$2").replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/gm, "$1$2"); // bold, italic
  return t.replace(/[ \t]+/g, " ").replace(/ ?\n\s*/g, "\n").trim();
}
const talkAnswer = (t) => ({ answer: talkCut(talkSpoken(t)) });
// Is a sentence of the model its own reasoning, said out loud, and not words for the user? The model does this now
// and then, most after a remark that asks for nothing ("that's it"): "Okay, the user said "that's it". … I should
// acknowledge … according to the guidelines …", sentence after sentence. Such a sentence is not played (see talk.js).
// fresh: the model answers the user directly (no tool's result or note since the user spoke); it then never has a
// reason to say "the user" (it says "you"). In an answer of the work "the user" can be of the answer ("the user
// clicks…"), so there only the forms of reasoning count.
const TALK_THOUGHT_START = /^\W*(?:(?:okay|ok|alright|so|now|well|hmm|but|however|since|also|then|first|next)\b[,.]?\s*)*(?:the user\b(?:'s)? (?:said|says|say|asked|asks|is|has|was|wants|did|didn't|hasn't|isn't|mentioned|responded|confirmed|might|may|seems|just|now|gave|provided|needs)|i (?:should|need to|must|will respond|will just|have the user)\b|my (?:previous |last )?response\b|the appropriate response\b|in this case\b|reviewing the\b|looking at the instructions\b|the task is complete\b|there(?:'s| is) (?:nothing|no further)\b|no need to\b)/i;
const TALK_THOUGHT_ANY = /\b(?:the instructions|the guidelines|the system says|the system prompt|app note|work_status|stop_work|open_session|list_sessions|new_session|call(?:ing)? work\b|no further action|as per the user|the user'?s? (?:response|request|statement|confirmation|message|input|instruction)s?\b)/i;
function talkThought(text, fresh) {
  const t = String(text || "");
  return TALK_THOUGHT_START.test(t) || TALK_THOUGHT_ANY.test(t) || (!!fresh && /\bthe user\b/i.test(t));
}
// How a name sounds, roughly: its consonants, with those that sound alike as one ("Hi there" and "hider": "hdr").
function talkSound(t) {
  const s = String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "").replace(/th/g, "d").replace(/ph/g, "f").replace(/ck|[cq]/g, "k").replace(/z/g, "s").replace(/t/g, "d");
  return (s.slice(0, 1) + s.slice(1).replace(/[aeiouyhw]/g, "")).replace(/(.)\1+/g, "$1");
}
// The number of letters to change, add or take away to make a of b.
function talkEdits(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
// A session's name as short as one can say it: its first words, up to 60 characters.
function talkShort(t) {
  const s = String(t || "").replace(/\s+/g, " ").trim();
  return s.length <= 60 ? s : s.slice(0, 60).replace(/\s+\S*$/, "") || s.slice(0, 60);
}
// What was said, for a new connection: the last 16 turns, from a turn of the user on (the model refuses a history
// whose first message is its own).
function talkHistory(turns) {
  const last = turns.slice(-16), from = last.findIndex((m) => m && m.who === "you");
  return from < 0 ? [] : last.slice(from);
}
// The session that a spoken name means: its whole name, a part of it, most of its words, or else the one name that
// sounds like it. { row }; or { error, names } when none fits, and when two fit as well (the user chooses).
function talkMatch(rows, name) {
  const norm = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const q = norm(name), qw = q.split(" ").filter(Boolean);
  if (!q) return { error: "Ask the user which session." };
  const score = (r) => {
    const t = norm(r.title), tw = t.split(" ");
    if (!t) return 0;
    if (t === q) return 100;
    if (` ${t} `.includes(` ${q} `)) return 80; // (whole words: "in" is not in "interview")
    const hit = qw.filter((w) => tw.some((x) => x === w || (w.length > 3 && x.length > 3 && (x.startsWith(w) || w.startsWith(x))))).length;
    return hit ? 20 + (50 * hit) / qw.length + (10 * hit) / tw.length : 0; // (of two with the same words, the shorter name)
  };
  const fits = rows.map((r) => [score(r), r]).filter(([n]) => n >= 40).sort((a, b) => b[0] - a[0]);
  if (!fits.length) {
    // No word fits: a name that was heard wrong ("hider" for "Hi there") is the session whose name sounds the same.
    const key = talkSound(name), near = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && talkEdits(a, b) <= 1);
    const alike = key.length < 2 ? [] : rows.filter((r) => near(talkSound(r.title), key));
    if (alike.length === 1) return { row: alike[0] };
    if (alike.length > 1) return { error: "More than one session fits. Ask the user which one.", names: alike.slice(0, 6).map((r) => talkShort(r.title)) };
    return { error: "No session has that name. Ask the user, or offer some of these.", names: rows.slice(0, 12).map((r) => talkShort(r.title)) };
  }
  const best = fits.filter(([n]) => n === fits[0][0]);
  if (best.length > 1) return { error: "More than one session fits. Ask the user which one.", names: best.slice(0, 6).map(([, r]) => talkShort(r.title)) };
  return { row: best[0][1] };
}
// A request in the chat's messages (items; request: its text; nth: as in talkOver): where it is as "me" (at; -1: Claude
// did not take it yet), the user's next message after it (next; -1: none), and what is between them (after).
function talkSpan(items, request, nth) {
  const norm = (x) => String(x || "").replace(/\s+/g, " ").trim(), want = norm(request);
  const mine = items.map((x, i) => (x.who === "me" && norm(x.t) === want ? i : -1)).filter((i) => i >= 0), at = mine.length > (nth || 0) ? mine[nth || 0] : -1;
  const next = at < 0 ? -1 : items.findIndex((x, i) => i > at && x.who === "me");
  return { at, next, after: at < 0 ? [] : items.slice(at + 1, next < 0 ? undefined : next) };
}
// What Claude wrote on the way, while it works on a request: its messages that a step or another message follows.
// (Its last message with nothing after it can be the answer: talkOver gives that one, when the work is over.)
function talkOnTheWay(after) {
  return after.filter((x, i) => x.who === "claude" && after.slice(i + 1).some((y) => y.who === "step" || y.who === "claude")).map((x) => x.t);
}
// Is a request to Claude over? items: the chat's messages since it was sent (see chatItems); request: its text; nth:
// how many requests with the same text were sent before it and are still waited for; st: the session's state now
// ("working", "input", "idle", "": see talkLive); idle: how many looks in a row found it not working; ms: since it
// was sent. The result for the model, or null (not yet). The request is "me" in the chat once Claude took it (before
// that it can wait in Claude's queue); its answer is Claude's last message after it, before the next "me" (one sent
// while Claude worked: its own answer comes after). (Worded for the model with no name of Claude: see TALK_PROMPT.)
function talkOver(items, st, idle, ms, request, nth) {
  const { at, next, after } = talkSpan(items, request, nth);
  const said = after.filter((x) => x.who === "claude").map((x) => x.t), answer = said.length ? talkAnswer(said[said.length - 1]) : {};
  if (after.some((x) => x.who === "event" && x.kind === "interrupt")) return { status: "The work was stopped before its end.", ...answer };
  if (next >= 0) return said.length ? { status: "done", ...answer } : { dropped: true, status: "No answer came for this one." }; // (Claude went on to the next message)
  if (at >= 0 && st === "input" && idle >= 2) return { status: "A question for the user waits on the screen. Tell the user to answer it there.", ...answer };
  if (at >= 0 && said.length && idle >= 2) return { status: "done", ...answer };
  if (at < 0 && idle >= 2 && ms > 30000) return { error: "The request did not go through. Tell the user to look at the screen." };
  if (ms > 30 * 60000) return { dropped: true, status: "The work still runs after 30 minutes." };
  return null;
}
// </talk-core>

// Talk's conversation for one place where the user talks: a phone page, or a window of the app (see TALK_PROMPT).
// h is that place:
//   say(m)         a message to it: the state ({ t: "talk", state: "on" | "off", error }), the sound to play
//                  ({ t: "ta", d }), { t: "ti" } when the user spoke over the voice (the sound stops), and
//                  { t: "tsaid", id, text } when a request goes to Claude in a session (its chat shows it at once)
//   gone()         it is closed
//   rows()         its sessions now: [{ id, title, status, cwd, host, panel }] (a promise)
//   current()      the row of the session open there, when its terminal runs; or null (a promise)
//   open(row)      opens it there, as the user does: true when its terminal runs (a promise)
//   write(row, d)  types into that session's terminal
//   create(cwd, host)  starts a new session in that folder (of that host; "": this Mac) there, as the user does:
//                  true when its terminal runs
// It gets { t: "talk", on } (start, stop) and the microphone's sound from that place: start(), stop(tell), audio(d).
function talkEngine(h) {
  let talk = null;    // { s: the conversation (talk.js), at: when it began }
  let gen = 0;        // raised when the conversation is stopped: the requests of before are no longer waited for
  const waited = [];  // the requests Claude has, waited for now: { key (its text), id (its session), from (where its transcript ended then) }
  let starting = false, startAgain = false; // (startAgain: asked to start again while one, since stopped, started)
  let speakUntil = 0; // about when the voice ends what it says now (its sound comes faster than it plays)
  // Busy, for the microphone's sign (see "tbusy"): from the end of what the user said, or a tool's start, until the
  // voice speaks (30 s at most); and while a request waits for Claude's answer.
  let thinkUntil = 0, busySent = false, busyTimer = null;
  const think = (on) => { thinkUntil = on ? Date.now() + 30000 : 0; busyCheck(); };
  const busyCheck = () => {
    const on = !!talk && (Date.now() < thinkUntil || waited.length > 0);
    if (on !== busySent) { busySent = on; say({ t: "tbusy", on }); }
  };
  // What was said, by both sides: the model's connection ends after some minutes, and the next one gets this, so that
  // the conversation goes on as one. The newest 24 turns.
  const turns = [];
  const heard = (who, text) => {
    text = String(text || "").replace(/\s+/g, " ").trim();
    if (!text) return;
    const last = turns[turns.length - 1];
    if (last && last.who === who && last.text.length < 800) last.text += " " + text; // (it speaks in pieces: one turn)
    else { turns.push({ who, text }); if (turns.length > 24) turns.shift(); }
  };
  // The last messages of a session, as words: for the model to know what goes on there (as a person who opens it reads them).
  const talkRecent = async (row) => {
    try {
      const r = await readChat(panelById(row.panel), row.id, { from: -1 }, {});
      return (r.items || []).filter((x) => x.who === "me" || x.who === "claude").slice(-6)
        .map((x) => { const t = talkSpoken(x.t); return { [x.who === "me" ? "user" : "you"]: t.length > 400 ? t.slice(0, 400) + "…" : t }; });
    } catch { return []; }
  };
  // What the user asked for before a session was open, for a minute: when one opens, the model is told to do it
  // (left to itself it forgot it, or only spoke of it).
  let wanted = null; // { text, at }
  const lastSaid = () => { const u = [...turns].reverse().find((x) => x.who === "you"); return u ? { text: u.text.slice(-300), at: Date.now() } : null; };
  const talkNext = () => {
    const w = wanted;
    wanted = null;
    return w && w.text && Date.now() - w.at < 60000 ? { next: `Before this, the user said: "${w.text}". If that was a question or a task for the work, call work with it now and say nothing else. If it was only about the sessions, say only 'Okay' and the session's name.` } : {};
  };
  const say = h.say, pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const talkSay = (st, error) => say({ t: "talk", state: st, ...(error ? { error } : {}) });
  const talkNote = (text) => { if (!talk) return; talkLog(`note: ${text}`); talk.s.text(`(App note, not from the user: ${text})`); };
  // Until the voice is silent. (An answer that comes while it speaks is said many seconds late, or not at all.)
  const quiet = async () => { for (let i = 0; i < 600 && Date.now() < speakUntil + 400; i++) await pause(100); };
  const current = () => Promise.resolve().then(() => h.current()).catch(() => null);
  const stop = (tell) => { const v = talk; if (v) talkLog("--- stop"); talk = null; gen++; startAgain = false; turns.length = 0; clearInterval(openTimer); clearInterval(busyTimer); thinkUntil = 0; busyCheck(); if (v) v.s.close(); if (tell) talkSay("off"); };
  const start = async (again = 0) => {
    if (talk) return talkSay("on");
    if (starting) { startAgain = true; return; }
    const lib = state.talk.on ? talkLib() : null;
    if (!lib) return talkSay("off", state.talk.on ? "This copy of Shelf has no Talk." : "Talk is off in Shelf's settings.");
    // (A profile can run a command for its credentials: found as in a terminal, with the login shell's PATH.)
    if (loginEnv && loginEnv.PATH) process.env.PATH = loginEnv.PATH;
    starting = true;
    const g = gen;
    const open = await current(), recent = open ? await talkRecent(open) : [];
    starting = false;
    const asked = startAgain;
    startAgain = false;
    if (talk || h.gone()) return;
    if (gen !== g) return asked ? start(again) : undefined; // (stopped meanwhile; started again since: this start goes on)
    const v = { at: Date.now(), s: null };
    try {
      // (turn: the longest pause, 2 s, before the model takes what the user says as ended: a request for work is often
      // said with a pause to think, and with a shorter one the model acted on its first half.)
      v.s = lib.talkSession({ ...state.talk, voice: TALK_VOICE, turn: "LOW", tools: TALK_TOOLS, thought: talkThought, history: again ? talkHistory(turns) : [],
        prompt: TALK_PROMPT + (open ? `\nThe open session now: "${open.title}".` + (recent.length ? ` Its last messages (yours are your own past work there): ${JSON.stringify(recent)}` : "") : "\nNo session is open now.") +
          (again ? "\nThe conversation with the user goes on from before: do not greet again." : ""),
        onTool: async (name, input) => {
          if (talk !== v) return { error: "The conversation ended." };
          talkLog(`tool: ${name} ${JSON.stringify(input)}`);
          think(true);
          const r = await talkTool(name, isMap(input) ? input : {}, v), told = byHand;
          talkLog(`result: ${name} ${JSON.stringify(r)}`);
          if (!told || !isMap(r) || name === "open_session" || name === "new_session") return r;
          byHand = null;
          // (With work's result too, as the request went to that session; told not to say its name, else the model said
          // the name and not the answer.)
          return name === "work" ? { ...r, openSessionChanged: { ...told, note: "The user opened this session by hand before this request: it went there. Do not say its name unless asked." } } : { ...r, openSession: told };
        },
        onAudio: (d) => {
          if (talk !== v) return;
          if (thinkUntil) think(false); // (it speaks: no longer thinking)
          speakUntil = Math.max(speakUntil, Date.now()) + (d.length * 0.75 / 48) * 1.3; // (base64 of 24 kHz, 16-bit sound: its length in ms; the page plays it slower, with longer pauses: see talkPlay in phone.html)
          say({ t: "ta", d });
        },
        // (The words of both sides are not shown: the chat shows what went to Claude and its answer. A test reads them;
        // with SHELF_TALK_LOG set, Shelf writes them to its log, to see what the model heard and said.)
        onText: (who, text) => {
          if (talk !== v) return;
          if (who === "thought") return talkLog(`thought, not played: ${text}`); // (its reasoning: see talkThought)
          heard(who, text);
          if (who === "you" && String(text || "").trim()) think(true); // (the user said something: an answer comes)
          talkLog(`${who === "you" ? "heard" : "said"}: ${text}`);
          if (h.words) h.words(who, text); else if (process.env.SHELF_TALK_LOG) console.log(`talk ${who}: ${String(text).replace(/\s+/g, " ").trim()}`);
        },
        onInterrupt: () => { if (talk === v) { talkLog("the user spoke over the voice"); speakUntil = 0; say({ t: "ti" }); } },
        onClose: (error) => {
          if (talk !== v) return;
          talkLog(`the model's connection ended${error ? ": " + error : ""}`);
          talk = null;
          // The model's connection ends after 8 minutes, or after 5 with no word from the user: a new one goes on,
          // with what was said before (see turns).
          if (!h.gone() && state.talk.on && Date.now() - v.at > 60000 && again < 30) return start(again + 1);
          gen++;
          clearInterval(openTimer); clearInterval(busyTimer);
          talkSay("off", error);
        } });
    } catch (e) { return talkSay("off", String(e.message || e)); }
    talk = v;
    talkSay("on");
    clearInterval(busyTimer);
    busyTimer = setInterval(busyCheck, 1000); // (a request's answer came; the 30 s ran out)
    talkLog(`--- ${again ? "connection " + (again + 1) : "start"}; open session: ${open ? open.title : "none"}`);
    openId = open ? open.id : null;
    followOpen();
  };
  // The session open at the place, as the model knows it. The user can open another one by hand while they talk (a
  // touch on the list, a click in the sidebar or on a side-by-side session, another workspace): the model is then
  // told, with its next tool's result. Looked at each second; none open is believed when seen twice in a row (a
  // session that is opening has no terminal for a moment).
  let openId = null, openTimer = null, opening = false, byHand = null;
  const followOpen = () => {
    clearInterval(openTimer);
    let seen, asking = false;
    openTimer = setInterval(async () => {
      if (!talk || opening || asking) return;
      asking = true; // (one question to the window at a time: an answer can take longer than a second)
      const row = await current().finally(() => { asking = false; }), id = row ? row.id : null;
      if (!talk || opening || id === openId) { seen = undefined; return; }
      if (!id && seen !== id) { seen = id; return; }
      const was = openId;
      openId = id;
      seen = undefined;
      // (Told with the next tool's result: a note of its own made the model say "Okay".)
      byHand = row ? { sessionNow: row.title, how: "The user opened it by hand. Work goes to it now.", recent: await talkRecent(row) }
        : was ? { sessionNow: null, how: "The user closed the session. No session is open now." } : null;
    }, 1000);
  };
  const talkTool = (name, input, v) => {
    if (name === "work") return talkAsk(String(input.request || ""), v);
    if (name === "open_session") return talkOpen(String(input.name || ""));
    if (name === "new_session") return talkNew(String(input.folder || ""));
    if (name === "list_sessions") return talkList();
    if (name === "stop_work") return talkEsc();
    if (name === "work_status") return talkStatus();
    return { error: "There is no such tool." };
  };
  // A session's state as Claude says it there: "working", "input" (it asks something), "idle", or "" (not running).
  // Not known (the host does not answer): "working", so that a wait goes on.
  const talkLive = async (row) => {
    try {
      const p = panelById(row.panel);
      let live;
      if (row.host) {
        // (Claude's own file of the session there, when its process runs: one small command. The host's whole list,
        // as the page's list asks for, takes seconds, and the answer was said that much later.)
        const sid = row.id.split("::")[1];
        if (!isSessionId(sid || "")) return "";
        const r = await ssh(row.host, `for f in ${remoteDir(hostConfig(p, row.host))}/sessions/*.json; do grep -q '"sessionId":"${sid}"' "$f" 2>/dev/null || continue; ` +
          `kill -0 "$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' "$f")" 2>/dev/null && cat "$f" && echo; done; true`);
        if (r.code !== 0) return "working";
        live = {};
        for (const line of r.out.split("\n")) { try { const x = JSON.parse(line); if (x && x.sessionId === sid) live[row.id] = x; } catch {} }
      } else live = liveSessions(localConfig(p));
      const l = live[row.id];
      return !l ? "" : { busy: "working", waiting: "input", idle: "idle", shell: "idle" }[l.status] || (l.status ? "working" : "idle");
    } catch { return "working"; }
  };
  const talkList = async () => {
    const rows = await h.rows(), open = await current();
    if (!open) wanted = lastSaid(); // (asked with no session open: what the user wanted may be work for the one they choose)
    // Of a long list the model gets 25: the ones that run first (the order of the list stays within each), and with
    // more than one machine in the list, each one's machine, so that it does not mix them.
    const machine = (r) => (r.host ? String(r.host).split(".")[0] : "this computer"), many = new Set(rows.map((r) => r.host || "")).size > 1;
    const first = [...rows.filter((r) => r.status), ...rows.filter((r) => !r.status)].slice(0, 25);
    return { open: open ? talkShort(open.title) : null, ...(open && many ? { openOn: machine(open) } : {}), count: rows.length,
      ...(rows.length > first.length ? { shown: `the ${first.length} that run or are newest; open_session finds the others by name` } : {}),
      sessions: first.map((r) => ({ name: talkShort(r.title) || "(no name)", state: TALK_STATE[r.status || ""] || r.status, folder: path.basename(r.cwd || ""), ...(many ? { machine: machine(r) } : {}) })),
      ...(open ? {} : { note: "No session is open. Say up to five of the names and ask which one. Do not guess which one the user means, and say nothing of their states." }) };
  };
  // A session just opened or started has a terminal at once, but its Claude takes some seconds to come up (longer on
  // a host), and what is typed before that is lost. So: until Claude says there that it runs and takes input (and a
  // moment more, for its prompt), for up to 45 s. true when it is up.
  const talkUp = async (row) => {
    for (const until = Date.now() + 45000; ;) {
      const st = await talkLive(row);
      if (st) return true; // (also when it works: what is typed then waits in its queue)
      if (Date.now() > until || h.gone()) return st !== "";
      await pause(row.host ? 1500 : 500);
    }
  };
  // By its name as spoken (see talkMatch): opened there as the user opens it, and ready for what is said next.
  const talkOpen = async (name) => {
    const { row, ...none } = talkMatch(await h.rows(), name);
    if (!row) return none;
    const now = await current();
    if (now && now.id === row.id) return { opened: row.title, note: "It was open already." };
    opening = true;
    try {
      if (!(await h.open(row))) return { error: "It did not open. Tell the user to open it by hand." };
      openId = row.id;
      const was = await talkLive(row);
      if (was === "") { await talkUp(row); await pause(1200); } // (it was not running: its Claude starts now)
    } finally { opening = false; }
    return { opened: row.title, recent: await talkRecent(row), ...talkNext() };
  };
  // A new session in a project folder of the list, by the folder's name as spoken; with no name, in the folder of the
  // open session.
  const talkNew = async (folder) => {
    const rows = await h.rows(), now = await current();
    const folders = [...new Map(rows.filter((r) => r.cwd).map((r) => [(r.host || "") + "|" + r.cwd, { title: path.basename(r.cwd), cwd: r.cwd, host: r.host || "" }])).values()];
    let cwd = "", host = "";
    if (folder.trim()) {
      const { row, ...none } = talkMatch(folders, folder);
      if (!row) return { error: none.error.replace(/session/g, "folder"), ...(none.names ? { folders: none.names } : {}) };
      cwd = row.cwd; host = row.host;
    } else if (now && now.cwd) { cwd = now.cwd; host = now.host || ""; }
    else return { error: "Ask the user in which project folder.", folders: folders.slice(0, 8).map((f) => f.title) };
    opening = true;
    try {
      if (!(await h.create(cwd, host))) return { error: "It did not start. Tell the user to start it by hand." };
      const made = await current();
      if (made) { openId = made.id; await talkUp(made); await pause(1200); }
    } finally { opening = false; }
    return { opened: "New session", folder: path.basename(cwd), ...talkNext() };
  };
  // What the user said, to Claude in the open session, typed as from the chat view; then its transcript is read from
  // where it was, until Claude has answered it and works no more. The answer is the tool's result when it comes
  // within TALK_WAIT; later, a note to the model. Each request has its own wait: one sent while Claude works waits
  // in Claude's queue, and its answer comes after the one before.
  const talkAsk = async (text, v) => {
    const row = await current();
    if (!row) { wanted = { text: text.trim(), at: Date.now() }; return { error: "No session is open. Ask the user which one, then open it." }; }
    text = text.trim();
    if (!text) return { error: "The request is empty." };
    const id = row.id, p = panelById(row.panel), holder = {}, mine = gen, key = text.replace(/\s+/g, " ");
    const first = await readChat(p, id, { from: -1 }, holder);
    if (first.error) return { error: first.error };
    let from = Number.isFinite(first.from) ? first.from : -1;
    // The same request sent before in this session, still waited for: the ones of them Claude has not taken yet (no
    // "me" for them in its transcript by now) come before this one's (see talkSpan). Claude takes them in order, so
    // the "me"s since the first of them was sent are the ones taken. (Not read: all of them count, as before.)
    const same = waited.filter((x) => x.key === key && x.id === id);
    let nth = same.length;
    if (nth && same[0].from >= 0) {
      const since = await readChat(p, id, { from: same[0].from }, {}).catch(() => null);
      if (since && !since.error && !since.reset)
        nth = Math.max(0, nth - (since.items || []).filter((x) => x.who === "me" && String(x.t || "").replace(/\s+/g, " ").trim() === key).length);
    }
    const entry = { key, id, from };
    waited.push(entry);
    if (!(await talkUp(row))) { const i = waited.indexOf(entry); if (i >= 0) waited.splice(i, 1); return { error: "The session did not start. Tell the user to look at the screen." }; }
    say({ t: "tsaid", id, text }); // (the chat there shows it at once, as a message typed in its box: else only once Claude took it)
    await chatSay((d) => h.write(row, d), text, false);
    const hand = byHand && byHand.sessionNow ? `The user opened the session "${byHand.sessionNow}" by hand, and this work runs there. ` : "";
    if (hand) byHand = null;
    talkNote(hand + talkAck());
    const watch = (async () => {
      const items = [], began = Date.now();
      let stepped = false, told = 0, toldAt = 0, ended = false, onTheWay = false; // told: how many of Claude's messages on the way were looked at; onTheWay: one was said
      try {
        for (let idle = 0; ;) {
          await pause(row.host ? 2000 : 800);
          // (It goes on when the place shows its list or another session: only the conversation's end stops it.)
          if (h.gone() || gen !== mine) return { dropped: true, status: "The conversation ended." };
          const r = await readChat(p, id, { from }, holder).catch(() => ({ error: "not read" }));
          if (!r.error) {
            if (r.reset) items.length = 0; // (read from its start again: all of it is new)
            if (Number.isFinite(r.from)) from = r.from;
            items.push(...(r.items || []));
          }
          const st = await talkLive(row);
          idle = st === "working" ? 0 : idle + 1;
          const over = talkOver(items, st, idle, Date.now() - began, text, nth);
          // (Parts of it were said on the way: not again.)
          if (over) return onTheWay && over.answer ? { ...over, note: "You said parts of this to the user on the way. Do not say those again: say what is new, and the outcome." } : over;
          // What Claude wrote on the way: said when it is there (the newest, when more came at once), 6 s apart at
          // least and not in the first 6 s (the words that say that the work started are just said). Not a short
          // line such as "Let me look at that": the voice said as much.
          const wrote = talkOnTheWay(talkSpan(items, text, nth).after);
          if (wrote.length > told && Date.now() - Math.max(began, toldAt) > 6000) {
            const piece = talkAnswer(wrote[wrote.length - 1]).answer.slice(0, 600);
            told = wrote.length;
            if (piece.length >= 40) {
              toldAt = Date.now();
              onTheWay = true;
              quiet().then(() => { if (!ended && gen === mine) talkNote(talkWrote(piece)); });
            }
          }
          if (!stepped && st === "working" && Date.now() - Math.max(began, toldAt) > TALK_STEP_AFTER) {
            stepped = true;
            const step = items.filter((x) => x.who === "step").pop();
            if (step) quiet().then(() => { if (gen === mine) talkNote(talkStep(text, step.t)); });
          }
        }
      } finally { ended = true; const i = waited.indexOf(entry); if (i >= 0) waited.splice(i, 1); }
    })();
    const tell = async (r) => { if (r.dropped) return; await quiet(); talkNote(talkDone(text, r)); };
    const soon = await Promise.race([watch, pause(TALK_WAIT).then(() => null)]);
    if (soon) { await quiet(); if (talk !== v) tell(soon); return soon; } // (the model's connection was renewed meanwhile: the new one gets it as a note)
    watch.then(tell, () => {}).catch(() => {});
    return TALK_LATER;
  };
  // What happens in the open session: while Claude works, the request and its steps so far (as the chat's Working
  // line shows them); else its last answer.
  const talkStatus = async () => {
    const row = await current();
    if (!row) return { open: null, note: "No session is open." };
    const r = await readChat(panelById(row.panel), row.id, { from: -1 }, {});
    const items = r.items || [], at = items.map((x) => x.who).lastIndexOf("me"), st = await talkLive(row);
    const last = items.filter((x) => x.who === "claude").pop();
    if (st !== "working") return { session: row.title, state: TALK_STATE[st], ...(last ? { lastAnswer: talkAnswer(last.t).answer } : {}),
      note: "This is only the state. If the user asked what the session has, did or is about, call work with the user's words: do not answer from its name." };
    return { session: row.title, state: "working", request: at < 0 ? "" : String(items[at].t).slice(0, 200), stepsSoFar: items.slice(at + 1).filter((x) => x.who === "step").map((x) => x.t).slice(-4) };
  };
  const talkEsc = async () => {
    const row = await current();
    if (!row) return { error: "No session is open." };
    // (Esc with nothing running does other things at Claude's prompt: only while it works.)
    if ((await talkLive(row)) !== "working") return { stopped: false, note: "No work runs now. Say only 'Okay.'" };
    h.write(row, "\x1b");
    return { stopped: true, note: "Say only that you stopped." };
  };
  return {
    start: () => { start(0).catch((e) => talkSay("off", String((e && e.message) || e))); },
    stop,
    // (the microphone's sound: 16 kHz, 16-bit, in base64)
    audio: (d) => { if (talk && typeof d === "string" && d.length <= 60000 && /^[A-Za-z0-9+/]+=*$/.test(d)) talk.s.audio(d); },
  };
}

// What happens to the phone's messages, for finding why one was lost: phone.log in Shelf's data folder (1 MB at most).
function phoneLog(line) {
  try {
    const f = path.join(app.getPath("userData"), "phone.log");
    try { if (fs.statSync(f).size > 1e6) fs.renameSync(f, f + ".old"); } catch {}
    fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}
// One phone page. It lists the sessions of a workspace's Mac or host, and shows one session at a time in a terminal
// of its own (key "phone:<n>" in terms): a second view of the session's tmux, next to a window that shows it.
// Sessions started from a phone page (＋ New): listed only once they have a message (see listSessions), so a page that
// connects again, after a drop, would not find one opened before it: listed for it meanwhile, while it runs (a day at most).
const phoneMade = new Map(); // id -> { row, at }
function phoneConn(ws) {
  const c = { ws, n: ++phone.n, rows: new Map(), closed: false, owner: null, visible: true }; // (visible: its page in front, see "vis")
  const tk = "phone:" + c.n;
  const say = (m) => ws.send(JSON.stringify(m));
  // (c.left: the session it showed until now; its replies, read there, are seen when the list comes next: see list)
  const stop = () => { if (c.viewing) c.left = c.viewing; c.owner = null; c.viewing = null; c.chatFile = null; c.making = null; const t = terms.get(tk); if (t) { terms.delete(tk); t.proc.kill(); } tellPhoneViews(); };
  // The list's search: the sessions whose conversation has the text (as the sidebar's search).
  const search = async (m) => {
    const p = state.panels.find((x) => x.id === m.panel) || state.panels[0];
    const host = typeof m.host === "string" ? m.host : "", q = typeof m.q === "string" ? m.q : "";
    say({ t: "search", q, panel: p.id, host, ids: host && !hostsOf(p).includes(host) ? [] : await searchContent(p, q, host) });
  };
  const list = async (m) => {
    const p = state.panels.find((x) => x.id === m.panel) || state.panels[0];
    const host = typeof m.host === "string" ? m.host : "";
    const reply = (x) => say({ t: "list", panel: p.id, host, ...x });
    if (host && !hostsOf(p).includes(host)) return reply({ error: "This host is not in the workspace." });
    let sessions, live;
    try {
      if (host) {
        const r = await remoteList(host, hostConfig(p, host));
        if (r.error) return reply({ error: r.error });
        phoneHostTmux.set(host, r.tmux);
        sessions = r.sessions; live = r.live;
      } else { const config = localConfig(p); sessions = listSessions(config); live = liveSessions(config); }
    } catch (e) { return reply({ error: String(e.message || e) }); }
    const STATUS = { busy: "working", waiting: "input", idle: "idle", shell: "background" }; // (as STATUS_MAP in renderer.js)
    const listed = new Set(sessions.map((s) => s.id));
    for (const [id, x] of phoneMade) if (listed.has(id) || Date.now() - x.at > 86400000) phoneMade.delete(id);
    const made = [...phoneMade].filter(([id, x]) => x.row.panel === p.id && (x.row.host || "") === host && live[id]).map(([id, x]) => ({
      id, title: x.row.title, cwd: x.row.cwd, mtime: x.at, chat: !!x.row.chat || CHAT_DIR_RE.test(x.row.cwd || ""), bot: BOT_DIR_RE.test(x.row.cwd || ""),
      status: STATUS[live[id].status] || (live[id].status ? "working" : "idle"), bg: false, lastReply: 0, pinned: false, pinOrder: -1, keep: !!state.keepAlive[id] }));
    const out = sessions.filter((s) => !s.archived).map((s) => {
      const l = live[s.id];
      // Back from it on the phone: what Claude wrote while it was open there was read (not blue now).
      if (s.id === c.left) seenUpTo(s.id, l?.lastReply);
      // As a Shelf window shows it (see statusReport in renderer.js): the same dot on the phone as on the Mac.
      const w = shownStatus(s.id);
      let status, bg;
      if (w) {
        status = w[0] || ""; bg = !!w[1];
        // Claude's own status says it works: working, whatever a window shows (a window can show it held while the
        // Cockpit asks it, or late).
        if (l && STATUS[l.status] === "working" && status !== "input") { status = "working"; bg = false; }
      } else { // no window has it: worked out the same way here
        status = l ? STATUS[l.status] || (l.status ? "working" : "idle") : "";
        const seen = (state.seen || {})[s.id];
        // Finished and not seen yet: blue. Never seen by any window: not blue (as unseenReply in renderer.js).
        if (status === "idle" && l.lastReply && seen != null && l.lastReply > seen) status = "done";
        // Scheduled jobs or background tasks (agents, shells, monitors) with its prompt free: background, solid grey;
        // done with them: blue with a grey badge (bg), as in the sidebar (see bgWork there).
        const work = !!(l && (l.cron || l.tasks || l.status === "shell"));
        if (status === "idle" && work) status = "background";
        bg = status === "done" && work;
      }
      return { id: s.id, title: s.title, cwd: s.cwd, mtime: s.mtime, chat: !!s.chat || CHAT_DIR_RE.test(s.cwd || ""),
        bot: !!s.bot || BOT_DIR_RE.test(s.cwd || ""), status, bg, lastReply: l?.lastReply || 0,
        pinned: !!s.pinned, pinOrder: s.pinned ? s.pinOrder : -1, keep: !!state.keepAlive[s.id] };
    }).concat(made).sort((a, b) => (b.pinned - a.pinned) || (!!b.status - !!a.status) || b.mtime - a.mtime).slice(0, 150); // pinned and running ones first, then the newest
    c.left = null;
    const rows = new Map(out.map((r) => [r.id, { ...r, host, panel: p.id }]));
    if (c.viewing && !rows.has(c.viewing) && c.rows.has(c.viewing)) rows.set(c.viewing, c.rows.get(c.viewing)); // (a new one: listed after its first message)
    c.rows = rows;
    c.listed = { panel: p.id, host }; // (the list the page shows: read again for a conversation, see talk)
    reply({ termFont: termFont(), sessions: out.map(({ id, title, cwd, mtime, status, bg, pinned, pinOrder, keep, chat, bot }) => ({ id, title, cwd, mtime, status, bg, pinned, pinOrder, keep, chat, bot })) });
  };
  // Open a session of the last list (its folder comes from that list, not from the phone).
  const open = async (m) => {
    stop();
    const owner = { id: "phone-" + c.n, panel: "default", isDestroyed: () => c.closed || c.owner !== owner,
      send: (ch, _key, a) => { if (ch === "term-data") say({ t: "data", d: a }); else if (ch === "term-exit") say({ t: "exit", code: a }); } };
    c.owner = owner;
    const fail = (text) => { owner.send("term-data", "", `\x1b[31m[${text}]\x1b[0m\r\n`); owner.send("term-exit", "", 1); };
    const row = c.rows.get(String(m.id));
    if (!row) return fail("Session not found. Go back to the list.");
    const { id, host } = row, sid = host ? id.split("::")[1] : id, p = panelById(row.panel);
    if (!isSessionId(sid || "")) return fail("Session not found. Go back to the list.");
    c.viewing = id; // (for the Cockpit: see ck-others)
    c.host = host || ""; // (where a photo sent from the phone goes)
    // Opened on the phone: its replies are seen, so it is no longer blue here or in the windows.
    seenUpTo(id, row.lastReply);
    tellPhoneViews();
    owner.panel = p.id;
    const tmux = host ? phoneHostTmux.get(host) !== false : !!LOCAL_TMUX;
    // Without tmux a session has one terminal: a window shows it, so the phone cannot (a second Claude would start).
    if (!tmux && terms.has(id)) return fail("A Shelf window shows this session, and tmux is not installed there. Install tmux to see it here too.");
    // One that the phone starts keeps running when the phone goes away (its screen locks, the tunnel drops).
    if (tmux && !row.status && !state.keepAlive[id]) { state.keepAlive[id] = true; saveState(); }
    let args = ["--resume", sid];
    if (row.chat) { // a chat: again with --bare (see chatArgs in renderer.js)
      const info = await quickInfo(host || "", p);
      if (info.error) return fail(`Could not reach ${host}: ${info.error}`);
      args = [...args, "--bare", ...(info.key ? ["--settings", JSON.stringify({ apiKeyHelper: info.helper })] : [])];
    }
    if (c.owner !== owner) return; // closed, or another one opened, meanwhile
    const n = (v, lo, hi, d) => { const x = Math.round(Number(v)); return x >= lo && x <= hi ? x : d; };
    await startTerm(owner, id, row.cwd, args, n(m.rows, 5, 300, 40), n(m.cols, 20, 500, 80), host || undefined, false, tk);
    if (c.owner !== owner) { const t = terms.get(tk); if (t && t.owner === owner) { terms.delete(tk); t.proc.kill(); } }
  };
  // Terminal on the phone: a shell on the machine the list shows (this Mac or a host), of its workspace's account, in
  // the folder new sessions start in there. One for each workspace and machine; see startTerm.
  const termOpen = async (m) => {
    stop();
    const owner = { id: "phone-" + c.n, panel: "default", isDestroyed: () => c.closed || c.owner !== owner,
      send: (ch, _key, a) => { if (ch === "term-data") say({ t: "data", d: a }); else if (ch === "term-exit") say({ t: "exit", code: a }); } };
    c.owner = owner;
    const p = panelById(String(m.panel || "")), host = hostsOf(p).includes(m.host) ? m.host : "";
    owner.panel = p.id;
    c.host = host; // (where a photo sent from the phone goes)
    const tmux = host ? phoneHostTmux.get(host) !== false : !!LOCAL_TMUX;
    const start = host ? p.hosts.find((h) => h.host === host)?.start || "" : expand(p.localStart || "~");
    const n = (v, lo, hi, d) => { const x = Math.round(Number(v)); return x >= lo && x <= hi ? x : d; };
    await startTerm(owner, "shell:" + tk, start, [], n(m.rows, 5, 300, 40), n(m.cols, 20, 500, 80), host || undefined,
      tmux ? { tmux: "shelfterm-" + p.id } : true, tk);
    if (c.owner !== owner) { const t = terms.get(tk); if (t && t.owner === owner) { terms.delete(tk); t.proc.kill(); } }
  };
  // The phone terminal's ✕: ends that shell (its tmux session), as `exit` would, also with a program running in it.
  const termEnd = async (m) => {
    stop();
    const p = panelById(String(m.panel || "")), host = hostsOf(p).includes(m.host) ? m.host : "", s = "shelfterm-" + p.id;
    if (!/^shelfterm-[\w-]{1,40}$/.test(s)) return;
    if (host) await ssh(host, `${TMUX} kill-session -t ${shq(s)} 2>/dev/null; true`);
    else if (LOCAL_TMUX) try { execFileSync(LOCAL_TMUX, ["-L", "shelf", "kill-session", "-t", s], { timeout: 3000 }); } catch {}
  };
  ws.onText = (text) => {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (!isMap(m)) return;
    if (m.t === "hello") say({ t: "info", version: require("./package.json").version, mac: os.hostname().replace(/\.local$/, ""), colors: colors(), update: phoneUpdate(), talk: talkReady(),
      panels: phonePanels(),
      push: b64u(pushKeys().pub) }); // (push: Shelf's key, for the page's subscription: see pushNotify)
    else if (m.t === "list") list(m).catch(() => {});
    // Settings on the phone: Usage. (Workspaces are changed only in the Mac's Settings; the phone only uses them.)
    else if (m.t === "usage") allUsage().then((items) => say({ t: "usage", items }), () => say({ t: "usage", items: [] }));
    else if (m.t === "search") search(m).catch(() => say({ t: "search", q: m.q, panel: m.panel, host: m.host, ids: [] })); // (panel, host: the page takes only its own list's)
    else if (m.t === "open") open(m).catch(() => {});
    else if (m.t === "term") termOpen(m).catch(() => {});
    else if (m.t === "term-end") termEnd(m).catch(() => {});
    else if (m.t === "in") { if (typeof m.d === "string" && m.d.length <= 100000) terms.get(tk)?.proc.stdin.write(m.d); }
    else if (m.t === "size") { const r = Math.round(Number(m.rows)), k = Math.round(Number(m.cols)); if (r >= 5 && r <= 300 && k >= 20 && k <= 500) terms.get(tk)?.proc.stdio[3].write(`${r} ${k}\n`); }
    else if (m.t === "close") stop();
    else if (m.t === "vis") { c.visible = !!m.on; tellPhoneViews(); } // (its page in front, or not: see phoneViewing)
    else if (m.t === "push-sub") say({ t: "push", on: isMap(m.sub) && pushAdd(m.sub) });
    else if (m.t === "push-unsub") { pushRemove(String(m.endpoint || "")); say({ t: "push", on: false }); }
    else if (m.t === "do") act(m).then((r) => say({ t: "done", ...(r || {}) }), (err) => say({ t: "done", error: String(err.message || err) }));
    else if (m.t === "new") create(m).catch((err) => say({ t: "new", error: String(err.message || err) }));
    else if (m.t === "update-install") phoneInstallUpdate().then((version) => say({ t: "updating", version }), (err) => say({ t: "done", error: String(err.message || err) }));
    else if (m.t === "photo") photo(m).catch((err) => say({ t: "photo", n: m.n, error: err.message }));
    else if (m.t === "chat") { // (one at a time: of the new messages, and of earlier ones)
      const k = m.before !== undefined ? "chatOldBusy" : "chatBusy";
      if (!c[k]) { c[k] = true; chat(m).catch(() => {}).finally(() => { c[k] = false; }); }
    }
    else if (m.t === "say") sayText(m).catch(() => {});
    else if (m.t === "img") chatImage(c.viewing || "", c, m.uuid, m.i).then((src) => say({ t: "img", n: m.n, src }), () => say({ t: "img", n: m.n, src: "" }));
    else if (m.t === "mode") { if (!c.modeBusy) { c.modeBusy = true; mode(m).catch(() => {}).finally(() => { c.modeBusy = false; }); } }
    else if (m.t === "talk") { if (m.on) talk.start(); else talk.stop(true); }
    else if (m.t === "ta") talk.audio(m.d); // (the microphone's sound)
  };
  // Talk (see talkEngine): one conversation of this page, for all its sessions. Besides the engine's messages the
  // page gets { t: "topen", id }, to open a session as a touch on its row does, and { t: "tnew", cwd }, to start one.
  const talk = talkEngine({
    say, gone: () => c.closed,
    // The list as the page shows it (its workspace and machine), read again: a session's state changes.
    rows: async () => { if (c.listed) await list(c.listed).catch(() => {}); return [...c.rows.values()]; },
    current: async () => { const row = c.viewing && c.rows.get(c.viewing); return row && terms.get(tk) ? row : null; },
    open: async (row) => {
      say({ t: "topen", id: row.id });
      for (let i = 0; i < 40 && !(c.viewing === row.id && terms.get(tk)); i++) await new Promise((r) => setTimeout(r, 250));
      return c.viewing === row.id && !!terms.get(tk);
    },
    write: (row, d) => { if (c.viewing === row.id) terms.get(tk)?.proc.stdin.write(d); }, // (not into another one the phone opened meanwhile)
    // (The page starts it, as its ＋ does: { t: "tnew", cwd }.)
    create: async (cwd) => {
      const was = c.viewing;
      say({ t: "tnew", cwd });
      for (let i = 0; i < 60 && !(c.viewing && c.viewing !== was && terms.get(tk)); i++) await new Promise((r) => setTimeout(r, 250));
      return !!c.viewing && c.viewing !== was && !!terms.get(tk);
    },
  });
  c.talkStop = () => talk.stop();
  // Claude's mode, for the phone's settings sheet; with "want", Shift-Tab until its footer shows that mode (see paneMode).
  const mode = async (m) => {
    const id = c.viewing, row = id && c.rows.get(id);
    if (!row) return;
    const host = row.host || "", sid = host ? id.split("::")[1] : id, read = () => paneMode(sid, host);
    let now = await read();
    if (PANE_MODES.includes(m.want)) for (let i = 0; i < 6 && now && now !== m.want && c.viewing === id; i++) {
      terms.get(tk)?.proc.stdin.write("\x1b[Z");
      const was = now, until = Date.now() + 3000;
      do { if (!host) await new Promise((r) => setTimeout(r, 150)); now = await read(); } while (now === was && Date.now() < until);
    }
    if (c.viewing === id) say({ t: "mode", id, mode: now });
  };
  // The chat view (the phone's default for a session): see readChat. Its file is kept in c.chatFile.
  const chat = async (m) => {
    const id = c.viewing, row = id && c.rows.get(id);
    if (!row) return say({ t: "chat", id, error: "Open a session first." });
    // /clear in the session the phone shows (Claude goes on as a new session in the same terminal): the phone follows
    // it, as a window does (see followClear in renderer.js). On a host it asks the host (ssh), so not as often.
    if (m.before === undefined && c.quiet && Date.now() - (c.clearAt || 0) > (row.host ? 15000 : 4000)) { // (only while the conversation is not growing: after a /clear the old one stops)
      c.clearAt = Date.now();
      try {
        const p = panelById(row.panel), live = row.host ? (await remoteList(row.host, hostConfig(p, row.host))).live || {} : liveSessions(localConfig(p));
        const pre = row.host ? row.host + "::" : "", nid = Object.keys(live).find((k) => live[k].was && pre + live[k].was === id); // (live's keys: with the host already)
        if (nid && !c.rows.has(nid) && await sessionCleared(id, nid, row.host || "", row.title)) {
          c.rows.set(nid, { ...row, id: nid }); c.rows.delete(id);
          if (c.viewing !== id) return say({ t: "chat", id, stale: true }); // (see below)
          c.viewing = nid; c.chatFile = null;
          return say({ t: "cleared", old: id, id: nid });
        }
      } catch (e) { console.error("chat: /clear check failed:", e?.message || e); }
    }
    const r = await readChat(panelById(row.panel), id, m, c);
    // Another session shown now: an answer all the same, else the page waits 15 s before it asks for that one's.
    if (c.viewing !== id) return m.before === undefined ? say({ t: "chat", id, stale: true }) : undefined;
    if (m.before === undefined) c.quiet = !(r.items || []).length;
    // Its status as the Mac's windows show it ([status, background work too]): for "Working in the background…".
    // (background: agents or shells running now, not only jobs scheduled for later; working: as the windows show it)
    const w = shownStatus(id), bg = !!w && !!w[2], working = !!w && w[0] === "working", bgText = w && typeof w[3] === "string" ? w[3].slice(0, 80) : "";
    say({ t: "chat", id, ...r, bg, working, bgText });
  };
  const sayText = async (m) => {
    // The page waits for this answer (n: its number): no terminal here for it (just after it connected again, say),
    // it opens the session and sends it again; no answer, its connection is dead (see sayRobust in phone.html).
    const ok = !!terms.get(tk);
    if (m.n !== undefined) say({ t: "said", n: m.n, ok });
    phoneLog(`phone ${c.n}: message (${String(m.text || "").length} chars) for ${c.viewing || "no session"}: ${ok ? "typed" : "no terminal, dropped"}`);
    if (!ok) return;
    // /model or /effort: for this session only (see keepDefaults).
    const row = c.viewing && c.rows.get(c.viewing);
    if (row && /^\/(model|effort)\s+\S/i.test(String(m.text || "").trim())) await keepDefaults(panelById(row.panel), row.host || "", row.id, m.text).catch(() => {});
    return chatSay((d) => terms.get(tk)?.proc.stdin.write(d), m.text, !!m.cancel); // (see chatSay)
  };
  // A session's menu on the phone (press and hold it): Keep running, Pin, Rename, Stop session. As in a window's menu
  // (see toggleKeepAlive and the Stop item in renderer.js): a running session in tmux switches in place between kept
  // ("shelf-<id>") and not ("shelfx-<id>"); stopped, it is no longer kept.
  const act = async (m) => {
    const row = c.rows.get(String(m.id));
    if (!row) return { error: "Session not found. Refresh the list." };
    const { id, host } = row, sid = host ? id.split("::")[1] : id;
    if (!isSessionId(sid || "")) return { error: "Session not found." };
    const run = (cmd) => (host ? ssh(host, cmd) : new Promise((ok) => execFile("/bin/sh", ["-c", cmd], { timeout: 5000 }, (err) => ok({ code: err ? 1 : 0 }))));
    const T = host ? TMUX : LOCAL_TMUX ? `${shq(LOCAL_TMUX)} -L shelf` : "";
    if (m.op === "keep") {
      const on = !!m.on, [from, to] = on ? ["shelfx-", "shelf-"] : ["shelf-", "shelfx-"];
      if (T) await run(`${T} set-option -t ${from}${sid} destroy-unattached ${on ? "off" : "on"} 2>/dev/null && ${T} rename-session -t ${from}${sid} ${to}${sid} 2>/dev/null; true`);
      if (on) state.keepAlive[id] = true; else delete state.keepAlive[id];
    } else if (m.op === "pin") {
      state.pins = state.pins.includes(id) ? state.pins.filter((x) => x !== id) : [...state.pins, id];
    } else if (m.op === "rename") {
      const name = String(m.name || "").replace(/\s+/g, " ").trim().slice(0, 200);
      if (name) state.names[id] = name; else delete state.names[id];
      if (name && claudeNames.has(id)) state.nameCustom[id] = claudeNames.get(id); else delete state.nameCustom[id];
      if (name) claudeRenameLater(row, sid, name);
    } else if (m.op === "stop" || m.op === "delete") {
      delete state.keepAlive[id];
      if (T) await run(`${T} kill-session -t shelf-${sid} 2>/dev/null; ${T} kill-session -t shelfx-${sid} 2>/dev/null; true`);
      const t = terms.get(id); // open in a window here without tmux
      if (t) { terms.delete(id); t.proc.kill(); }
      if (c.viewing === id) stop();
      if (m.op === "delete") { // (as Delete in the Mac's sidebar: its conversation removed for good)
        const p = panelById(row.panel), config = host ? hostConfig(p, host) : localConfig(p);
        if (!config) return { error: "This workspace has no Claude folder here." };
        await deleteSession(host || "", sid, config, row.chat || row.bot ? row.cwd : "");
        forgetSession(id);
        c.rows.delete(id);
      }
    } else return { error: "Unknown action." };
    saveState();
    for (const { win } of wins.values()) win.webContents.send("menu", "refresh"); // the windows show it at once
    return {};
  };
  // Claude gets the name too, as from a window: typed as "/rename <name>" when its prompt is free (in Shelf's tmux,
  // tried every 3 s for up to 10 minutes), or, not running, with claude --resume in the background; then Claude's
  // name is the one shown (see claude-rename).
  const claudeRenameLater = async (row, sid, name) => {
    if (row.status) {
      for (let i = 0; i < 200; i++) {
        const r = await paneType(row.id, row.host || "", "/rename " + name);
        if (r === "sent" || r === "error") return;
        await new Promise((ok) => setTimeout(ok, 3000));
      }
      return;
    }
    const r = await claudeOnce({ panel: panelById(row.panel) }, row.cwd, row.host || "", `--resume ${shq(sid)} ${shq("/rename " + name)}`);
    if (r.code === 0 && /renamed/i.test(r.out)) { delete state.names[row.id]; delete state.nameCustom[row.id]; saveState(); }
  };
  // ＋ New on the phone: a session in a folder of the list, a chat, or a bot (its name and job), on the machine the
  // list shows; started as in a window (see startNew, openChat and the bot form in renderer.js), and kept running
  // where tmux is (as one the phone opens). { t: "new", id, title } goes back first, then its terminal.
  const create = async (m) => {
    const making = c.making = {}; // (a session opened, the page's ← or another ＋ New meanwhile, see stop: this one is dropped)
    const p = state.panels.find((x) => x.id === m.panel) || state.panels[0];
    const host = typeof m.host === "string" ? m.host : "";
    if (host && !hostsOf(p).includes(host)) return say({ t: "new", error: "This host is not in the workspace." });
    const sid = crypto.randomUUID(), id = host ? `${host}::${sid}` : sid, args = ["--session-id", sid];
    let cwd, title;
    if (m.kind === "chat") {
      const info = await quickInfo(host, p);
      if (info.error) return say({ t: "new", error: info.error });
      cwd = info.dir + "/" + sid;
      args.push("--bare", ...(info.key ? ["--settings", JSON.stringify({ apiKeyHelper: info.helper })] : []));
      title = "New chat";
    } else if (m.kind === "bot") {
      const made = await botCreate(host, sid, { name: m.name, job: m.job });
      if (made.error) return say({ t: "new", error: made.error });
      cwd = made.dir;
      title = String(m.name || "").trim() || "New bot";
    } else {
      cwd = String(m.cwd || "");
      if (![...c.rows.values()].some((r) => r.cwd === cwd && r.host === host)) return say({ t: "new", error: "Pick a folder of the list." });
      title = "New session";
    }
    if (c.closed || c.making !== making) return; // (the page went away, or shows another session now: nobody would see it)
    stop();
    const owner = { id: "phone-" + c.n, panel: p.id, isDestroyed: () => c.closed || c.owner !== owner,
      send: (ch, _key, a) => { if (ch === "term-data") say({ t: "data", d: a }); else if (ch === "term-exit") say({ t: "exit", code: a }); } };
    c.owner = owner;
    c.viewing = id;
    c.host = host;
    c.rows.set(id, { id, title, cwd, host, panel: p.id, chat: m.kind === "chat", status: "working" }); // (opened again from it after a drop)
    phoneMade.set(id, { row: c.rows.get(id), at: Date.now() }); // (and from a page that connects again: see list)
    if (host ? phoneHostTmux.get(host) !== false : !!LOCAL_TMUX) { state.keepAlive[id] = true; saveState(); }
    say({ t: "new", id, title });
    const n = (v, lo, hi, d) => { const x = Math.round(Number(v)); return x >= lo && x <= hi ? x : d; };
    await startTerm(owner, id, cwd, args, n(m.rows, 5, 300, 40), n(m.cols, 20, 500, 80), host || undefined, false, tk);
    if (c.owner !== owner) { const t = terms.get(tk); if (t && t.owner === owner) { terms.delete(tk); t.proc.kill(); } }
  };
  // A photo from the phone (JPEG, made small there): saved as a pasted image, and copied to the host of the session
  // it shows; its path goes back into the phone's text box.
  const photo = async (m) => {
    if (typeof m.d !== "string" || !c.viewing) return say({ t: "photo", n: m.n, error: "Open a session first." });
    const r = savePasted(Buffer.from(m.d, "base64"), "image/jpeg");
    if (r.error || !c.host) return say({ t: "photo", n: m.n, ...r });
    const up = await remoteUpload(c.host, r.path);
    say({ t: "photo", n: m.n, ...up });
  };
  ws.onClose = () => { c.closed = true; talk.stop(); stop(); phone.conns.delete(c); };
  phone.conns.add(c);
}

// The chat view of a session (the phone's, and a window's with Settings > Sessions > Chat view): its transcript, from
// where it was last read (m.from, in bytes; below 0 the first time: its last 2 MB), as the messages it shows (see
// chatItems); scrolled to the top, the 2 MB before where it starts (m.before). On a host, read over ssh. Its file is
// looked for again until it is there (a new session has none until its first message), then kept in holder.chatFile.
// { reset, start, from, items } or, for m.before, { older: true, start, items }; or { error }.
const CHAT_MAX = 2 << 20;
// At most len bytes of the transcript from b (below 0: its last len bytes; past its end: from its start, the file got
// shorter): { b: where they start, buf }.
async function chatPart(host, f, b, len) {
  if (host) {
    const start = b < 0 ? `$(( s > ${len} ? s - ${len} : 0 ))` : String(b);
    const r = await ssh(host, `f=${shq(f)}; s=$(wc -c < "$f") || exit 0; b=${start}; [ "$b" -gt "$s" ] && b=0; echo "$b"; tail -c +$((b + 1)) "$f" | head -c ${len}`);
    // (Its bytes, not its text: a part that starts or ends within a character would decode to other bytes.)
    const k = r.bytes.indexOf(10);
    if (k < 0) throw new Error(`not read (code ${r.code}${r.err ? ": " + r.err.trim().slice(0, 200) : ""})`);
    return { b: Number(r.bytes.subarray(0, k).toString()), buf: r.bytes.subarray(k + 1) };
  }
  const fd = fs.openSync(f, "r");
  try {
    const size = fs.fstatSync(fd).size, at = b < 0 ? Math.max(0, size - len) : b > size ? 0 : b;
    const buf = Buffer.alloc(Math.max(0, Math.min(len, size - at)));
    fs.readSync(fd, buf, 0, buf.length, at);
    return { b: at, buf };
  } finally { fs.closeSync(fd); }
}
// Where the line at b ends (just after its newline), or -1 when it has none yet (Claude still writing it).
async function chatLineEnd(host, f, b) {
  if (host) {
    const r = await ssh(host, `f=${shq(f)}; n=$(tail -c +${b + 1} "$f" | head -1 | wc -c); s=$(wc -c < "$f"); l=$(tail -c 1 "$f" | od -An -tu1); echo $n $s $l`);
    const [n, size, last] = String(r.out || "").trim().split(/\s+/).map(Number);
    if (!(n > 0)) return -1;
    return b + n < size || (b + n === size && last === 10) ? b + n : -1;
  }
  const fd = fs.openSync(f, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let at = b; at < b + (256 << 20); at += buf.length) {
      const k = fs.readSync(fd, buf, 0, buf.length, at);
      if (k <= 0) return -1;
      const i = buf.subarray(0, k).indexOf(10);
      if (i >= 0) return at + i + 1;
    }
    return -1;
  } finally { fs.closeSync(fd); }
}
// The messages in a part read: its whole lines only; not its first line when it starts within one.
function chatPartItems({ b, buf }, cut) {
  const skip = cut && b > 0 ? buf.indexOf(10) + 1 : 0, end = buf.lastIndexOf(10) + 1;
  return { skip, end, items: end > skip ? chatItems(buf.subarray(skip, end).toString("utf8")) : [] };
}
// /model or /effort for one session, from the chat view: Claude saves it as the default for new sessions too. Shelf puts
// the default back (in Claude's settings.json on that machine) once Claude has written it; the running session keeps its
// choice (tried: it does not read the default again). One typed in the terminal is left as Claude saves it.
const DEFAULT_KEYS = ["model", "effortLevel", "modelSettings"];
const KEEP_PY = "import json,os,sys\nf=os.path.expanduser(sys.argv[1]);d=json.load(open(f));k=json.load(sys.stdin)\n" +
  "for a,v in k.items():\n  d.pop(a,None) if v is None else d.__setitem__(a,v)\nopen(f,'w').write(json.dumps(d,indent=2)+chr(10))";
// The ones each session had: { at: when (ms), cmd: as sent, ts: the time of Claude's answer to it, once seen }.
// (Before 1.476: only when.)
function markOnly(id, cmd) {
  const mark = { at: Date.now(), cmd: String(cmd || "").trim().replace(/\s+/g, " ") };
  if (!id) return mark;
  const all = { ...(state.sessionOnly || {}) };
  all[id] = [...(all[id] || []), mark].slice(-20);
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 100))) delete all[k];
  state.sessionOnly = all;
  saveState();
  return mark;
}
// Claude's answers in items to those commands, each to one command only (a /model typed in the terminal soon after has
// its own answer): the command just before it, when it is there, is the one sent.
const ONLY_WAIT = 300000;
function claimOnly(id, items) {
  const all = state.sessionOnly || {}, hits = [];
  if (!all[id] || !Array.isArray(items)) return hits;
  const marks = all[id] = all[id].map((m) => (typeof m === "number" ? { at: m, cmd: "" } : m));
  let changed = false;
  items.forEach((it, i) => {
    const k = it && it.who === "event" && typeof it.t === "string" && /^(?:Set|Kept) (model|effort)\b/.exec(it.t);
    if (!k) return;
    const ts = typeof it.ts === "number" ? it.ts : Date.parse(it.ts); // (chatItems gives ms)
    let m = marks.find((x) => x.ts === ts);
    if (!m) {
      const prev = items[i - 1], typed = prev && prev.who === "me" && /^\/(model|effort)\b/.test(prev.t) ? prev.t.trim().replace(/\s+/g, " ") : null;
      m = marks.find((x) => !x.ts && ts >= x.at - 10000 && ts <= x.at + ONLY_WAIT &&
        (x.cmd ? x.cmd.startsWith("/" + k[1]) && (typed === null || typed === x.cmd) : typed === null || /\s/.test(typed)));
      if (!m) return;
      m.ts = ts;
      changed = true;
    }
    hits.push({ it, m });
  });
  if (changed) saveState();
  return hits;
}
// Their "saved as your default for new sessions": "this session only", as it is.
function onlyLabel(id, items) {
  for (const { it } of claimOnly(id, items))
    it.t = it.t.replace(/ \(saved as your default for new sessions\)/, " (this session only)").replace(/ and saved as your default for new sessions/, " for this session only");
  return items;
}
// Looked at until Claude's answer is in the conversation (up to 5 minutes: it can be busy, or ask first), and 3 s more
// (it can write its settings twice). In the first 10 s also without the answer: a new session has no file yet.
const keepWas = new Map(); // host and settings file -> { at, keys }: the default before the last one, while it is put back
async function keepDefaults(p, host, id, cmd) {
  const mark = markOnly(id, cmd);
  const file = host ? `${remoteDir(hostConfig(p, host))}/settings.json` : localConfig(p) && path.join(localConfig(p), "settings.json");
  if (!file) return;
  const read = async () => {
    try { return JSON.parse((host ? (await ssh(host, `cat ${file} 2>/dev/null`)).out : fs.readFileSync(file, "utf8")) || "{}"); } catch { return null; }
  };
  const before = await read();
  if (!before) return;
  const pick = (d) => JSON.stringify(DEFAULT_KEYS.map((k) => d[k] ?? null));
  // (Another one just before, its default maybe not put back yet: the default is the one before both.)
  const wk = host + "|" + file, last = keepWas.get(wk);
  const keys = last && Date.now() - last.at < 10000 ? last.keys : Object.fromEntries(DEFAULT_KEYS.map((k) => [k, before[k] ?? null]));
  const was = pick(keys), mine = { at: Date.now(), keys };
  keepWas.set(wk, mine);
  const sid = String(id || "").split("::").pop();
  let f = null;
  const answered = async () => {
    if (mark.ts || !isSessionId(sid)) return !!mark.ts;
    try {
      f = f || (host ? (await ssh(host, `ls -td ${remoteDir(hostConfig(p, host))}/projects/*/${shq(sid)}.jsonl 2>/dev/null | head -1`)).out.trim() : newestSessionFile(sid, localConfig(p)));
      if (f) claimOnly(id, chatPartItems(await chatPart(host, f, -1, 1 << 18), true).items);
    } catch {}
    return !!mark.ts;
  };
  (async () => {
    const t0 = Date.now();
    let seen = 0;
    while (Date.now() - t0 < ONLY_WAIT) {
      const early = Date.now() - t0 < 10000;
      await new Promise((r) => setTimeout(r, early || seen ? (host ? 1000 : 400) : host ? 5000 : 1000));
      if (keepWas.get(wk) !== mine && !early) return; // (a later one looks after it)
      if (!seen && (await answered())) seen = Date.now();
      if (seen || early) {
        const now = await read();
        if (now && pick(now) !== was) {
          if (host) await ssh(host, `python3 -c ${shq(KEEP_PY)} ${file}`, JSON.stringify(keys));
          else { for (const [k, v] of Object.entries(keys)) { if (v === null) delete now[k]; else now[k] = v; } fs.writeFileSync(file, JSON.stringify(now, null, 2) + "\n"); }
        }
      }
      if (seen && Date.now() - seen > 3000) return;
    }
  })().catch(() => {});
}
ipcMain.handle("keep-defaults", (e, host, id, cmd) => keepDefaults(panelOf(e), String(host || ""), String(id || ""), cmd));
// Claude's default model and effort on that machine (its settings.json), for a conversation that does not say which.
async function chatDefaults(p, host, holder) {
  const defKey = host + "|" + (p && p.id); // (the phone's holder moves between hosts and workspaces)
  if (holder.def && holder.def.key === defKey && Date.now() - holder.def.at < 60000) return holder.def.v;
  let v = {};
  try {
    const text = host ? (await ssh(host, `cat ${remoteDir(hostConfig(p, host))}/settings.json 2>/dev/null`)).out
      : localConfig(p) ? fs.readFileSync(path.join(localConfig(p), "settings.json"), "utf8") : "";
    const d = JSON.parse(text || "{}"), model = typeof d.model === "string" ? d.model : "";
    // Its effort for that model: Claude keeps it under the model's full name ("claude-fable-5" for "fable", say), the
    // exact name first, else the same family's (the newest-looking one); the top-level effortLevel only when none is.
    const ms = d.modelSettings && typeof d.modelSettings === "object" ? d.modelSettings : {}, fam = (x) => (/opus|sonnet|haiku|fable/i.exec(x) || [""])[0].toLowerCase();
    const key = model && (ms[model] ? model : Object.keys(ms).filter((k) => fam(k) && fam(k) === fam(model) && ms[k]?.effortLevel).sort().pop());
    const effort = (key && ms[key]?.effortLevel) || d.effortLevel || "";
    // Voice (/voice): on or off, and hold (Space held) or tap (Space to start and to stop).
    const on = typeof d.voice?.enabled === "boolean" ? d.voice.enabled : d.voiceEnabled === true;
    v = { model, effort: typeof effort === "string" ? effort : "", voice: { on, mode: d.voice?.mode === "tap" ? "tap" : "hold" } };
  } catch {}
  holder.def = { at: Date.now(), key: defKey, v };
  return v;
}
// The session's model and effort as Claude's status line last said (see STATUS_SH), or null. On a host read over ssh,
// at most every 10 s.
async function chatLive(host, sid, holder) {
  try {
    if (host) {
      if (holder.live && holder.live.sid === sid && Date.now() - holder.live.at < 10000) return holder.live.v; // (the same session's: a holder can show another one now)
      const r = await ssh(host, `cat ~/.cache/shelf/status/${shq(sid)}.json 2>/dev/null`);
      holder.live = { sid, at: Date.now(), v: liveOf(r.out) };
      return holder.live.v;
    }
    const f = path.join(HOME, ".cache", "shelf", "status", sid + ".json"), t = fs.statSync(f).mtimeMs;
    if (holder.live?.t !== t || holder.live.sid !== sid) holder.live = { sid, t, v: liveOf(fs.readFileSync(f, "utf8")) };
    return holder.live.v;
  } catch { return null; }
}
function liveOf(text) {
  try {
    const d = JSON.parse(text), model = d?.model?.id, name = d?.model?.display_name, effort = d?.effort?.level;
    // How full its context is: percent used, the tokens in it now, and its size.
    const w = d?.context_window, u = w?.current_usage || {}, num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
    const ctx = w && Number.isFinite(Number(w.used_percentage)) ? { pct: num(w.used_percentage), used: num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens), size: num(w.context_window_size) } : null;
    return typeof model === "string" && model ? { model, name: typeof name === "string" ? name : "", effort: typeof effort === "string" ? effort : "", ctx } : null;
  } catch { return null; }
}
async function readChat(p, id, m, holder) {
  const host = id.includes("::") ? id.split("::")[0] : "", sid = host ? id.split("::")[1] : id;
  if (!isSessionId(sid || "")) return { error: "Session not found." };
  if (host && !hostsOf(p).includes(host)) return { error: "This host is not in the workspace." };
  if (!holder.chatFile || holder.chatFile.id !== id) {
    const config = host ? null : localConfig(p);
    const f = host ? (await ssh(host, `ls -td ${remoteDir(hostConfig(p, host))}/projects/*/${shq(sid)}.jsonl 2>/dev/null | head -1`)).out.trim()
      : config ? newestSessionFile(sid, config) : null;
    if (!f) return { from: -1, items: [], def: await chatDefaults(p, host, holder), live: await chatLive(host, sid, holder) };
    holder.chatFile = { id, f };
  }
  const f = holder.chatFile.f, num = (v) => (Number.isFinite(Number(v)) ? Math.floor(Number(v)) : -1);
  const older = m.before !== undefined && m.before !== null;
  try {
    if (older) { // earlier messages
      const before = Math.max(0, num(m.before)), b0 = Math.max(0, before - CHAT_MAX);
      const part = await chatPart(host, f, b0, before - b0), { skip, end, items } = chatPartItems(part, true);
      return { older: true, start: end > skip ? part.b + skip : part.b, items: onlyLabel(id, items) }; // (no whole line in it: within a long line, on back past it)
    }
    const from = num(m.from), part = await chatPart(host, f, from, CHAT_MAX);
    const fresh = from < 0 || part.b !== from, { skip, end, items } = chatPartItems(part, fresh);
    if (end <= skip && part.buf.length >= CHAT_MAX) { // a line longer than a read (a PDF Claude read): on after it
      const e = await chatLineEnd(host, f, part.b + skip);
      if (e > 0) return { reset: fresh, start: e, from: e, items: [], live: await chatLive(host, sid, holder), ...(fresh ? { def: await chatDefaults(p, host, holder) } : {}) };
    }
    return { reset: fresh, start: part.b + skip, from: part.b + Math.max(end, skip), items: onlyLabel(id, items), live: await chatLive(host, sid, holder),
      ...(fresh ? { def: await chatDefaults(p, host, holder) } : {}) };
  } catch (e) { holder.chatFile = null; return { older, error: "Could not read the conversation.", why: String(e?.message || e).slice(0, 300) }; }
}
// A window's chat views (see readChat): their files, by window and session.
const winChat = new Map();
ipcMain.handle("chat-image", (e, id, uuid, i) => chatImage(String(id || ""), winChat.get(e.sender.id + "|" + id), uuid, i));
ipcMain.handle("chat-read", (e, id, m) => {
  const k = e.sender.id + "|" + id;
  if (!winChat.has(k)) winChat.set(k, {});
  id = String(id || ""); m = isMap(m) ? m : {};
  const holder = winChat.get(k), r = readChat(panelOf(e), id, m, holder);
  return id.includes("::") ? chatLogged(id, m, holder, r) : r;
});
// For finding why a reply shows late in a window's chat view of a host's session: chat.log in Shelf's data folder
// (1 MB at most). A read that fails, takes over 2 s, is still out after 10 s, comes 5 s or more after the one before
// (the view hidden, or polls not going out), or brings new messages.
async function chatLogged(id, m, holder, r) {
  const t0 = Date.now(), gap = holder.logAt ? t0 - holder.logAt : -1, sid = id.split("::")[1].slice(0, 8);
  holder.logAt = t0;
  const late = setTimeout(() => chatLog(`${sid} still reading after 10 s (from ${m.from})`), 10000);
  let v;
  try { v = await r; } finally { clearTimeout(late); }
  const ms = Date.now() - t0, n = v && Array.isArray(v.items) ? v.items.length : 0;
  const kinds = n ? " [" + v.items.map((x) => x.who).join(",") + "]" : "";
  if (v?.error || ms > 2000 || gap >= 5000 || n)
    chatLog(`${sid} ${m.before !== undefined ? "older" : "read"} ${ms}ms gap ${gap < 0 ? "first" : Math.round(gap / 1000) + "s"} from ${m.from} to ${v?.from}${v?.reset ? " reset" : ""} items ${n}${kinds}${v?.error ? " ERROR " + (v.why || v.error) : ""}`);
  return v;
}
function chatLog(line) {
  try {
    const f = path.join(app.getPath("userData"), "chat.log");
    try { if (fs.statSync(f).size > 1e6) fs.renameSync(f, f + ".old"); } catch {}
    fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}
// Text from a chat view, typed at Claude's prompt as a paste (so its lines stay one message) and sent with Enter; when
// Claude asks something, Esc first (the question closes, and the text goes instead). write: into its terminal.
async function chatSay(write, text, cancel) {
  if (typeof text !== "string" || !text.trim() || text.length > 100000) return;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  if (cancel) { write("\x1b"); await pause(500); }
  text = text.replace(/\r\n?/g, "\n").replace(/\x1b/g, "");
  // A slash command (/btw, /goal …) in pastes of at most 500 characters, 0.3 s apart: one paste of about 800 or more
  // Claude shows as "[Pasted text #1]", and that goes to the conversation as a message, not as the command (a long
  // /btw question from the chat started Claude working on it, in the conversation). Any other text: one paste.
  const c = Array.from(text), parts = [];
  if (text.trimStart().startsWith("/")) for (let i = 0; i < c.length; i += 500) parts.push(c.slice(i, i + 500).join(""));
  else parts.push(text);
  for (const [i, p] of parts.entries()) { if (i) await pause(300); write("\x1b[200~" + p + "\x1b[201~"); }
  await pause(600); // (right after the paste, Claude can take Enter as a new line in it)
  write("\r");
}
ipcMain.handle("chat-say", (_e, id, text, cancel) => { const t = terms.get(String(id || "")); if (t) return chatSay((d) => t.proc.stdin.write(d), text, !!cancel); });
ipcMain.handle("chat-view-get", () => !!state.chatView);
ipcMain.handle("chat-view-set", (_e, on) => {
  state.chatView = !!on;
  saveState();
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send("chat-view", state.chatView);
  return state.chatView;
});

// A transcript's lines as the chat view shows them (the phone's and a window's): what you wrote ({ who: "me" }) and
// what Claude wrote ({ who: "claude" }); its tool calls as steps ({ who: "step" }, shown while it works); what happens
// that matters ({ who: "event", kind }): a command's output (/goal: "Goal set: …"), a goal met, an interrupt, a
// compaction, Claude Code's recap, an error; and the messages waiting while Claude works ({ who: "queued" }, and
// { who: "unqueued" } when one leaves the queue). Not tool output, Claude's thinking, its sub-agents, or reminders.
// unpasted: a message of yours, as you sent it: without the tags Claude Code wraps a long paste in. And whether text is one of
// Claude Code's own notes, not something you wrote: it starts with one of its tags, which have a "-" or "_" in their
// name ("<command-name>", "<task-notification>", "<bash-input>", "<agent-message from=…>"). (Any text that starts
// with "<" was taken for one: a pasted HTML page or XML was left out.)
// Your pictures in a message (Claude Code keeps each in the transcript, whole): a small copy for the chat, at most
// 320 px on its long side (JPEG). Under plain Node (the headless server: no image tools) the picture itself when it is
// under about 300 KB, else { big: true } (the chat shows a tile; a click asks for the picture, see chatImage).
const chatThumbs = new Map(); // a picture's mark -> its thumbnail (the transcript is read again and again)
function chatThumb(x) {
  const src = x && x.source, b64 = src && src.type === "base64" ? String(src.data || "") : "";
  const mt = /^image\/(png|jpeg|gif|webp)$/.test(src?.media_type) ? src.media_type : "image/png";
  if (!b64) return { big: true };
  const k = b64.length + ":" + b64.slice(0, 100) + b64.slice(-100);
  if (chatThumbs.has(k)) return chatThumbs.get(k);
  let v = null;
  try {
    const im = nativeImage.createFromBuffer(Buffer.from(b64, "base64"));
    if (im && im.isEmpty() === false) {
      const { width: w, height: h } = im.getSize(), s = Math.min(1, 320 / Math.max(w, h, 1));
      v = { src: "data:image/jpeg;base64," + im.resize({ width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)), quality: "good" }).toJPEG(80).toString("base64") };
    }
  } catch {}
  if (!v) v = b64.length <= 400000 ? { src: `data:${mt};base64,${b64}` } : { big: true };
  chatThumbs.set(k, v);
  if (chatThumbs.size > 300) chatThumbs.delete(chatThumbs.keys().next().value);
  return v;
}
// A picture whole (its thumbnail clicked): from the line of its message (by its uuid) in the transcript the chat reads.
async function chatImage(id, holder, uuid, i) {
  const f = holder && holder.chatFile && holder.chatFile.id === id ? holder.chatFile.f : "";
  if (!f || !/^[0-9a-f-]{36}$/i.test(String(uuid)) || !(Number(i) >= 0)) return "";
  const host = id.includes("::") ? id.split("::")[0] : "", pat = `"uuid":"${uuid}"`;
  const out = host ? (await ssh(host, `grep -m1 -F ${shq(pat)} ${shq(f)}`)).out
    : await new Promise((res) => execFile("grep", ["-m1", "-F", pat, f], { maxBuffer: 256 << 20 }, (_e, o) => res(o || "")));
  try {
    const e = JSON.parse(String(out).split("\n")[0]), b = e.message.content.filter((x) => x && x.type === "image")[Number(i)];
    const mt = /^image\/(png|jpeg|gif|webp)$/.test(b.source.media_type) ? b.source.media_type : "image/png";
    return b.source.type === "base64" && b.source.data ? `data:${mt};base64,${b.source.data}` : "";
  } catch { return ""; }
}
function unpasted(c) { return String(c || "").replace(/<\/?pasted_content[^>]*>/g, "").trim(); }
function ccNote(t) { return /^<[a-z]+(?:[-_][a-z]+)+[\s>\/]/i.test(t); }
function chatItems(text) {
  const out = [], queue = [];
  const plain = (x) => String(x || "").replace(/\x1b\[[0-9;:]*[A-Za-z]/g, "").trim();
  const ev = (kind, t, ts) => {
    t = plain(t);
    if (!t) return;
    t = t.replace(/^((?:Set|Kept) model (?:to|as) )`([^`]+)`/, "$1$2"); // (the model's name, as Claude marks it)
    if (t.length > 600) t = t.slice(0, 599) + "…";
    // (Some say it twice: a command's output, and a note. The same answer to another command of yours is shown.)
    const near = out.slice(-4), me = near.map((x) => x.who).lastIndexOf("me");
    if (near.slice(me + 1).some((x) => x.who === "event" && x.t === t)) return;
    out.push({ who: "event", kind, t, ts });
  };
  let meta = "";
  // A background task's end (a shell, an agent, a monitor): Claude Code's note says how it ended, with a summary
  // ("Background command "…" completed (exit code 0)"). It comes in several records (queued, then given to Claude):
  // shown once, at the first. (Its notes with no <status> are not an end.)
  const tasksSeen = new Set();
  const taskEnd = (s, ts) => {
    for (const m of String(s || "").matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
      const id = (/<task-id>([^<]+)<\/task-id>/.exec(m[1]) || [])[1], st = (/<status>(\w+)<\/status>/.exec(m[1]) || [])[1];
      if (!id || !st || tasksSeen.has(id)) continue;
      tasksSeen.add(id);
      const kind = st === "completed" ? "taskdone" : /^(stopped|killed|cancelled)$/.test(st) ? "taskstop" : "taskfail";
      const t = plain((/<summary>([\s\S]*?)<\/summary>/.exec(m[1]) || [])[1]) || `Background task ${st}`;
      out.push({ who: "event", kind, t: t.length > 600 ? t.slice(0, 599) + "…" : t, ts });
    }
  };
  // A check-back Claude set (ScheduleWakeup, /loop): when, and why ({ due }: the chat adds the time, as the phone's
  // clock says). When it comes, its prompt is sent as a message: shown as "Woke up", not as yours.
  let wake = null;
  for (const line of text.split("\n")) {
    // The model and effort of Claude's replies, as its requests to the model say ({ who: "meta" }, when they change):
    // read from the line without parsing it (it is long).
    if (line.startsWith('{"type":"api-request"') && line.includes('"querySource":"repl_main_thread"')) {
      const model = (/"params":\{[^]*?"model":"([^"]+)"/.exec(line) || [])[1] || "", effort = (/"effort":"([a-z]+)"/.exec(line) || [])[1] || "";
      const ts = Date.parse((/"timestamp":"([^"]+)"/.exec(line) || [])[1]) || 0;
      if (model && model + effort !== meta) { meta = model + effort; out.push({ who: "meta", model, effort, t: "", ts }); }
      continue;
    }
    if (!/"type":"(user|assistant|system|attachment|queue-operation)"/.test(line)) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.isSidechain) continue;
    const ts = Date.parse(e.timestamp) || 0;
    if (e.type === "queue-operation") {
      // Claude Code queues its own notices too ("<task-notification>…", a background task done): not shown. One that
      // leaves with no text is the first in the queue (kept here to tell which).
      let t = typeof e.content === "string" ? unpasted(e.content) : ""; // (a long paste: wrapped in a tag of Claude Code's)
      if (e.operation === "enqueue") { queue.push(t); if (t && !ccNote(t)) out.push({ who: "queued", t, ts }); else taskEnd(t, ts); continue; }
      if (!t) t = queue[0] || "";
      const i = queue.indexOf(t);
      if (i >= 0) queue.splice(i, 1);
      if (!ccNote(t)) out.push({ who: "unqueued", t, ts }); // (remove, dequeue: it went to Claude, or was taken back)
      continue;
    }
    if (e.type === "attachment") {
      const a = e.attachment || {};
      // A message typed while Claude worked: it gets it as it goes on (not as a message of its own).
      // (Not one that starts with "<": Claude's own, such as a sub-agent's report, "<agent-message from=…>".)
      // (A slash command typed while Claude works runs at once, and shows as it ran: not again as queued.)
      const q = a.type === "queued_command" && a.commandMode === "prompt" && typeof a.prompt === "string" ? unpasted(a.prompt) : "";
      if (a.type === "queued_command" && typeof a.prompt === "string" && a.prompt.includes("<task-notification>")) taskEnd(a.prompt, ts);
      else if (q && !q.startsWith("/") && !ccNote(q)) out.push({ who: "me", t: q, ts });
      // A goal's state (/goal): set (sentinel, not met), met, or cleared (sentinel, "met"); the checks between say
      // why it is not met yet (see "Stop hook feedback" below).
      else if (a.type === "goal_status") {
        const c = a.condition ? ": " + a.condition : "";
        if (a.sentinel && !a.met) ev("cmd", "Goal set" + c, ts);
        else if (a.sentinel) ev("info", "Goal cleared" + c, ts);
        else if (a.met) ev("goal", "Goal met" + c, ts);
      }
      continue;
    }
    if (e.type === "system") {
      const c = String(e.content || "").replace(/<\/?local-command-std(out|err)>/g, "");
      // A turn's end ({ who: "turnend" }), and Claude's thinking ({ who: "thought" }, when it has text): a turn that
      // ends with no text shows its last thinking instead, as the terminal does ("· summary"; see cvRender). (Decided
      // there: these are read in parts, a turn's text can be in an earlier one.)
      if (e.subtype === "turn_duration") out.push({ who: "turnend", t: "", ts });
      else if (e.subtype === "compact_boundary") ev("info", "Conversation compacted", ts);
      else if (e.subtype === "local_command") { if (!/<command-name>/.test(c)) ev("cmd", c.replace(/<\/?[a-z-]+>/g, ""), ts); } // (the command itself: shown as you typed it)
      else if (e.subtype === "away_summary") ev("recap", c, ts);
      else if (e.level === "error" || e.level === "warning") ev("error", c, ts);
      else if (e.subtype === "informational") ev("info", c, ts);
      continue;
    }
    const body = e.message && e.message.content;
    // A goal set (/goal): its note to Claude. (Its "Goal set: …" output is there only when it ran at once, not when
    // it waited in the queue.)
    if (e.type === "user" && e.isMeta && typeof body === "string") {
      const g = /^A session-scoped Stop hook is now active with condition: "([\s\S]*?)"\. /.exec(body);
      if (g) ev("cmd", "Goal set: " + g[1], ts);
      // Its check after Claude stopped: not met yet, and why (Claude goes on).
      const f = /^Stop hook feedback:\s*\[[\s\S]*?\]:\s*([\s\S]+)/.exec(body);
      if (f) ev("wait", "Goal not met yet: " + f[1].trim(), ts);
      continue;
    }
    if (e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly || !e.message) continue;
    const texts = (b) => (typeof b === "string" ? b : Array.isArray(b) ? b.filter((x) => x && x.type === "text").map((x) => x.text).join("\n") : "");
    if (e.type === "user") {
      if (Array.isArray(body) && body.some((x) => x && x.type === "tool_result")) continue;
      if (typeof body === "string" && body.startsWith("<task-notification>")) { taskEnd(body, ts); continue; }
      let t = texts(body).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<\/?pasted_content[^>]*>/g, "").trim();
      // Claude Code's own records (a command's output, a ! command, a slash command) start with its tags. A message that
      // only has them further on is yours (a pasted terminal output with "<bash-stdout>" in it was taken for one, and
      // left out of the chat).
      const tag = t.startsWith("<"), at = (re) => (tag ? re.exec(t) : null);
      const out1 = at(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/), err1 = at(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/);
      if (out1 || err1) { if (out1) ev("cmd", out1[1], ts); if (err1) ev("error", err1[1], ts); continue; }
      if (/^\[Request interrupted/.test(t)) { ev("interrupt", "Interrupted", ts); continue; }
      // A shell command of yours (! at the prompt): shown as you typed it; its output as a line under it.
      const bin = at(/^<bash-input>([\s\S]*?)<\/bash-input>/);
      if (bin) { if (bin[1].trim()) out.push({ who: "me", t: "! " + bin[1].trim(), ts }); continue; }
      const bout = at(/<bash-stdout>([\s\S]*?)<\/bash-stdout>/), berr = at(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/);
      if (bout || berr) { if (bout) ev("cmd", bout[1], ts); if (berr) ev("error", berr[1], ts); continue; }
      const cmd = at(/<command-name>([^<]*)<\/command-name>/);
      if (cmd) t = (cmd[1] + " " + ((/<command-args>([^<]*)<\/command-args>/.exec(t) || [])[1] || "")).trim();
      else if (ccNote(t)) continue;
      // (its pictures: thumbnails, and its uuid to ask for one whole)
      const imgs = Array.isArray(body) ? body.filter((x) => x && x.type === "image").map(chatThumb) : [];
      if (imgs.length) { if (!t) t = imgs.map((_, i) => `[Image #${i + 1}]`).join(" "); out.push({ who: "me", t, ts, imgs, ref: e.uuid }); continue; }
      if (t && wake && ts >= wake.due - 120000 && (t === wake.prompt || (e.origin && e.origin.kind && e.origin.kind !== "human"))) { wake = null; ev("wake", "Woke up", ts); continue; }
      if (t) out.push({ who: "me", t, ts });
    } else if (e.type === "assistant" && Array.isArray(body)) {
      if (e.isApiErrorMessage || e.message.model === "<synthetic>") { const t = texts(body).trim(); if (t && t !== "No response requested.") ev("error", t, ts); continue; }
      for (const x of body) {
        if (!x) continue;
        const t = x.type === "text" ? String(x.text || "").trim() : "";
        if (t && t !== "No response requested.") out.push({ who: "claude", t, ts });
        else if (x.type === "thinking" && String(x.thinking || "").trim()) out.push({ who: "thought", t: String(x.thinking).trim(), ts });
        else if (x.type === "tool_use" && x.name === "ScheduleWakeup") {
          const i = x.input || {}, sec = Math.min(3600, Math.max(60, Number(i.delaySeconds) || 0));
          if (i.stop) { if (wake) ev("wake", "Stopped the loop", ts); wake = null; continue; } // (one with none set: not shown)
          const min = Math.round(sec / 60), when = min >= 60 ? "1 hour" : min + " min";
          wake = { prompt: String(i.prompt || "").trim(), due: ts + sec * 1000 };
          out.push({ who: "event", kind: "wake", t: `Will check back in ${when}` + (i.reason ? ": " + plain(i.reason).slice(0, 300) : ""), due: wake.due, ts });
        } else if (x.type === "tool_use") { const label = stepLabel(x.name, x.input || {}); if (label) out.push({ who: "step", t: label, ts }); }
      }
    }
  }
  return out;
}
// A tool call as one short line, for the steps the phone's chat shows while Claude works ("Edit phone.html", "Ran
// the tests"). None for a question to you (the chat shows it as buttons).
function stepLabel(name, input) {
  const base = (f) => String(f || "").split("/").filter(Boolean).pop() || "";
  const cut = (t, n = 60) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
  switch (name) {
    case "AskUserQuestion": return "";
    case "Read": return "Read " + base(input.file_path);
    case "Edit": case "MultiEdit": case "NotebookEdit": return "Edit " + base(input.file_path || input.notebook_path);
    case "Write": return "Write " + base(input.file_path);
    case "Bash": return cut(input.description || "Ran " + String(input.command || "").split("\n")[0]);
    case "Grep": return cut(`Searched "${input.pattern || ""}"`);
    case "Glob": return cut("Found " + (input.pattern || "files"));
    case "WebFetch": try { return "Fetched " + new URL(input.url).host; } catch { return "Fetched a page"; }
    case "WebSearch": return cut(`Searched the web: "${input.query || ""}"`);
    case "Agent": case "Task": return cut("Agent: " + (input.description || input.subagent_type || "task"));
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": return "Updated the to-do list";
    case "Skill": return cut("Skill " + (input.skill || ""));
    default: return cut(String(name || "").replace(/^mcp__.+?__/, "").replace(/_/g, " "));
  }
}

// The tunnel command: run while phone access is on, and started again (after 5 s, then longer) when it stops.
// The latest https link it prints is the tunnel link.
function tunnelStop() {
  clearTimeout(phone.retry);
  phone.retry = null;
  const p = phone.tunnel;
  phone.tunnel = null;
  phone.tunnelMsg = "";
  phone.link = "";
  if (!p) return;
  // (its own process group: the shell and the tool it started)
  try { process.kill(-p.pid, "SIGTERM"); } catch {}
  setTimeout(() => { try { process.kill(-p.pid, "SIGKILL"); } catch {} }, 3000);
}
function tunnelStart() {
  clearTimeout(phone.retry);
  phone.retry = null;
  const cmd = String(state.phone.cmd || "").trim();
  if (!cmd || !state.phone.on || !phone.server || phone.tunnel) return;
  const line = cmd.replace(/\{port\}/g, String(phone.port));
  // With the login shell's PATH (see readLoginEnv), as in a terminal tab.
  const p = spawn(loginEnv ? "/bin/sh" : process.env.SHELL || "/bin/zsh", [loginEnv ? "-c" : "-ilc", line],
    { cwd: HOME, env: loginEnv ? { ...loginEnv } : cleanEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  const began = Date.now();
  let out = "";
  phone.tunnel = p;
  setTimeout(() => { if (phone.tunnel === p) phone.tunnelMsg = ""; }, 20000); // it runs: the last failure is over
  const read = (d) => {
    if (phone.tunnel !== p) return; // (stopped: a tunnel before this one)
    out = (out + d.toString("utf8")).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").slice(-4000);
    // The latest link: a tool can print another one first (a page to turn its feature on, or to sign in), and the
    // tunnel's own once that is done. (Followed by a space or a line end: all of it is here.)
    const all = out.match(/https:\/\/[^\s"'<>\\]+(?=[\s"'<>])/g);
    if (!all) return;
    phone.tunnelMsg = "";
    const link = all[all.length - 1].replace(/[.,;:)\]]+$/, "");
    if (phone.link !== link) {
      phone.link = link;
      for (const c of [...phone.conns]) c.ws.close(); // (pages of the link before)
    }
  };
  p.stdout.on("data", read);
  p.stderr.on("data", read);
  const ended = (why) => {
    if (phone.tunnel !== p) return;
    phone.tunnel = null;
    const last = out.trim().split("\n").pop().trim().slice(0, 200);
    phone.tunnelMsg = `The tunnel command stopped${why}${last ? `: ${last}` : "."}`;
    if (Date.now() - began > 60000) phone.wait = 5000; // it ran a while: try again soon
    phone.retry = setTimeout(tunnelStart, phone.wait);
    phone.wait = Math.min(phone.wait * 2, 300000);
  };
  p.on("error", (e) => ended(` (${e.message})`));
  p.on("exit", (code) => ended(code == null ? "" : ` (exit code ${code})`));
}

function phoneStop() {
  tunnelStop();
  clearInterval(phone.beat);
  phone.beat = null;
  for (const c of [...phone.conns]) c.ws.close();
  if (phone.server) { const s = phone.server; phone.server = null; s.close(); if (s.closeAllConnections) s.closeAllConnections(); }
  phone.error = "";
}
function phoneStart() {
  phoneStop();
  if (!state.phone.on) return;
  phone.port = state.phone.port;
  phone.wait = 5000;
  try { fs.writeFileSync(PHONE_FILES["/manifest.json"][0], PHONE_MANIFEST); } catch {}
  try { fs.writeFileSync(PHONE_FILES["/sw.js"][0], PHONE_SW); } catch {}
  const s = phoneServe({ page: phonePage, files: PHONE_FILES, originOk: phoneOriginOk,
    onRefused: (o) => { phone.refused = o || "(none)"; },
    onSocket: (ws) => { if (phone.conns.size >= 8) return ws.close(); phoneConn(ws); } });
  s.on("error", (e) => {
    if (phone.server !== s) return;
    phone.server = null;
    phone.error = e.code === "EADDRINUSE" ? `Port ${phone.port} is in use. Choose a different port.` : `Could not start: ${e.message}`;
    tunnelStop();
  });
  phone.server = s;
  s.listen(phone.port, "127.0.0.1", () => tunnelStart()); // this Mac's own address only: the tunnel connects to it from here
  // A ping each 25 s keeps the tunnel's connection open; a page that has not answered for 70 s is gone.
  phone.beat = setInterval(() => { for (const c of [...phone.conns]) { if (Date.now() - c.ws.heard > 70000) c.ws.close(); else c.ws.ping(); } }, 25000);
}
const phoneInfo = () => ({
  on: !!state.phone.on, port: state.phone.port, link: phone.link, cmd: state.phone.cmd || "", defaultPort: PHONE_PORT,
  listening: !!(phone.server && phone.server.listening), error: phone.error, refused: phone.refused, clients: phone.conns.size,
  tunnel: phone.tunnelMsg || (phone.tunnel ? "running" : ""), qr: phoneOrigin() ? qrMatrix(phone.link) : null,
  talk: { ...state.talk, has: !!talkLib() }, // (has: this copy of Shelf has Talk, see talkLib)
});
ipcMain.handle("phone-get", () => phoneInfo());
// Returns the state as phone-get does; with "invalid" (why) when the values were refused and nothing changed.
ipcMain.handle("phone-set", async (_e, v) => {
  v = isMap(v) ? v : {};
  const port = Math.round(Number(v.port)) || PHONE_PORT, cmd = String(v.cmd || "").trim(), on = !!v.on;
  if (!(port >= 1024 && port <= 65535)) return { ...phoneInfo(), invalid: "The port must be a number from 1024 to 65535." };
  if (cmd.length > 500 || /[\0\r\n]/.test(cmd)) return { ...phoneInfo(), invalid: "The tunnel command must be one line, up to 500 characters." };
  if (on && !cmd) return { ...phoneInfo(), invalid: "Type the tunnel command." };
  const was = state.phone, restart = on !== !!was.on || port !== was.port || cmd !== (was.cmd || "") || (on && !phone.server);
  state.phone = { on, port, cmd };
  saveState();
  if (restart) { phone.refused = ""; phoneStart(); await new Promise((r) => setTimeout(r, 400)); } // (time for the port to open, or to fail)
  return phoneInfo();
});
app.whenReady().then(() => setTimeout(phoneStart, 3000)); // (after the login shell's environment is read: see readLoginEnv)

// Talk in a window of the app: the same conversation as a phone page's (see talkEngine), with the Mac's microphone
// and speakers. The window sends { t: "talk", on } and its microphone's sound on "talk", and gets the engine's
// messages on "talk-msg". What the engine needs of the window's sessions it asks the window ("talk-ask", answered
// on "talk-answer"): "rows" (its sessions), "current" (the id of the open one), "open" (open one, as a click) and
// "new" (start one in a folder).
const winTalk = new Map(); // webContents id -> its engine
const talkAsks = new Map(); // number -> the promise's resolve
let talkAskN = 0;
const talkAskWin = (wc, what, arg) => new Promise((res) => {
  if (wc.isDestroyed()) return res(null);
  const n = ++talkAskN;
  talkAsks.set(n, res);
  setTimeout(() => { if (talkAsks.delete(n)) res(null); }, 15000);
  wc.send("talk-ask", n, what, arg);
});
ipcMain.on("talk-answer", (_e, n, r) => { const f = talkAsks.get(n); if (f) { talkAsks.delete(n); f(r); } });
function winTalkEngine(wc) {
  const wid = wc.id;
  if (winTalk.has(wid)) return winTalk.get(wid);
  let known = new Map(); // the window's sessions as it last gave them
  const rows = async () => {
    const p = panelById(wins.get(wid)?.panel), got = await talkAskWin(wc, "rows");
    known = new Map((Array.isArray(got) ? got : []).filter((r) => isMap(r) && typeof r.id === "string").slice(0, 300)
      .map((r) => [r.id, { id: r.id, title: String(r.title || ""), status: String(r.status || ""), cwd: String(r.cwd || ""), host: String(r.host || ""), panel: p.id }]));
    return [...known.values()];
  };
  const e = talkEngine({
    say: (m) => { if (!wc.isDestroyed()) wc.send("talk-msg", m); },
    gone: () => wc.isDestroyed(),
    rows,
    current: async () => {
      const id = await talkAskWin(wc, "current");
      if (typeof id !== "string" || !terms.get(id)) return null;
      if (!known.has(id)) await rows();
      return known.get(id) || null;
    },
    open: async (row) => (await talkAskWin(wc, "open", row.id)) === true,
    write: (row, d) => { terms.get(row.id)?.proc.stdin.write(d); },
    create: async (cwd, host) => (await talkAskWin(wc, "new", { cwd: String(cwd), host: String(host || "") })) === true,
  });
  winTalk.set(wid, e);
  wc.once("destroyed", () => { e.stop(); winTalk.delete(wid); });
  return e;
}
ipcMain.on("talk", (e, m) => {
  if (!wins.has(e.sender.id) || !isMap(m)) return; // (a workspace's window only)
  const t = winTalkEngine(e.sender);
  if (m.t === "talk") { if (m.on) t.start(); else t.stop(true); }
  else if (m.t === "ta") t.audio(m.d);
});
ipcMain.handle("talk-able", () => talkReady());
// Settings > Talk (its own card: Talk is for the app's windows and for the phone page). has: this copy of Shelf has
// Talk (see talkLib). talk-set returns the state as talk-get does; with "invalid" (why) when the values were refused.
const talkInfo = () => ({ ...state.talk, has: !!talkLib() });
ipcMain.handle("talk-get", () => talkInfo());
// Talk's bill (Settings > Talk > Bill): what AWS billed for Nova Sonic in this month and the two before, from AWS Cost
// Explorer with Talk's profile (see bill in talk.js). Cost Explorer is about a day behind, and AWS charges $0.01 for
// each request, so Shelf asks it only on a click, and keeps the last bill to show again when Settings opens.
// talk-bill(fresh): fresh, ask AWS now; else the last bill of this profile, or null. { months, asOf, profile } or
// { error }.
let talkBillLast = null;
const monthStart = (d, add) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + add, 1)).toISOString().slice(0, 10);
ipcMain.handle("talk-bill", async (_e, fresh) => {
  const profile = state.talk.profile;
  if (!fresh) return talkBillLast && talkBillLast.profile === profile ? talkBillLast : null;
  const lib = talkLib();
  if (!lib || !lib.bill) return { error: "This copy of Shelf has no Talk." };
  const now = new Date();
  try {
    talkBillLast = { months: await lib.bill(profile, monthStart(now, -2), monthStart(now, 1)), asOf: now.toISOString(), profile };
    return talkBillLast;
  } catch (e) {
    const name = String((e && e.name) || ""), msg = String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 300);
    if (/Credential/i.test(name)) return { error: `No AWS credentials for ${profile ? `the profile "${profile}"` : "the default credentials of this Mac"}: ${msg}` };
    if (/AccessDenied/i.test(name)) return { error: `${msg} (The role of Talk's AWS profile needs ce:GetCostAndUsage for the bill.)` };
    return { error: msg };
  }
});
ipcMain.handle("talk-set", (_e, v) => {
  const talk = talkSettings(v);
  if (talk.invalid) return { ...talkInfo(), invalid: talk.invalid };
  if (JSON.stringify(talk.value) !== JSON.stringify(state.talk)) {
    state.talk = talk.value;
    saveState();
    // A conversation that runs ends (its account or model changed), and the pages show or hide the microphone.
    try { talkLib()?.forget(); } catch {}
    for (const pc of [...phone.conns]) { pc.talkStop(); try { pc.ws.send(JSON.stringify({ t: "talk", state: "off", able: talkReady() })); } catch {} }
    for (const e of winTalk.values()) e.stop();
    for (const { win } of wins.values()) if (!win.isDestroyed()) win.webContents.send("talk-msg", { t: "talk", state: "off", able: talkReady() });
  }
  return talkInfo();
});
// The Mac asks once if Shelf can use the microphone: true when it can.
ipcMain.handle("talk-mic", async () => {
  if (process.platform !== "darwin") return true;
  try {
    const st = systemPreferences.getMediaAccessStatus("microphone");
    return st === "granted" ? true : st === "not-determined" ? !!(await systemPreferences.askForMediaAccess("microphone")) : false;
  } catch { return true; }
});
app.on("will-quit", phoneStop);

const menuSend = (action) => () => sendFocused("menu", action);
const template = () => [
  {
    label: "Shelf",
    submenu: [
      { role: "about" }, { type: "separator" },
      { label: "Settings…", accelerator: "CmdOrCtrl+,", click: openSettings },
      ...(process.env.SHELF_LOADER ? [{ label: "Check for Updates…", click: () => checkUpdates(true) }]
        // A build that runs the code folder (build-app.sh): restart to pick up code changes. Kept sessions keep running.
        : [{ label: "Restart Shelf", accelerator: "CmdOrCtrl+Alt+R", click: () => { app.relaunch(); app.quit(); } }]),
      { type: "separator" },
      { role: "services" }, { type: "separator" },
      { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" },
    ],
  },
  {
    label: "File",
    submenu: [
      { label: "New Session", accelerator: "CmdOrCtrl+N", click: menuSend("new") },
      { label: "New Bot", accelerator: "CmdOrCtrl+Alt+B", click: menuSend("bot") },
      { label: "New Chat", accelerator: "CmdOrCtrl+Alt+N", click: menuSend("chat") },
      { type: "separator" },
      // Always another window, also of a workspace open already (each window: its own sessions on screen).
      { label: "New Window", submenu: state.panels.map((p) => ({ label: p.name || "Default", click: () => createWindow(p.id, true) })) },
      // ⌥⌘1 to ⌥⌘5: a workspace's window to the front, or opened (as in the sidebar's workspace menu, which lists them;
      // not listed here too: hidden items, their keys still work).
      ...state.panels.map((p, i) => ({ label: p.name || "Default", visible: false, acceleratorWorksWhenHidden: true,
        accelerator: `CmdOrCtrl+Alt+${i + 1}`, click: () => createWindow(p.id) })),
      { type: "separator" },
      { role: "close" },
    ],
  },
  {
    label: "Edit",
    submenu: [
      { role: "undo" }, { role: "redo" }, { type: "separator" },
      { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }, { type: "separator" },
      // Find in the open terminal. On the new-session screen ⌘F picks the folder (see renderer.js).
      { label: "Find…", accelerator: "CmdOrCtrl+F", click: menuSend("find") },
      { label: "Find Next", accelerator: "CmdOrCtrl+G", click: menuSend("find-next") },
      { label: "Find Previous", accelerator: "CmdOrCtrl+Shift+G", click: menuSend("find-prev") },
    ],
  },
  {
    label: "View",
    submenu: [
      { label: "Show Sessions", accelerator: "CmdOrCtrl+1", click: menuSend("view-code") },
      { label: "Show Bots", accelerator: "CmdOrCtrl+2", click: menuSend("view-bot") },
      { label: "Show Chats", accelerator: "CmdOrCtrl+3", click: menuSend("view-chat") },
      { type: "separator" },
      { label: "Show or Hide Sidebar", accelerator: "CmdOrCtrl+\\", click: menuSend("sidebar") },
      { label: "Show or Hide Changes", accelerator: "CmdOrCtrl+Shift+D", click: menuSend("changes") },
      { label: "Terminal", accelerator: "CmdOrCtrl+T", click: menuSend("shell") },
      { type: "separator" },
      { label: "Search", accelerator: "CmdOrCtrl+K", click: menuSend("search") },
      { label: "Refresh", accelerator: "CmdOrCtrl+R", click: menuSend("refresh") },
      { type: "separator" },
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "toggleDevTools" },
    ],
  },
  // The open session's actions, with the shortcuts the ⋯ menu shows (sessionItems in renderer.js).
  {
    label: "Session",
    submenu: [
      { label: "Pin or Unpin", accelerator: "CmdOrCtrl+Shift+P", click: menuSend("session:pin") },
      { label: "Rename", accelerator: "CmdOrCtrl+Shift+R", click: menuSend("session:rename") },
      { label: "Archive or Unarchive", accelerator: "CmdOrCtrl+Shift+A", click: menuSend("session:archive") },
      { type: "separator" },
      { label: "New Session in This Folder", accelerator: "CmdOrCtrl+Shift+N", click: menuSend("session:new-here") },
      { label: "Copy Resume Command", accelerator: "CmdOrCtrl+Shift+C", click: menuSend("session:copy-resume") },
      { label: "Copy Session ID", accelerator: "CmdOrCtrl+Alt+Shift+C", click: menuSend("session:copy-id") },
      { label: "Show Folder in Finder", accelerator: "CmdOrCtrl+Shift+O", click: menuSend("session:finder") },
      { type: "separator" },
      { label: "Keep Running On or Off", accelerator: "CmdOrCtrl+Shift+L", click: menuSend("session:keep") },
      { label: "Keep Mac Awake On or Off", click: menuSend("session:awake") },
      { type: "separator" },
      { label: "Redraw Screen", click: menuSend("session:redraw") },
      { label: "Stop Session", accelerator: "CmdOrCtrl+S", click: menuSend("session:stop") },
      { label: "Delete…", accelerator: "CmdOrCtrl+D", click: menuSend("session:delete") },
    ],
  },
  { role: "windowMenu" },
  // The title ends in a zero-width space: macOS adds its own search box to a menu titled exactly "Help".
  { label: "Help\u200B", submenu: [{ label: "Shelf Help", click: menuSend("help") }] },
];
const buildMenu = () => Menu.setApplicationMenu(Menu.buildFromTemplate(template()));

// App icon: the Shelf logo (a stack of three books, a >_ prompt cut into the top one) on a flat dark square. The same
// shapes as the logo on the home screen (index.html). Drawn once into userData; build-app.sh uses the file.
const SHELF_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 130 120"><rect x="10" y="84" width="110" height="30" rx="8" fill="#6e6e76"/><rect x="20" y="50" width="98" height="30" rx="8" fill="#8a8a92"/><rect x="4" y="16" width="104" height="30" rx="8" fill="#a8a8ae"/><path d="M22 24L32 31L22 38M40 38H56" fill="none" stroke="#1e1e1e" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></svg>`; // the cut-out uses the icon background color // the cut-out uses the icon background color
const ICON_FILE = "shelf-icon-flat.png"; // rounded, with margins: shown as is in the Dock while Shelf runs
const ICON_FULL = "shelf-icon-full.png"; // full square: for Shelf.app (build-app.sh); macOS rounds it itself.
// An icon file with its own rounded corners and margins gets glass shading on its shapes from macOS 26;
// a full square gets only the thin rim that other apps get (seen by testing, not documented).

// full = false: an 824 px rounded square in a 1024 px canvas (the macOS icon grid). full = true: the
// same picture scaled to fill the canvas.
async function drawIcon(full) {
  const w = new BrowserWindow({ show: false });
  try {
    await w.loadURL("data:text/html,<canvas></canvas>");
    const logo = "data:image/svg+xml;base64," + Buffer.from(SHELF_LOGO).toString("base64");
    const url = await w.webContents.executeJavaScript(`(async () => {
      const img = await new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.src = ${JSON.stringify(logo)}; });
      const c = document.createElement("canvas"); c.width = c.height = 1024;
      const g = c.getContext("2d");
      if (${!!full}) { g.translate(-100 * 1024 / 824, -100 * 1024 / 824); g.scale(1024 / 824, 1024 / 824); }
      g.fillStyle = "#1e1e1e"; /* the dark of the Terminal app icon */
      if (${!!full}) g.fillRect(100, 100, 824, 824); else { g.beginPath(); g.roundRect(100, 100, 824, 824, 185); g.fill(); }
      g.drawImage(img, 197, 221, 630, 582);
      return c.toDataURL("image/png");
    })()`);
    return Buffer.from(url.split(",")[1], "base64");
  } finally {
    w.destroy();
  }
}

// Shelf.app's own icon (Finder, the Dock, Launchpad), made new from the full square: Shelf 1.433 wrote its color icon
// there, and this puts the grey one back. With macOS's own tools (sips, iconutil); the Dock shows it from the next start.
async function setBundleIcon(full) {
  const bundle = path.resolve(process.execPath, "../../..");
  if (!bundle.endsWith(".app")) return;
  const icns = path.join(bundle, "Contents/Resources/electron.icns");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shelf-icon-")), set = path.join(tmp, "shelf.iconset");
  const run = (cmd, args) => new Promise((ok, no) => execFile(cmd, args, { timeout: 30000 }, (err) => (err ? no(err) : ok())));
  try {
    fs.mkdirSync(set);
    for (const s of [16, 32, 128, 256, 512]) {
      await run("/usr/bin/sips", ["-z", String(s), String(s), full, "--out", path.join(set, `icon_${s}x${s}.png`)]);
      await run("/usr/bin/sips", ["-z", String(s * 2), String(s * 2), full, "--out", path.join(set, `icon_${s}x${s}@2x.png`)]);
    }
    await run("/usr/bin/iconutil", ["-c", "icns", set, "-o", path.join(tmp, "shelf.icns")]);
    fs.copyFileSync(path.join(tmp, "shelf.icns"), icns);
    const now = new Date();
    fs.utimesSync(bundle, now, now); // (Finder sees that the app changed, and reads its icon again)
    await run("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", ["-f", bundle]).catch(() => {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function setDockIcon() {
  if (process.platform !== "darwin") return;
  // In Shelf.app, macOS draws the app's own icon (with the edge it gives every app); replacing it here
  // would make the Dock icon change when Shelf starts. Still draw the files, which build-app.sh uses.
  const inBundle = process.execPath.includes("/Shelf.app/");
  const out = path.join(app.getPath("userData"), ICON_FILE);
  try {
    // After Shelf 1.433 (its color icon, state.iconLook): the grey one drawn again, and put into Shelf.app.
    const again = "iconLook" in state;
    if (again || !fs.existsSync(out)) fs.writeFileSync(out, await drawIcon(false));
    const full = path.join(app.getPath("userData"), ICON_FULL);
    if (again || !fs.existsSync(full)) fs.writeFileSync(full, await drawIcon(true));
    if (again) {
      if (inBundle) await setBundleIcon(full);
      delete state.iconLook;
      saveState();
    }
    const icon = nativeImage.createFromPath(out);
    if (!inBundle && !icon.isEmpty()) app.dock.setIcon(icon);
  } catch {
    // keep the default icon
  }
}

// Shelf > About Shelf
app.setAboutPanelOptions({
  applicationName: "Shelf",
  applicationVersion: require("./package.json").version,
  version: "",
  credits: "by Ebrahim Ghazisaeedi ebrahim@ghazisaeedi.net",
});

app.whenReady().then(() => {
  setDockIcon();
  buildMenu();
  // Shelf kept the Mac awake and did not quit normally: let it sleep again.
  if (state.awakeSet) execFile("/usr/bin/sudo", pmsetArgs(false), () => { state.awakeSet = false; saveState(); });
  // The panels that were open when Shelf quit; Default if none was.
  for (const id of state.openPanels.length ? state.openPanels : ["default"]) createWindow(id, true); // two of a panel: both
});
app.on("before-quit", () => { quitting = true; });
// Closing the Settings window alone does not quit Shelf while a panel is open.
app.on("window-all-closed", () => app.quit());
// Stop every session this app started; the helper passes the signal on to Claude.
app.on("will-quit", () => {
  saveCache(true); // (the next start then reads only what changed)
  for (const t of terms.values()) t.proc.kill();
  if (awakeOn || state.awakeSet) {
    try { execFileSync("/usr/bin/sudo", pmsetArgs(false), { timeout: 3000, stdio: "ignore" }); } catch {}
    state.awakeSet = false;
    saveState();
  }
});
