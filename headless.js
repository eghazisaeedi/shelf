#!/usr/bin/env node
// Shelf without a window: only phone access (see "phone access" in main.js), for a machine with no screen, such as
// a Linux server or a cloud desktop. It runs main.js under plain Node, with a stand-in for Electron: no window opens,
// and the phone page shows the sessions of this machine (and of the hosts in its settings, if any).
//
//   node headless.js [--port <n>] [--tunnel "<command>"] [--config <folder>] [--start <folder>] [--data <folder>]
//                    [--talk on|off] [--profile <name>] [--region <name>]
//
//   --port    the port of the phone page, on this machine's own address only (127.0.0.1). Default: 7717, or the saved one.
//   --tunnel   the command that starts your tunnel; {port} in it is the port. Shelf runs it and takes the latest https
//              link it prints (shown below, with its QR code). "" removes a saved one. Without a tunnel command the
//              page is reachable on this machine only (or through your own port forward).
//   --config   the Claude config folder of the sessions here. Default: ~/.claude, or the saved one.
//   --start    the folder that a new session starts in. Default: the home folder, or the saved one.
//   --data     where Shelf keeps its settings. Default: ~/.config/Shelf (macOS: ~/Library/Application Support/Shelf-headless).
//   --talk     on or off: a spoken conversation on the phone page (a microphone at its top), with Amazon Nova Sonic in
//              your AWS account (AWS bills that account). Default: off, or the saved one.
//   --profile  the AWS profile for --talk, one of this machine's AWS config. "" is the machine's default credentials.
//   --region   the AWS region for --talk. Default: us-east-1, or the saved one.
//
//   node headless.js --update [--data <folder>]
//
//   Installs a newer Shelf from Shelf's GitHub release (the same file that updates the app), then ends; it does not
//   start phone access. The update goes into <data>/code/<version>, and the next start runs it (as loader.js does in the app).
//
// The options are saved: a later start without them uses the same ones. Ctrl-C (or a TERM signal) stops it; sessions
// that are kept running continue. Needs Node 18 or later, python3, the claude command, and tmux.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const Module = require("module");

const HOME = os.homedir();
const fail = (text) => { console.error(text); process.exit(2); };

// ---------- options ----------

const opts = {};
{
  const names = ["port", "tunnel", "config", "start", "data", "talk", "profile", "region"], argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      const text = fs.readFileSync(__filename, "utf8").split("\n");
      console.log(text.slice(1, text.indexOf('"use strict";')).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
      process.exit(0);
    }
    // --update, alone or with the link or file after it.
    if (a === "--update") { opts.update = i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[++i] : ""; continue; }
    if (a === "--version") { opts.version = true; continue; } // the version that a start runs (an installed update's, if there is one)
    const m = /^--([a-z]+)(?:=([\s\S]*))?$/.exec(a);
    if (!m || !names.includes(m[1])) fail(`Unknown option: ${a}\nTry: node headless.js --help`);
    if (m[2] === undefined && i + 1 >= argv.length) fail(`--${m[1]} needs a value.`);
    opts[m[1]] = m[2] !== undefined ? m[2] : argv[++i];
  }
}
// main.js takes the words after the script as folders to list: it gets none.
process.argv = process.argv.slice(0, 2);

const DATA = path.resolve(String(opts.data || (process.platform === "darwin" ? path.join(HOME, "Library", "Application Support", "Shelf-headless") : path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"), "Shelf"))).replace(/^~(?=$|\/)/, HOME));

const UPDATING = opts.update !== undefined || !!opts.version; // only install an update (or say the version), then end

// The options go into Shelf's saved state, where main.js reads them (as Settings writes them in the app).
if (UPDATING) fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
else {
  const file = path.join(DATA, "state.json");
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT" && e.code !== "ENOTDIR") fail(`Could not read ${file}: ${e.message}`); }
  if (!state || typeof state !== "object" || Array.isArray(state)) state = {};
  const folder = (v, name) => { const f = String(v).trim().replace(/(.)\/+$/, "$1"); if (!/^(~|\/)/.test(f)) fail(`--${name} must start with ~ or /.`); return f; };
  if (!Array.isArray(state.panels) || !state.panels.length || state.panels[0].id !== "default") state.panels = [{ id: "default", name: "", local: "~/.claude", hosts: [] }];
  if (opts.config !== undefined) state.panels[0].local = folder(opts.config, "config");
  if (opts.start !== undefined) state.panels[0].localStart = folder(opts.start, "start");
  const phone = state.phone && typeof state.phone === "object" ? state.phone : {};
  let port = Number.isInteger(phone.port) ? phone.port : 7717;
  if (opts.port !== undefined) { port = Number(opts.port); if (!Number.isInteger(port) || port < 1024 || port > 65535) fail("--port must be a number from 1024 to 65535."); }
  let cmd = String(phone.cmd || "");
  if (opts.tunnel !== undefined) { cmd = String(opts.tunnel).trim(); if (cmd.length > 500 || /[\0\r\n]/.test(cmd)) fail("--tunnel must be one line, up to 500 characters."); }
  state.phone = { on: true, port, cmd };
  // Talk (see "talk" in main.js, which checks the values again): an option changes only its own value.
  if (opts.talk !== undefined || opts.profile !== undefined || opts.region !== undefined) {
    const talk = state.talk && typeof state.talk === "object" && !Array.isArray(state.talk) ? { ...state.talk } : {};
    if (opts.talk !== undefined) { if (!/^(on|off)$/.test(opts.talk)) fail("--talk must be on or off."); talk.on = opts.talk === "on"; }
    if (opts.profile !== undefined) { talk.profile = String(opts.profile).trim(); if (talk.profile.length > 100 || /[\0\r\n]/.test(talk.profile)) fail("--profile must be one line, up to 100 characters."); }
    if (opts.region !== undefined) { talk.region = String(opts.region).trim(); if (!/^[a-z0-9-]{1,30}$/.test(talk.region)) fail("--region must look like us-east-1."); }
    state.talk = talk;
  }
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 }); // (only once the options are good)
  fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
}

// ---------- the stand-in for Electron ----------

// Anything main.js asks of a window, a menu or the Dock: an object that takes every call and does nothing. Each
// property and each call's result is such an object again; as text it is "", as a number 0.
const nothing = (own = {}) => {
  const f = function () {};
  const p = new Proxy(f, {
    get(_t, k) {
      if (k in own) return own[k];
      if (k === "then" || k === "catch" || k === "finally") return undefined; // (not a promise: `await` gives it back)
      if (k === Symbol.toPrimitive) return (hint) => (hint === "number" ? 0 : "");
      if (k === Symbol.iterator) return function* () {};
      if (k === "toString" || k === "toJSON") return () => "";
      if (k === "valueOf") return () => 0;
      if (k === "length") return 0;
      if (typeof k === "symbol") return undefined;
      return (own[k] = nothing());
    },
    set(_t, k, v) { own[k] = v; return true; },
    has: (_t, k) => k in own,
    apply: () => p,
    construct: () => nothing(),
  });
  return p;
};
// With the events of an EventEmitter (app, the screen, the power monitor), so that main.js's handlers register.
const emitter = (own = {}) => {
  const e = new EventEmitter();
  e.on("error", () => {});
  for (const k of ["on", "once", "off", "emit", "removeListener", "removeAllListeners", "addListener", "listenerCount"]) own[k] = (...a) => { const r = e[k](...a); return k === "emit" || k === "listenerCount" ? r : own.self; };
  return (own.self = nothing(own));
};

let quitting = false, winId = 0, again = false;
let running = null; // the code that runs: { dir, version } (see "the code to run" below)
// Start again, as a new process with the saved options (after an update, or when an update's code does not start).
function startAgain() {
  const env = { ...process.env };
  if (PIDFILE) env.SHELF_PIDFILE = PIDFILE;
  require("child_process").spawn(process.execPath, [__filename, "--data", DATA], { stdio: "inherit", env }).unref();
}
const app = emitter({
  isPackaged: false, name: "Shelf",
  getName: () => "Shelf",
  getVersion: () => (running ? running.version : require("./package.json").version),
  getAppPath: () => __dirname,
  getLocale: () => "en-US",
  getPath: (n) => (n === "userData" || n === "sessionData" || n === "logs" || n === "crashDumps" ? DATA : n === "home" ? HOME : n === "temp" ? os.tmpdir()
    : n === "appData" ? path.dirname(DATA) : n === "exe" ? process.execPath : path.join(HOME, n[0].toUpperCase() + n.slice(1))), // (Desktop, Documents, Downloads…)
  isReady: () => true,
  // Its handlers run once main.js has loaded. To install an update only, never: nothing of the app starts then
  // (no phone page, no tunnel), and main.js is there only for what it knows about updates.
  whenReady: () => (UPDATING ? new Promise(() => {}) : Promise.resolve()),
  requestSingleInstanceLock: () => true,
  // As Electron: before-quit, then will-quit (main.js stops the tunnel and its terminals there), then the end.
  quit: () => {
    if (quitting || UPDATING) return;
    quitting = true;
    for (const ev of ["before-quit", "will-quit", "quit"]) try { app.emit(ev, { preventDefault() {} }); } catch (e) { console.error(e); }
    // (A stop asked for in its first seconds: it started fine, so .trying goes, else the next start sets it aside.)
    try { fs.rmSync(TRYING, { force: true }); } catch {}
    setTimeout(() => { if (again) startAgain(); process.exit(0); }, 300); // (time for the stop signals to go out)
  },
  exit: (code = 0) => process.exit(code),
  relaunch: () => { again = true; },
});
// A window: never shown. main.js keeps it in its list of windows; what it sends to it goes nowhere.
function BrowserWindow() {
  const id = ++winId;
  return emitter({ id, isDestroyed: () => false, isVisible: () => false, isFocused: () => false, isMinimized: () => false, isFullScreen: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }), getSize: () => [1200, 800], getPosition: () => [0, 0],
    loadFile: () => Promise.resolve(), loadURL: () => Promise.resolve(),
    webContents: emitter({ id, isDestroyed: () => false, send: () => {}, setWindowOpenHandler: () => {}, executeJavaScript: () => Promise.resolve(),
      capturePage: () => Promise.resolve(nothing({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) })) }) });
}
BrowserWindow.getAllWindows = () => [];
BrowserWindow.getFocusedWindow = () => null;
BrowserWindow.fromWebContents = () => null;
const handlers = new Map(); // what a window would ask of main.js: used below for the phone settings' state
const cancelled = () => Promise.resolve({ canceled: true, filePaths: [], response: 0, checkboxChecked: false });
// A box with a question: nobody is there to answer. While it runs, the answer is its Cancel (the last button if it
// names none). To install an update (asked for with --update), it is its first choice (Install), and what the
// boxes said is kept, to show if the update does not install.
const said = [];
const box = (...a) => {
  const o = a.find((x) => x && typeof x === "object" && !Array.isArray(x) && ("message" in x || "buttons" in x)) || {};
  const n = Array.isArray(o.buttons) ? o.buttons.length : 1;
  if (o.message) said.push([o.message, o.detail].filter(Boolean).join(" "));
  return Promise.resolve({ response: UPDATING ? (Number.isInteger(o.defaultId) ? o.defaultId : 0) : Number.isInteger(o.cancelId) ? o.cancelId : n - 1, checkboxChecked: false });
};
const electron = nothing({
  app, BrowserWindow,
  ipcMain: emitter({ handle: (n, f) => { handlers.set(n, f); }, removeHandler: (n) => { handlers.delete(n); } }),
  dialog: nothing({ showMessageBox: box, showOpenDialog: cancelled, showSaveDialog: cancelled, showErrorBox: (t, m) => console.error(`${t}: ${m}`) }),
  shell: nothing({ openPath: () => Promise.resolve(""), openExternal: () => Promise.resolve() }),
  clipboard: nothing({ readText: () => "", writeText: () => {} }),
  Menu: nothing({ buildFromTemplate: () => nothing(), setApplicationMenu: () => {}, getApplicationMenu: () => null }),
  nativeImage: nothing({ createFromPath: () => nothing({ isEmpty: () => true }), createEmpty: () => nothing({ isEmpty: () => true }) }),
  Notification: Object.assign(function Notification() { return emitter({ show: () => {}, close: () => {} }); }, { isSupported: () => false }),
  screen: emitter({ getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 0, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, workAreaSize: { width: 1920, height: 1080 } }),
    getDisplayMatching: () => electron.screen.getPrimaryDisplay(), getDisplayNearestPoint: () => electron.screen.getPrimaryDisplay(), getCursorScreenPoint: () => ({ x: 0, y: 0 }) }),
  nativeTheme: emitter({ themeSource: "dark", shouldUseDarkColors: true }),
  powerMonitor: emitter({}),
});
const load = Module._load;
Module._load = function (request, ...rest) { return request === "electron" ? electron : load.call(this, request, ...rest); };

// A server has more than one account, and each can reach 127.0.0.1. The phone page's port takes a connection only
// from a program of this user (the tunnel's, which Shelf starts; a browser or a port forward of yours): Linux says
// which user owns the other end, in /proc/net/tcp. A connection whose owner cannot be found is closed.
const peerUid = (socket) => {
  const hex = (ip, port) => `${ip.split(".").reverse().map((n) => Number(n).toString(16).padStart(2, "0")).join("")}:${port.toString(16).padStart(4, "0")}`.toUpperCase();
  const ip4 = (a) => String(a || "").replace(/^::ffff:/, "");
  const peer = ip4(socket.remoteAddress), here = ip4(socket.localAddress);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(peer) || !/^\d+\.\d+\.\d+\.\d+$/.test(here)) return -1;
  const local = hex(peer, socket.remotePort), remote = hex(here, socket.localPort); // (as the other end sees them)
  for (const line of fs.readFileSync("/proc/net/tcp", "utf8").split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f[1] === local && f[2] === remote) return Number(f[7]);
  }
  return -1;
};
if (process.platform === "linux") {
  const http = require("http"), create = http.createServer, me = process.getuid();
  http.createServer = (...a) => {
    const s = create(...a);
    s.on("connection", (socket) => {
      let uid = -1;
      try { uid = peerUid(socket); } catch {}
      // (root too: a tunnel run as a service, tailscaled say; it can read all of this user's anyway)
      if (uid !== me && uid !== 0) { console.error(`[shelf] closed a connection from ${uid < 0 ? "an unknown user" : `user ${uid}`} on this machine`); socket.destroy(); }
    });
    return s;
  };
}

// As in the app, an error in one handler does not stop the rest (there Electron shows it in a box).
process.on("uncaughtException", (e) => console.error(`[shelf] ${e && e.stack ? e.stack : e}`));
process.on("unhandledRejection", (e) => console.error(`[shelf] ${e && e.stack ? e.stack : e}`));
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => app.quit());

// ---------- start ----------

process.env.SHELF_HEADLESS = "1";
process.env.SHELF_LOADER = "1"; // (main.js then clears older installed updates: see removeOldUpdates there)
// For shelf-server (its stop and status): this process's number, in the file it names; gone when Shelf stops.
const PIDFILE = UPDATING ? "" : process.env.SHELF_PIDFILE;
delete process.env.SHELF_PIDFILE; // (not for the sessions that start from here)
if (PIDFILE) {
  try { fs.writeFileSync(PIDFILE, String(process.pid)); } catch (e) { fail(`Could not write ${PIDFILE}: ${e.message}`); }
  process.on("exit", () => { try { if (fs.readFileSync(PIDFILE, "utf8").trim() === String(process.pid)) fs.unlinkSync(PIDFILE); } catch {} });
}

// ---------- the code to run ----------

// As loader.js in the app: the newest code runs. That is an update installed with --update (in <data>/code/<version>:
// the files of a .shelfupdate, whose main.js holds the phone page and the help), or else the code beside this file.
// An update that did not get through its first seconds last time is set aside and not used again.
const vm = require("vm");
const BUILTIN = __dirname, CODE = path.join(DATA, "code"), TRYING = path.join(CODE, ".trying"); // .trying: the version that starts now
const versionOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
const newer = (a, b) => { // a newer than b ("1.10.0" > "1.9.0")
  const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
// An update that does not start is renamed <version>.failed and not tried again.
function setAside(dir) {
  try {
    fs.rmSync(`${dir}.failed`, { recursive: true, force: true }); // (from an earlier try of the same version)
    fs.renameSync(dir, `${dir}.failed`);
  } catch {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} // not tried again, either way
  }
  fs.rmSync(TRYING, { force: true });
}
// The code folders to try, newest first, ending with the one beside this file.
function candidates() {
  const builtin = versionOf(BUILTIN);
  if (!UPDATING) {
    let failed = null;
    try { failed = fs.readFileSync(TRYING, "utf8").trim(); } catch {}
    if (failed) { console.error(`[shelf] Shelf ${failed} did not start last time: set aside.`); setAside(path.join(CODE, failed)); }
  }
  let names = [];
  try { names = fs.readdirSync(CODE).filter((n) => /^\d+\.\d+\.\d+$/.test(n)); } catch {}
  names = names.filter((n) => newer(n, builtin)).sort((a, b) => (newer(a, b) ? -1 : 1));
  const out = [];
  for (const n of names) {
    const dir = path.join(CODE, n);
    try {
      if (versionOf(dir) !== n) continue;
      new vm.Script(fs.readFileSync(path.join(dir, "main.js"), "utf8")); // a syntax error: try the next one
      // The terminal library stays with the package: the update's folder links to it (again, in case the package moved).
      const link = path.join(dir, "node_modules");
      fs.rmSync(link, { force: true, recursive: true });
      fs.symlinkSync(path.join(BUILTIN, "node_modules"), link);
      out.push({ dir, version: n });
    } catch {}
  }
  return [...out, { dir: BUILTIN, version: builtin, builtin: true }];
}
if (opts.version) { console.log(candidates()[0].version); process.exit(0); }
for (const c of candidates()) {
  running = c;
  if (c.builtin) { require(path.join(c.dir, "main.js")); break; }
  if (!UPDATING) fs.writeFileSync(TRYING, c.version); // still there at the next start if this one stops in its first seconds
  try {
    require(path.join(c.dir, "main.js"));
    break;
  } catch (e) {
    console.error(`[shelf] Shelf ${c.version} did not start: ${e && e.stack ? e.stack : e}`);
    handlers.clear();
    if (UPDATING) continue; // (only its update code is wanted: the next one has it too)
    // It may have set things up before it failed: start again as a new process, which skips it.
    setAside(c.dir);
    startAgain();
    process.exit(0);
  }
}
if (!UPDATING) setTimeout(() => fs.rmSync(TRYING, { force: true }), 5000).unref(); // it runs: not set aside at the next start

// ---------- install an update, then end (--update) ----------

// From Shelf's GitHub release only: main.js gets it, checks it and installs it, as Shelf > Check for Updates does in
// the app; its questions are answered with Install (see box above).
async function update(src) {
  const done = (code, text) => { (code === 1 ? console.error : console.log)(text); process.exit(code); }; // 0: installed, 3: nothing newer, 1: failed
  const installed = (v) => fs.existsSync(path.join(CODE, v, "main.js"));
  const current = running.version;
  if (src) done(1, "Shelf updates only from its GitHub release: run shelf-server update, without a link or file.");
  const check = handlers.get("update-check");
  if (!check) done(1, "This Shelf cannot check for updates.");
  const r = await check();
  if (r && r.error) done(1, `Shelf could not check for updates: ${r.error}`);
  if (!r || !r.newer) done(3, `Shelf is up to date: you have ${current}${r ? `; the release has ${r.version}` : ""}.`);
  if (installed(r.version)) done(0, `Shelf ${r.version} is installed (you had ${current}).`);
  done(1, `Shelf could not install ${r.version}.${said.length ? ` ${said[said.length - 1]}` : ""}`);
}
if (UPDATING) { update(opts.update).catch((e) => { console.error(`Shelf could not update: ${e && e.message ? e.message : e}`); process.exit(1); }); return; }

// What the Settings window shows in the app, here in the terminal: the port, the tunnel's state, and its link with
// the QR code. Printed when it changes.
const info = handlers.get("phone-get");
if (!info) fail("This main.js has no phone access (it needs Shelf 1.327.0 or later).");
// Two rows of the code per line of text, light on dark as a phone's camera expects (dark modules on a light ground).
function qrText(rows) {
  const n = rows.length, at = (x, y) => x >= 0 && y >= 0 && x < n && y < n && rows[y][x] === "1", out = [];
  for (let y = -2; y < n + 2; y += 2) {
    let line = "  ";
    for (let x = -2; x < n + 2; x++) { const top = !at(x, y), bottom = !at(x, y + 1); line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " "; }
    out.push(line);
  }
  return out.join("\n");
}
let shown = "";
function report() {
  let p;
  try { p = info(); } catch { return; }
  const lines = [];
  if (p.error) lines.push(p.error);
  else if (!p.listening) return; // (starting)
  else {
    lines.push(`Shelf ${app.getVersion()}: the phone page is on http://127.0.0.1:${p.port} (this machine only).`);
    if (!p.cmd) lines.push("No tunnel command: use --tunnel \"<command>\", or your own port forward to that port.");
    else if (p.tunnel && p.tunnel !== "running") lines.push(p.tunnel);
    else if (!p.link) lines.push("The tunnel command runs. No link from it yet.");
    if (p.link) lines.push(`Open on the phone: ${p.link}`, p.qr ? qrText(p.qr) : "");
    if (p.refused) lines.push(`Refused a page of ${p.refused}: its address is not the tunnel link.`);
    if (p.talk && p.talk.on) lines.push(p.talk.has ? `Talk is on: AWS profile ${p.talk.profile || "(default credentials)"}, region ${p.talk.region}.` : "Talk is on, but this copy of Shelf was built without it.");
    // (main.js looks at the update link when it starts and then each 6 hours, as in the app)
    let found = null;
    try { found = handlers.get("update-available")(); } catch {}
    if (found) lines.push(`Shelf ${found} is available. To install it: shelf-server update`);
  }
  const text = lines.filter(Boolean).join("\n"); // (no empty line inside a report: shelf-server takes the last one by them)
  if (text === shown) return;
  shown = text;
  console.log(`\n${text}`);
}
setInterval(report, 1000);
