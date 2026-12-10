const { contextBridge, ipcRenderer, webUtils } = require("electron");

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);


// Colors (Settings). Shelf is drawn in greys between its background (#151515) and text (#cccccc). A grey of
// level v becomes the same mix of the chosen colors: v=21 is the background, v=204 the text, others in proportion.
// Colored accents are left alone. With the default colors nothing changes.
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
let pal = { bg: "#151515", fg: "#cccccc" };
try { pal = ipcRenderer.sendSync("colors-get") || pal; } catch {}
function mapGrey(v, alpha) {
  const b = hexRgb(pal.bg), f = hexRgb(pal.fg), t = (v - 21) / 183;
  const c = b.map((x, i) => Math.max(0, Math.min(255, Math.round(x + (f[i] - x) * t))));
  return alpha == null ? "#" + c.map((x) => x.toString(16).padStart(2, "0")).join("") : `rgba(${c.join(", ")}, ${alpha})`;
}
// A color written as #rgb, #rrggbb or rgb(...) whose red, green and blue are equal is a grey; rgba ones (shadows) stay.
function mapColors(text) {
  return String(text)
    .replace(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi, (m, h) => {
      const x = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
      const [r, g, b] = hexRgb("#" + x);
      return r === g && g === b ? mapGrey(r) : m;
    })
    .replace(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/g, (m, r, g, b) => (r === g && g === b ? mapGrey(+r) : m));
}
// Each style rule's original text is kept, so a new choice maps from the originals again.
const ruleOrig = new WeakMap();
function applyColors() {
  const walk = (rules) => {
    for (const r of rules) {
      if (r.cssRules && !r.style) { walk(r.cssRules); continue; }
      if (!r.style) continue;
      if (!ruleOrig.has(r)) ruleOrig.set(r, Array.from(r.style).map((p) => [p, r.style.getPropertyValue(p), r.style.getPropertyPriority(p)]));
      for (const [p, v, prio] of ruleOrig.get(r)) { const nv = mapColors(v); if (nv !== r.style.getPropertyValue(p)) r.style.setProperty(p, nv, prio); }
    }
  };
  for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch {} }
  for (const el of document.querySelectorAll("svg [fill], svg [stroke]")) {
    for (const a of ["fill", "stroke"]) {
      if (!el.hasAttribute(a)) continue;
      const k = "data-orig-" + a;
      if (!el.hasAttribute(k)) el.setAttribute(k, el.getAttribute(a));
      el.setAttribute(a, mapColors(el.getAttribute(k)));
    }
  }
  for (const fn of colorListeners) fn();
}
const colorListeners = [];
// The page's own colors would show first and then change: with colors chosen, it stays hidden (the window's
// background has the chosen color) until they are applied.
const custom = pal.bg !== "#151515" || pal.fg !== "#cccccc";
if (custom) {
  const hide = () => { if (document.documentElement) { document.documentElement.style.visibility = "hidden"; return true; } };
  if (!hide()) { const mo = new MutationObserver(() => { if (hide()) mo.disconnect(); }); mo.observe(document, { childList: true }); }
}
window.addEventListener("DOMContentLoaded", () => {
  applyColors();
  if (custom) document.documentElement.style.visibility = "";
  // Painted in its colors (two frames on): its window turns see-through now (see createWindow in main.js).
  requestAnimationFrame(() => requestAnimationFrame(() => ipcRenderer.send("painted")));
});
ipcRenderer.on("colors", (_e, c) => { pal = c; applyColors(); });

contextBridge.exposeInMainWorld("api", {
  listSessions: call("list-sessions"),
  getRoots: call("get-roots"),
  whoami: call("whoami"),
  running: call("running"),
  live: call("live"),
  hosts: call("hosts"),
  openSettings: call("open-settings"),
  keepAlive: call("keep-alive"),
  seenGet: call("seen-get"),
  seenSet: call("seen-set"),
  phoneViews: call("phone-views"),
  setKeepAlive: call("set-keep-alive"),
  keepDefaults: call("keep-defaults"),
  remoteList: call("remote-list"),
  tmuxPath: call("tmux-path"),
  remoteStop: call("remote-stop"),
  remoteKeepOff: call("remote-keep-off"),
  remoteKeepOn: call("remote-keep-on"),
  remoteUpload: call("remote-upload"),
  savePastedImage: call("save-pasted-image"),
  copyToHost: call("copy-to-host"),
  copyFromHost: call("copy-from-host"),
  copyHostToHost: call("copy-host-to-host"),
  shelfDirCopy: call("shelf-dir-copy"),
  localTmux: call("local-tmux"),
  localStop: call("local-stop"),
  localKeepSwitch: call("local-keep-switch"),
  newId: call("new-id"),
  pickFolder: call("pick-folder"),
  togglePin: call("toggle-pin"),
  pinsSet: call("pins-set"),
  fullscreenGet: call("fullscreen-get"),
  fullscreenSet: call("fullscreen-set"),
  termFontGet: call("term-font-get"),
  termFontSet: call("term-font-set"),
  chatFontGet: call("chat-font-get"),
  chatFontSet: call("chat-font-set"),
  shellWhere: call("shell-where"),
  seeThroughGet: () => ipcRenderer.sendSync("see-through-get"),
  onTermFont: (fn) => ipcRenderer.on("term-font", (_e, n) => fn(n)),
  onChatFont: (fn) => ipcRenderer.on("chat-font", (_e, n) => fn(n)),
  pageClearGet: () => ipcRenderer.sendSync("page-clear-get"),
  pageClearSet: call("page-clear-set"),
  onPageClear: (fn) => ipcRenderer.on("page-clear", (_e, n) => fn(n)),
  scrollSpeedGet: call("scroll-speed-get"),
  scrollSpeedSet: call("scroll-speed-set"),
  quickInfo: call("quick-info"),
  quickKeySet: call("quick-key-set"),
  quickKeyRemove: call("quick-key-remove"),
  deleteSession: call("delete-session"),
  agentsList: call("agents-list"),
  botCreate: call("bot-create"),
  botMdGet: call("bot-md-get"),
  botMdSet: call("bot-md-set"),
  quickTried: call("quick-tried"),
  paneRename: call("pane-rename"),
  paneSend: call("pane-send"),
  paneText: call("pane-text"),
  whatsNew: call("whats-new"),
  helpText: call("help-text"),
  ckAsk: call("ck-ask"),
  ckOthers: call("ck-others"),
  statusReport: (m) => ipcRenderer.send("status-report", m),
  chatRead: call("chat-read"),
  chatImage: call("chat-image"),
  chatSay: call("chat-say"),
  chatViewGet: call("chat-view-get"),
  chatViewSet: call("chat-view-set"),
  onChatView: (fn) => ipcRenderer.on("chat-view", (_e, on) => fn(on)),
  onCkAsk: (fn) => ipcRenderer.on("ck-ask", (_e, ids) => fn(ids)),
  onLead: (fn) => ipcRenderer.on("lead", (_e, on) => fn(on)),
  onSeen: (fn) => ipcRenderer.on("seen", (_e, seen) => fn(seen)),
  onPhoneViews: (fn) => ipcRenderer.on("phone-views", (_e, ids) => fn(ids)),
  searchContent: call("search-content"),
  paneKey: call("pane-key"),
  cockpitAutoGet: call("cockpit-auto-get"),
  durableJobs: call("durable-jobs"),
  durableJobDelete: call("durable-job-delete"),
  cockpitAutoSet: call("cockpit-auto-set"),
  onCockpitAuto: (fn) => ipcRenderer.on("cockpit-auto", (_e, on) => fn(on)),
  linkPlan: call("link-plan"),
  linkReach: call("link-reach"),
  makeTitle: call("make-title"),
  folderViewGet: call("folder-view-get"),
  folderViewSet: call("folder-view-set"),
  onFolderView: (fn) => ipcRenderer.on("folder-view", (_e, v) => fn(v)),
  toggleAwake: call("toggle-awake"),
  toggleArchive: call("toggle-archive"),
  rename: call("rename"),
  claudeRename: call("claude-rename"),
  notify: call("notify"),
  onOpenSession: (fn) => ipcRenderer.on("open-session", (_e, key) => fn(key)),
  takeTerm: call("take-term"),
  runsHere: call("runs-here"),
  popOut: call("pop-out"),
  dragSession: (key, name) => ipcRenderer.send("drag-session", key, name),
  popOpen: call("pop-open"),
  onTermMoved: (fn) => ipcRenderer.on("term-moved", (_e, key) => fn(key)),
  panelInfo: call("panel-info"),
  workspaces: call("workspaces"),
  workspaceOpen: call("workspace-open"),
  onPanelUpdated: (fn) => ipcRenderer.on("panel-updated", () => fn()),
  focusOwner: call("focus-owner"),
  panelsGet: call("panels-get"),
  panelsSave: call("panels-save"),
  copy: call("copy"),
  reveal: call("reveal"),
  openUrl: call("open-url"),
  gitDiff: call("git-diff"),
  fileDiff: call("file-diff"),
  readPath: call("read-path"),
  firstExisting: call("first-existing"),
  termStart: call("term-start"),
  termKill: call("term-kill"),
  termWrite: (key, data) => ipcRenderer.send("term-write", key, data),
  termResize: (key, rows, cols) => ipcRenderer.send("term-resize", key, rows, cols),
  paneCapture: call("pane-capture"),
  paneAlternate: call("pane-alternate"),
  paneMouse: call("pane-mouse"),
  onTermData: (fn) => ipcRenderer.on("term-data", (_e, key, data) => fn(key, data)),
  onTermExit: (fn) => ipcRenderer.on("term-exit", (_e, key, code) => fn(key, code)),
  onMenu: (fn) => ipcRenderer.on("menu", (_e, action) => fn(action)),
  phoneGet: call("phone-get"),
  // Talk in this window (see talkEngine in main.js, and "talk" in renderer.js).
  talkAble: call("talk-able"),
  talkGet: call("talk-get"),
  talkSet: call("talk-set"),
  talkBill: call("talk-bill"),
  talkMic: call("talk-mic"),
  talkSend: (m) => ipcRenderer.send("talk", m),
  onTalk: (fn) => ipcRenderer.on("talk-msg", (_e, m) => fn(m)),
  onTalkAsk: (fn) => ipcRenderer.on("talk-ask", (_e, n, what, arg) => {
    Promise.resolve().then(() => fn(what, arg)).then((r) => ipcRenderer.send("talk-answer", n, r), () => ipcRenderer.send("talk-answer", n, null));
  }),
  phoneSet: call("phone-set"),
  updateCheck: call("update-check"),
  updateAvailable: call("update-available"),
  updateInstall: call("update-install"),
  started: () => ipcRenderer.send("shelf-started"), // the window set itself up (see loader.js)
  onUpdateAvailable: (fn) => ipcRenderer.on("update-available", (_e, version) => fn(version)),
  sessionCleared: call("session-cleared"),
  colorsGet: () => ({ ...pal }),
  colorsSet: call("colors-set"),
  mapColor: (c) => mapColors(c),
  onColors: (fn) => colorListeners.push(() => fn()),
  onWoke: (fn) => ipcRenderer.on("woke", (_e, why) => fn(why)),
  pathForFile: (file) => webUtils.getPathForFile(file), // full path of a file dropped on the window
});
