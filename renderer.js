// Sidebar, home screen, and terminals.
const $ = (id) => document.getElementById(id);
const GROUP_LIMIT = 10;
const POLL_MS = 5000;

let sessions = [];
let pending = []; // sessions started here whose file does not exist yet
let running = new Set();
let localLive = {}; // sessionId -> { pid, status, waitingFor } for every Claude running on this Mac
let remoteLive = {}; // "<host>::<sessionId>" -> { pid, status, waitingFor, kept } on remote hosts
let live = {}; // both of the above
let hosts = []; // remote SSH hosts
const remote = new Map(); // host -> { sessions, error, busy }
const extStatus = new Map(); // last status shown for sessions running outside the app
let activeId = null;
let homeKind = "session"; // what the new-session page makes: "session", "chat" or "bot" (see goHome)
let viewMode = "code"; // the sidebar shows sessions ("code"), chats ("chat") or bots ("bot"); see setView
const viewKind = () => (viewMode === "code" ? "session" : viewMode); // what the view's new page makes
const viewOf = (s) => (s.chat ? "chat" : s.bot ? "bot" : "code");
// Sessions on screen together, split like tmux: a tree whose leaves are sessions ({ id }) and whose other nodes
// split their area left to right ("row") or top to bottom ("col"), with the share of each part (sizes, adding up
// to 1). split lists the leaves; both are empty with one session at a time.
let layout = null;
let split = [];
const MAX_SPLIT = 6;
const leaves = (n) => (!n ? [] : n.id ? [n.id] : n.kids.flatMap(leaves));
function setLayout(tree) {
  layout = tree;
  const was = split.join();
  split = leaves(tree);
  if (split.length < 2) { layout = null; split = []; }
  if (split.join() !== was && !$("list").querySelector("input")) renderList(); // the On screen group
}
// The parent of the leaf for id, and the leaf's place in it.
function findLeaf(id, n = layout, parent = null, at = -1) {
  if (!n) return null;
  if (n.id === id) return { node: n, parent, at };
  if (n.kids) for (let i = 0; i < n.kids.length; i++) { const f = findLeaf(id, n.kids[i], n, i); if (f) return f; }
  return null;
}
// Put session id next to session next to (to its right, or below it; before: to its left, or above it).
function insertPane(next, id, dir, before = false) {
  if (!layout) layout = { id: next };
  const f = findLeaf(next);
  if (!f) return;
  const leaf = { id };
  if (f.parent && f.parent.dir === dir) { // same direction: a new part beside it, and all parts of it equal
    f.parent.kids.splice(before ? f.at : f.at + 1, 0, leaf);
    f.parent.sizes = f.parent.kids.map(() => 1 / f.parent.kids.length);
  } else {
    const split2 = { dir, kids: before ? [leaf, { id: f.node.id }] : [{ id: f.node.id }, leaf], sizes: [0.5, 0.5] };
    if (f.parent) f.parent.kids[f.at] = split2; else layout = split2;
  }
  setLayout(layout);
}
// Take a session out: its share goes to the part beside it; a split left with one part becomes that part.
function removeLeaf(id) {
  const f = findLeaf(id);
  if (!f) return;
  if (!f.parent) { setLayout(null); return; }
  const p = f.parent, nb = f.at > 0 ? f.at - 1 : 1;
  p.sizes[nb] += p.sizes[f.at];
  p.kids.splice(f.at, 1);
  p.sizes.splice(f.at, 1);
  if (p.kids.length === 1) {
    const only = p.kids[0], g = findParent(p);
    if (!g) layout = only; else g.parent.kids[g.at] = only;
    // A part that splits the same way as its new parent joins it.
    const g2 = g && g.parent;
    if (g2 && only.dir === g2.dir) {
      const share = g2.sizes[g.at];
      g2.kids.splice(g.at, 1, ...only.kids);
      g2.sizes.splice(g.at, 1, ...only.sizes.map((x) => x * share));
    }
  }
  setLayout(layout);
}
function findParent(node, n = layout) {
  if (!n || !n.kids) return null;
  for (let i = 0; i < n.kids.length; i++) {
    if (n.kids[i] === node) return { parent: n, at: i };
    const f = findParent(node, n.kids[i]);
    if (f) return f;
  }
  return null;
}
const onScreen = (id) => id === activeId || split.includes(id);
const ckHold = new Map(); // id -> its status while the Cockpit asks it (see ckRelease)
let showArchived = false;
let activeOrder = []; // ids in the Active section, most recently activated first
let newFolder = null;
let newHost = ""; // "" = this Mac
let hostsLoaded = false;
let userName = ""; // this Mac's user name, for the home screen's "user@host"
let localTmux = false; // tmux installed on this Mac (needed for keep running here)
let fileHost = null; // the host whose file panel is open ("" = this Mac), or null
const changesOpen = new Set(); // hosts with the Changes panel open ("" = this Mac; see syncChanges)
let conn = ""; // connection shown in the sidebar: "" = this Mac, else a host (saved per panel, see connKey)
// The panel of this window (see Settings): its name and color, and whether it has sessions on this Mac.
let panel = { id: "default", name: "", color: "", local: true, win: 1, lead: true };
// A panel's second (third…) window keeps its own connection and views; it starts with the first one's.
const winKey = (k, w = panel.win) => (w > 1 ? `${k}#${w}` : k);
const connKey = (w) => winKey(panel.id === "default" ? "conn" : `conn:${panel.id}`, w);
const conns = () => (panel.local ? ["", ...hosts] : [...hosts]); // what the connection picker offers
const collapsed = new Set();
const expanded = new Set();
const terms = new Map(); // id -> { term, fit, el, alive, cwd }

const baseName = (p) => p.split("/").filter(Boolean).pop() || p;
const remoteSessions = () => [...remote.values()].flatMap((r) => r.sessions || []);
// A chat runs in a folder of its own under ~/.cache/shelf/chats (see quick-info in main.js), here or on a host.
const CHAT_PATH = /\/\.cache\/shelf\/chats\/[0-9a-f-]{36}$/;
const BOT_PATH = /\/\.cache\/shelf\/bots\/[a-z0-9][a-z0-9-]{0,59}$/; // a bot's folder (see bot-create in main.js)
// Sessions being deleted: left out of every list from the moment you confirm (else, once off screen, one still listed
// came back in Active until the next listing). A minute on, its files are gone, so no listing has it.
const deleting = new Map(); // id -> when
const allSessions = () => {
  for (const [k, at] of deleting) if (Date.now() - at > 60000) deleting.delete(k);
  const known = [...sessions, ...remoteSessions()].filter((s) => !deleting.has(s.id));
  for (const s of known) { if (CHAT_PATH.test(s.cwd)) s.chat = true; if (BOT_PATH.test(s.cwd)) s.bot = true; }
  return [...pending.filter((p) => !deleting.has(p.id) && !known.some((s) => s.id === p.id)), ...known];
};
const sidOf = (s) => s.sid || s.id; // Claude's session ID (remote keys are "<host>::<id>")
const where = (s) => baseName(s.cwd); // the sidebar shows one connection, so the host is not repeated
const inConn = (s) => (s.host || "") === conn;
const findSession = (id) => allSessions().find((s) => s.id === id);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------- sidebar ----------

async function refresh() {
  sessions = await window.api.listSessions();
  running = new Set(await window.api.running());
  if (!$("list").querySelector("input")) renderList(); // do not interrupt a rename
  renderHeader();
}

// Chats: questions on the side, with nothing from your setup (Claude runs with --bare: no CLAUDE.md, rules, memory,
// hooks or plugins), each in an empty folder of its own, on the machine the sidebar shows. They have their own
// sidebar view (see setView) and are kept like sessions until deleted (or Claude's own cleanup of old conversations).
async function chatInfo(host) {
  const info = await window.api.quickInfo(host, panel.id);
  if (info.error) { alert(`Could not reach ${hostLabel(host)}:\n${info.error}`); return null; }
  return info;
}
// --bare; a saved key reaches Claude through apiKeyHelper (read there, never passed on a command line).
const chatArgs = (base, info) => [...base, "--bare", ...(info.key ? ["--settings", JSON.stringify({ apiKeyHelper: info.helper })] : [])];
async function openChat(prompt = "") {
  const host = conn;
  const info = await chatInfo(host);
  if (!info) return;
  const sid = await window.api.newId();
  const id = host ? `${host}::${sid}` : sid;
  const cwd = info.dir + "/" + sid;
  // Without a key or a provider found, it is tried: a provider can be set where Shelf cannot see it (a launcher).
  if (!info.bare) chatTrials.set(id, { id, host, at: Date.now() }); // (one each: a second chat started meanwhile is tried apart)
  pending.push({ id, cwd, title: prompt ? prompt.split(/\s+/).join(" ") : "New chat", mtime: Date.now(), pinned: false, archived: false, chat: true,
    ...(host ? { host, sid, label: hostLabel(host) } : {}) });
  const args = chatArgs(["--session-id", sid], info);
  if (prompt) args.push("--", prompt);
  $("prompt").value = "";
  fitPrompt();
  $("session").classList.remove("hidden");
  $("home").classList.add("hidden");
  if (split.length) { const f = findLeaf(activeId); if (f) { f.node.id = id; setLayout(layout); } else setLayout(null); }
  homeSplit = null; // the new-session page is left: its split does not come back later
  activeId = id;
  makeTerm(id, cwd, host);
  if (prompt) terms.get(id).firstPrompt = prompt;
  showTerm(id);
  renderList();
  await startTerm(id, args);
  renderHeader();
}
// Resume a session, or a chat (again with --bare).
async function resume(id) {
  const s = findSession(id), sid = id.split("::").pop();
  if (!s?.chat) return startTerm(id, ["--resume", sid]);
  const info = await chatInfo(s.host || "");
  if (info) return startTerm(id, chatArgs(["--resume", sid], info));
}
// A tried chat that could not sign in: deleted at once, and the user told why.
const CHAT_NO_LOGIN = /Not logged in|Please run \/login|Select login method|Invalid API key|Could not resolve authentication/;
const chatTrials = new Map(); // chat id -> { id, host, at } while a chat started without a key or provider found is on trial
function chatOutput(id) {
  const chatTrial = chatTrials.get(id);
  if (!chatTrial || chatTrial.failed) return;
  // The screen's text: Claude moves the cursor instead of writing spaces, so its output has no "Not logged in".
  const b = terms.get(id)?.term.buffer.active;
  let screen = "";
  if (b) for (let i = Math.max(0, b.length - 60); i < b.length; i++) screen += (b.getLine(i)?.translateToString(true) || "") + "\n";
  if (CHAT_NO_LOGIN.test(screen)) {
    chatTrial.failed = true;
    window.api.termKill(id);
  } else if (Date.now() - chatTrial.at > 20000) { // signed in: it works on this machine
    window.api.quickTried(chatTrial.host, panel.id, true);
    chatTrials.delete(id);
  }
}
// The terminal of a chat on trial ended: if it could not sign in, nothing of it is kept.
function chatTrialEnded(id) {
  const t = terms.get(id), failed = chatTrials.get(id).failed;
  window.api.quickTried(t.host || "", panel.id, !failed);
  chatTrials.delete(id);
  if (!failed) return false;
  const s = findSession(id) || { id, host: t.host, sid: id.split("::").pop(), cwd: t.cwd, chat: true, title: "" };
  removeSession(s);
  setTimeout(() => {
    if (confirm(`Chat couldn't sign in on ${t.host ? hostLabel(t.host) : "this Mac"}.\n\nIt runs without your claude.ai login, so it needs an API key, ` +
      "or Claude there set up for Bedrock, Vertex or Foundry.\n\nOpen Settings to add a key?")) window.api.openSettings();
  }, 100);
  return true;
}
// Delete a session or chat for good: stop it if it runs, then remove its conversation and Claude's other files for it.
async function deleteSession(s) {
  if (!confirm(s.bot ? `Delete the bot "${s.title}"?\n\nIts conversations, folder, files and memory are removed for good.`
    : `Delete "${s.title}"?\n\nIts conversation is removed for good.`)) return;
  await removeSession(s);
}
async function removeSession(s, again = true) { // again: list the sessions again after (once, for a folder: see deleteFolder)
  const t = terms.get(s.id);
  if (t) t.stopped = true;
  deleting.set(s.id, Date.now()); extStatus.delete(s.id); ckHold.delete(s.id);
  if (live[s.id]?.kept) await (s.host ? window.api.remoteStop(s.host, sidOf(s)) : window.api.localStop(s.id));
  if (t?.alive) {
    window.api.termKill(s.id);
    for (let i = 0; i < 30 && t.alive; i++) await new Promise((r) => setTimeout(r, 100));
  }
  await window.api.deleteSession(s.host || "", s.id, s.chat || s.bot ? s.cwd : "");
  pending = pending.filter((p) => p.id !== s.id);
  activeOrder = activeOrder.filter((x) => x !== s.id);
  const onScreen = split.includes(s.id), others = split.filter((k) => k !== s.id); // (read before removeLeaf empties it)
  if (onScreen) removeLeaf(s.id);
  if (t) { terms.delete(s.id); t.term.dispose(); t.el.remove(); }
  if (activeId === s.id) {
    activeId = null;
    const back = others.find((k) => findSession(k)); // side by side: the others stay; alone: the new-session page
    if (back) openSession(back); else goHome(null, null, false, s.chat ? "chat" : s.bot ? "bot" : "session");
  } else if (onScreen && activeId) openSession(activeId); // the panes left are laid out again
  if (s.host) remote.get(s.host)?.sessions && (remote.get(s.host).sessions = remote.get(s.host).sessions.filter((x) => x.id !== s.id));
  if (again) await refresh();
}
// Delete the sessions listed under a folder heading (not the pinned, active or on-screen ones shown above it).
async function deleteFolder(items, name) {
  const n = items.length, running = items.filter((s) => terms.get(s.id)?.alive || live[s.id]).length;
  if (!n || !confirm(`Delete ${n === 1 ? "the session" : `all ${n} sessions`} in ${name}?\n\n` +
    (running ? `${running === n && n > 1 ? "All are" : running === 1 && n === 1 ? "It is" : `${running} of them ${running === 1 ? "is" : "are"}`} running and will be stopped. ` : "") +
    `${n === 1 ? "Its conversation is" : "Their conversations are"} removed for good.`)) return;
  for (const s of items) await removeSession(s, false);
  await refresh();
}
// The sidebar's view: sessions, bots or chats. Remembered per workspace and connection (this Mac or a host).
// Switching also switches what is on screen: to the session, bot or chat last open in that view, or its new page.
const lastInViews = new Map(); // connection -> { code, chat, bot }: the one last open in each view there
const lastInView = () => lastInViews.get(conn) || lastInViews.set(conn, { code: null, chat: null, bot: null }).get(conn);
const viewKey = (c = conn, w) => winKey(`view:${panel.id}:${c}`, w);
function loadView() { // this connection's view (this Mac's was saved per workspace before)
  let v = null;
  try { v = localStorage.getItem(viewKey()) ?? localStorage.getItem(viewKey(conn, 1)) ?? (conn ? null : localStorage.getItem("view:" + panel.id)); } catch {}
  viewMode = ["chat", "bot"].includes(v) ? v : "code";
}
function setView(mode, follow = true) {
  const was = viewMode;
  viewMode = ["chat", "bot"].includes(mode) ? mode : "code";
  try { localStorage.setItem(viewKey(), viewMode); } catch {}
  const cur = activeId && findSession(activeId);
  if (cur && inConn(cur)) lastInView()[viewOf(cur)] = activeId; // (while switching connection, the one left is not)
  if (follow && was !== viewMode && (!cur || viewOf(cur) !== viewMode)) {
    const back = lastInView()[viewMode], s = back && findSession(back);
    if (s && viewOf(s) === viewMode) return openSession(back);
    return goHome(null, null, false, viewKind());
  }
  renderList();
}
function renderModes() {
  // On the other views: a dot when one of their sessions here has something for you, as the connection picker's
  // for the other connections (sand: needs input, else blue: finished).
  const st = (m) => allSessions().filter((x) => !x.archived && inConn(x) && viewOf(x) === m).map((x) => statusOf(x.id));
  for (const m of ["code", "chat", "bot"]) {
    const b = $("mode-" + m), sts = viewMode === m ? [] : st(m);
    const need = sts.includes("input") ? "input" : sts.includes("done") ? "done" : null;
    b.classList.toggle("on", viewMode === m);
    let dot = b.querySelector(".conn-dot");
    if (!need) { dot?.remove(); continue; }
    if (!dot) { dot = el("span", "conn-dot"); b.append(dot); }
    dot.className = "conn-dot mode-dot " + need;
  }
  $("new-btn").title = viewMode === "chat" ? "New chat (⌥⌘N)" : viewMode === "bot" ? "New bot (⌥⌘B)"
    : "New session (⌘N)\n⌘-click: open beside · ⌥⌘-click: open below";
}

// Drag a row of Pinned or Active up or down to reorder its group.
let dragRow = null; // { id, group, dirty } while a row is dragged
let localListed = false; // statuses known: this Mac's (after its first listing), and each host's
const hostListed = new Set();
let savedActive = "";
function saveActiveOrder() {
  const v = JSON.stringify(activeOrder.slice(0, 200));
  if (v !== savedActive) { savedActive = v; try { localStorage.setItem("activeOrder:" + panel.id, v); } catch {} }
}
function reorderable(r, group) {
  r.draggable = true;
  r.dataset.group = group;
  const marks = () => document.querySelectorAll("#list .drop-before, #list .drop-after").forEach((e) => e.classList.remove("drop-before", "drop-after"));
  r.addEventListener("dragstart", (e) => {
    dragRow = { id: r.dataset.id, group, dirty: false };
    e.dataTransfer.setData("shelf/row", r.dataset.id);
    e.dataTransfer.effectAllowed = "move";
    r.classList.add("dragging");
  });
  r.addEventListener("dragover", (e) => {
    if (!dragRow || dragRow.group !== group) return;
    e.preventDefault();
    const b = r.getBoundingClientRect();
    marks();
    if (r.dataset.id !== dragRow.id) r.classList.add(e.clientY > b.top + b.height / 2 ? "drop-after" : "drop-before");
  });
  r.addEventListener("drop", async (e) => {
    if (!dragRow || dragRow.group !== group) return;
    e.preventDefault();
    const after = r.classList.contains("drop-after"), from = dragRow.id, to = r.dataset.id;
    marks();
    if (from === to) return;
    const ids = [...document.querySelectorAll(`#list .row[data-group="${group}"]`)].map((x) => x.dataset.id).filter((x) => x !== from);
    ids.splice(ids.indexOf(to) + (after ? 1 : 0), 0, from);
    if (group === "active") {
      activeOrder = [...ids, ...activeOrder.filter((x) => !ids.includes(x))];
    } else {
      // Pinned shows the end of the list first. The new order is set now (dragend lists the rows right after
      // this), as main.js keeps it; then as main.js says.
      const want = ids.slice().reverse();
      const cur = allSessions().filter((s) => s.pinned).sort((a, b) => (a.pinOrder ?? -1) - (b.pinOrder ?? -1)).map((s) => s.id);
      const mine = [...cur.filter((x) => !want.includes(x)), ...want.filter((x) => cur.includes(x))];
      for (const s of allSessions()) if (s.pinned) s.pinOrder = mine.indexOf(s.id);
      const pins = await window.api.pinsSet(want);
      for (const s of allSessions()) { s.pinned = pins.includes(s.id); s.pinOrder = pins.indexOf(s.id); }
      renderList();
    }
  });
  r.addEventListener("dragend", () => {
    r.classList.remove("dragging");
    marks();
    dragRow = null;
    renderList();
  });
  return r;
}

function renderList() {
  if (dragRow) { dragRow.dirty = true; return; } // redrawn when the drag ends (it would drop the dragged row)
  // A row being renamed: not now (its box would go, and its blur save what is typed so far); the rename redraws it.
  if ($("list").querySelector("input")) return;
  renderListHere();
  const q = $("search").value.trim().toLowerCase();
  if (q) searchOtherHosts($("list"), q);
  else if (!sfOpen()) contentQ = ""; // (the search window keeps its conversation matches)
}
// Search in the conversations too (3 letters or more, once typing pauses): each connection's session files, for the
// text (tool and command output included). Sessions whose name does not match but whose conversation does are listed
// under "In conversation", for each connection.
const contentHits = new Map(); // connection -> { q, ids: Set }
let contentTimer = null, contentQ = "";
function searchContent(q) {
  if (q === contentQ) return;
  contentQ = q;
  contentHits.clear();
  clearTimeout(contentTimer);
  if (q.length < 3) return;
  contentTimer = setTimeout(() => {
    for (const c of conns()) {
      window.api.searchContent(q, c).then((ids) => {
        if (contentQ !== q) return; // typed on since
        contentHits.set(c, { q, ids: new Set(ids.map((sid) => (c ? `${c}::${sid}` : sid))) });
        if (sfOpen()) sfRender();
        else if (!$("list").querySelector("input")) renderList();
      }).catch(() => {});
    }
  }, 350);
}
const nameMatch = (s, q) => (s.title + (s.chat || s.bot ? "" : " " + s.cwd)).toLowerCase().includes(q);
const inConversation = (c, q) => {
  const h = contentHits.get(c);
  if (!h || h.q !== q) return [];
  return allSessions().filter((s) => (s.host || "") === c && h.ids.has(s.id) && viewOf(s) === viewMode && !nameMatch(s, q)
    && (s.chat || s.bot || s.archived === showArchived)).sort((a, b) => b.mtime - a.mtime);
};
// While you search: the matches on the other connections too (this Mac and each host), after this one's, under the
// name of each. One opened from there switches the sidebar to its connection.
function searchOtherHosts(list, q) {
  searchContent(q);
  const here = inConversation(conn, q);
  if (here.length) {
    list.append(el("div", "group-head section", "In conversation"));
    for (const s of here.slice(0, 50)) list.append(row(s, false, !s.chat && !s.bot));
  }
  let sep = false;
  for (const c of conns().filter((x) => x !== conn)) {
    const named = allSessions().filter((s) => (s.host || "") === c && viewOf(s) === viewMode && (s.chat || s.bot || s.archived === showArchived)
      && nameMatch(s, q)).sort((a, b) => b.mtime - a.mtime);
    const talked = inConversation(c, q);
    if (!named.length && !talked.length) continue;
    if (!sep) { list.append(el("div", "group-sep host-sep")); sep = true; } // this connection's matches above, the others below
    list.append(el("div", "group-head section", c ? hostLabel(c) : "Local"));
    for (const [i, s] of [...named.slice(0, 50), ...talked.slice(0, 50)].entries()) {
      if (i === Math.min(50, named.length) && talked.length) list.append(el("div", "group-head sub", "In conversation"));
      const r = row(s, false, !s.chat && !s.bot);
      r.onclick = () => {
        lastActive.set(c, s.id); // what the connection opens with
        lastSplit.delete(c);
        clearSearch();
        if (c !== conn) return selectConn(c); // (it opens it: not twice, a Cancel asked again)
        if (activeId !== s.id) openSession(s.id);
      };
      list.append(r);
    }
  }
}
function renderListHere() {
  if (dragRow) { dragRow.dirty = true; return; } // redrawn when the drag ends (it would drop the dragged row)
  renderModes();
  renderCockpit(); // (only while it shows, and only when something on it changed)
  window.__homeDots?.start(); // a session's state changed: its patch on the new-session page follows
  window.__ckDots?.start(); // (and on the Cockpit)
  const list = $("list");
  list.replaceChildren();
  const q = $("search").value.trim().toLowerCase();
  renderConns();
  if (viewMode === "chat") return renderChats(list, q);
  if (viewMode === "bot") return renderBots(list, q);
  const shown = allSessions().filter(
    (s) => !s.chat && !s.bot && inConn(s) && s.archived === showArchived && (!q || (s.title + " " + s.cwd).toLowerCase().includes(q))
  );
  $("archived-btn").classList.toggle("on", showArchived);
  $("archived-btn").title = showArchived ? "Back to sessions" : "Archived sessions and hidden folders";
  if (showArchived) {
    const h = el("div", "group-head", "Archived · click ▤ to go back");
    list.append(h);
  }

  const rr = conn && remote.get(conn);
  if (rr && rr.error) {
    const n = el("div", "host-error", `Not connected: ${rr.error}`);
    n.title = `${conn}\n${rr.error}`;
    list.append(n);
  } else if (rr && !rr.sessions.length && rr.busy) list.append(el("div", "empty", "Connecting…"));

  // ▤ also lists the folders hidden on this connection, with all their sessions, to show them again.
  const hiddenKeys = showArchived ? folderView.hidden.filter((k) => k.slice(0, k.indexOf("::")) === conn) : [];
  const hiddenFolders = hiddenKeys.map((key) => [key, allSessions().filter((s) => !s.chat && !s.bot && inConn(s) && (s.host || "") + "::" + s.cwd === key
    && (!q || (s.title + " " + s.cwd).toLowerCase().includes(q)))]).filter(([, items]) => items.length || !q);
  const hiddenSection = () => {
    if (!hiddenFolders.length) return;
    list.append(el("div", "group-head section", "Hidden"));
    for (const [key, items] of hiddenFolders) folderGroup(list, key, items, q);
  };
  if (!shown.filter((s) => !showArchived || !folderView.hidden.includes((s.host || "") + "::" + s.cwd)).length) {
    list.append(el("div", "empty", q ? "No matching sessions" : showArchived ? "No archived sessions" : "No sessions yet"));
    return hiddenSection();
  }

  // With a split view, the sessions on screen go first, in pane order. Pinned ones too, so that the
  // group shows all panes; they go back to Pinned when their pane closes.
  // One faint line between the top groups (On screen, Active, Pinned) and the folder groups.
  let sepAfter = false;
  // The folders come under one "Projects" label (in place of a line after the top groups).
  let labelled = false;
  const sep = () => { if (!labelled) list.append(el("div", "group-head section", "Projects")); labelled = true; };
  const inView = showArchived ? [] : split.map((id) => shown.find((s) => s.id === id)).filter(Boolean);
  if (inView.length) {
    groupHead(list, "On screen", "__onscreen__");
    sepAfter = true;
    if (!collapsed.has("__onscreen__")) inView.forEach((s, i) => {
      const r = row(s, s.pinned);
      if (i === 0) r.classList.add("split-first"); // the bar bends in at the top and bottom of the group
      if (i === inView.length - 1) r.classList.add("split-last");
      list.append(r);
    });
  }

  // Running sessions (here or in another window) go first, except pinned ones, which stay in Pinned.
  // Keep a fixed order: sessions stay where they are, and newly active ones go to the top.
  // The order can be changed by dragging, and is kept across restarts (see saveActiveOrder): a session leaves it
  // when it stops being active, once its status is known (after a restart, this Mac's and each host's first listing).
  const nowActive = allSessions().filter((s) => !s.chat && !s.bot && inConn(s) && !s.archived && !s.pinned && statusOf(s.id) && !split.includes(s.id)).map((s) => s.id);
  const hostOf = (id) => (id.includes("::") ? id.slice(0, id.lastIndexOf("::")) : "");
  const statusKnown = (id) => (hostOf(id) ? hostListed.has(hostOf(id)) : localListed);
  activeOrder = activeOrder.filter((id) => nowActive.includes(id) || hostOf(id) !== conn || !statusKnown(id));
  activeOrder = [...nowActive.filter((id) => !activeOrder.includes(id)), ...activeOrder];
  saveActiveOrder();
  const active = showArchived ? [] : shown
    .filter((s) => nowActive.includes(s.id))
    .sort((a, b) => activeOrder.indexOf(a.id) - activeOrder.indexOf(b.id));
  if (active.length) {
    groupHead(list, "Active", "__active__");
    sepAfter = true;
    if (!collapsed.has("__active__")) active.forEach((s) => list.append(reorderable(row(s, false), "active")));
  }

  // Fixed order: the most recently pinned on top (not by activity, which would move them around).
  const pinned = shown.filter((s) => s.pinned && !inView.includes(s)).sort((a, b) => (b.pinOrder ?? -1) - (a.pinOrder ?? -1));
  if (pinned.length && !showArchived) {
    groupHead(list, "Pinned", "__pinned__");
    sepAfter = true;
    if (!collapsed.has("__pinned__")) pinned.forEach((s) => list.append(reorderable(row(s, true), "pinned")));
  }

  const groups = new Map();
  for (const s of shown) {
    if (s.pinned && !showArchived) continue;
    if (active.includes(s) || inView.includes(s)) continue;
    const key = (s.host || "") + "::" + s.cwd;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  // Manual order (Settings): the folders placed by dragging, in that order, after new ones (most recent first).
  let folders = [...groups];
  if (folderView.sort === "manual") {
    const at = (k) => folderView.order.indexOf(k);
    folders = [...folders.filter(([k]) => at(k) < 0), ...folders.filter(([k]) => at(k) >= 0).sort(([a], [b]) => at(a) - at(b))];
  }
  for (const [key, items] of folders) {
    if (folderView.hidden.includes(key)) continue;
    sep();
    const h = folderGroup(list, key, items, q);
    if (folderView.sort === "manual" && !q) movableFolder(h, key);
  }
  hiddenSection();
}
// A folder's heading and its sessions. The key is "<host>::<folder>"; a hidden folder can have no sessions left.
function folderGroup(list, key, items, q) {
  const at = key.indexOf("::"), host = key.slice(0, at), cwd = key.slice(at + 2);
  const h = groupHead(list, baseName(cwd), key, cwd, host);
  h.items = items; // its sessions, for Delete all sessions in this folder
  if (folderCollapsed(key) && !q) return h; // a search shows its matches in collapsed folders too
  const limit = expanded.has(key) || q ? items.length : GROUP_LIMIT;
  items.slice(0, limit).forEach((s) => { const r = row(s, false); r.classList.add("in-folder"); list.append(r); });
  if (items.length > limit) {
    const more = el("div", "show-more in-folder", `Show ${items.length - limit} more`);
    more.onclick = () => { expanded.add(key); renderList(); };
    list.append(more);
  }
  return h;
}

// Folder groups: open or collapsed as set by hand, else as Settings says folders start (see folder-view in main.js).
let folderView = { collapsed: false, open: {}, hidden: [], sort: "recent", order: [] };
const folderCollapsed = (key) => (key in folderView.open ? !folderView.open[key] : folderView.collapsed);
async function setFolderView(v) { folderView = await window.api.folderViewSet(v); renderList(); }
window.api.onFolderView((v) => { folderView = v; renderList(); });

// The chat view: Active (running) and Recent chats.
function renderChats(list, q) {
  $("archived-btn").classList.toggle("on", false);
  const chats = allSessions().filter((s) => s.chat && inConn(s) && (!q || s.title.toLowerCase().includes(q)))
    .sort((a, b) => (statusOf(b.id) ? 1 : 0) - (statusOf(a.id) ? 1 : 0) || b.mtime - a.mtime);
  if (!chats.length) { list.append(el("div", "empty", q ? "No chats match" : "No chats yet")); return; }
  // Active: running; Recent: the others, newest first.
  for (const [name, key, items] of [["Active", "__chat_active__", chats.filter((s) => statusOf(s.id))],
    ["Recent", "__chat_recent__", chats.filter((s) => !statusOf(s.id))]]) {
    if (!items.length) continue;
    groupHead(list, name, key);
    if (!collapsed.has(key)) items.forEach((s) => list.append(row(s, false)));
  }
}

// The bot view: Active (running) bots, then the others by name.
function renderBots(list, q) {
  $("archived-btn").classList.toggle("on", false);
  const bots = allSessions().filter((s) => s.bot && inConn(s) && (!q || s.title.toLowerCase().includes(q)))
    .sort((a, b) => a.title.localeCompare(b.title));
  if (!bots.length) { list.append(el("div", "empty", q ? "No bots match" : "No bots yet")); return; }
  for (const [name, key, items] of [["Active", "__bot_active__", bots.filter((s) => statusOf(s.id))],
    ["Bots", "__bot_rest__", bots.filter((s) => !statusOf(s.id))]]) {
    if (!items.length) continue;
    groupHead(list, name, key);
    if (!collapsed.has(key)) items.forEach((s) => list.append(row(s, false)));
  }
}

const SVG16 = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round">';
const FOLDER_SVG = SVG16 + '<path d="M1.75 4.25c0-.7.55-1.25 1.25-1.25h3.1l1.4 1.6h5.5c.7 0 1.25.55 1.25 1.25v6.4c0 .7-.55 1.25-1.25 1.25H3c-.7 0-1.25-.55-1.25-1.25z"/></svg>';
const FOLDER_OPEN_SVG = SVG16 + '<path d="M1.75 11.9V4.25c0-.7.55-1.25 1.25-1.25h3.1l1.4 1.6h4.75c.7 0 1.25.55 1.25 1.25v1.15"/><path d="M1.75 11.9l1.7-4.35c.18-.47.63-.8 1.15-.8h9.15c.6 0 1 .6.8 1.15l-1.55 4.1c-.18.48-.64.8-1.15.8H3c-.7 0-1.25-.25-1.25-.9z"/></svg>';
function groupHead(list, text, key, folder, host) {
  const shut = folder ? folderCollapsed(key) : collapsed.has(key);
  const h = el("div", "group-head" + (folder ? " folder-head" : "") + (shut ? " collapsed" : ""));
  h.title = folder ? (host ? `${host}:${folder}` : folder) : "";
  if (folder) { // a folder: its icon (open or closed) and its name, like a row; its sessions are indented under it
    const ico = el("span", "folder-ico");
    ico.innerHTML = shut ? FOLDER_SVG : FOLDER_OPEN_SVG;
    h.append(ico, el("span", "folder-name", text));
  } else h.append(el("span", null, text), el("span", "caret", "▾"));
  if (folder) {
    const plus = el("span", "plus", "+");
    plus.title = `New session in ${h.title}`;
    plus.onclick = (e) => { e.stopPropagation(); goHome(folder, host || "", false, "session"); };
    h.append(plus);
  }
  if (folder) {
    h.onclick = () => setFolderView({ ...folderView, open: { ...folderView.open, [key]: shut } });
    h.oncontextmenu = (e) => {
      e.preventDefault();
      const del = h.items?.length ? ["-", { label: "Delete all sessions in this folder…", danger: true, run: () => deleteFolder(h.items, text) }] : [];
      showMenu(e, folderView.hidden.includes(key)
        ? [{ label: "Show folder", run: () => setFolderView({ ...folderView, hidden: folderView.hidden.filter((k) => k !== key) }) }, ...del]
        : [{ label: "Hide folder", run: () => setFolderView({ ...folderView, hidden: [...folderView.hidden, key] }) },
          { info: "Show it again from ▤" }, ...del]);
    };
  } else h.onclick = () => { collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key); renderList(); };
  list.append(h);
  return h;
}
// A folder heading dragged up or down (manual folder order, see Settings): the folders shown, in their new order,
// before the ones not shown (other hosts, hidden).
function movableFolder(h, key) {
  h.draggable = true;
  h.dataset.folder = key;
  const marks = () => document.querySelectorAll("#list .group-head.drop-before, #list .group-head.drop-after").forEach((e) => e.classList.remove("drop-before", "drop-after"));
  h.addEventListener("dragstart", (e) => {
    dragRow = { id: key, group: "folder", dirty: false };
    e.dataTransfer.setData("shelf/folder", key);
    e.dataTransfer.effectAllowed = "move";
    h.classList.add("dragging");
  });
  h.addEventListener("dragover", (e) => {
    if (dragRow?.group !== "folder") return;
    e.preventDefault();
    const b = h.getBoundingClientRect(), after = e.clientY > b.top + b.height / 2;
    marks();
    dragRow.after = after;
    if (key === dragRow.id) return;
    // After this folder means after its rows too: the line goes above the next folder (or under the last heading).
    const heads = [...document.querySelectorAll("#list .group-head[data-folder]")], next = heads[heads.indexOf(h) + 1];
    if (!after) h.classList.add("drop-before"); else if (next) next.classList.add("drop-before"); else h.classList.add("drop-after");
  });
  h.addEventListener("drop", (e) => {
    if (dragRow?.group !== "folder") return;
    e.preventDefault();
    const after = !!dragRow.after, from = dragRow.id;
    marks();
    if (from === key) return;
    const keys = [...document.querySelectorAll("#list .group-head[data-folder]")].map((x) => x.dataset.folder).filter((k) => k !== from);
    keys.splice(keys.indexOf(key) + (after ? 1 : 0), 0, from);
    setFolderView({ ...folderView, order: [...keys, ...folderView.order.filter((k) => !keys.includes(k))] });
  });
  h.addEventListener("dragend", () => {
    h.classList.remove("dragging");
    marks();
    dragRow = null;
    renderList();
  });
}

function row(s, pinned, showFolder) {
  const r = el("div", "row" + (s.id === activeId ? " active" : "") + (split.includes(s.id) ? " split" : "") + (terms.get(s.id)?.alive || (live[s.id] && !endedRecently(s.id)) ? " open" : ""));
  r.title = `${s.chat || s.bot ? "" : tildePath(s) + "\n"}⌘-click: open beside · ⌥⌘-click: open below`;
  r.dataset.id = s.id;
  r.append(el("span", "label", s.title));
  if (live[s.id]?.kept) {
    // Infinity: it runs on in the background (tmux), here or on the host, also when Shelf closes.
    const k = el("span", "kept");
    k.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 8c-1.2-1.6-2.3-2.6-3.6-2.6a2.6 2.6 0 0 0 0 5.2C5.7 10.6 6.8 9.6 8 8s2.3-2.6 3.6-2.6a2.6 2.6 0 0 1 0 5.2C10.3 10.6 9.2 9.6 8 8z"/></svg>';
    k.title = "Keeps running when Shelf closes"; r.append(k);
  }
  if (s.awake) {
    // A coffee cup, drawn so that it takes the theme's peach (an emoji keeps its own colors).
    const a = el("span", "awake");
    a.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.5h8.5v3.5a3.5 3.5 0 0 1-3.5 3.5h-1.5a3.5 3.5 0 0 1-3.5-3.5z"/><path d="M11 7.5h1a1.75 1.75 0 0 1 0 3.5h-1"/><path d="M5.5 2.5c-.6.8.6 1.2 0 2M8.5 2.5c-.6.8.6 1.2 0 2"/></svg>';
    a.title = "Keeps the Mac awake while it runs, also with the lid closed"; r.append(a); }
  if (showFolder) r.append(el("span", "where", where(s)));
  if (moving.has(s.id)) r.append(el("span", "where", `Moving to ${moving.get(s.id)}…`));
  const st = statusOf(s.id);
  if (st) {
    const dot = statusDot(s.id, st);
    // The list is drawn again every few seconds: start the pulse where it is on a shared clock, not over.
    if (st === "working") dot.style.animationDelay = `-${(performance.now() % 1200) / 1000}s`;
    r.append(dot);
  }
  const dots = el("span", "dots", "⋯");
  dots.onclick = (e) => { e.stopPropagation(); sessionMenu(e, s, r); };
  r.append(dots);
  // ⌘-click: open to the right of the focused session; ⌥⌘-click: below it.
  r.onclick = (e) => openSession(s.id, e.metaKey ? (e.altKey ? "down" : "right") : false);
  r.oncontextmenu = (e) => { e.preventDefault(); sessionMenu(e, s, r); };
  return r;
}

// ---------- menus ----------

function showMenu(e, items) {
  const m = $("menu");
  m.replaceChildren();
  m.dataset.for = "";
  for (const it of items) {
    if (it === "-") { m.append(el("div", "sep")); continue; }
    if (it.info) { m.append(el("div", "info", it.info)); continue; }
    const i = el("div", "item" + (it.danger ? " danger" : "") + (it.check !== undefined ? " pickable" : "") + (it.ico ? " with-ico" : ""));
    if (it.check !== undefined) i.append(el("span", "check", it.check ? "✓" : "")); // a choice: the chosen one is checked
    if (it.color) { const d = el("span", "ws-dot"); d.style.background = it.color; i.append(d); } // a workspace's color
    if (it.ico) { const c = el("span", "item-ico"); c.innerHTML = it.ico; i.append(c); } // e.g. the laptop or server of a connection
    i.append(el("span", "label", it.label));
    if (it.desc) { i.title = it.desc; i.append(el("span", "desc", it.desc)); } // dim, after the name
    if (it.kbd) i.append(el("span", "kbd", it.kbd)); // its keyboard shortcut
    if (it.dot) i.append(el("span", "conn-dot " + it.dot)); // the status color, as in the sidebar
    i.onclick = () => { hideMenu(); it.run(); };
    m.append(i);
  }
  m.classList.remove("hidden");
  const { innerWidth: W, innerHeight: H } = window;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(e.clientX, W - r.width - 8) + "px";
  m.style.top = Math.max(8, Math.min(e.clientY, H - r.height - 8)) + "px";
}
const hideMenu = () => $("menu").classList.add("hidden");
// A click anywhere else closes a menu: caught first (the terminal keeps its clicks to itself), and leaving the window.
// menuClosedFor: which menu that click closed, so a click on what opened it closes it rather than opening it again.
let menuClosedFor = "";
window.addEventListener("mousedown", (e) => {
  const m = $("menu"), open = !m.classList.contains("hidden") && !m.contains(e.target);
  menuClosedFor = open ? m.dataset.for || "" : "";
  if (open) hideMenu();
}, true);
window.addEventListener("blur", hideMenu);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideMenu(); });
// An open menu takes the arrow keys and Enter (before the prompt under it would start a session).
document.addEventListener("keydown", (e) => {
  const m = $("menu");
  if (m.classList.contains("hidden") || !["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) return;
  e.preventDefault();
  e.stopPropagation();
  const items = [...m.querySelectorAll(".item")], i = items.findIndex((x) => x.classList.contains("sel"));
  if (e.key === "Enter") { (items[i] || items.find((x) => x.querySelector(".check")?.textContent))?.click(); return; }
  const at = i < 0 ? Math.max(0, items.findIndex((x) => x.querySelector(".check")?.textContent)) : i;
  const next = i < 0 ? at : (at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
  items.forEach((x, k) => x.classList.toggle("sel", k === next));
  items[next]?.scrollIntoView({ block: "nearest" });
}, true);

// The session menu (⋯ or right-click), and the open session's shortcuts (Session menu in the menu bar): each item
// with a key runs here when its shortcut is pressed. The same keys are listed in main.js.
async function sessionMenu(e, s, rowEl) {
  showMenu(e, await sessionItems(s, rowEl));
}
async function sessionShortcut(key) {
  const s = activeId && findSession(activeId);
  if (!s) return;
  const it = (await sessionItems(s, null)).find((x) => x && x.key === key);
  if (it) it.run();
}
async function sessionItems(s, rowEl) {
  if (s.chat) return [
    { label: "Rename", key: "rename", kbd: "⇧⌘R", run: () => (rowEl ? renameInRow(s, rowEl) : renameInHeader()) },
    ...(terms.get(s.id)?.alive ? [{ label: "Stop chat", key: "stop", kbd: "⌘S", run: () => { window.api.termKill(s.id); leaveView(s.id); } }] : []),
    "-",
    { label: "Delete…", key: "delete", kbd: "⌘D", danger: true, run: () => deleteSession(s) },
    { info: "Chat: nothing from your setup loads" + (s.host ? " · " + s.host : "") },
  ];
  const isOpen = terms.get(s.id)?.alive;
  const canKeep = s.host ? remote.get(s.host)?.tmux !== false : await window.api.localTmux();
  const kept = !!live[s.id]?.kept;
  // Checked when it is set, or when it runs kept anyway (set off while it was not open): unchecking it then stops it.
  const keepOn = canKeep ? !!(await window.api.keepAlive())[s.id] || kept : false;
  const q = (a) => `'${String(a).replace(/'/g, `'\\''`)}'`;
  if (s.bot) { // a bot: no pin, archive, folder or moving; its folder is its own
    const keys = new Set(["rename", "keep", "awake", "redraw", "stop", "finder", "delete", "cockpit"]);
    const all = (await sessionItems({ ...s, bot: false }, rowEl)).filter((x) => x === "-" || (x.key && keys.has(x.key)) || x.label === "Disconnect (keep running)");
    const items = all.filter((x, i) => x !== "-" || (i > 0 && all[i - 1] !== "-"));
    while (items[items.length - 1] === "-") items.pop();
    const edit = { label: "Edit instructions…", key: "instructions", run: () => editBotMd(s) };
    // (Rename and Delete on the bot itself, not the copy above: Rename checks that no other bot has the name.)
    const own = (x) => (x.key === "delete" ? { ...x, run: () => deleteSession(s) } : x.key === "rename" ? { ...x, run: () => (rowEl ? renameInRow(s, rowEl) : renameInHeader()) } : x);
    return [own(items[0]), edit, ...items.slice(1).map(own), "-",
      { info: "Bot: its own folder and memory" + (s.host ? " · " + s.host : "") }];
  }
  const stop = kept
    ? [{ label: "Stop session", key: "stop", kbd: "⌘S", danger: true, run: async () => {
        if (terms.get(s.id)) terms.get(s.id).stopped = true; // the exit message must not say "keeps running"
        // Stopped, it is no longer kept: opened again, it starts as a normal session.
        await window.api.setKeepAlive(s.id, false);
        if (s.host) { await window.api.remoteStop(s.host, s.sid); pollRemote(); } else { await window.api.localStop(s.id); pollLive(); }
        leaveView(s.id);
      } }]
    : isOpen ? [{ label: "Stop session", key: "stop", kbd: "⌘S", danger: true, run: () => { window.api.termKill(s.id); leaveView(s.id); } }] : [];
  const resumeCmd = s.host ? `ssh -t ${s.host} ${q(`cd ${q(s.cwd)} && claude --resume ${s.sid}`)}` : `cd ${q(s.cwd)} && claude --resume ${s.id}`;
  return [
    { label: s.pinned ? "Unpin" : "Pin", key: "pin", kbd: "⇧⌘P", run: async () => { await window.api.togglePin(s.id); refresh(); } },
    { label: "Rename", key: "rename", kbd: "⇧⌘R", run: () => (rowEl ? renameInRow(s, rowEl) : renameInHeader()) },
    { label: s.archived ? "Unarchive" : "Archive", key: "archive", kbd: "⇧⌘A", run: async () => { await window.api.toggleArchive(s.id); refresh(); } },
    ...stop, // above Delete
    { label: "Delete…", key: "delete", kbd: "⌘D", danger: true, run: () => deleteSession(s) },
    "-",
    ...(canSplit(s.id) ? [{ label: "Open side by side", kbd: "⌘-click", run: () => openSession(s.id, "right") },
      { label: "Open below", kbd: "⌥⌘-click", run: () => openSession(s.id, "down") }] : []),
    ...(split.includes(s.id) ? [{ label: "Remove from split view", run: () => closePane(s.id) }] : []),
    { label: "New session in this folder", key: "new-here", kbd: "⇧⌘N", run: () => { setView("code", false); goHome(s.cwd, s.host || "", false, "session"); } },
    { label: "Copy resume command", key: "copy-resume", kbd: "⇧⌘C", run: () => window.api.copy(resumeCmd) },
    { label: "Copy session ID", key: "copy-id", kbd: "⌥⇧⌘C", run: () => window.api.copy(sidOf(s)) },
    ...(s.host ? [] : [{ label: "Show folder in Finder", key: "finder", kbd: "⇧⌘O", run: () => window.api.reveal(s.cwd) }]),
    ...(canKeep ? ["-", { label: `${keepOn ? "✓ " : ""}${s.host ? "Keep running after disconnect" : "Keep running after Shelf quits"}`, key: "keep", kbd: "⇧⌘L", run: () => toggleKeepAlive(s, !keepOn) }] : []),
    ...(s.host ? [] : [...(canKeep ? [] : ["-"]),
      { label: `${s.awake ? "✓ " : ""}Keep Mac awake while it runs`, key: "awake", run: async () => { await window.api.toggleAwake(s.id); refresh(); } }]),
    ...(s.host ? ["-", { label: "Continue on this Mac…", run: () => continueHere(s) }] : hosts.length ? ["-"] : []),
    ...hosts.filter((h) => h !== s.host).map((h) => ({ label: `Continue on ${hostLabel(h)}…`, run: () => continueOn(s, h) })),
    "-",
    { label: ckHidden.has(s.id) ? "Show in Cockpit" : "Hide from Cockpit", key: "cockpit", run: () => setCkHidden(s.id, !ckHidden.has(s.id)) },
    ...(isOpen ? ["-", { label: "Redraw screen", key: "redraw", run: () => redraw(s.id) }] : []),
    ...(kept && isOpen ? [{ label: "Disconnect (keep running)", run: () => window.api.termKill(s.id) }] : []),
    "-",
    { info: (s.host ? s.host + ":" : "") + s.cwd },
  ];
}

// Delete a session: stop it if it runs here or in Shelf's tmux, then remove its conversation files.

// A bot's instructions: its CLAUDE.md, in sections (what each is for is in the dialog). Sections it does not have yet
// show as empty headings to fill in; empty headings stay, as places for the bot to fill. What every bot is told anyway (where
// it runs, scratch files, cleanup) is not repeated here: see BOT_NOTE in main.js.
const BOT_SECTIONS = ["Job", "Works in", "Done means", "Limits", "Contacts"];
const BOT_GUIDE = [
  ["Job", "what it is for, in one or two lines"],
  ["Works in", "each repo or folder, and what it does there"],
  ["Done means", "the result (a fix in a CR, a report, a reply), and the test or command that proves it"],
  ["Limits", "Never: … (no commits, read only…) · Ask first: … (when unsure, after 2 failed tries, before deleting…)"],
  ["Contacts", "sessions or bots it reports to or sends work to"],
];
const mdSections = (text) => {
  const parts = text.split(/^(?=## )/m); // [title part, "## A\n…", …]
  return { head: parts[0], sections: parts.slice(1).map((p) => ({ name: p.split("\n")[0].slice(3).trim(), body: p.slice(p.indexOf("\n") + 1) })) };
};
async function editBotMd(s) {
  const got = await window.api.botMdGet(s.host || "", s.cwd);
  if (got.error) { alert(`Could not read the bot's instructions${s.host ? " on " + hostLabel(s.host) : ""}:\n${got.error}`); return; }
  const md = mdSections(got.text || `# ${s.title}\n`);
  const have = new Set(md.sections.map((x) => x.name.toLowerCase()));
  let text = md.head.replace(/\s*$/, "\n");
  for (const x of md.sections) text += `\n## ${x.name}\n${x.body.replace(/\s*$/, "")}\n`.replace(/\n\n$/, "\n");
  for (const n of BOT_SECTIONS) if (!have.has(n.toLowerCase())) text += `\n## ${n}\n\n`;
  const back = el("div", "ask-back"), box = el("div", "ask wide");
  const guide = el("div", "md-guide");
  for (const [n, h] of BOT_GUIDE) { const r = el("div"); r.append(el("b", null, n), el("span", null, " " + h)); guide.append(r); }
  guide.append(el("div", "md-note", "The bot keeps this current itself as it learns its job, and says what it changed; edit to correct it. Keep it short and concrete. Where it runs, scratch files and cleanup are told to every bot already. Takes effect on its next start or /clear."));
  const area = el("textarea", "md-edit");
  area.value = text;
  area.spellcheck = false;
  const ok = el("button", "opt", "Save"), cancel = el("button", "opt ghost", "Cancel"), row = el("div", "ask-row");
  row.append(cancel, ok);
  box.append(el("div", "ask-q", `Instructions for ${s.title}`), guide, area, row);
  back.append(box);
  document.body.append(back);
  area.focus();
  const first = area.value.search(/^## \S.*\n\s*(\n|$)/m); // the first empty section: start typing there
  if (first >= 0) { const at = area.value.indexOf("\n", first) + 1; area.setSelectionRange(at, at); }
  const close = () => back.remove();
  cancel.onclick = close;
  ok.onclick = async () => {
    const out = mdSections(area.value);
    let t = out.head.replace(/\s*$/, "\n");
    for (const x of out.sections) t += `\n## ${x.name}\n` + (x.body.trim() ? x.body.trim() + "\n" : "");
    const r = await window.api.botMdSet(s.host || "", s.cwd, t);
    if (r.error) { alert(`Could not save${s.host ? " on " + hostLabel(s.host) : ""}:\n${r.error}`); return; }
    close();
  };
  area.onkeydown = (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
    if (e.key === "Enter" && e.metaKey) { e.preventDefault(); ok.click(); }
  };
}

// Ask for a line of text in a small dialog. Resolves the text, or null when cancelled.
function ask(question, value, suggestions = []) {
  return new Promise((resolve) => {
    const back = el("div", "ask-back");
    const box = el("div", "ask");
    const input = el("input");
    input.value = value || "";
    input.setAttribute("list", "ask-list");
    const dl = el("datalist");
    dl.id = "ask-list";
    for (const v of suggestions) { const o = el("option"); o.value = v; dl.append(o); }
    const ok = el("button", "opt", "Continue"), cancel = el("button", "opt ghost", "Cancel");
    const row = el("div", "ask-row");
    row.append(cancel, ok);
    box.append(el("div", "ask-q", question), input, dl, row);
    back.append(box);
    document.body.append(back);
    input.focus();
    input.select();
    const done = (v) => { back.remove(); resolve(v); };
    ok.onclick = () => done(input.value.trim() || null);
    cancel.onclick = () => done(null);
    input.onkeydown = (e) => { if (e.key === "Enter") ok.click(); if (e.key === "Escape") done(null); };
  });
}

// Copy a session from this Mac to a host and open it there. The project files do not move:
// the folder on the host should hold the same code.
// A session on a host goes straight to the other host (see copy-host-to-host).
// stay: moved from the Cockpit, which stays as it is; from the session menu, the moved session opens.
async function continueOn(s, host, stay = false) {
  // info: it runs, also kept (∞) in tmux with no terminal here. From the Cockpit (stay) the drag says it: stopped unasked.
  const t = terms.get(s.id), info = live[s.id];
  const where = s.host ? s.label : "this Mac";
  if (info && !info.kept && !t?.alive) {
    if (!confirm(`"${s.title}" is running on ${where} in another window. Copy it to ${hostLabel(host)} anyway? The two copies will differ.`)) return;
  } else if ((info || t?.alive) && !stay && !s.bot && !s.chat && !confirm(`"${s.title}" is running on ${where}. Stop it there and continue on ${hostLabel(host)}?`)) return;
  // A bot or a chat: no folder asked; its own goes with it, to the same place there (see shelf-dir-copy). Asked first
  // instead (a drag onto a host would move it unasked: see ownMoveOk).
  const own = !!(s.bot || s.chat);
  let cwd = "";
  if (own) { if (!ownMoveOk(s, hostLabel(host), info || t?.alive)) return; }
  else {
    const known = [...new Set(allSessions().filter((x) => x.host === host && !x.bot && !x.chat).map((x) => x.cwd))];
    const guess = known.find((c) => baseName(c) === baseName(s.cwd)) || known[0] || "";
    cwd = await ask(`Folder on ${hostLabel(host)} to continue "${s.title}" in. It should hold the same project files.`, guess, known);
    if (!cwd) return;
  }
  if (t?.alive) window.api.termKill(s.id);
  if (info?.kept) await (s.host ? window.api.remoteStop(s.host, s.sid) : window.api.localStop(s.id));
  const sid = s.host ? s.sid : s.id;
  const r = await movingTo(s, hostLabel(host), () => ownDirFirst(s, host, own, expandRemote(host, cwd), (dir) => s.host
    ? window.api.copyHostToHost(s.host, sid, host, dir) : window.api.copyToHost(s.id, host, dir)));
  if (r.error) { alert(`Could not copy the session to ${host}:\n${r.error}`); return; }
  ckMovedTo(s, r.id); // (the copy has a new ID: see reId in main.js)
  await pollHost(host);
  applyLive();
  renderList();
  const id = `${host}::${r.id}`, moved = findSession(id);
  if (!moved) return;
  if (stay) startHidden(moved);
  else { selectConn(host); openSession(id); }
  ckRelink(s.id, moved); // (its connections in the Cockpit go with it)
}
// Moving a bot or a chat: asked first (nothing else is asked for it). running: it stops where it is.
function ownMoveOk(s, to, running) {
  return confirm(`Move the ${s.bot ? "bot" : "chat"} "${s.title}" to ${to}?\n\n` + (s.bot ? "Its folder and memory go with it. " : "")
    + `The original stays on ${s.host ? s.label : "this Mac"}${running ? ", stopped" : ""}.`);
}
// A bot's or a chat's folder (and memory) copied first, to the same place on host ("": this Mac); then its
// conversation, into it (copy(dir)). Its conversation not copied: the folder made for it goes again.
async function ownDirFirst(s, host, own, dir, copy) {
  if (!own) return copy(dir);
  const d = await window.api.shelfDirCopy(s.host || "", s.cwd, host);
  if (d.error) return d;
  const r = await copy(d.dir);
  if (r.error && d.made) window.api.shelfDirCopy(s.host || "", s.cwd, host, true);
  return r;
}
// Start a session without showing it (the view stays as it is): it runs, as if opened and left.
function startHidden(s) {
  if (terms.get(s.id)?.alive) return;
  if (!terms.has(s.id)) makeTerm(s.id, s.cwd, s.host);
  else terms.get(s.id).term.reset();
  resume(s.id);
}

// Sessions being copied to another host or this Mac: their row says so (see row).
const moving = new Map(); // id -> where to
// Moved (the copy done): when, so the Cockpit keeps it until its copy runs where it went (see ckAgents).
const movedAt = new Map(); // id -> { at, s, to } (s: the session as it was: it can leave the list once copied; to: the copy's ID)
// A moved copy's Claude ID -> the one it was copied from (the copy has a new one: see reId in main.js), for the
// Cockpit: the copy's node starts where the original's was (see ckNode).
const movedFrom = new Map();
function ckMovedTo(s, to) {
  if (!to) return;
  movedFrom.set(to, sidOf(s));
  const m = movedAt.get(s.id);
  if (m) m.to = to;
}
async function movingTo(s, label, copy) {
  moving.set(s.id, label);
  renderList();
  try { return await copy(); } finally {
    moving.delete(s.id); movedAt.set(s.id, { at: Date.now(), s });
    setTimeout(() => { movedAt.delete(s.id); renderCockpit(); }, 5100);
    renderList();
  }
}

// Copy a session from its host to this Mac and open it here. Same rule: only the conversation moves.
async function continueHere(s, stay = false) {
  // (Refused before anything is stopped there: main copies nothing into a workspace with no sessions on this Mac.)
  if (!panel.local) { alert("This workspace has no sessions on this Mac (see Settings)."); return; }
  const info = live[s.id];
  if (info && !info.kept && !terms.get(s.id)?.alive) {
    if (!confirm(`"${s.title}" is running on ${s.label} in another window. Copy it to this Mac anyway? The two copies will differ.`)) return;
  } else if ((info || terms.get(s.id)?.alive) && !stay && !s.bot && !s.chat) {
    if (!confirm(`"${s.title}" is running on ${s.label}. Stop it there and continue on this Mac?`)) return;
  }
  const own = !!(s.bot || s.chat); // (a bot or a chat: no folder asked, see continueOn)
  let folder = "";
  if (own) { if (!ownMoveOk(s, "this Mac", info || terms.get(s.id)?.alive)) return; }
  else {
    const local = sessions.find((x) => baseName(x.cwd) === baseName(s.cwd))?.cwd;
    folder = await window.api.pickFolder(local || "~");
    if (!folder) return;
  }
  if (terms.get(s.id)?.alive) window.api.termKill(s.id);
  if (info?.kept) await window.api.remoteStop(s.host, s.sid);
  const r = await movingTo(s, "this Mac", () => ownDirFirst(s, "", own, folder, (dir) => window.api.copyFromHost(s.host, s.sid, dir)));
  if (r.error) { alert(`Could not copy the session from ${s.host}:\n${r.error}`); return; }
  ckMovedTo(s, r.id); // (the copy has a new ID: see reId in main.js)
  await refresh();
  const m = findSession(r.id);
  if (stay) { if (m) { startHidden(m); ckRelink(s.id, m); } return; }
  selectConn("");
  if (m) {
    openSession(r.id);
    ckRelink(s.id, m); // (its connections in the Cockpit go with it)
  }
}

// Keep running = the session's Claude runs in tmux on the host. Turning it on for a session that is open
// without tmux restarts its Claude in tmux (the conversation is kept, as with any resume).
async function toggleKeepAlive(s, on) {
  const t = terms.get(s.id);
  const inTmux = !!live[s.id]?.kept;
  // A session open here already runs in a tmux session of its own (on this Mac or the host): switch it in place.
  // A host without tmux, or a session started before this, fails harmlessly and restarts below.
  if (s.host && t?.alive) {
    const r = await (on ? window.api.remoteKeepOn : window.api.remoteKeepOff)(s.host, s.sid);
    if (r.ok) { await window.api.setKeepAlive(s.id, on); pollRemote(); return; }
    if (!on && inTmux) return alert(`Keep running could not be turned off for "${s.title}": ${(r.error || "the host did not answer").split("\n").pop()}. Try again.`); // (not stopped: it is open here)
  }
  if (!s.host && t?.alive) { // tried whether or not Shelf already knows it is kept (it fails harmlessly)
    const r = await window.api.localKeepSwitch(s.id, on);
    if (r.ok) { await window.api.setKeepAlive(s.id, on); pollLive(); return; }
    if (!on && inTmux) return alert(`Keep running could not be turned off for "${s.title}"${r.error ? ": " + r.error : ""}. Try again.`); // (not stopped: it is open here)
  }
  if (on && t?.alive && !inTmux) {
    if (!confirm(`To keep "${s.title}" running, Claude restarts on ${s.host ? s.label : "this Mac"}. The conversation is kept. Continue?`)) return;
    await window.api.setKeepAlive(s.id, true);
    t.restarting = true;
    window.api.termKill(s.id);
    return;
  }
  // Not kept, a session ends when no Shelf has it open; this one is open nowhere, so it ends now.
  if (!on && inTmux) {
    if (!confirm(`"${s.title}" isn't open in Shelf, so turning off Keep running stops it. Stop it now?`)) return;
    if (s.host) { await window.api.remoteStop(s.host, s.sid); await window.api.setKeepAlive(s.id, false); pollRemote(); }
    else { await window.api.localStop(s.id); await window.api.setKeepAlive(s.id, false); pollLive(); }
    return;
  }
  await window.api.setKeepAlive(s.id, on);
}

// Renames waiting for Claude to be idle with an empty prompt. Tried on each status change, and every 2 s (the prompt
// may not look empty at the change).
const pendingRename = new Map(); // session id -> name
setInterval(() => { for (const id of [...pendingRename.keys()]) flushRename(id); }, 2000);
function flushRename(id) {
  const name = pendingRename.get(id);
  const t = terms.get(id);
  if (!name || !t || !t.alive) { if (t && !t.alive) pendingRename.delete(id); return; }
  if (!["idle", "done", "background"].includes(t.status)) return; // (background: a shell runs, the prompt is free)
  if (dialogShown(t.term) || !promptEmpty(t.term)) return;
  pendingRename.delete(id);
  window.api.termWrite(id, "/rename " + name);
  setTimeout(() => window.api.termWrite(id, "\r"), 80);
}

// True when the prompt line of Claude in this terminal holds no typed text (dim hint text is ignored).
function promptEmpty(term) {
  const buf = term.buffer.active;
  // (Its last lines, baseY on, as dialogShown reads them: not where the view is scrolled to.)
  // A box open (/btw's, a panel's: "esc to close" in its last lines): not free, whatever ❯ line shows above it (text
  // typed then goes into the box, where Claude drops it, and its Enter closes the box).
  const tail = [];
  for (let y = buf.baseY + term.rows - 1; y >= buf.baseY && tail.length < 3; y--) { const l = buf.getLine(y)?.translateToString(true) || ""; if (l.trim()) tail.push(l); }
  if (tail.some((l) => /(^\s*|·\s*)[Ee]sc to close\b/.test(l))) return false;
  for (let y = buf.baseY + term.rows - 1; y >= buf.baseY; y--) {
    const line = buf.getLine(y);
    if (!line || !line.translateToString(true).trimStart().startsWith("❯")) continue;
    const start = line.translateToString(false).indexOf("❯") + 1;
    for (let x = start; x < term.cols; x++) {
      const cell = line.getCell(x);
      if (cell && cell.getChars().trim() && !cell.isDim()) return false;
    }
    return true;
  }
  return false;
}

// Rename in Claude too when that is safe; otherwise only in Shelf, and say why.
async function renameSession(s, name) {
  await window.api.rename(s.id, name); // Shelf's name shows at once and stays if Claude's rename fails
  const t = terms.get(s.id);
  if (t && t.alive) {
    // Claude is open here: send /rename now if it is free, else as soon as it is (see flushRename).
    pendingRename.set(s.id, name.replace(/\s+/g, " "));
    flushRename(s.id);
    return;
  }
  const info = live[s.id];
  if (info?.pid) { // Claude runs, not in this window
    if (info.kept || info.joinable) { paneRenames.set(s.id, name.replace(/\s+/g, " ")); flushPaneRenames(); return; }
    alert(`Renamed in Shelf only. This session runs in another window (process ${info.pid}).\nTo rename it in Claude too, type there: /rename ${name}`);
    return;
  }
  const r = await window.api.claudeRename(s.id, s.cwd, name, s.host);
  if (!r.ok) alert(`Renamed in Shelf only. Claude's rename failed:\n${r.message}`);
}

// Shelf and Claude show the same name for a session.
// - A session running in Shelf's tmux but not open here (kept, or open in another Shelf): its /rename is typed into
//   tmux when its prompt is free (see pane-rename in main.js).
// - A bot renamed in Claude to another bot's name gets its name back (bot names are unique, see botNameTaken).
// - A session Claude has no name for (no /rename yet) gets Shelf's, once it has been free a while (its auto title
//   has come by then), when it runs in Shelf. Long titles (a first message) are cut.
const FREE = ["idle", "done", "background"]; // Claude's prompt takes input
const paneRenames = new Map(); // id -> name
let paneBusy = false;
async function flushPaneRenames() {
  if (paneBusy) return;
  paneBusy = true;
  try {
    for (const [id, name] of [...paneRenames]) {
      const info = live[id], s = findSession(id);
      if (terms.get(id)?.alive) { paneRenames.delete(id); pendingRename.set(id, name); flushRename(id); continue; } // opened here since
      if (!s || !info?.pid || !(info.kept || info.joinable)) { paneRenames.delete(id); continue; } // Claude stopped there
      if (!FREE.includes(statusOf(id))) continue;
      const key = info.was ? (s.host ? `${s.host}::${info.was}` : info.was) : id; // after /clear: the tmux session of the first one
      if ((await window.api.paneRename(key, s.host || "", name)) !== "busy") paneRenames.delete(id);
    }
  } finally { paneBusy = false; }
}
const botNames = new Map(); // bot id -> its name when last seen
const autoTried = new Set(), freeSince = new Map();
const titles = new Map(); // id -> Haiku's title (a promise; "" when none), asked as soon as the first message shows
function syncNames() {
  const now = Date.now();
  for (const s of allSessions()) {
    if (s.named === undefined) continue; // not listed yet
    if (s.bot) {
      const was = botNames.get(s.id);
      if (was && was !== s.title && botNameTaken(s.title, s.id)) { s.title = was; renameSession(s, was); continue; } // (shown at once)
      botNames.set(s.id, s.title);
    }
    if (s.named || autoTried.has(s.id)) continue;
    const t = terms.get(s.id), info = live[s.id];
    const runs = t?.alive || (info?.pid && (info.kept || info.joinable));
    if (!runs) { freeSince.delete(s.id); continue; }
    if (!s.ai && !s.bot && !titles.has(s.id) && s.title.trim()) // ready by the time Claude's first turn ends
      titles.set(s.id, window.api.makeTitle(s.cwd, s.title.replace(/\s+/g, " ").trim(), s.host || "").catch(() => ""));
    if (!FREE.includes(statusOf(s.id))) { freeSince.delete(s.id); continue; }
    if (!freeSince.has(s.id)) freeSince.set(s.id, now);
    if (now - freeSince.get(s.id) < 3000) continue;
    autoTried.add(s.id);
    autoName(s);
  }
  flushPaneRenames();
}
// A bot: its name. Else Claude's own title when it made one; else a short one from Haiku (see make-title in main.js), else the first
// message cut short. Sent with /rename, so Shelf and Claude show the same name.
async function autoName(s) {
  const cut = (n, max) => (n.length > max ? n.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : n);
  const words = (n, max) => (n.length > max ? n.slice(0, max + 1).replace(/\s+\S*$/, "") || n.slice(0, max) : n); // whole words, no "…"
  const made = s.ai || s.bot ? "" : words(((await titles.get(s.id)) || "").replace(/\s+/g, " ").trim(), 30);
  const now = findSession(s.id);
  if (!now || now.named) return; // renamed meanwhile
  const name = now.ai || now.bot ? cut(now.title.replace(/\s+/g, " ").trim(), 60) // Claude's own title, if it came meanwhile
    : made || cut(now.title.replace(/\s+/g, " ").trim(), 60);
  if (terms.get(s.id)?.alive) { pendingRename.set(s.id, name); flushRename(s.id); }
  else { paneRenames.set(s.id, name); flushPaneRenames(); }
}

function renameInRow(s, rowEl) {
  // The list is redrawn every few seconds (status updates), so the row the menu came from may be gone:
  // edit the row that is on screen now.
  rowEl = [...$("list").querySelectorAll(".row")].find((r) => r.dataset.id === s.id) || rowEl;
  const label = rowEl.querySelector(".label");
  if (!label) return s.id === activeId ? renameInHeader() : undefined; // the header only shows the open session
  const input = el("input");
  input.value = s.title;
  label.replaceWith(input);
  input.focus();
  input.select();
  input.onclick = (e) => e.stopPropagation();
  finishRename(input, s);
}

function renameInHeader(id = activeId, t = null) {
  const s = findSession(id);
  if (!s) return;
  t = t || (split.length > 1 && split.includes(id) ? terms.get(id)?.bar : null) || $("title"); // side by side: the pane's title
  const pane = t.closest(".pane-bar");
  if (pane) pane.draggable = false; // so the text can be selected
  const input = el("input");
  input.value = s.title;
  t.replaceChildren(input);
  input.focus();
  input.select();
  // The top bar drags the window, so a click on it reaches nothing: while renaming it does not, and a click there ends it.
  const bar = document.querySelector("header");
  bar.classList.add("renaming");
  input.addEventListener("blur", () => { bar.classList.remove("renaming"); if (pane) pane.draggable = true; });
  finishRename(input, s);
}

// Bot names are unique (any host, any case): they are how you tell bots apart, and name their folders.
const botNameTaken = (name, except) => allSessions().some((x) => x.bot && x.id !== except && x.title.toLowerCase() === name.trim().toLowerCase());

function finishRename(input, s) {
  let done = false;
  const commit = async (save) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    // Take the box away first: the list and header are not redrawn while it is there.
    input.replaceWith(el("span", input.closest("#list") ? "label" : null, (save && v) || s.title));
    if (save && v && v !== s.title) {
      if (s.bot && botNameTaken(v, s.id)) alert(`A bot named ${v} already exists.`);
      else await renameSession(s, v);
    }
    refresh();
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") commit(true);
    if (e.key === "Escape") commit(false);
  };
  input.onblur = () => commit(true);
}

// ---------- header ----------

function renderHeader() {
  renderPaneBars(); // a rename also shows in the side-by-side title bars
  const s = activeId && findSession(activeId);
  // Changes: for sessions only (a bot's or chat's folder is Shelf's own, not a project). Open, it closes on a bot or chat.
  const changes = !!s && !s.chat && !s.bot;
  $("session-actions").classList.toggle("hidden", !changes);
  cvButton();
  syncChanges();
  if (document.activeElement && $("title").contains(document.activeElement)) return;
  const cockpit = !s && cockpitShown();
  $("title").textContent = s ? s.title : cockpit ? "Cockpit" : homeKind === "chat" ? "New chat" : homeKind === "bot" ? "New bot" : "New session";
  // The name, and its folder after it (a chat's or bot's folder is Shelf's own: not shown; on a host, the host's name
  // instead). The host is in the sidebar's connection menu.
  const where = s && !s.chat && !s.bot ? tildePath(s) : "";
  $("title").title = s ? "Click to rename" : "";
  $("subtitle").textContent = where ? shortPath(where) : s && s.host ? s.label : "";
  $("subtitle").title = where;
}
// A session's folder, with its machine's home folder as "~" (the host is not repeated: the sidebar shows one).
function tildePath(s) {
  const home = s.host ? remote.get(s.host)?.home : panel.home;
  return home && (s.cwd === home || s.cwd.startsWith(home + "/")) ? "~" + s.cwd.slice(home.length) : s.cwd;
}

// After stopping or deleting what is on screen: side by side, its pane goes; alone, the new-session page (new bot,
// new chat) shows.
function leaveView(id) {
  if (split.length > 1 && split.includes(id)) closePane(id);
  else if (activeId === id) { const s = findSession(id); goHome(null, null, false, s?.chat ? "chat" : s?.bot ? "bot" : "session"); }
}
// This window was opened by dragging a session out of another (see pop-out in main.js): that session, once listed
// (a host's: after its first listing, up to 15 s).
async function popOpen() {
  const id = await window.api.popOpen();
  if (!id) return;
  for (let i = 0; i < 30 && !findSession(id); i++) await new Promise((r) => setTimeout(r, 500));
  openSession(id);
}
// While a session's title is dragged, Shelf shows the new window where it would open, when the pointer is outside
// its windows (see drag-session in main.js): no page can draw there.
function dragCard(e, id) { window.api.dragSession(id, findSession(id)?.title || "Session"); }
// A session's title dragged out of the window and let go there: it opens in a new window at that spot, or in the
// Shelf window it was let go over (see pop-out in main.js). Let go inside this window: nothing.
function popOutDrop(e, id) {
  if (!id || e.dataTransfer.dropEffect !== "none") return; // (taken by a drop place here)
  const x = e.screenX, y = e.screenY;
  if (x >= window.screenX && x < window.screenX + window.outerWidth && y >= window.screenY && y < window.screenY + window.outerHeight) return;
  window.api.popOut(id, x, y);
}
// A session's title dragged here from another Shelf window (or let go anywhere but on a pane here): it opens in
// this window, moving here (see startTerm). Its window then takes the drop as done (no new window, see popOutDrop).
document.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("shelf/pane")) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } });
document.addEventListener("drop", (e) => {
  if (!e.dataTransfer.types.includes("shelf/pane")) return;
  e.preventDefault();
  const id = e.dataTransfer.getData("shelf/pane");
  if (id && !terms.get(id)?.alive) { window.focus(); openSession(id); } // (one of this window's: the panes' own drop)
}, true); // (first: the home page and terminals take any drop, for files)
// The title at the top: dragged out, the open session goes to a window of its own (or onto a side-by-side pane here).
$("title").draggable = true;
$("title").addEventListener("dragstart", (e) => {
  if (!activeId || cockpitShown() || e.target.closest?.("input")) return e.preventDefault();
  e.dataTransfer.setData("shelf/pane", activeId);
  e.dataTransfer.effectAllowed = "move";
  $("title").dataset.drag = activeId;
  dragCard(e, activeId);
});
$("title").addEventListener("dragend", (e) => { const id = $("title").dataset.drag; delete $("title").dataset.drag; window.api.dragSession(null); popOutDrop(e, id); });
$("title").onclick = (e) => { if (activeId && !e.target.closest("input")) renameInHeader(); }; // (a click in the box places the cursor)

// ---------- terminals ----------

// A link a program marks as one (OSC 8: Claude does, without fullscreen rendering). xterm's own handling opens a new
// window, which Shelf does not allow; the browser opens it instead. Web links only.
const LINK_HANDLER = {
  activate: (_e, uri) => { if (/^https?:\/\//i.test(uri)) window.api.openUrl(uri); },
  allowNonHttpProtocols: false,
};

const BASE_THEME = {
  background: "#151515", foreground: "#cccccc", cursor: "#cccccc", cursorAccent: "#151515",
  selectionBackground: "#4a4a4a",
  // Theme colors (see style.css), a little lighter so text stays readable on the dark background.
  black: "#151515", red: "#b07a78", green: "#a3a68e", yellow: "#c4b896", blue: "#7f8fa0",
  magenta: "#958aa0", cyan: "#8aa0a0", white: "#cccccc",
  brightBlack: "#6b6b6b", brightRed: "#c99491", brightGreen: "#babda5", brightYellow: "#d6cbad",
  brightBlue: "#9cabba", brightMagenta: "#ada3b8", brightCyan: "#a3b8b8", brightWhite: "#cccccc",
};
// The greys follow the colors chosen in Settings (see preload.js).
const mapTheme = () => Object.fromEntries(Object.entries(BASE_THEME).map(([k, v]) => [k, window.api.mapColor(v)]));
let THEME = mapTheme();
window.api.onColors(() => { THEME = mapTheme(); for (const t of [...terms.values(), ...shells.values()]) t.term.options.theme = THEME; });

// Resizing: while an edge is dragged, terminals keep their size and refit once at the end; and the
// program in a terminal gets one resize after the size has settled. A resize per drag step made Claude
// redraw for a width the terminal no longer had, which left words scattered on the screen.
const dragging = () => document.body.classList.contains("resizing");
const ptyTimers = new Map();
function resizePty(key, alive, rows, cols) {
  clearTimeout(ptyTimers.get(key));
  ptyTimers.set(key, setTimeout(() => {
    ptyTimers.delete(key);
    if (!alive()) return;
    if (terms.has(key)) holdReply(key);
    window.api.termResize(key, rows, cols);
  }, 150));
}
// After a resize Claude either redraws the screen, or, when lines no longer fit, prints the whole
// conversation again from the top of the screen ("ESC[H ESC[2K"). A full reprint would leave the old
// copy above it in the history, so its reply is held briefly: if it is a full reprint (it starts at the top
// and is longer than a screen), the history is cleared first; otherwise it is shown as it is.
// (Seen by recording Claude's output; not documented.)
const held = new Map(); // key -> { data, quiet, until }
function holdReply(key) {
  const h = held.get(key) || { data: "" };
  h.until = Date.now() + 1500;
  clearTimeout(h.quiet);
  h.quiet = setTimeout(() => releaseReply(key), 400);
  held.set(key, h);
}
function releaseReply(key) {
  const h = held.get(key), t = terms.get(key);
  held.delete(key);
  if (!h || !t) return;
  clearTimeout(h.quiet);
  let data = h.data;
  const top = data.indexOf("\x1b[H\x1b[2K");
  if (top >= 0 && (data.slice(top).match(/\n/g) || []).length > t.term.rows + 5) data = data.slice(0, top) + "\x1b[3J" + data.slice(top);
  if (data) t.term.write(data);
  scheduleRebuild(key);
  scheduleRedraw(key);
}
// Claude's fullscreen rendering can leave rows from before a resize (two prompt lines, a status line across the
// box's edge). Ctrl+L makes Claude draw its screen again and keeps what is typed: sent once the size has settled.
const redraws = new Map(); // key -> timer
function scheduleRedraw(key) {
  const t = terms.get(key);
  if (!t || !t.el.classList.contains("claude-fs")) return;
  clearTimeout(redraws.get(key));
  redraws.set(key, setTimeout(() => {
    redraws.delete(key);
    if (t.alive && !held.has(key)) window.api.termWrite(key, "\x0c");
  }, 500));
}
// After a resize the terminal's history still holds the lines drawn at the old width. They do not re-wrap
// (Claude ends its lines itself), so they show up mixed with the new copy. tmux keeps the conversation
// once, wrapped for the new width: when the output is quiet, the terminal is rebuilt from tmux's copy.
// The same fills the history of a kept session that Shelf attaches to (tmux sends only the screen).
// While Claude writes (a reply, its spinner), the rebuild waits: each new output moves it later.
const rebuilds = new Map(); // key -> timer, while a rebuild is due
// soft: asked for by ordinary output (without fullscreen rendering): done only if tmux's history grew, since
// rewriting the terminal shows as a flicker (typed characters would flicker the screen each pause).
const softRebuilds = new Set();
function scheduleRebuild(key, delay = 600, soft = false) {
  if (!soft) softRebuilds.delete(key);
  else if (!rebuilds.has(key)) softRebuilds.add(key);
  clearTimeout(rebuilds.get(key));
  rebuilds.set(key, setTimeout(() => rebuild(key), delay));
}
async function rebuild(key) {
  const t = terms.get(key);
  if (!t || !t.alive) return rebuilds.delete(key);
  if (held.has(key)) return; // releaseReply schedules it again
  if (t.term.hasSelection()) return scheduleRebuild(key, 2000); // rewriting the text would drop the selection
  const seq = t.dataSeq;
  const cap = await window.api.paneCapture(key, t.host || "");
  if (!t.alive || rebuilds.get(key) === undefined) return;
  // Output came while tmux was asked: the copy can be out of date. The output moves the rebuild later
  // (see onTermData). Or the pane has another size (a resize schedules a new rebuild; or another terminal
  // attached to the same tmux session sets the size): skip it.
  if (cap && (t.dataSeq !== seq || held.has(key))) return;
  rebuilds.delete(key);
  const soft = softRebuilds.delete(key);
  if (!cap || cap.rows !== t.term.rows || cap.cols !== t.term.cols) return;
  const hist = cap.text.split("\n").length - cap.rows; // lines above the screen
  if (soft && t.histLines === hist) return; // nothing new scrolled off: the terminal shows it already
  t.histLines = hist;
  // Clearing the history moves the view to the top; keep it as far from the end as it was.
  const b = t.term.buffer.active, fromEnd = b.baseY - b.viewportY;
  const keep = () => (t.el.classList.contains("claude-fs") ? t.term.scrollToBottom()
    : t.term.scrollToLine(Math.max(0, t.term.buffer.active.baseY - fromEnd)));
  // In one piece (synchronized output, ESC[?2026h … l): the terminal draws only the finished copy, so the screen
  // never shows it cleared or half written (no flicker). The view is put back before that drawing.
  t.term.write("\x1b[?2026h\x1b[0m\x1b[H\x1b[2J\x1b[3J" + captureLines(cap.text) + `\x1b[0m\x1b[${cap.y + 1};${cap.x + 1}H`, keep);
  t.term.write("\x1b[?2026l", () => { keep(); requestAnimationFrame(keep); });
}
// tmux's copy leaves a background color on across line ends; written as it is, the terminal paints each
// next line with it in full (a grey band below Claude's prompt, for example). End each line's background
// there, and set it again at the start of the next line.
function captureLines(text) {
  let bg = null;
  return text.split("\n").map((line) => {
    let out = (bg ? `\x1b[${bg}m` : "") + line;
    for (const m of line.matchAll(/\x1b\[([\d;:]*)m/g)) {
      const p = m[1] === "" ? ["0"] : m[1].split(/[;:]/);
      for (let i = 0; i < p.length; i++) {
        const n = +p[i];
        if (n === 0 || n === 49) bg = null;
        else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) bg = String(n);
        else if (n === 48 && p[i + 1] === "5") { bg = `48;5;${p[i + 2]}`; i += 2; }
        else if (n === 48 && p[i + 1] === "2") { bg = `48;2;${p.slice(i + 2, i + 5).join(";")}`; i += 4; }
        else if (n === 38 || n === 58) i += p[i + 1] === "5" ? 2 : p[i + 1] === "2" ? 4 : 0; // a color, not a background
      }
    }
    return bg ? out + "\x1b[49m" : out;
  }).join("\r\n");
}
// A full measure again: a size change makes the drawing take the screen's line height afresh (fit alone keeps a stale
// one: after the window moved to a screen of another pixel density, rows ran below the edge, hiding Claude's prompt,
// until the window was resized). Terminals hidden at the change get it when shown (see dprGen).
let dprGen = 0;
// The WebGL drawing keeps the letters in one store for all terminals of the window; emptied by one, the others still
// point at the old places in it and show wrong letters. So each terminal forgets them and draws again (the first
// empties the store; it is still empty for the next ones, which only draw again).
function clearAtlas() {
  for (const x of [...terms.values(), ...shells.values()]) if (x.gl) x.term.clearTextureAtlas();
}
function remeasure(t) {
  if (!t.el.classList.contains("show")) return;
  clearAtlas(); // the letters drawn again too (Redraw, a display change)
  t.dprGen = dprGen;
  const { cols, rows } = t.term;
  t.term.resize(cols, Math.max(2, rows - 1));
  t.fit.fit();
}
const fitShown = (t) => { t.loadGl?.(); return (t.dprGen ?? 0) !== dprGen ? remeasure(t) : t.fit.fit(); };
(function watchDpr() {
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener("change", () => {
    dprGen++;
    for (const t of [...terms.values(), ...shells.values()]) remeasure(t);
    watchDpr();
  }, { once: true });
})();
// After the Mac sleeps, the letters drawn on the graphics card can come back scrambled: drawn again on waking. Also
// after a display change (see main.js): each terminal measured again, as Redraw Screen does. After a display change,
// also Redraw Screen for each session shown, now and 2 s later (the window can settle late): measured again alone, a
// session's bottom could still be cut off until Redraw Screen (which nudges its size, so Claude draws all again).
window.api.onWoke((why) => {
  dprGen++;
  for (const t of [...terms.values(), ...shells.values()]) remeasure(t);
  if (why !== "display") return;
  for (const [id, t] of terms) if (t.alive && t.el.classList.contains("show")) { redraw(id); setTimeout(() => redraw(id), 2000); }
});
function fitVisible() {
  if (layout) layoutPanes(); // the split panes first: the area may have changed size while an edge was dragged
  for (const t of terms.values()) if (t.el.classList.contains("show")) t.fit.fit();
  for (const sh of shells.values()) if (sh.el.classList.contains("show")) sh.fit.fit();
}

// Programs copy text with an OSC 52 sequence ("ESC ] 52 ; c ; <base64> BEL"): Claude does over SSH, where it
// cannot reach this Mac's clipboard. Put that text on the clipboard. (A "?" asks to read it: not answered.)
function allowCopy(term) {
  term.parser.registerOscHandler(52, (data) => {
    const b64 = data.slice(data.indexOf(";") + 1);
    if (!b64 || b64 === "?") return true;
    try {
      window.api.copy(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
    } catch {} // not base64
    return true;
  });
}

// The font size of sessions, chats and the new-session page (Settings > Sessions). Changed: open ones follow at once.
let termFont = 14;
function setTermFont(n) {
  termFont = n;
  document.documentElement.style.setProperty("--term-font", n + "px");
  for (const t of terms.values()) t.term.options.fontSize = n;
  fitVisible();
  window.__homeDots?.start(); // the page's text block moved: the patches keep clear of it
}
window.api.onTermFont(setTermFont);
// The chat view's text size (Settings > Sessions > Chat font size), apart from the terminal's.
const setChatFont = (n) => document.documentElement.style.setProperty("--chat-font", n + "px");
window.api.chatFontGet?.().then(setChatFont).catch(() => {});
window.api.onChatFont?.(setChatFont);
// See-through top bar (always; 2: see seeThrough in main.js): 1 to 10 how much of macOS's blur shows.
function setSeeThrough(n) {
  document.body.classList.toggle("see-through", n > 0);
  document.documentElement.style.setProperty("--solid", `${100 - n * 4}%`); // 1: 96% of the shade, 10: 60%
}
setSeeThrough(window.api.seeThroughGet());
// The new-session page and the Cockpit: how much of the desktop's blur shows behind them (Settings > Colors).
const setPageClear = (n) => document.documentElement.style.setProperty("--page-solid", `${100 - n}%`);
setPageClear(window.api.pageClearGet());
window.api.onPageClear(setPageClear);
function makeTerm(id, cwd, hostName) {
  const host = el("div", "term");
  $("terms").append(host);
  const term = new Terminal({
    fontFamily: '"SF Mono", Menlo, monospace',
    fontSize: termFont, // sessions and chats (Settings > Sessions; the terminal panel stays 13)
    lineHeight: 1.15,
    cursorBlink: true,
    allowProposedApi: true,
    scrollback: 10000,
    macOptionIsMeta: true,
    macOptionClickForcesSelection: true, // Option-drag selects text even when a program uses the mouse
    theme: THEME,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  // Measure symbols and emoji the way Claude does; otherwise lines wrap early and the screen drifts.
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, url) => window.api.openUrl(url)));
  term.options.linkHandler = LINK_HANDLER; // links a program marks itself (OSC 8): to the browser too
  const search = new SearchAddon.SearchAddon();
  term.loadAddon(search);
  search.onDidChangeResults(({ resultIndex, resultCount }) => { if (id === activeId) showFindCount(resultIndex, resultCount); });
  // The terminal goes in an inner box without padding: it sizes itself from its container's height, and
  // with the pane's padding counted it took rows that fell below the edge (Claude's footer was cut off).
  const body = el("div", "term-body");
  host.append(body);
  // ⌘-click a path that Claude shows: it opens in the file panel. Before xterm and Claude see the click.
  body.addEventListener("mousedown", (e) => {
    if (!e.metaKey || e.button !== 0) return;
    // ⌘-click on a web address: the browser (with fullscreen rendering a click goes to Claude, which does not open it).
    const url = markedLinkAt(term, e) || urlAt(term, e);
    if (url) { e.preventDefault(); e.stopPropagation(); window.api.openUrl(url); return; }
    const hit = pathAt(term, e);
    const cands = pathCandidates(term, e);
    if (!hit && !cands.length) return;
    e.preventDefault(); e.stopPropagation();
    const s = findSession(id);
    const where = s ? s.cwd : cwd, host = s ? s.host || "" : hostName || "";
    // The longest text at the click that is a file or folder there (it may have spaces or be wrapped);
    // else the word at the click.
    window.api.firstExisting(cands.map((c) => c.path), where, host).then((i) => {
      const pick = i >= 0 ? cands[i] : hit;
      if (pick) openFile(pick.path, pick.line, where, host, e.altKey); // ⌥ too: its changes, if it has any
    });
  }, true);
  body.addEventListener("mousemove", (e) => { body.style.cursor = e.metaKey && (markedLinkAt(term, e) || urlAt(term, e) || pathAt(term, e)) ? "pointer" : ""; });
  term.open(body);
  allowCopy(term);
  // In the chat view the terminal is there but unseen: what would go to it goes to the chat's box.
  term.textarea?.addEventListener("focus", () => { if (cvOn(id)) setTimeout(() => cvFocus(id), 0); });
  // The WebGL renderer draws box and block characters itself, so they line up in any font.
  // macOS can take its drawing surface away (switching desktops, more often with a wide terminal): the letters
  // vanish, and xterm waits 3 s for it to come back. Instead, the moment it is lost, a new one at once if the
  // terminal is on screen, else when it is shown (see fitShown). Browsers cap the number of WebGL views: more
  // than 3 losses a minute, and it keeps the plain drawing.
  const lostAt = [];
  const loadGl = () => {
    if (t.gl || lostAt.filter((x) => Date.now() - x < 60000).length > 3) return;
    try {
      const before = new Set(body.querySelectorAll("canvas"));
      const gl = new WebglAddon.WebglAddon();
      const lost = () => {
        if (t.gl !== gl) return; // (both the canvas and xterm tell)
        t.gl = null;
        lostAt.push(Date.now());
        gl.dispose();
        // The plain drawing meanwhile has its own line height: measure again, or the rows no longer fit and
        // Claude's prompt is drawn below the edge.
        requestAnimationFrame(() => { if (host.classList.contains("show")) { loadGl(); fit.fit(); } });
      };
      gl.onContextLoss(lost);
      term.loadAddon(gl);
      t.gl = gl;
      for (const c of body.querySelectorAll("canvas")) if (!before.has(c)) c.addEventListener("webglcontextlost", lost);
    } catch {
      // keep the default renderer
    }
  };
  // Title bar of the pane, shown only when sessions are side by side.
  const bar = el("div", "pane-bar");
  const barLabel = el("span", "pane-title");
  const barClose = el("span", "x", "✕");
  barClose.title = "Remove from side by side (the session keeps running)";
  barClose.onclick = (e) => { e.stopPropagation(); closePane(id); };
  const barSeg = cvSeg(() => [...terms].find(([, x]) => x.el === host)?.[0]); // (its id now: /clear gives it a new one)
  bar.append(barLabel, barSeg, barClose);
  host.prepend(bar);
  // In the top bar (see placeTopBars) the bar is outside the pane: a click there focuses the pane too. A click on the
  // focused pane's title renames it, like the title in the top bar.
  let wasFocused = false;
  bar.addEventListener("mousedown", () => {
    wasFocused = id === activeId;
    if (bar.parentElement !== host && split.includes(id) && !wasFocused) openSession(id);
  });
  barLabel.title = "Click to rename";
  barLabel.addEventListener("click", (e) => {
    if (!wasFocused || !split.includes(id) || e.target.closest("input")) return;
    e.stopPropagation();
    renameInHeader(id, barLabel);
  });
  // Drag the title bar onto another session side by side: near an edge of it, the session moves to that side
  // of it; in its middle (the center half each way), the two swap.
  bar.draggable = true;
  bar.title = "Drag onto another session: to an edge to move it there, to the middle to swap";
  bar.addEventListener("dragstart", (e) => { e.dataTransfer.setData("shelf/pane", id); e.dataTransfer.effectAllowed = "move"; dragCard(e, id); });
  bar.addEventListener("dragend", (e) => { window.api.dragSession(null); popOutDrop(e, id); }); // (out of the window: a window of its own)
  const ZONES = ["swap-target", "drop-left", "drop-right", "drop-top", "drop-bottom"];
  const zoneAt = (e) => {
    const r = host.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    if (x > 0.25 && x < 0.75 && y > 0.25 && y < 0.75) return "swap-target";
    // Outside the middle: the nearest edge, measured against the pane's size.
    const d = { "drop-left": x, "drop-right": 1 - x, "drop-top": y, "drop-bottom": 1 - y };
    return Object.keys(d).reduce((a, b) => (d[b] < d[a] ? b : a));
  };
  const clearZone = () => host.classList.remove(...ZONES);
  host.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes("shelf/pane") || !split.includes(id)) return;
    e.preventDefault();
    const z = zoneAt(e);
    if (!host.classList.contains(z)) { clearZone(); host.classList.add(z); }
  });
  host.addEventListener("dragleave", (e) => { if (!host.contains(e.relatedTarget)) clearZone(); });
  host.addEventListener("drop", (e) => {
    const z = zoneAt(e);
    clearZone();
    const from = e.dataTransfer.getData("shelf/pane");
    if (!from || from === id || !split.includes(from)) return;
    e.preventDefault();
    if (z === "swap-target") return swapPanes(from, id);
    movePane(from, id, z === "drop-top" || z === "drop-bottom" ? "col" : "row", z === "drop-left" || z === "drop-top");
  });
  host.addEventListener("mousedown", () => { if (split.includes(id) && id !== activeId) openSession(id); });
  const t = { term, fit, search, el: host, bar: barLabel, seg: barSeg, alive: false, cwd, host: hostName, status: "idle", working: false, titleAt: 0, gl: null, loadGl };
  loadGl();
  t.rekey = (nid) => { id = nid; }; // /clear: the terminal goes on as the new session (see followClear)
  term.onTitleChange((title) => {
    // Claude puts a spinner in the title while it works, and "✳" when it stops.
    t.working = /^[^\w\s✳]/.test(title) && !title.startsWith("✳");
    t.titleAt = Date.now();
    checkStatus(id);
  });
  term.onWriteParsed(() => {
    scheduleCheck(id);
    scheduleGapCheck(id);
    if (chatTrials.has(id)) chatOutput(id); // once the output is on the screen it reads
  });
  const dictated = dictationFilter(term);
  term.onData((d) => {
    d = dictated(d);
    if (!d) return;
    if (t.alive) window.api.termWrite(id, d);
    else if (d === "\r") resume(id);
  });
  // ⌘↑ and ⌘↓: jump to the start and the end of the conversation. In Claude's fullscreen rendering Claude
  // scrolls, with Ctrl+Home and Ctrl+End (a Mac keyboard has no Home or End key); otherwise the terminal does.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return true;
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return true;
    const top = e.key === "ArrowUp";
    if (host.classList.contains("claude-fs") || term.buffer.active.type === "alternate") {
      if (t.alive) window.api.termWrite(id, top ? "\x1b[1;5H" : "\x1b[1;5F");
    } else if (top) term.scrollToTop();
    else term.scrollToBottom();
    e.preventDefault();
    return false;
  });
  term.onResize(({ rows, cols }) => {
    // Claude's fullscreen rendering draws only the screen, so the view belongs at the bottom; after a pane gets
    // shorter, the terminal would keep its old top and hide Claude's prompt below the visible area.
    if (host.classList.contains("claude-fs")) term.scrollToBottom();
    resizePty(id, () => t.alive, rows, cols);
  });
  // In Claude's fullscreen rendering only the screen matters: keep the view on it. Without this a rebuild or a
  // reprint could leave the view a few rows up, hiding Claude's prompt until the session was opened again.
  const pinBottom = () => {
    const b = term.buffer.active;
    if (host.classList.contains("claude-fs") && b.viewportY !== b.baseY) term.scrollToBottom();
  };
  term.onWriteParsed(pinBottom);
  term.onScroll(pinBottom);
  new ResizeObserver(() => { if (host.classList.contains("show") && !dragging()) fit.fit(); }).observe(host);
  // Dropped files: type their paths, like Terminal.app. Sent as a paste so Claude attaches images.
  host.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("shelf/row") || e.dataTransfer.types.includes("shelf/pane")) return; e.preventDefault(); host.classList.add("drop"); });
  host.addEventListener("dragleave", () => host.classList.remove("drop"));
  host.addEventListener("drop", async (e) => {
    e.preventDefault();
    host.classList.remove("drop");
    if (!t.alive) return;
    let paths = [...e.dataTransfer.files].map((f) => window.api.pathForFile(f)).filter(Boolean);
    if (!paths.length) return;
    if (hostName) {
      // A path on this Mac means nothing on the host: copy the files there first.
      const done = await Promise.all(paths.map((p) => window.api.remoteUpload(hostName, p)));
      const failed = done.find((x) => x.error);
      if (failed) { alert(`Could not copy the file to ${hostName}:\n${failed.error}`); return; }
      paths = done.map((x) => x.path);
    }
    const text = paths.map((p) => p.replace(/([^\w@%+=:,./-])/g, "\\$1")).join(" ") + " ";
    if (cvOn(id) && t.cv && !host.classList.contains("cv-raw")) { for (const p of paths) cvAddFile(t, p, /\.(png|jpe?g|gif|webp|heic)$/i.test(p) && !hostName ? "file://" + encodeURI(p) : ""); return; } // (the chat view: shown above its box)
    window.api.termWrite(id, `\x1b[200~${text}\x1b[201~`);
    term.focus();
  });
  terms.set(id, t);
  return t;
}

async function startTerm(id, args) {
  const t = terms.get(id);
  if (!t) return; // (closed or deleted meanwhile)
  // A session that runs already (kept, or open in another Shelf) keeps its dot: the terminal's status starts from it.
  if (extStatus.get(id)) t.status = extStatus.get(id);
  t.alive = true;
  t.startedAt = Date.now();
  clearTimeout(t.retryTimer);
  endedAt.delete(id);
  renderList(); // its name turns lighter
  t.fit.fit();
  const r = await window.api.termStart({ key: id, cwd: t.cwd, args, rows: t.term.rows, cols: t.term.cols, host: t.host });
  // Another window of this Mac runs it: it moves here (Claude runs on); its screen is drawn afresh at this size.
  if (r?.elsewhere && terms.get(id) === t && await window.api.takeTerm(id)) {
    running.add(id);
    renderList();
    window.api.termResize(id, Math.max(2, t.term.rows - 1), t.term.cols);
    setTimeout(() => window.api.termResize(id, t.term.rows, t.term.cols), 150);
    scheduleRebuild(id, 500);
    setTimeout(() => fsScrollbar(id), 1500);
    return;
  }
  if (r?.elsewhere) {
    // Another panel's window started it first: show it there, and drop the empty terminal here.
    t.alive = false;
    t.term.dispose();
    t.el.remove();
    terms.delete(id);
    const onScreen = split.includes(id);
    removeLeaf(id);
    if (activeId === id) goHome();
    else if (onScreen && activeId) openSession(activeId); // the panes left are laid out again
    window.api.focusOwner(id);
    return;
  }
  running.add(id);
  renderList();
  scheduleRebuild(id, 2500); // a kept session: tmux sent only its screen, not the history
  setTimeout(() => fsScrollbar(id), 3000); // once Claude has drawn its first screen
}

// In Claude's fullscreen rendering the wheel scrolls Claude's own view (tmux passes the mouse to it), so the
// terminal's scroll bar does not move and shows nothing useful: hide it for those sessions.
// Checked when a session starts, and again whenever Claude goes quiet (a session started with the other setting, or
// a Claude that changes how it draws): the scroll bar and where the wheel goes follow what Claude does.
async function fsScrollbar(id) {
  const t = terms.get(id);
  if (!t || !t.alive) return;
  t.fsAt = Date.now();
  const fs = !!(t.term.buffer.active.type === "alternate" || (await window.api.paneAlternate(id, t.host || "")));
  const changed = t.fs !== fs;
  t.fs = fs;
  t.el.classList.toggle("claude-fs", fs);
  t.el.classList.add("fs-known");
  t.fsChecked = true;
  if (changed) window.api.paneMouse(id, t.host || "", fs);
  if (changed && !fs) scheduleRebuild(id, 300); // its history, from tmux, to scroll back to
  if (fs) t.term.scrollToBottom(); // see onResize in makeTerm
}
const fsTimers = new Map();
function scheduleFsCheck(id) {
  const t = terms.get(id);
  if (!t || Date.now() - (t.fsAt || 0) < (t.host ? 15000 : 3000)) return; // a host is asked over ssh: not that often
  clearTimeout(fsTimers.get(id));
  fsTimers.set(id, setTimeout(() => { fsTimers.delete(id); fsScrollbar(id); }, 2000));
}


// When a session in tmux ends, the tmux client clears the screen before it prints "[exited]" (it must,
// as Shelf turns off its separate screen), which would wipe the last screen of the conversation. Keep
// it: drop that clear and print the message below the text.
const TMUX_EXIT = /\x1b\[H\x1b\[2J((?:\x1b\[[?>\d;]*[A-Za-z]|\x1b\][^\x07]*\x07)*\[(?:exited|detached|server exited|lost tty)[^\]\r\n]*\])/;
window.api.onTermData((id, data) => {
  const t = terms.get(id) || shells.get(id);
  if (!t) return;
  if (terms.has(id) && data.includes("[")) data = data.replace(TMUX_EXIT, `\x1b[${t.term.rows};1H\r\n$1`);
  if (terms.has(id)) {
    t.dataSeq = (t.dataSeq || 0) + 1; // see rebuild
    // Without fullscreen rendering the history is the terminal's: tmux keeps what scrolled off, but does not pass it on
    // to the terminal. Copied from tmux when Claude goes quiet, so it can be scrolled back to.
    if (rebuilds.has(id)) scheduleRebuild(id, 800, softRebuilds.has(id));
    else if (t.alive && !t.el.classList.contains("claude-fs") && t.fsChecked) scheduleRebuild(id, 1500, true);
    if (t.fsChecked) scheduleFsCheck(id);
  }
  if (terms.has(id)) t.tail = ((t.tail || "") + data).slice(-2000); // the last output, for the exit message
  const h = held.get(id);
  if (h) { // a reply to a resize: shown when Claude goes quiet for a moment (see holdReply)
    h.data += data;
    clearTimeout(h.quiet);
    if (Date.now() > h.until) return releaseReply(id);
    h.quiet = setTimeout(() => releaseReply(id), 200);
    return;
  }
  t.term.write(data);
});

// ---------- status ----------

const STATUS_TEXT = {
  working: "Working",
  background: "Running in the background (agents, shells, monitors, scheduled jobs,)",
  input: "Needs your input",
  done: "Finished, not viewed yet",
  idle: "Running, waiting for your next message",
};
// Finished, not viewed yet, while background work goes on (agents, shells, monitors, scheduled jobs): a blue dot with a small grey badge.
// Work going on now in the background: agents or shells (tasks), not only jobs scheduled for later. For the chat
// view's "Working in the background…" (a session with scheduled jobs showed it all the time).
const bgActive = (id) => { const i = live[id]; return !!(i && (i.tasks || i.status === "shell")); };
const bgWork = (id) => { const i = live[id]; return !!(i && (i.cron || i.tasks || i.status === "shell")); };
// What runs in the background, for the chat's Working line: "2 agents, 1 shell". Agents: its sub-agents running now
// (in the background or not); shells: its other background tasks (a background agent counts in "tasks" too).
function bgLabel(id) {
  const i = live[id] || {}, ag = (i.agents || []).filter((a) => a.st === "running");
  const agents = ag.length, shells = Math.max(0, (i.tasks || 0) - ag.filter((a) => a.bg).length);
  return [agents && `${agents} agent${agents > 1 ? "s" : ""}`, shells && `${shells} shell${shells > 1 ? "s" : ""}`].filter(Boolean).join(", ");
}
// What this window shows for each session, for the phone page (see shownStatus in main.js): sent when it changes.
let statusSent = "";
setInterval(() => {
  const m = {}, byId = new Map(allSessions().map((s) => [s.id, s])); // (title: for a notification on the phone)
  for (const id of new Set([...Object.keys(live), ...terms.keys()])) {
    if (id.startsWith("phone:")) continue;
    // Only this workspace's sessions: live has every session kept in Shelf's tmux here, other workspaces' too, and
    // this window saw those as idle with no reply (a phone notification, "finished", for each when its own window
    // reported them again).
    if (!byId.has(id) && !terms.has(id)) continue;
    const st = statusOf(id);
    if (st) m[id] = [st, st === "done" && bgWork(id), bgActive(id), bgLabel(id), byId.get(id)?.title || "", live[id]?.lastReply || 0]; // (last: when Claude last wrote, for a notification after a reply too quick to be seen working)
  }
  const sig = JSON.stringify(m);
  if (sig !== statusSent) { statusSent = sig; window.api.statusReport(m); }
}, 1000);
function statusDot(id, st) {
  const both = st === "done" && bgWork(id);
  const dot = el("span", "dot " + st + (both ? " bg" : ""));
  dot.title = (STATUS_TEXT[st] || "") + (both ? " · running in the background" : "");
  return dot;
}
const checkTimers = new Map();
const STALE_TITLE_MS = 8000;

function statusOf(id) {
  return ckHold.get(id) ?? rawStatus(id);
}
function rawStatus(id) {
  const t = terms.get(id);
  if (t && t.alive) return t.status;
  return extStatus.get(id) || null;
}

// Claude's status file values. Besides these, "shell" was seen while a background shell or monitor ran;
// any other value means Claude is doing something, so it counts as working.
const STATUS_MAP = { busy: "working", waiting: "input", idle: "idle", shell: "background" };
const fileStatus = (st) => STATUS_MAP[st] || (st ? "working" : "idle");
// Work that goes on while Claude's prompt is free: a done state when it ends, like working.
const busyState = (st) => st === "working" || st === "background";
// Replies you have not seen: Claude's transcript says when it last wrote (lastReply, in the clock of the
// machine it runs on). Whatever it wrote while the session was not on screen counts as finished, not
// viewed yet, even if Shelf never saw it working (a short cron run between two checks, for example).
const seenReply = new Map(); // id -> lastReply when the session was last on screen, or first seen
let seenLoaded = false, seenTimer = null;
window.api.seenGet().then((o) => { for (const [k, v] of Object.entries(o)) seenReply.set(k, v); seenLoaded = true; });
// Seen in another window: blue here too no longer (a session open in two workspaces stayed blue in the one it was
// not looked at in, until opened there too).
window.api.onSeen((o) => {
  let changed = false;
  for (const [k, v] of Object.entries(o)) {
    if (seenReply.get(k) >= v) continue;
    seenReply.set(k, v);
    changed = true;
    if ((live[k]?.lastReply || 0) > v) continue; // (seen up to an earlier reply: a newer one is still not seen)
    if (extStatus.get(k) === "done") extStatus.set(k, "idle");
    if (ckHold.get(k) === "done") ckHold.set(k, "idle");
    const t = terms.get(k);
    if (t?.status === "done") t.status = "idle";
  }
  if (changed && !$("list").querySelector("input")) renderList();
});
// viewed: on a screen (or a phone), so it goes to the other Shelfs that show it too (see shareSeen in main.js); not
// the first mark of one only just listed (what it had written by then counts as seen here, not there).
const seenViewed = new Set();
function markSeen(id, at, viewed = true) {
  if (seenReply.get(id) === at) return;
  seenReply.set(id, at);
  if (viewed) seenViewed.add(id);
  clearTimeout(seenTimer); // saved with Shelf's settings, so it survives a restart
  seenTimer = setTimeout(() => { window.api.seenSet(Object.fromEntries(seenReply), [...seenViewed]); seenViewed.clear(); }, 1000);
}
// Sessions open on a phone page: on a screen too, so their replies are seen and they are not blue when Claude
// finishes (one read on the phone stayed blue: it finished while not on this window's screen).
let phoneViews = new Set();
const lookedAt = (id) => onScreen(id) || phoneViews.has(id);
function takePhoneViews(ids) {
  phoneViews = new Set(Array.isArray(ids) ? ids : []);
  for (const id of phoneViews) { // (as opening one here: see the "done" states cleared there)
    if (extStatus.get(id) === "done") extStatus.set(id, "idle");
    if (ckHold.get(id) === "done") ckHold.set(id, "idle");
    const t = terms.get(id);
    if (t?.status === "done") t.status = "idle";
    if (live[id]?.lastReply) markSeen(id, live[id].lastReply);
  }
  if (phoneViews.size && !$("list").querySelector("input")) renderList();
}
window.api.phoneViews().then(takePhoneViews);
window.api.onPhoneViews(takePhoneViews);
function unseenReply(id, info) {
  const at = info?.lastReply || 0;
  if (!seenLoaded || !at) return false;
  if (!seenReply.has(id) || lookedAt(id)) { markSeen(id, at, lookedAt(id)); return false; }
  return at > seenReply.get(id);
}

// Status for sessions running outside the app, from Claude's own status files.
async function pollLive() {
  localLive = await window.api.live();
  localListed = true;
  applyLive();
  for (const [id, t] of terms) if (t.alive && !t.host) checkStatus(id);
}

// One listing of a host at a time. A call while one runs waits for it and then lists again (once for
// all such calls), so a caller that awaits sees what changed before it called (a copy, a stop).
function pollHost(h) {
  const cur = remote.get(h) || { sessions: [] };
  remote.set(h, cur);
  if (cur.busy) return (cur.next ||= cur.busy.then(() => { cur.next = null; return pollHost(h); }));
  cur.busy = (async () => {
    let r;
    try { r = await window.api.remoteList(h); } catch (e) { r = { error: String(e.message || e) }; }
    cur.error = r.error || null;
    if (!r.error) {
      cur.sessions = r.sessions;
      cur.tmux = r.tmux;
      cur.tmuxPath = r.tmuxPath || ""; // the tmux that reaches Shelf's server there (see ckTmux)
      cur.home = r.home;
      cur.jobs = r.jobs || []; // its durable scheduled jobs (see ckJobs)
      cur.user = r.user; // the user ssh logs in as (can differ from this Mac's)
      for (const k of Object.keys(remoteLive)) if (k.startsWith(h + "::")) delete remoteLive[k];
      Object.assign(remoteLive, r.live);
      hostListed.add(h);
    }
  })().finally(() => { cur.busy = null; }); // never left set, or the host would not update again
  return cur.busy;
}

// Remote hosts: session list and live status.
async function pollRemote() {
  hosts = await window.api.hosts();
  for (const h of [...remote.keys()]) if (!hosts.includes(h)) remote.delete(h);
  await Promise.all(hosts.map(pollHost));
  applyLive();
  for (const [id, t] of terms) if (t.alive && t.host) checkStatus(id);
  if (!$("list").querySelector("input")) renderList();
  updateSend(); // a host can have gone down or come back
  // A host with no folder yet (its home folder was not known): its start folder.
  if (!newFolder && newHost) { const f = startFolder(newHost); if (f) setFolder(f, newHost); }
}

// Sessions whose terminal here ended (not kept): their Claude can show as running while it exits.
const endedAt = new Map(); // id -> when
const endedRecently = (id) => !live[id]?.kept && Date.now() - (endedAt.get(id) || 0) < 10000;
function applyLive() {
  live = { ...localLive, ...remoteLive };
  for (const [id, info] of Object.entries(live)) {
    if (!info.was) continue;
    const at = id.lastIndexOf("::");
    followClear(at >= 0 ? id.slice(0, at + 2) + info.was : info.was, id);
  }
  let changed = false;
  const seen = new Set();
  for (const [id, info] of Object.entries(live)) {
    if (terms.get(id)?.alive || endedRecently(id)) continue;
    seen.add(id);
    const before = extStatus.get(id) || null;
    let now = fileStatus(info.status);
    const bg = !!(info.cron || info.tasks); // not a /goal: one set while Claude waits is not work (working shows as working)
    // Finished, not viewed yet, wins over background work: a cron run that printed results stays blue
    // until you open the session, even though its cron job is still scheduled.
    // (Open on a phone: seen there, its replies too.)
    const onPhone = phoneViews.has(id);
    if (onPhone) unseenReply(id, info);
    if (now === "idle" && !onPhone && (before === "working" || before === "done" || (before === "background" && !bg) || unseenReply(id, info))) now = "done";
    else if (now === "idle" && bg) now = "background";
    if (now !== before) {
      extStatus.set(id, now);
      changed = true;
      if (before && (now === "input" || now === "done")) notify(id, now);
    }
  }
  for (const id of [...extStatus.keys()]) if (!seen.has(id)) { extStatus.delete(id); changed = true; }
  if (changed && !$("list").querySelector("input")) renderList();
  syncNames();
}

// /clear in a session: Claude goes on in the same terminal with a new session ID. The new session replaces the
// old one in place: same row, title, pin, keep settings and place on screen; the old one is archived.
const clearing = new Set();
const clearTried = new Map(); // "old>new" -> when last tried: once a minute at most (on a host it is an ssh call)
async function followClear(oldId, newId) {
  const s = findSession(oldId), t = terms.get(oldId);
  const pair = oldId + ">" + newId;
  if (clearing.has(oldId) || Date.now() - (clearTried.get(pair) || 0) < 60000) return;
  // Done also when this Shelf does not list the old one (for example one that an older Shelf moved by mistake).
  clearing.add(oldId);
  clearTried.set(pair, Date.now());
  try {
    const at = newId.lastIndexOf("::");
    const host = s ? s.host || "" : t ? t.host || "" : at >= 0 ? newId.slice(0, at) : "";
    if (!(await window.api.sessionCleared(oldId, newId, host, s?.title || ""))) return; // (main kept the old key)
    if (t && !terms.has(newId)) {
      terms.delete(oldId);
      terms.set(newId, t);
      t.rekey(newId);
      for (const m of [seenReply, pendingRename])
        if (m.has(oldId)) { m.set(newId, m.get(oldId)); m.delete(oldId); }
      // Timers due: their callbacks hold the old id, so they are set again for the new one.
      const due = (m) => { const has = m.has(oldId); if (has) { clearTimeout(m.get(oldId)); m.delete(oldId); } return has; };
      const h = held.get(oldId);
      if (h) { held.delete(oldId); held.set(newId, h); clearTimeout(h.quiet); h.quiet = setTimeout(() => releaseReply(newId), 200); }
      const soft = softRebuilds.delete(oldId);
      if (due(rebuilds)) scheduleRebuild(newId, 600, soft);
      if (due(redraws)) scheduleRedraw(newId);
      if (due(ptyTimers)) resizePty(newId, () => t.alive, t.term.rows, t.term.cols);
      if (due(checkTimers)) scheduleCheck(newId);
      if (due(gapTimers)) scheduleGapCheck(newId);
    }
    // Listed once it has a message; until then, from the old one.
    if (s && !findSession(newId)) pending.push({ ...s, id: newId, ...(host ? { sid: newId.split("::").pop() } : {}), archived: false, mtime: Date.now() });
    if (s) { s.archived = true; s.pinned = false; } // until the next listing says so
    extStatus.delete(oldId);
    if (activeId === oldId) activeId = newId;
    activeOrder = activeOrder.map((x) => (x === oldId ? newId : x));
    const swap = (n) => { if (n) { if (n.id === oldId) n.id = newId; (n.kids || []).forEach(swap); } };
    swap(layout);
    for (const v of lastSplit.values()) swap(v);
    if (homeSplit?.layout) swap(homeSplit.layout);
    split = split.map((x) => (x === oldId ? newId : x));
    for (const [k, v] of lastActive) if (v === oldId) lastActive.set(k, newId);
    for (const v of lastInViews.values()) for (const k in v) if (v[k] === oldId) v[k] = newId;
    if (homeSplit?.focus === oldId) homeSplit.focus = newId;
    // Its own choices go with it: chat or terminal (else a chat picked by hand stays on screen, read no more), and
    // hidden from the Cockpit.
    if (cvPick?.[oldId]) { cvPick[newId] = cvPick[oldId]; delete cvPick[oldId]; try { localStorage.setItem("chatViewPick", JSON.stringify(cvPick)); } catch {} }
    if (ckHidden.has(oldId)) { ckHidden.delete(oldId); setCkHidden(newId, true); }
    await refresh();
  } finally {
    clearing.delete(oldId);
  }
}

// True when a Claude dialog (permission prompt or question) is on screen: its keys line ("… Esc to cancel") is one of
// Claude's last 4 lines with text. (Not anywhere in the last 20: the conversation above can have the same words, and
// the session showed as needing input while it worked.)
function dialogShown(term) {
  const buf = term.buffer.active;
  const end = buf.baseY + term.rows;
  let seen = 0;
  for (let i = end - 1; i >= Math.max(end - 30, 0) && seen < 4; i--) {
    const line = buf.getLine(i)?.translateToString(true) || "";
    if (!line.trim()) continue;
    seen++;
    if (/(^[\s│┃|]*|·\s*)[Ee]sc to cancel\b/.test(line)) return true;
  }
  return false;
}

// True when Claude's screen shows it at work: "esc to interrupt" in its footer (its last 4 lines with text), or its
// spinner line above the prompt ("✻ Ruminating… (26s · …)") in its last 10. (As the chat view's cvScreenNow.)
function workShown(term) {
  const buf = term.buffer.active, lines = [];
  for (let y = buf.baseY; y < buf.baseY + term.rows; y++) { const l = buf.getLine(y)?.translateToString(true) || ""; if (l.trim()) lines.push(l); }
  return lines.slice(-4).some((l) => /(^\s*|[·(]\s*)esc to interrupt\b/i.test(l)) || lines.slice(-10).some((l) => /^\s*[·✢✳✶✻✽*]\s+\w[\w ]*…\s*\(/.test(l));
}

function scheduleCheck(id) {
  if (checkTimers.has(id)) return;
  checkTimers.set(id, setTimeout(() => { checkTimers.delete(id); checkStatus(id); }, 250));
}

function checkStatus(id) {
  const t = terms.get(id);
  if (!t || !t.alive) return;
  if (pendingRename.has(id)) setTimeout(() => flushRename(id), 300);
  const before = t.status;
  let now;
  // Claude's status file backs up what the screen shows. Needed for sessions reattached in tmux after a
  // restart, where the title (Claude's spinner) is not always passed on.
  const rl = live[id];
  if (phoneViews.has(id)) unseenReply(id, rl); // (open on a phone: its replies seen there)
  // The title can keep a spinner after Claude stops. A spinner moves while Claude works, so when the
  // title has not changed for a while and Claude's status file says idle, the file wins.
  const staleTitle = rl?.status === "idle" && Date.now() - t.titleAt > STALE_TITLE_MS;
  if (dialogShown(t.term) || rl?.status === "waiting") now = "input";
  // (and the screen: on a host, Claude's status file can say idle for a while as it works, and the title not move)
  else if ((t.working && !staleTitle) || fileStatus(rl?.status) === "working" || workShown(t.term)) now = "working";
  // Finished, not viewed yet, wins over background work (see applyLive).
  else if ((before === "working" || before === "done" || unseenReply(id, rl)) && !lookedAt(id)) now = "done";
  else if (fileStatus(rl?.status) === "background" || rl?.cron || rl?.tasks) now = "background";
  else if (before === "background" && !lookedAt(id)) now = "done"; // background work ended
  else now = "idle";
  if (now === before) return;
  t.status = now;
  if (!onScreen(id) && (now === "input" || now === "done")) notify(id, now);
  if (!$("list").querySelector("input")) renderList(); // do not interrupt a rename
}

// Notifications are off: the status dots show what needs you. Set to true to turn them on again.
const NOTIFICATIONS = false;
function notify(id, status) {
  if (!NOTIFICATIONS) return;
  const s = findSession(id);
  if (!s) return;
  window.api.notify(id, s.title, status === "input" ? "Needs your input" : "Finished");
}
window.api.onOpenSession((id) => openSession(id));
// A newer Shelf at the update link (see Settings): a button in the top bar installs it.
// An ↑ beside the workspace tag (in the sidebar, or in the top bar while the sidebar is hidden).
function showUpdate(version) {
  for (const b of [$("update-btn"), $("update-btn-top")]) {
    b.classList.toggle("hidden", !version);
    b.title = version ? `Shelf ${version} is available. Click to install.` : "";
  }
  fitPanelLabels(); // the ↑ takes room from the workspace's name, and the sidebar's size does not change
}
window.api.onUpdateAvailable(showUpdate);
window.api.updateAvailable().then(showUpdate);
$("update-btn").onclick = $("update-btn-top").onclick = () => window.api.updateInstall();
window.api.onTermExit((id, code) => {
  if (shells.has(id)) return shellExit(id);
  const t = terms.get(id);
  if (!t) return;
  t.alive = false; // (before chatTrialEnded: its removeSession waits while it is alive)
  if (chatTrials.has(id) && chatTrialEnded(id)) return;
  t.el.classList.add("fs-known"); // ended before the check (see fsScrollbar): its scroll bar as it was
  // Decide now where it goes: a kept one runs on (it stays in Active); else it ended, and its Claude may still
  // show as running for a moment while it exits (it would go back to Active once and then leave it again).
  if (live[id]?.kept && !t.stopped) extStatus.set(id, t.status || "idle");
  else { endedAt.set(id, Date.now()); extStatus.delete(id); }
  renderList();
  if (t.restarting) {
    t.restarting = false;
    t.term.reset();
    resume(id);
    return;
  }
  const stopped = t.stopped;
  t.stopped = false;
  // ssh ends with 255 when it cannot connect or the connection drops; its own message says which.
  const authFailed = /Permission denied|Too many authentication failures|Host key verification failed/.test(t.tail || "");
  const msg = stopped ? "Session stopped. Press Enter to resume it."
    : t.host && code === 255 && authFailed
    ? `Could not sign in to ${t.host}. Check your SSH key, then press Enter to reconnect.`
    : t.host && code === 255
    ? `Disconnected from ${t.host}. The session keeps running there. Reconnecting in ${retryIn(t)} s (Enter: now).`
    : live[id]?.kept
      ? `Disconnected. The session keeps running ${t.host ? "on " + t.host : "in the background on this Mac"}. Press Enter to reconnect.`
      : `Session ended${code ? ` with code ${code}` : ""}. Press Enter to resume it.`;
  // Claude's terminal modes end with it: no mouse or focus reports (a focus report typed into the next
  // ssh shows as "^[[I"), no bracketed paste, cursor keys and cursor as usual. The message goes below
  // the last row, not over Claude's screen where its cursor was.
  const modes = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b[?25h\x1b[0m";
  const alt = t.term.buffer.active.type === "alternate" ? "\x1b[?1049l" : "";
  t.term.write(`${alt}${modes}\x1b[${t.term.rows};1H\r\n\x1b[90m[${msg}]\x1b[0m\r\n`);
  t.tail = "";
  if (t.host) setTimeout(pollRemote, 1500);
  // Its connection dropped (not stopped, not a failed sign-in): connected again by itself, after 2, 5, 10, 30 s, then
  // every minute (from 2 s again once a connection held for a minute).
  if (t.host && code === 255 && !stopped && !authFailed) t.retryTimer = setTimeout(() => { const cur = [...terms].find(([, x]) => x === t)?.[0]; if (cur && !t.alive) resume(cur); }, retryIn(t) * 1000); // (its key now: /clear can move it, see followClear)
  running.delete(id);
  renderList();
  if (t.cv) cvScreen(t);
});
function retryIn(t) {
  if (t.retryAt !== t.startedAt) { t.retryAt = t.startedAt; t.retries = Date.now() - (t.startedAt || 0) > 60000 ? 0 : (t.retries || 0) + 1; }
  return [2, 5, 10, 30][t.retries] || 60;
}

// When Claude's screen gets shorter (for example after closing the /resume picker), it clears the
// rows it used but the screen does not move back down, which leaves empty rows under the prompt.
// A redraw fixes it. Only when there is earlier text to fill the gap, and not when scrolled up.
const gapTimers = new Map();
function scheduleGapCheck(id) {
  clearTimeout(gapTimers.get(id));
  gapTimers.set(id, setTimeout(() => {
    gapTimers.delete(id);
    const t = terms.get(id);
    if (!t || !t.alive || t.status === "working") return;
    const buf = t.term.buffer.active;
    if (buf.baseY === 0 || buf.viewportY !== buf.baseY) return;
    let blank = 0;
    for (let i = t.term.rows - 1; i >= 0; i--) {
      if ((buf.getLine(buf.baseY + i)?.translateToString(true) || "").trim()) break;
      blank++;
    }
    if (blank >= 6 && Date.now() - (t.lastGapFix || 0) > 2000) {
      t.lastGapFix = Date.now();
      redraw(id);
    }
  }, 600));
}

// Make Claude repaint everything by nudging the terminal size.
function redraw(id) {
  const t = terms.get(id);
  if (!t || !t.alive) return;
  remeasure(t); // measure the space first: the size may be stale
  window.api.termResize(id, t.term.rows, t.term.cols - 1);
  setTimeout(() => window.api.termResize(id, t.term.rows, t.term.cols), 150);
}

// Show one session, or all sessions side by side when this one is one of them.
function showTerm(id) {
  closeFind();
  hideCockpit();
  $("home").classList.add("hidden");
  $("session").classList.remove("hidden");
  const shown = split.includes(id) ? split : [id];
  $("terms").classList.toggle("split", shown.length > 1);
  for (const [k, t] of terms) {
    t.el.classList.toggle("show", shown.includes(k));
    t.el.classList.toggle("focused", k === id);
  }
  layoutPanes(); // (and the top bar)
  equalPanes(shown);
  renderPaneBars();
  const t = terms.get(id);
  requestAnimationFrame(() => { for (const k of shown) { const x = terms.get(k); if (x) fitShown(x); } if (!cvFocus(id)) t.term.focus(); });
  cvShow();
  fsScrollbar(id);
}

// When the set of sessions on screen changes, the Terminal or Changes panel takes an equal share again (see equalLayout).
let lastSplitKey = "";
function equalPanes(shown) {
  const key = shown.join(",");
  if (key === lastSplitKey) return;
  lastSplitKey = key;
  equalLayout();
}

// Place the panes of the layout tree in the session area, and the dividers between them. A divider moves the
// edge between the two parts beside it only. Placed again when the area changes size.
const GAP = 1; // the line between two panes
function layoutPanes() {
  const box = $("terms");
  box.querySelectorAll(".pane-divider").forEach((d) => d.remove());
  for (const t of terms.values()) t.el.classList.remove("top");
  if (!layout) { for (const t of terms.values()) t.el.style.left = t.el.style.top = t.el.style.width = t.el.style.height = ""; return placeTopBars(); }
  const place = (n, x, y, w, h) => {
    if (n.id) {
      const t = terms.get(n.id);
      if (t) Object.assign(t.el.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px" });
      if (t && y === 0) { t.el.classList.add("top"); t.topX = x; t.topW = w; } // its bar goes in the top bar
      return;
    }
    const row = n.dir === "row", total = (row ? w : h) - GAP * (n.kids.length - 1);
    let at = row ? x : y;
    n.kids.forEach((k, i) => {
      const size = Math.round(total * n.sizes[i]);
      if (i > 0) { divider(n, i, row, row ? at - GAP : x, row ? y : at - GAP, row ? h : w, total); }
      if (row) place(k, at, y, i === n.kids.length - 1 ? x + w - at : size, h);
      else place(k, x, at, w, i === n.kids.length - 1 ? y + h - at : size);
      at += size + GAP;
    });
  };
  const divider = (n, i, row, x, y, len, total) => {
    const d = el("div", "pane-divider " + (row ? "cols" : "rows"));
    Object.assign(d.style, row ? { left: x - 2 + "px", top: y + "px", height: len + "px" } : { left: x + "px", top: y - 2 + "px", width: len + "px" });
    d.title = "Drag to resize";
    d.addEventListener("mousedown", (e) => startDividerDrag(e, n, i, row, total));
    box.append(d);
  };
  place(layout, 0, 0, box.clientWidth, box.clientHeight);
  placeTopBars();
}

// The top bar holds the bar of each area that reaches the top of the window, over that area: the chat's title (in
// the header itself, up to the side panel), each side-by-side pane's title bar, the side panel's tabs. Panes lower
// down keep their bar in the pane. The Terminal and Changes buttons stay at the far right.
const PANELS = ["shellpane", "changes", "filepane"];
for (const p of PANELS) { const h = $(p).querySelector(".changes-head"); h.dataset.panel = p; $("top-bars").append(h); }
function placeTopBars() {
  const head = $("topbar"), hr = head.getBoundingClientRect(), acts = $("top-actions").getBoundingClientRect();
  const panel = PANELS.map($).find((p) => !p.classList.contains("hidden"));
  const pr = panel?.getBoundingClientRect();
  const chatRight = Math.round((pr ? pr.left : acts.left - 8) - hr.left); // the chat's part of the top bar ends here
  head.style.paddingRight = Math.max(0, Math.round(hr.width) - chatRight) + "px";
  for (const h of $("top-bars").querySelectorAll(".changes-head")) {
    const on = h.dataset.panel === panel?.id;
    h.classList.toggle("hidden", !on);
    if (on) Object.assign(h.style, { left: Math.round(pr.left - hr.left) + "px", right: Math.round(hr.right - acts.left + 8) + "px" });
  }
  // Side by side: the panes at the top. Their titles start after what is at the left of the top bar (shown while
  // the sidebar is hidden).
  const splitOn = $("terms").classList.contains("split") && !$("session").classList.contains("hidden");
  head.classList.toggle("split", splitOn);
  let leftEnd = parseFloat(getComputedStyle(head).paddingLeft) || 0;
  for (const k of ["expand-btn", "ws-btn-top", "cockpit-btn-top", "panel-label-top", "update-btn-top"]) {
    const r = $(k).getBoundingClientRect();
    if (r.width) leftEnd = Math.max(leftEnd, r.right - hr.left + 10);
  }
  const tr = $("terms").getBoundingClientRect(), bars = $("top-bars"), lifted = new Set();
  for (const t of terms.values()) {
    const bar = t.bar.parentElement;
    if (splitOn && t.el.classList.contains("show") && t.el.classList.contains("top")) {
      lifted.add(bar);
      if (bar.parentElement !== bars) bars.append(bar);
      const x0 = tr.left - hr.left + t.topX, left = Math.max(x0, leftEnd), right = Math.min(x0 + t.topW, chatRight);
      Object.assign(bar.style, { left: Math.round(left) + "px", width: Math.max(0, Math.round(right - left)) + "px" });
      bar.classList.toggle("sep", t.topX > 0);
      bar.classList.toggle("focused", t.el.classList.contains("focused"));
    } else if (bar.parentElement !== t.el) { bar.style.left = bar.style.width = ""; t.el.prepend(bar); }
  }
  for (const b of bars.querySelectorAll(".pane-bar")) if (!lifted.has(b)) b.remove(); // of sessions closed since
}
{
  const ro = new ResizeObserver(() => placeTopBars());
  for (const k of ["topbar", "session", "home", "terms", "top-actions"]) ro.observe($(k), { box: "border-box" });
  const mo = new MutationObserver(() => placeTopBars());
  for (const p of PANELS) mo.observe($(p), { attributes: true, attributeFilter: ["class"] });
}
// Also while an edge is dragged, so the panes follow it (their terminals re-fit when the drag ends).
new ResizeObserver(() => { if (layout) layoutPanes(); }).observe($("terms"));

function startDividerDrag(e, n, i, row, total) {
  e.preventDefault();
  e.stopPropagation();
  const a0 = n.sizes[i - 1], b0 = n.sizes[i], start = row ? e.clientX : e.clientY;
  const min = (row ? 240 : 100) / total; // a pane stays at least 240 px wide or 100 px high
  document.body.classList.add("resizing");
  document.body.classList.toggle("rows", !row);
  const move = (ev) => {
    const d = Math.min(Math.max(((row ? ev.clientX : ev.clientY) - start) / total, min - a0), b0 - min);
    n.sizes[i - 1] = a0 + d;
    n.sizes[i] = b0 - d;
    layoutPanes();
  };
  const up = () => {
    document.body.classList.remove("resizing", "rows");
    removeEventListener("mousemove", move);
    removeEventListener("mouseup", up);
    layoutPanes();
    fitVisible();
  };
  addEventListener("mousemove", move);
  addEventListener("mouseup", up);
}

// Opening the Terminal or Changes panel, or another session side by side, shares the width equally:
// the panel gets one share, like a session. Dragging an edge changes it until the next such opening.
function equalLayout() {
  const panel = ["shellpane", "changes", "filepane"].map($).find((x) => !x.classList.contains("hidden"));
  if (!panel) return;
  const sessionsShown = $("session").classList.contains("hidden") ? 1 : Math.max(1, split.length);
  const w = Math.round($("content").getBoundingClientRect().width / (sessionsShown + 1));
  $("content").style.setProperty("--panel-w", w + "px");
}

function renderPaneBars() {
  for (const k of split) {
    const t = terms.get(k), s = findSession(k);
    if (t && s && !t.bar.contains(document.activeElement)) { t.bar.textContent = s.title; t.bar.parentElement.title = s.chat || s.bot ? s.host || "" : (s.host ? s.host + ":" : "") + s.cwd; }
  }
}

// Swap two sessions on screen: each takes the other's place and size.
function swapPanes(a, b) {
  const fa = findLeaf(a), fb = findLeaf(b);
  if (!fa || !fb) return;
  [fa.node.id, fb.node.id] = [b, a];
  setLayout(layout);
  lastSplitKey = split.join(","); // not a new set of sessions: keep the sizes
  showTerm(activeId);
}

// Move a session on screen to a side of another one (see insertPane).
function movePane(from, to, dir, before) {
  removeLeaf(from);
  insertPane(to, from, dir, before);
  lastSplitKey = split.join(","); // the same sessions: the Terminal or Changes panel keeps its width
  showTerm(activeId);
}

// A session can open beside the open one when a session is on screen and there is room.
const canSplit = (id) => !!activeId && id !== activeId && !split.includes(id) &&
  !$("session").classList.contains("hidden") && Math.max(split.length, 1) < MAX_SPLIT;

// Take a session off the screen. It keeps running; with one left, the view is single again.
function closePane(id) {
  if (!split.includes(id)) return;
  const remaining = split.filter((k) => k !== id);
  removeLeaf(id);
  openSession(id === activeId ? remaining[0] : activeId);
}

// side: "right" or "down" opens it beside the focused session (⌘-click, ⌥⌘-click); true means "right". Otherwise,
// with sessions on screen together, the session replaces the focused one.
// A session open in another panel's window (it runs there) opens in that window, not here.
function openSession(id, side = false) {
  // Running, not here: in another window of this Shelf it just moves here (see startTerm), with no "open elsewhere"
  // question; those are for another Mac's Shelf or a Claude outside Shelf.
  if (!terms.get(id)?.alive && live[id]) { window.api.runsHere(id).then((mine) => openSessionHere(id, side, mine)); return; }
  openSessionHere(id, side);
}
// Opened in another window: it went there. Its view here goes; Claude runs on there.
window.api.onTermMoved((id) => {
  const t = terms.get(id);
  if (!t) return;
  t.alive = false;
  t.term.dispose();
  t.el.remove();
  terms.delete(id);
  running.delete(id);
  const rest = split.filter((k) => k !== id);
  removeLeaf(id);
  if (activeId === id && rest.length) openSession(rest[0]); // (side by side: the other one stays on screen)
  else if (activeId === id) goHome();
  else if (rest.length && activeId) openSession(activeId);
  renderList();
});
function openSessionHere(id, side = false, mine = false) {
  const s = findSession(id);
  if (!s) return;
  // Leaving the new-session screen: the split comes back (#session is still hidden: room is checked without it).
  const back = !activeId && homeSplit ? restoreHomeSplit() : null, restored = !!back;
  // Not opened after all (a Cancel below): the new-session screen stays as it was, its split not brought back.
  const undo = () => { if (back) { homeSplit = back; activeId = null; setLayout(null); } };
  const room = restored ? id !== activeId && !split.includes(id) && Math.max(split.length, 1) < MAX_SPLIT : canSplit(id);
  if (side && !room) {
    if (!split.includes(id) && id !== activeId && split.length >= MAX_SPLIT) { undo(); alert(`Shelf shows up to ${MAX_SPLIT} sessions at once. Remove one first.`); return; }
    side = false;
  }
  // In Shelf's tmux, kept or open in another Shelf (joinable): opening it here attaches to the same Claude. Running
  // anywhere else, such as a Terminal window: opening it here starts a second Claude on the same conversation.
  const here = terms.get(id)?.alive;
  if (live[id]?.joinable && !here && !mine && !confirm(`"${s.title}" is open in Shelf ${s.host ? "on another Mac" : "on another Mac or window"}.\n\n` +
      "Opening it here joins the same Claude: both show it, and what you type in either goes to it. Open it?")) return undo();
  const elsewhere = live[id] && !live[id].kept && !live[id].joinable && !here && !mine;
  if (elsewhere && !confirm(`"${s.title}" is already running in another window (process ${live[id].pid}).\n\n` +
      "Opening it here starts a second copy of the same conversation. Open it anyway?")) return undo();
  if (extStatus.get(id) === "done") extStatus.set(id, "idle");
  if (ckHold.get(id) === "done") ckHold.set(id, "idle"); // seen while the Cockpit asks it: not blue again after
  if (live[id]?.lastReply) markSeen(id, live[id].lastReply); // opening it is seeing its replies
  if (side) {
    insertPane(activeId, id, side === "down" ? "col" : "row");
  } else if (split.length && !split.includes(id)) {
    const f = findLeaf(activeId);
    if (f) { f.node.id = id; setLayout(layout); } else setLayout(null);
  }
  const wasShown = activeId === id;
  activeId = id;
  const open = terms.get(id);
  if (open && open.status === "done") open.status = "idle";
  if (!terms.has(id)) {
    makeTerm(id, s.cwd, s.host);
    showTerm(id);
    resume(id);
  } else {
    showTerm(id);
    // Reconnect, or resume one that ended: as Enter would. Not the one on screen (just stopped: it stays ended).
    if (!terms.get(id).alive && (s.host || live[id]?.kept || !wasShown)) resume(id);
  }
  renderList();
  renderHeader();
  if (!$("changes").classList.contains("hidden")) loadDiff();
  renderShells(); // shown or hidden, as it was last on this session's host
}

// ---------- find in the terminal ----------

// In Claude's fullscreen rendering the conversation is not in the terminal's history, so ⌘F uses Claude's
// own search: Ctrl+O opens the transcript, "/" opens its search, n and N go to the next and previous match.
// Returns false when the open session is not in fullscreen rendering.
// Inside tmux the terminal never sees Claude's separate screen, so tmux is asked.
async function claudeFind(what) {
  const t = openTerm(), id = activeId;
  if (!t || !t.alive) return false;
  if (t.term.buffer.active.type !== "alternate" && !(await window.api.paneAlternate(id, t.host || ""))) return false;
  if (activeId !== id || openTerm() !== t) return true; // another session was opened meanwhile: not sent to it
  const inTranscript = () => {
    const buf = t.term.buffer.active;
    for (let i = buf.viewportY + t.term.rows - 4; i < buf.viewportY + t.term.rows; i++)
      if (/Showing detailed transcript|ctrl\+o to toggle/.test(buf.getLine(i)?.translateToString(true) || "")) return true;
    return false;
  };
  const send = (d) => window.api.termWrite(id, d);
  if (what === "find") {
    if (inTranscript()) send("/");
    else {
      // Open the transcript, then send "/" once it is on screen (sent too early, Claude drops it).
      send("\x0f");
      const until = Date.now() + 3000;
      const wait = () => (inTranscript() ? send("/") : Date.now() < until && setTimeout(wait, 100));
      setTimeout(wait, 150);
    }
  } else if (inTranscript()) send(what === "next" ? "n" : "N");
  t.term.focus();
  return true;
}

// A link's path as written: "%20" is a space; a lone "%" (as in "100%.png") stays as it is.
const decodePath = (p) => { try { return decodeURIComponent(p); } catch { return p; } };
// Searches the open terminal's whole scroll history. Matches are marked; the current one is brighter.
// Sand (a theme color) so matches stand out from the grey text and selection; the current one is brighter with a border.
const FIND_MARKS = { matchBackground: "#5c5238", matchBorder: "#8a7a50", activeMatchBackground: "#9a7b2e", activeMatchBorder: "#f0d08a",
  matchOverviewRuler: "#8a7a50", activeMatchColorOverviewRuler: "#f0d08a" };
const openTerm = () => (activeId && terms.get(activeId)) || null;

function openFind() {
  const t = openTerm();
  if (!t) return;
  const box = $("find"), input = $("find-input");
  box.classList.remove("hidden");
  // The search selects the current match; while finding, the selection takes the bright match color.
  t.term.options.theme = { ...THEME, selectionBackground: FIND_MARKS.activeMatchBackground };
  const sel = t.term.getSelection();
  if (sel && !sel.includes("\n")) input.value = sel; // selected text becomes the search
  input.focus();
  input.select();
  if (input.value) findStep(true, true);
}

function closeFind() {
  if ($("find").classList.contains("hidden")) return;
  $("find").classList.add("hidden");
  $("find-count").textContent = "";
  for (const t of terms.values()) { t.search.clearDecorations(); t.term.options.theme = THEME; }
  openTerm()?.term.focus();
}

function findStep(forward, incremental = false) {
  const t = openTerm(), q = $("find-input").value;
  if (!t) return;
  if ($("find").classList.contains("hidden")) return openFind();
  if (!q) { t.search.clearDecorations(); $("find-count").textContent = ""; return; }
  const opts = { decorations: FIND_MARKS, incremental };
  const found = forward ? t.search.findNext(q, opts) : t.search.findPrevious(q, opts);
  if (!found) showFindCount(-1, 0);
}

function showFindCount(index, count) {
  $("find-count").textContent = !$("find-input").value ? "" : count ? `${index + 1} of ${count}` : "No matches";
}

$("find-input").addEventListener("input", () => findStep(true, true));
$("find-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); findStep(!e.shiftKey); }
  if (e.key === "Escape") { e.preventDefault(); closeFind(); }
});
$("find-next").onclick = () => findStep(true);
$("find-prev").onclick = () => findStep(false);
$("find-close").onclick = closeFind;

// ---------- home / new session ----------

// Where a new session on this connection ("" = this Mac) starts: the start folder set in Settings, or else the
// home folder there. A host's "~" needs its home folder, known after its first listing (null until then).
function startFolder(h) {
  const set = panel.starts?.[h || ""] || "~";
  const f = h ? expandRemote(h, set) : set === "~" ? panel.home : set;
  return f && !/^~/.test(f) ? f : null;
}

// A long folder: its last folders, after "…/" (the whole path is in the tooltip), so the line does not wrap.
function shortPath(p, max = 48) {
  if (p.length <= max) return p;
  const parts = p.split("/");
  let out = parts.pop();
  while (parts.length && out.length + parts[parts.length - 1].length + 1 <= max - 2) out = parts.pop() + "/" + out;
  return "…/" + (out.length > max - 2 ? "…" + out.slice(-(max - 3)) : out);
}
function setFolder(f, host) {
  if (host !== undefined) setHost(host);
  newFolder = f;
  $("folder-label").textContent = f ? shortPath(newHost ? f : f.replace(/^\/Users\/[^/]+/, "~")) : "choose folder";
  $("folder-btn").title = (f ? (newHost ? `${newHost}:${f}` : f) : "Choose folder") + " (⌘F)";
  updateSend();
  loadAgents();
}

function setHost(h) {
  newHost = h || (panel.local ? "" : hosts[0] || "");
  const sel = $("host-select");
  sel.replaceChildren();
  if (panel.local) { sel.append(el("option", null, "Local")); sel.firstChild.value = ""; }
  for (const x of hosts) { const o = el("option", null, hostLabel(x)); o.value = x; o.title = x; sel.append(o); }
  sel.value = newHost;
  $("host-text").textContent = newHost ? hostLabel(newHost) : "local";
  $("who").textContent = newHost ? (newHost.includes("@") ? newHost.split("@")[0] : remote.get(newHost)?.user || "") : userName;
  const canKeep = newHost ? remote.get(newHost)?.tmux !== false : localTmux;
  $("keep-label").classList.toggle("hidden", !canKeep);
  keepShow(keepWanted(newHost));
  $("keep-label").title = (newHost ? "Claude keeps running on the host when you disconnect or quit Shelf"
    : "Claude keeps running after Shelf quits") + " (⌘J)";
  updateSend();
}

// Words in the context line: show the chosen option of each invisible select.
const syncPick = (sel, text) => { $(text).textContent = $(sel).selectedOptions[0]?.textContent || ""; };
$("mode-select").onchange = () => syncPick("mode-select", "mode-text");
$("model-select").onchange = () => syncPick("model-select", "model-text");
$("effort-select").onchange = () => syncPick("effort-select", "effort-text");
$("agent-select").onchange = () => {
  syncPick("agent-select", "agent-text");
  $("agent-text").closest(".pick").title = ($("agent-select").value ? `Agent: ${$("agent-select").value}` : "Agent") + " (⌘U)";
};

// The words open Shelf's own menu (not the system's) under them, listing the choices of their select.
// Agents come grouped by where they are defined, each with its description.
for (const pick of document.querySelectorAll(".tty-ctx .pick")) {
  const sel = pick.querySelector("select");
  sel.tabIndex = -1;
  pick.addEventListener("mousedown", (e) => {
    e.preventDefault(); // no system menu; the prompt keeps the focus
    if (menuClosedFor === sel.id) return; // its menu was open: this click closed it
    const items = [];
    let group = null;
    for (const o of sel.options) {
      if (o.dataset.group && o.dataset.group !== group) { group = o.dataset.group; items.push("-", { info: group }); }
      const label = o.dataset.label || o.textContent;
      items.push({ label, desc: o.title !== label ? o.title : "", check: o.selected, // (a host's address: only when not its name)
        ...(sel.id === "host-select" ? { ico: o.value ? SERVER_SVG : LAPTOP_SVG } : {}), // the computer: a laptop or a server
        run: () => { sel.value = o.value; sel.dispatchEvent(new Event("change")); $("prompt").focus(); } });
    }
    const r = pick.getBoundingClientRect();
    showMenu({ clientX: r.left - 10, clientY: r.bottom + 6 }, items);
    $("menu").dataset.for = sel.id;
  });
}

// The agents the new session can start as (claude --agent), for the folder chosen: the account's, the
// project's and enabled plugins'. The choice shows only when there are any; it keeps the agent chosen if
// the new folder has it too.
const agentCache = new Map();
let agentReq = 0;
async function loadAgents() {
  // A new bot's folder is made when it starts: its agents are yours and your plugins'.
  const host = newHost, folder = homeKind === "bot" ? (host ? "~" : panel.home) + "/.cache/shelf/bots" : newFolder;
  const key = `${host}|${folder}`, req = ++agentReq;
  const sel = $("agent-select"), keep = sel.value;
  let list = agentCache.get(key);
  if (!list) {
    list = folder ? await window.api.agentsList(host, folder) : [];
    agentCache.set(key, list);
    setTimeout(() => agentCache.delete(key), 60000); // agents added later show up
  }
  if (req !== agentReq) return; // the folder changed meanwhile
  sel.replaceChildren(el("option", null, "default agent"));
  sel.firstChild.value = "";
  const where = (a) => (a.src === "project" ? "This project" : a.src === "user" ? "Yours" : a.src);
  for (const a of list) {
    const short = a.name.split(":").pop(); // a plugin's agent: its own name (the plugin is its group in the menu)
    const o = el("option", null, `${short} agent`);
    o.value = a.name; o.title = a.desc || ""; o.dataset.group = where(a); o.dataset.label = short;
    sel.append(o);
  }
  sel.value = list.some((a) => a.name === keep) ? keep : "";
  $("agent-pick").classList.toggle("hidden", !list.length);
  $("agent-select").onchange();
}
// "keep running" on the new-session page: as you last left it for that host (or this Mac), in this workspace.
function keepKey(h) { return `keepNew:${panel.id}:${h || ""}`; }
function keepWanted(h) { try { return localStorage.getItem(keepKey(h)) === "1"; } catch { return false; } }
function keepShow(on) { $("keep-check").checked = on; $("keep-mark").textContent = on ? "[x]" : "[ ]"; }
$("keep-check").onchange = () => {
  keepShow($("keep-check").checked);
  try { localStorage.setItem(keepKey(newHost), $("keep-check").checked ? "1" : "0"); } catch {}
};

// The prompt grows with its text, like a terminal line that wraps.
// Its scroll bar only once it is at its tallest (40% of the window): at a scale such as a laptop's, its one line of
// text can be a fraction of a pixel taller than the box, and a bar showed the whole height of it.
const fitPrompt = () => {
  const p = $("prompt");
  p.style.height = "auto";
  p.style.height = p.scrollHeight + "px";
  p.style.overflowY = p.scrollHeight > p.clientHeight + 2 ? "auto" : "hidden";
};
$("prompt").addEventListener("input", fitPrompt);
$("prompt").addEventListener("input", () => $("prompt-msg").classList.add("hidden")); // a taken bot name (see newBot)

// Keys on the new-session page (shown in each word's tooltip): each opens that word's menu. ⌘F (the folder) comes
// through the Edit menu's Find.
const HOME_KEYS = { KeyP: "mode-select", KeyL: "model-select", KeyE: "effort-select", KeyU: "agent-select", KeyO: "host-select" };
document.addEventListener("keydown", (e) => {
  if ($("home").classList.contains("hidden") || homeKind === "chat" || !e.metaKey || e.shiftKey || e.altKey || e.ctrlKey) return;
  if (e.code === "KeyJ") {
    e.preventDefault();
    if (!$("keep-label").classList.contains("hidden")) { $("keep-check").checked = !$("keep-check").checked; $("keep-check").dispatchEvent(new Event("change")); }
    return;
  }
  const sel = HOME_KEYS[e.code] && $(HOME_KEYS[e.code]);
  if (!sel) return;
  e.preventDefault();
  if (sel.id === "agent-select" && $("agent-pick").classList.contains("hidden")) return;
  sel.closest(".pick").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
});

$("host-select").onchange = (e) => {
  const h = e.target.value;
  // Default to the newest session's folder on that machine.
  setFolder(startFolder(h) || (h ? null : newFolder), h);
};

// A folder typed for a host, with "~" changed to the host's home folder (a quoted "~" is not expanded).
const expandRemote = (host, p) => {
  const home = remote.get(host)?.home;
  return home && /^~(\/|$)/.test(p) ? home + p.slice(1) : p;
};

// Remote folders: type the path; suggestions come from that host's known session folders.
function askRemoteFolder() {
  const btn = $("folder-btn");
  const open = document.querySelector(".folder-input");
  if (open) return open.focus(); // (⌘F again)
  const input = el("input", "folder-input");
  input.setAttribute("list", "remote-folders");
  input.placeholder = `Folder on ${hostLabel(newHost)}`;
  input.value = newFolder || "";
  const dl = $("remote-folders");
  dl.replaceChildren(...[...new Set(allSessions().filter((x) => x.host === newHost).map((x) => x.cwd))]
    .map((c) => { const o = el("option"); o.value = c; return o; }));
  // The button stays in the page, hidden (setFolder and ⌘F use it meanwhile).
  btn.classList.add("hidden");
  btn.after(input);
  input.focus();
  let ended = false;
  const end = (apply) => {
    if (ended) return; // (removing the input fires blur)
    ended = true;
    const v = input.value.trim();
    input.remove();
    btn.classList.remove("hidden");
    if (apply && v) setFolder(expandRemote(newHost, v).replace(/(.)\/+$/, "$1"));
  };
  input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); end(true); } if (e.key === "Escape") end(false); };
  input.onblur = () => end(true);
}
// A new session needs a folder, and for a host, a connection: while the host does not answer, the prompt is off
// and the screen says why (the text typed so far stays).
const hostDown = () => !!(newHost && remote.get(newHost)?.error);
const updateSend = () => {
  const down = hostDown();
  $("send-btn").disabled = !newFolder || down;
  $("prompt").disabled = down;
  $("host-down").classList.toggle("hidden", !down);
  $("host-down").textContent = down ? `Not connected to ${hostLabel(newHost)}: ${remote.get(newHost).error}` : "";
};

// The split that the new-session screen took off the screen. Leaving that screen without starting a
// session brings it back; side ("right" or "down", from ⌘-click or ⌥⌘-click) puts the new session in it.
let homeSplit = null;
function restoreHomeSplit() {
  const h = homeSplit;
  homeSplit = null;
  if (!h || !leaves(h.layout).every((k) => terms.has(k) && findSession(k))) return null;
  setLayout(h.layout);
  lastSplitKey = split.join(","); // the same sessions: keep the sizes
  const ls = leaves(h.layout);
  activeId = ls.includes(h.focus) ? h.focus : ls[0]; // (its focus can have left it: gone to another window, say)
  h.focus = activeId;
  return h;
}
// The new-session page makes a session, or (kind "chat") a chat.
function goNew(side = false) {
  if (viewMode !== "code") goHome(null, null, false, viewKind());
  else goHome(null, null, side);
}
function setHomeKind(kind) {
  const was = homeKind;
  homeKind = kind;
  $("home").classList.toggle("chat", kind === "chat");
  $("home").classList.toggle("bot", kind === "bot");
  renderHeader();
  $("home-kind").textContent = `new ${kind}`;
  $("prompt-msg").classList.add("hidden");
  $("prompt").placeholder = kind === "chat" ? "ask anything…" : kind === "bot" ? "name your bot… (Shift+Enter: its job)" : "describe a task…";
  if (was !== kind && (was === "bot" || kind === "bot")) loadAgents(); // a bot's agents are not a project's
}
// The new-session page's backdrop: a patch of dots for each session, live for the ones open in Shelf. Drawn about 12 times a second, only while the page shows and the window is in front; still with
// reduced motion. Its greys are the theme's (Settings colors), and it stays clear of the text.
// The same art behind the Cockpit's cards, for the sessions of every connection (the new-session page: of the one shown).
// A session's patch is in the same place on both (they share where each one is).
function makeDots(o) { // { page, canvas: element ids; avoid(): the box of what is on the page; sessions(): the patches }
  const hash = (x, y) => { let h = (x * 374761393 + y * 668265263) ^ 0x5bd1e995; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };
  const smooth = (t) => t * t * (3 - 2 * t);
  const noise = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y), xf = smooth(x - xi), yf = smooth(y - yi);
    const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
    return a + (b - a) * xf + (c - a) * yf + (a - b - c + d) * xf * yf;
  };
  const fbm = (x, y) => 0.6 * noise(x, y) + 0.3 * noise(x * 2.1, y * 2.1) + 0.1 * noise(x * 4.3, y * 4.3);
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let last = 0, running = false, homeLive = true, lastT = 0;
  // Where each patch is now. A busy one heads for a random spot in its part of the page (o.top) at a random speed,
  // sometimes pausing, then picks another; when it is no longer busy it stays where it is. (Starts at its own spot.)
  // Kept as shares of the page's width and height, so a resize or a zoom (⌘+, ⌘−) scales them rather than piling
  // them up at the edges.
  const pos = o.pos || new Map(); // session id -> { fx, fy, tfx, tfy (where it heads, or null), v (px a second), wait }
  function draw(t) {
    const dt = Math.min(0.2, Math.max(0, t - lastT)); lastT = t;
    const canvas = $(o.canvas), home = $(o.page);
    const r = home.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
    if (!r.width || !r.height) return;
    if (canvas.width !== Math.round(r.width * dpr) || canvas.height !== Math.round(r.height * dpr)) {
      canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr);
    }
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, r.width, r.height);
    const rgb = getComputedStyle(document.documentElement).getPropertyValue("--logo-1").trim() || "#a8a8ae";
    g.fillStyle = rgb;
    // Clear of the text: dots fade out around the page's text block.
    const tb = o.avoid();
    const cx = tb.left - r.left + tb.width / 2, cy = tb.top - r.top + tb.height / 2, rx = tb.width / 2 + 60, ry = tb.height / 2 + 50;
    // Dots fade out by distance from the text block itself (its rectangle, with a margin), so none sit on the text.
    const tl = tb.left - r.left - 24, tt = tb.top - r.top - 24, tr = tb.right - r.left + 24, tbm = tb.bottom - r.top + 24;
    const clear = (x, y) => Math.min(1, Math.hypot(Math.max(tl - x, 0, x - tr), Math.max(tt - y, 0, y - tbm)) / 70);
    // One haze patch per session of the connection shown (not archived), all of them, sized to fit the page together:
    // bigger for a longer conversation (its transcript's size). Each has a spot of its own (from its ID, off the text).
    // Sessions whose Claude runs (here, or kept running) are live: their shape keeps changing and they
    // sparkle; busy ones (working, background work) also roam (see pos). The others stay still. All in the page's
    // bottom half on the new-session page (all over it felt restless); all over the Cockpit (top: 0).
    const step = 6, W = r.width, H = r.height;
    const strHash = (str, k) => { let h = 2166136261 ^ k; for (let c = 0; c < str.length; c++) h = Math.imul(h ^ str.charCodeAt(c), 16777619); return ((h >>> 0) % 100000) / 100000; };
    const all = o.sessions();
    const logs = all.map((x) => Math.log10(Math.max(1000, x.size || 0)));
    const lo = Math.min(...logs, 3), hi = Math.max(...logs, lo + 0.01);
    const top = o.top ?? 0.5, T = H * top; // the part of the page they go in: from top (a share of its height) down
    const base = Math.sqrt((W * (H - T) * 0.3) / (Math.max(1, all.length) * Math.PI)); // together about 30% of it
    all.forEach((sess, idx) => {
      const id = sess.id, ph = strHash(id, 7) * 6.28, alive = !!terms.get(id)?.alive || !!live[id]; // its Claude runs: here, or elsewhere (kept ones too)
      const rad = Math.max(10, Math.min(110, base * (0.55 + 0.9 * (logs[idx] - lo) / (hi - lo))));
      // Its spot: the first of a few picks (all from its ID) that is clear of the text.
      let ax = 0, ay = 0;
      for (let k = 0; k < 8; k++) {
        ax = rad + strHash(id, 1 + 10 * k) * Math.max(1, W - 2 * rad);
        ay = T + rad + strHash(id, 2 + 10 * k) * Math.max(1, H - T - 2 * rad);
        if (clear(ax, ay) >= 1) break;
      }
      // Moves only while busy (working, or background work); an idle one is alive in place.
      const st = statusOf(id), moving = !reduce && alive && (st === "working" || st === "background");
      let p = pos.get(id);
      if (!p) pos.set(id, (p = { fx: ax / W, fy: ay / H, tfx: null, tfy: null, v: 0, wait: 0 }));
      // In this page's pixels, for this frame.
      p.x = p.fx * W; p.y = p.fy * H; p.tx = p.tfx === null ? null : p.tfx * W; p.ty = p.tfy === null ? null : p.tfy * H;
      if (moving) {
        if (p.tx === null || Math.hypot(p.tx - p.x, p.ty - p.y) < 2) {
          // Arrived (or just started): sometimes rest a moment, then a new random spot clear of the text, and a speed.
          if (p.tx !== null && p.wait <= 0 && Math.random() < 0.3) p.wait = 0.5 + 2.5 * Math.random();
          for (let k = 0; k < 12; k++) {
            p.tx = rad + Math.random() * Math.max(1, W - 2 * rad); p.ty = T + rad + Math.random() * Math.max(1, H - T - 2 * rad);
            if (clear(p.tx, p.ty) >= 1) break;
          }
          p.v = 0.5 + 1.5 * Math.random() ** 2; // px a second: slow, some slower than others
        }
        if (p.wait > 0) p.wait -= dt;
        else { const d = Math.hypot(p.tx - p.x, p.ty - p.y), s = Math.min(1, (p.v * dt) / d); p.x += (p.tx - p.x) * s; p.y += (p.ty - p.y) * s; }
      } // else it stays where it is, and later goes on to where it was heading
      p.fx = Math.min(Math.max(p.x / W, 0), 1); p.fy = Math.min(Math.max(p.y / H, top), 1);
      p.tfx = p.tx === null ? null : p.tx / W; p.tfy = p.ty === null ? null : p.ty / H;
      const px = p.fx * W, py = p.fy * H;
      const tt2 = alive ? t * Math.min(1, 30 / Math.max(18, rad * 0.55)) : 0; // still ones keep their shape; a big one changes no faster (in px) than a mid-size one
      const x0 = Math.floor((px - rad) / step) * step, y0 = Math.floor((py - rad) / step) * step;
      for (let y = y0; y <= py + rad; y += step) for (let x = x0; x <= px + rad; x += step) {
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const d = Math.hypot(x - px, y - py) / rad;
        if (d >= 1) continue;
        const n = fbm((x - px) / Math.max(18, rad * 0.55) + ph * 3 + tt2 * 0.15, (y - py) / Math.max(18, rad * 0.55) + ph * 2 - tt2 * 0.12) - 0.45 * d * d;
        if (n < 0.3 || hash(x, y) > (n - 0.3) * 3.2) continue;
        let a = (alive ? 0.14 : 0.09) + 0.12 * Math.min(1, (n - 0.3) * 6);
        if (alive) a += 0.3 * Math.pow(Math.max(0, Math.sin(t * (0.75 + hash(y, x)) + hash(x, y) * 40)), 8);
        a *= clear(x, y);
        if (a < 0.02) continue;
        g.globalAlpha = a;
        g.fillRect(x, y, 2, 2);
      }
    });
    homeLive = all.some((x) => !!terms.get(x.id)?.alive || !!live[x.id]); // nothing live: no need to draw again until something changes
    g.fillStyle = rgb;
    for (let i = 0; i < 10; i++) { // a few faint points, still
      const x = Math.round(hash(i, 7) * W), y = Math.round(hash(i, 11) * H);
      const a = 0.12 * clear(x, y);
      if (a < 0.02) continue;
      g.globalAlpha = a;
      g.fillRect(x, y, 2, 2);
    }
    g.globalAlpha = 1;
  }
  const visible = () => !$(o.page).classList.contains("hidden") && document.visibilityState === "visible";
  function tick(now) {
    if (!visible() || !document.hasFocus()) { running = false; return; }
    if (now - last > 80) { draw(now / 1000); last = now; }
    if (!homeLive) { running = false; return; }
    requestAnimationFrame(tick);
  }
  function start() {
    if (!visible()) return;
    draw(performance.now() / 1000);
    if (reduce || running) return;
    running = true;
    requestAnimationFrame(tick);
  }
  addEventListener("focus", start);
  addEventListener("resize", () => { if (visible()) draw(performance.now() / 1000); });
  document.addEventListener("visibilitychange", start);
  window.api.onColors(() => { if (visible()) draw(performance.now() / 1000); });
  return { start };
}
const dotSpots = new Map(), dotSessions = () => allSessions().filter((x) => inConn(x) && !x.archived);
const homeDots = makeDots({ page: "home", canvas: "home-dots", pos: dotSpots, sessions: dotSessions,
  avoid: () => $("home").querySelector(".tty").getBoundingClientRect() });
window.__homeDots = homeDots;
// The Cockpit's on the whole page (the new-session page's in its bottom half), so with spots of its own.
window.__ckDots = makeDots({ page: "cockpit", canvas: "ck-dots", pos: new Map(), top: 0, sessions: () => allSessions().filter((x) => !x.archived), // every host's
  avoid: () => { // the bar (the art goes on behind the graph)
    const rs = [...$("cockpit").children].filter((k) => k.id !== "ck-dots" && !k.classList.contains("ck-graph")).map((k) => k.getBoundingClientRect());
    if (!rs.length) return $("cockpit").getBoundingClientRect();
    const left = Math.min(...rs.map((r) => r.left)), top = Math.min(...rs.map((r) => r.top));
    const right = Math.max(...rs.map((r) => r.right)), bottom = Math.max(...rs.map((r) => r.bottom));
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  } });
// The sidebar's scroll bar: shown while it scrolls, gone a moment after (see #list.scrolling in style.css).
{ let hide = 0; $("list").addEventListener("scroll", () => { $("list").classList.add("scrolling"); clearTimeout(hide); hide = setTimeout(() => $("list").classList.remove("scrolling"), 900); }, { passive: true }); } // for renderList, which can run before this point while the page loads

function goHome(folder, host, side = false, kind = null) {
  setHomeKind(kind || viewKind()); // the page follows the sidebar's view
  if (layout) homeSplit = { layout: structuredClone(layout), focus: activeId, side };
  else if (homeSplit) homeSplit.side = side;
  else if (side && activeId) homeSplit = { layout: { id: activeId }, focus: activeId, side };
  activeId = null;
  setLayout(null);
  if (folder) setFolder(folder, host);
  else setFolder(startFolder(conn), conn); // the start folder of this connection (see Settings)
  $("session").classList.add("hidden");
  hideCockpit();
  $("home").classList.remove("hidden");
  $("changes").classList.add("hidden");
  $("changes-btn").classList.remove("on");
  $("filepane").classList.add("hidden");
  renderShells(); // the new-session screen shows the terminals of its host
  renderList();
  renderHeader();
  $("prompt").focus();
  requestAnimationFrame(homeDots.start); // once the page has its size
}

$("folder-btn").onclick = async () => {
  if (newHost) return askRemoteFolder();
  const f = await window.api.pickFolder(newFolder);
  if (f) setFolder(f);
};

// A new bot: its name (required), then its folder with its settings (agent, model, mode), then Claude in it.
async function newBot() {
  if (hostDown()) return;
  // The first line is its name; the lines after it (Shift+Enter), its job.
  const [first, ...rest] = $("prompt").value.split("\n");
  const name = first.trim().split(/\s+/).join(" "), job = rest.join("\n").trim();
  const need = (msg) => {
    $("prompt").focus(); $("prompt").classList.remove("need"); void $("prompt").offsetWidth; $("prompt").classList.add("need");
    $("prompt-msg").textContent = msg || ""; $("prompt-msg").classList.toggle("hidden", !msg);
  };
  if (!name) return need();
  if (botNameTaken(name)) return need(`A bot named ${name} already exists.`);
  const host = newHost, sid = await window.api.newId();
  const agent = $("agent-pick").classList.contains("hidden") ? "" : $("agent-select").value;
  const model = $("model-select").value, mode = $("mode-select").value;
  const made = await window.api.botCreate(host, sid, { agent, model, mode, name, job, sections: BOT_SECTIONS });
  if (made.taken) return need(`${made.error} Choose another name.`);
  if (made.error) { alert(`Could not make the bot's folder${host ? " on " + hostLabel(host) : ""}:\n${made.error}`); return; }
  const id = host ? `${host}::${sid}` : sid;
  await window.api.rename(id, name);
  pending.push({ id, cwd: made.dir, title: name, mtime: Date.now(), pinned: false, archived: false, bot: true,
    ...(host ? { host, sid, label: hostLabel(host) } : {}) });
  $("prompt").value = "";
  fitPrompt();
  // Made on another connection than the sidebar's: the sidebar goes to it, as for a new session (see startNew).
  if ((host || "") !== conn) {
    if (activeId) lastActive.set(conn, activeId);
    lastSplit.set(conn, layout ? JSON.parse(JSON.stringify(layout)) : homeSplit?.layout || null);
    homeSplit = null;
    setLayout(null);
    conn = host || "";
    localStorage.setItem(connKey(), conn);
  }
  if (split.length) { const f = findLeaf(activeId); if (f) { f.node.id = id; setLayout(layout); } else setLayout(null); }
  homeSplit = null; // the new-session page is left: its split does not come back later
  activeId = id;
  if ($("keep-check").checked && !$("keep-label").classList.contains("hidden")) await window.api.setKeepAlive(id, true);
  makeTerm(id, made.dir, host);
  showTerm(id);
  renderList();
  const args = ["--session-id", sid];
  if (mode) args.push("--permission-mode", mode);
  if (model) args.push("--model", model);
  if ($("effort-select").value) args.push("--effort", $("effort-select").value);
  if (agent) args.push("--agent", agent);
  await startTerm(id, args);
  renderHeader();
}

async function startNew() {
  if (hostDown()) return;
  if (!newFolder) { $("folder-btn").click(); return; }
  const prompt = $("prompt").value.trim();
  const sid = await window.api.newId();
  const id = newHost ? `${newHost}::${sid}` : sid;
  const args = ["--session-id", sid];
  if ($("mode-select").value) args.push("--permission-mode", $("mode-select").value);
  if ($("model-select").value) args.push("--model", $("model-select").value);
  if ($("effort-select").value) args.push("--effort", $("effort-select").value); // (this session only)
  if ($("agent-select").value && !$("agent-pick").classList.contains("hidden")) args.push("--agent", $("agent-select").value);
  if (prompt) args.push("--", prompt); // "--": a prompt that starts with "-" is not read as an option
  pending.push({
    id, cwd: newFolder, title: prompt ? prompt.split(/\s+/).join(" ") : "New session",
    mtime: Date.now(), pinned: false, archived: false,
    ...(newHost ? { host: newHost, sid, label: hostLabel(newHost) } : {}),
  });
  $("prompt").value = "";
  fitPrompt();
  // Started on another connection than the sidebar's (the sidebar on This Mac, the session on macmini): the sidebar goes
  // to that connection, as selectConn does. The split on screen belongs to the connection left, so this one opens alone.
  const away = (newHost || "") !== conn;
  if (away) {
    if (activeId) lastActive.set(conn, activeId);
    lastSplit.set(conn, layout ? JSON.parse(JSON.stringify(layout)) : homeSplit?.layout || null);
    homeSplit = null;
    setLayout(null);
    conn = newHost || "";
    localStorage.setItem(connKey(), conn);
  }
  // ⌘-click or ⌥⌘-click on New session: the new session opens in the split, beside the session that was focused.
  const h = homeSplit?.side ? restoreHomeSplit() : (homeSplit = null);
  if (h && Math.max(split.length, 1) < MAX_SPLIT) insertPane(h.focus, id, h.side === "down" ? "col" : "row");
  else if (h) setLayout(null);
  activeId = id;
  if ($("keep-check").checked && !$("keep-label").classList.contains("hidden")) await window.api.setKeepAlive(id, true);
  makeTerm(id, newFolder, newHost);
  if (prompt) terms.get(id).firstPrompt = prompt; // (shown in its chat view at once: see cvMake)
  showTerm(id);
  if (away) renderList();
  await startTerm(id, args);
  renderHeader();
}

// Files dropped on the home screen: add their paths to the prompt (Claude reads images from a path).
// For a host, copy them there first, as in a terminal.
const quotePath = (p) => p.replace(/([^\w@%+=:,./-])/g, "\\$1");
$("home").addEventListener("dragover", (e) => { e.preventDefault(); if (!e.dataTransfer.types.includes("shelf/pane")) $("home").classList.add("drop"); });
$("home").addEventListener("dragleave", (e) => { if (!$("home").contains(e.relatedTarget)) $("home").classList.remove("drop"); });
$("home").addEventListener("drop", async (e) => {
  e.preventDefault();
  $("home").classList.remove("drop");
  addToPrompt([...e.dataTransfer.files].map((f) => window.api.pathForFile(f)).filter(Boolean));
});
async function addToPrompt(paths) {
  if (!paths.length) return;
  if (newHost) {
    const done = await Promise.all(paths.map((p) => window.api.remoteUpload(newHost, p)));
    const failed = done.find((x) => x.error);
    if (failed) { alert(`Could not copy the file to ${newHost}:\n${failed.error}`); return; }
    paths = done.map((x) => x.path);
  }
  const box = $("prompt");
  const text = paths.map(quotePath).join(" ");
  box.value = box.value && !/\s$/.test(box.value) ? `${box.value} ${text} ` : `${box.value}${text} `;
  fitPrompt();
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}
// A pasted image (a screenshot copied to the clipboard): the box holds only text, so save the image to a file and
// add its path, as for a dropped file (Claude reads images from a path).
$("prompt").addEventListener("paste", async (e) => {
  const images = [...e.clipboardData.items].filter((i) => i.kind === "file" && i.type.startsWith("image/"));
  if (!images.length) return; // text: the box pastes it as usual
  e.preventDefault();
  const paths = [];
  // The files are taken now: after the first await the clipboard data is no longer readable.
  const files = images.map((i) => i.getAsFile()).filter(Boolean);
  for (const f of files) {
    const r = await window.api.savePastedImage(new Uint8Array(await f.arrayBuffer()), f.type);
    if (r.error) { alert(`Could not save the pasted image:\n${r.error}`); return; }
    paths.push(r.path);
  }
  addToPrompt(paths);
});
// Anywhere else, a dropped file must not replace the page.
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => e.preventDefault());

let homeStarting = false; // (sent twice while the first one starts, a host's answer say: started once)
const startHome = () => {
  if (homeStarting) return;
  homeStarting = true;
  Promise.resolve().then(() => (homeKind === "chat" ? openChat($("prompt").value.trim()) : homeKind === "bot" ? newBot() : startNew()))
    .catch((e) => console.error(e)).finally(() => { homeStarting = false; });
};
$("send-btn").onclick = startHome;
$("prompt").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); startHome(); }
  // Ctrl+C clears what is typed, as at a shell prompt.
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === "KeyC") { e.preventDefault(); $("prompt").value = ""; fitPrompt(); }
});

// ---------- changes panel ----------

// Changes panel: one section per git repository, folded open when it has changes.
async function loadDiff() {
  const s = findSession(activeId);
  const pre = $("diff");
  pre.replaceChildren(el("div", "note", "Looking for changes…"));
  changesNav.show(false);
  if (!s) return;
  const r = await window.api.gitDiff(s.cwd, s.host);
  if (activeId !== s.id) return; // another session was opened meanwhile
  pre.replaceChildren();
  if (r.error) { pre.append(el("div", "note", `No changes to show. ${r.error}`)); return; }
  if (!r.repos.length) { pre.append(el("div", "note", "No git repository in this folder.")); return; }
  const changed = r.repos.filter((x) => x.status || x.diff.trim());
  pre.append(el("div", "note", `${changed.length} of ${r.repos.length} ${r.repos.length === 1 ? "repository has" : "repositories have"} changes.`));
  const root = r.root || s.cwd;
  const rel = (p) => (p === root ? baseName(s.cwd) : p.startsWith(root + "/") ? p.slice(root.length + 1) : p);
  for (const repo of changed) {
    const files = repo.status.split("\n").filter(Boolean);
    const sec = el("div", "repo open");
    const head = el("div", "repo-head");
    head.append(el("span", "chev", "›"), el("span", "repo-name", rel(repo.path)), el("span", "repo-count", `${files.length} ${files.length === 1 ? "file" : "files"}`));
    head.title = repo.path;
    head.onclick = () => sec.classList.toggle("open");
    const body = el("div", "repo-body");
    const untracked = files.filter((f) => f.startsWith("??"));
    if (untracked.length) {
      body.append(el("div", "file", "New files (not in git yet)"));
      for (const f of untracked) body.append(el("div", "add", "+ " + f.slice(3)));
      body.append(el("div", null, " "));
    }
    for (const f of parseDiff(repo.diff)) body.append(sideBySide(f, false)); // folded: open the ones you want

    sec.append(head, body);
    pre.append(sec);
  }
  changesNav.show(true);
}
const changesNav = diffNav("changes", $("diff"));

// git diff output, by file: its name and its hunks, each a list of rows with the old line on the left and
// the new one on the right. Removed lines sit beside the added lines that follow them; a side without a
// line is empty.
function parseDiff(text) {
  const files = [];
  let f = null, hunk = null, dels = [], adds = [], o = 0, n = 0;
  // A run of changed lines is one difference, as IntelliJ shows it: "mod" when lines were removed and added,
  // else "add" or "del". Its first row starts it (for ↑ ↓); in a "mod" one, the words that differ are marked.
  const flush = () => {
    if (!dels.length && !adds.length) return;
    const block = dels.length && adds.length ? "mod" : adds.length ? "add" : "del";
    if (block !== "mod") {
      for (let i = 0; i < Math.max(dels.length, adds.length); i++) hunk.push({ l: dels[i], r: adds[i], kind: "change", block, first: i === 0 });
    } else {
      // A line with nothing in common with the other side is an added or removed line of its own (green or
      // grey, the other side empty); the rest pair up in order, as changed lines with their words marked.
      markWords(dels, adds);
      const rows = [];
      let i = 0, j = 0;
      while (i < dels.length || j < adds.length) {
        if (j < adds.length && (adds[j].pure || i >= dels.length)) rows.push({ r: adds[j++], block: adds[j - 1].pure ? "add" : "mod" });
        else if (dels[i].pure || j >= adds.length) rows.push({ l: dels[i++], block: dels[i - 1].pure ? "del" : "mod" });
        else rows.push({ l: dels[i++], r: adds[j++], block: "mod" });
      }
      rows.forEach((x, k) => hunk.push({ ...x, kind: "change", first: k === 0 }));
    }
    dels = []; adds = [];
  };
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git")) {
      if (hunk) flush();
      const m = line.match(/^diff --git a\/(.*) b\/(.*)$/);
      f = { name: m ? m[2] : line.slice(11), from: m ? m[1] : null, hunks: [], notes: [] };
      files.push(f); hunk = null;
    } else if (!f) continue;
    else if (line.startsWith("@@")) {
      if (hunk) flush();
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
      o = m ? +m[1] : 0; n = m ? +m[2] : 0;
      hunk = []; f.hunks.push({ head: line.replace(/^@@[^@]*@@ ?/, ""), rows: hunk });
    } else if (!hunk) {
      if (line.startsWith("new file")) f.notes.push("new file");
      else if (line.startsWith("deleted file")) f.notes.push("deleted");
      else if (line.startsWith("rename from")) f.notes.push(`renamed from ${f.from}`);
      else if (line.startsWith("Binary files")) f.notes.push("binary file");
    } else if (line.startsWith("-")) dels.push({ no: o++, text: line.slice(1) });
    else if (line.startsWith("+")) adds.push({ no: n++, text: line.slice(1) });
    else if (line.startsWith(" ")) { // ("\ No newline at end of file" and git's last, empty line: neither)
      flush();
      hunk.push({ l: { no: o++, text: line.slice(1) }, r: { no: n++, text: line.slice(1) }, kind: "same" });
    }
  }
  if (hunk) flush();
  return files;
}
// The words that differ between the removed and the added lines of one difference: a longest common
// subsequence of their words, over the whole run (a rewrapped paragraph still matches word for word). Each
// line gets parts [{ text, hit }]. Skipped when the run is too big to compare quickly.
function markWords(dels, adds) {
  const split = (lines) => lines.flatMap((x, li) => (x.text.match(/\w+|\s+|[^\w\s]/g) || []).map((t) => ({ t, li })));
  const a = split(dels), b = split(adds);
  if (!a.length || !b.length || a.length * b.length > 4e6) return;
  const m = b.length + 1, dp = new Uint32Array((a.length + 1) * m);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      dp[i * m + j] = a[i].t === b[j].t ? dp[(i + 1) * m + j + 1] + 1 : Math.max(dp[(i + 1) * m + j], dp[i * m + j + 1]);
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i].t === b[j].t) { i++; j++; }
    else if (dp[(i + 1) * m + j] >= dp[i * m + j + 1]) a[i++].hit = true;
    else b[j++].hit = true;
  }
  while (i < a.length) a[i++].hit = true;
  while (j < b.length) b[j++].hit = true;
  // Whitespace between two changed words on one line is changed too, so a changed phrase is one mark; a
  // line's indent never is.
  for (const toks of [a, b]) toks.forEach((x, k) => {
    if (!/^\s+$/.test(x.t)) return;
    x.hit = toks[k - 1]?.li === x.li && toks[k + 1]?.li === x.li && toks[k - 1].hit && toks[k + 1].hit;
  });
  // A line whose words are all changed has nothing in common with the other side (see parseDiff).
  for (const [lines, toks] of [[dels, a], [adds, b]]) lines.forEach((x, li) => { x.pure = !toks.some((t) => t.li === li && !t.hit && /\S/.test(t.t)); });
  for (const [lines, toks] of [[dels, a], [adds, b]]) {
    for (const x of lines) x.parts = [];
    for (const x of toks) {
      const parts = lines[x.li].parts, last = parts[parts.length - 1];
      if (last && !!last.hit === !!x.hit) last.text += x.t; else parts.push({ text: x.t, hit: !!x.hit });
    }
    for (const x of lines) if (x.pure) delete x.parts; // all of it is new or gone: its tint says so
  }
}
// One file's changes, IntelliJ's way: old on the left, new on the right, the line numbers of both in the
// middle, and the whole file (git gives it all around the changes). Unchanged lines are plain; a difference
// is tinted by kind, with its changed words stronger.
function sideBySide(f, open = true) {
  const box = el("div", "sbs-file" + (open ? " open" : ""));
  // The file's name, what changed in it, and a click to fold it.
  const head = el("div", "file");
  const rows = f.hunks.flatMap((h) => h.rows).filter((x) => x.kind === "change");
  const added = rows.filter((x) => x.r).length, removed = rows.filter((x) => x.l).length;
  head.append(el("span", "chev", "›"), el("span", "file-name", f.name));
  if (f.notes.length) head.append(el("span", "file-note", f.notes.join(", ")));
  head.append(el("span", "file-stat add", added ? `+${added}` : ""), el("span", "file-stat del", removed ? `−${removed}` : ""));
  head.onclick = () => box.classList.toggle("open");
  box.append(head);
  // Each side colored as a whole file (its lines by number; with the full context git gives, all of it).
  const colors = (pick) => {
    const byNo = new Map();
    for (const h of f.hunks) for (const row of h.rows) if (pick(row)) byNo.set(pick(row).no, pick(row).text);
    if (!byNo.size) return () => null;
    let first = Infinity, last = -Infinity; // (not Math.min(...): a long file's lines pass the arguments limit)
    for (const k of byNo.keys()) { if (k < first) first = k; if (k > last) last = k; }
    const segs = HL.lines(Array.from({ length: last - first + 1 }, (_, i) => byNo.get(first + i) ?? "").join("\n"), f.name);
    return (no) => segs?.[no - first] || null;
  };
  const left = colors((r) => r.l), right = colors((r) => r.r);
  const code = (side, c, segsOf) => (side ? hang(fillCode(el("span", "code" + c), side.text, segsOf(side.no), side.parts), side.text) : el("span", "code" + c));
  for (const h of f.hunks) {
    const grid = el("div", "sbs");
    if (h.head) grid.append(el("div", "hunk", h.head));
    // A run of rows of one kind gets an edge above and below it ("top", "bot"), as IntelliJ outlines a difference.
    const kindOf = (row) => (row && row.kind !== "same" ? row.block : "");
    h.rows.forEach((row, i) => {
      const k = kindOf(row), c = !k ? "" : " " + k + (row.first ? " first" : "") + (kindOf(h.rows[i - 1]) !== k ? " top" : "") + (kindOf(h.rows[i + 1]) !== k ? " bot" : "");
      grid.append(code(row.l, c + (row.l ? "" : " empty"), left), el("span", "no left" + c, row.l ? String(row.l.no) : ""),
        el("span", "no right" + c, row.r ? String(row.r.no) : ""), code(row.r, c + (row.r ? "" : " empty"), right));
    });
    box.append(grid);
  }
  return box;
}

// ---------- code colors ----------

// Code colored as IntelliJ's dark theme does, by the file's extension: keywords, strings, numbers, comments,
// doc comments, function names, macros, annotations and constants. A small scanner over the whole text
// (so a comment or string over several lines is one), then split into lines: [[{ t, c }]] with c a class
// ("kw", "str", …) or "". Null for a language it does not know, or a text too big to scan quickly.
const HL = (() => {
  const w = (s) => new Set(s.split(" "));
  const cLike = { line: "//", block: true, doc: true };
  const fam = {
    rust: { ...cLike, rust: true, kw: w("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while") },
    js: { ...cLike, tmpl: true, deco: true, kw: w("as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface keyof let new null of private protected public readonly return set static super switch this throw true try type typeof undefined var void while with yield declare namespace abstract") },
    py: { line: "#", triple: true, deco: true, kw: w("False None True and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return self try while with yield") },
    go: { ...cLike, tmpl: true, kw: w("break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var") },
    c: { ...cLike, deco: true, kw: w("abstract assert auto bool boolean break byte case catch char class const continue data default defer do double else enum extends extern false final finally float for fun func goto guard if implements import init inline int interface internal is let long namespace native new nil null object open override package private protected public return sealed short signed sizeof static struct super suspend switch synchronized template this throw throws true try typedef typename union unsigned using val var virtual void volatile when where while") },
    sh: { line: "#", vars: true, kw: w("if then else elif fi for while until do done case esac in function return local export readonly declare exit break continue true false") },
    conf: { line: "#", keys: true, kw: w("true false null yes no on off") },
    json: { json: true, kw: w("true false null") },
    sql: { line: "--", block: true, ci: true, kw: w("select from where and or not insert into values update set delete create table drop alter add index on join left right inner outer group by order having limit as distinct null is in like between case when then else end primary key references default union all exists") },
    css: { block: true, kw: w("important") },
  };
  const ext = { rs: "rust", js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", tsx: "js", mts: "js", py: "py", pyi: "py", go: "go",
    java: "c", kt: "c", kts: "c", swift: "c", c: "c", h: "c", cc: "c", cpp: "c", hpp: "c", cs: "c", scala: "c", dart: "c", groovy: "c", gradle: "c",
    sh: "sh", bash: "sh", zsh: "sh", yaml: "conf", yml: "conf", toml: "conf", ini: "conf", conf: "conf", cfg: "conf", properties: "conf",
    json: "json", jsonc: "json", sql: "sql", css: "css", scss: "css", less: "css" };
  const names = { Makefile: "sh", Dockerfile: "sh", ".bashrc": "sh", ".zshrc": "sh", ".profile": "sh", BUILD: "py", WORKSPACE: "py" };
  // One regular expression per language: an alternative per kind of piece, first match wins.
  const res = new Map();
  const regex = (L) => {
    const alt = [];
    if (L.doc) alt.push(["doc", String.raw`\/\/[\/!][^\n]*|\/\*\*(?!\/)[\s\S]*?(?:\*\/|$)`]);
    if (L.line) alt.push(["com", L.line.replace(/\//g, "\\/") + String.raw`[^\n]*`]);
    if (L.block) alt.push(["com", String.raw`\/\*[\s\S]*?(?:\*\/|$)`]);
    if (L.triple) alt.push(["str", String.raw`[rbfuRBFU]{0,2}(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$))`]);
    if (L.tmpl) alt.push(["str", String.raw`\x60(?:\\[\s\S]|[^\\\x60])*\x60?`]);
    if (L.rust) alt.push(["str", String.raw`b?r#*"[\s\S]*?"#*|b?"(?:\\[\s\S]|[^"\\])*"?|b?'(?:\\.|[^'\\\n])'`], ["", String.raw`'\w+`], ["attr", String.raw`#!?\[[^\]\n]*\]`]);
    else alt.push(["str", String.raw`"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?`]);
    if (L.deco) alt.push(["attr", String.raw`@[\w.]+`]);
    if (L.vars) alt.push(["const", String.raw`\$\{[^}\n]*\}|\$\w+`]);
    alt.push(["num", String.raw`\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\w*`], ["id", String.raw`[A-Za-z_]\w*`], ["", String.raw`\s+|[\s\S]`]);
    // (The alternatives have no capturing groups of their own, so group i + 1 is alternative i.)
    return { re: new RegExp(alt.map(([, r]) => `(${r})`).join("|"), "gy"), kinds: alt.map(([k]) => k) };
  };
  const DECL = w("fn def function func");
  function lines(text, path) {
    const base = String(path || "").split("/").pop();
    const name = names[base] || ext[(base.match(/\.(\w+)$/) || [])[1]?.toLowerCase()];
    if (!name || text.length > 2e6) return null;
    const L = fam[name];
    if (!res.has(name)) res.set(name, regex(L));
    const { re, kinds } = res.get(name);
    const toks = [];
    let prev = "", m;
    re.lastIndex = 0;
    while (re.lastIndex < text.length && (m = re.exec(text))) {
      const k = m.findIndex((x, i) => i > 0 && x !== undefined) - 1;
      const t = m[0];
      let c = kinds[k] || "";
      if (c === "id") {
        const after = text.slice(re.lastIndex, re.lastIndex + 40).match(/^[ \t]*(\S)/)?.[1];
        if (L.kw.has(L.ci ? t.toLowerCase() : t)) c = "kw";
        else if (DECL.has(prev)) c = "fn";
        else if (L.rust && text[re.lastIndex] === "!") c = "macro";
        else if (L.keys && after === ":") c = "kw";
        else if (after === "(") c = "fn";
        else if (/^[A-Z][A-Z0-9_]+$/.test(t)) c = "const";
        else c = "";
        prev = t;
      } else {
        if (c === "str" && L.json && /^\s*:/.test(text.slice(re.lastIndex, re.lastIndex + 20))) c = "const"; // a key
        if (t.trim()) prev = "";
      }
      const last = toks[toks.length - 1];
      if (last && last.c === c) last.t += t; else toks.push({ t, c });
    }
    const out = [[]];
    for (const x of toks) x.t.split("\n").forEach((p, i) => { if (i) out.push([]); if (p) out[out.length - 1].push({ t: p, c: x.c }); });
    return out;
  }
  return { lines };
})();
// One line of code into a cell: its colored pieces (segs, or plain text), with the changed words of a diff
// (parts [{ text, hit }]) marked over them.
// A diff line that wraps goes on under its own text, 2 more to the right, not at the left edge: its indent (tabs
// to the next multiple of 8, as the browser shows them; at most 40) is given as a hanging indent.
function hang(cell, text) {
  let n = 0;
  for (const ch of text) { if (ch === " ") n++; else if (ch === "\t") n += 8 - (n % 8); else break; }
  n = Math.min(n, 40) + 2;
  cell.style.paddingLeft = `calc(8px + ${n}ch)`;
  cell.style.textIndent = `-${n}ch`;
  return cell;
}

// Dictation (macOS, or a phone's) into a terminal: it replaces its partial text again and again ("hey," then "hey,
// does this" …), and xterm sends each one as new text, so Claude got every version in a row. Text that comes in one
// piece (not a key) is compared with the last such piece: a longer version sends only its new part,
// a change further back deletes back to where they differ and types the rest, the same text again sends nothing. A
// piece with little in common is a new phrase, sent whole. A key, a paste or 15 s without dictation starts over.
function dictationFilter(term) {
  let prev = null, prevAt = 0, keyAt = -Infinity, imeKeys = 0;
  const ta = term.textarea;
  if (ta) {
    ta.addEventListener("keydown", (e) => { keyAt = performance.now(); if (e.keyCode !== 229) prev = null; else imeKeys++; }, true); // (229: an input method at work)
    ta.addEventListener("paste", () => { prev = null; }, true);
  }
  return (d) => {
    const now = performance.now();
    // (Not tied to the input event: a phone's dictation can come another way. Control keys, escape sequences and
    // pastes, which come in brackets, are never dictation; nor is one character just after a key, a typed one. One
    // without a key is: dictation can start with one letter, "l", then "let's".)
    // Nor is text that an input method made of keys typed (Chinese, Japanese: "nimen", then a space, gives "你们"): two
    // keys or more for it (dictation gives at most one a piece). Else "你好" then "你们" would read as a correction.
    const typed = imeKeys >= 2;
    imeKeys = 0;
    if (/[\x00-\x1f\x7f]/.test(d) || (d.length < 2 && now - keyAt < 150) || typed) { prev = null; return d; }
    const a = prev && now - prevAt < 15000 ? Array.from(prev) : null, b = Array.from(d);
    prev = d; prevAt = now;
    if (!a) return d;
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    // A new phrase: little in common. 8 characters or half of the last piece in common: a correction (when dictation
    // stops it sends its final text, which can differ well before the end).
    if (p < a.length && p < Math.min(8, Math.max(1, Math.floor(a.length / 2)))) return d;
    return "\x7f".repeat(a.length - p) + b.slice(p).join("");
  };
}

function fillCode(cell, text, segs, parts) {
  if (!text) { cell.textContent = " "; return cell; }
  if (!segs && !parts) { cell.textContent = text; return cell; }
  segs ||= [{ t: text, c: "" }];
  const hits = [];
  let off = 0;
  for (const p of parts || []) { if (p.hit) hits.push([off, off + p.text.length]); off += p.text.length; }
  const cuts = hits.flat();
  let pos = 0;
  for (const s of segs) {
    const end = pos + s.t.length;
    const at = [pos, ...cuts.filter((x) => x > pos && x < end), end];
    for (let i = 0; i < at.length - 1; i++) {
      const piece = text.slice(at[i], at[i + 1]), hit = hits.some(([a, b]) => at[i] >= a && at[i] < b);
      const cls = [s.c && "hl-" + s.c, hit && "word"].filter(Boolean).join(" ");
      cell.append(cls ? el("span", cls, piece) : document.createTextNode(piece));
    }
    pos = end;
  }
  return cell;
}

// ↑ ↓ in a diff's top bar: the previous or next difference, placed a third of the way down. A difference in a
// folded file opens it. The count is all of them.
function diffNav(prefix, scroller) {
  const marks = () => [...scroller.querySelectorAll(".sbs .no.left.first")];
  const third = () => scroller.clientHeight / 3;
  const y = (m) => {
    const a = m.offsetParent ? m : [m.closest(".sbs-file")?.querySelector(".file"), m.closest(".repo")?.querySelector(".repo-head")].find((x) => x?.offsetParent);
    return a ? a.getBoundingClientRect().top - scroller.getBoundingClientRect().top : 0;
  };
  const go = (m) => {
    if (!m) return;
    m.closest(".sbs-file")?.classList.add("open");
    m.closest(".repo")?.classList.add("open");
    scroller.scrollTop += y(m) - third();
  };
  $(prefix + "-next").onclick = () => go(marks().find((m) => y(m) > third() + 2));
  $(prefix + "-prev").onclick = () => go(marks().reverse().find((m) => y(m) < third() - 2));
  return {
    show(on) {
      const n = on ? marks().length : 0;
      for (const id of ["-count", "-prev", "-next"]) $(prefix + id).classList.toggle("hidden", !n);
      $(prefix + "-count").textContent = `${n} ${n === 1 ? "difference" : "differences"}`;
    },
    first: () => go(marks()[0]),
  };
}

// ---------- file panel ----------

// The path under the mouse in a terminal: the word there (a wrapped line counts as one), with a ":line" or
// ":line:col" after it. A word counts as a path when it has a "/" or looks like name.ext.
const PATH_CHAR = /[^\s'"`()<>\[\]{}|,;]/;
// Paths at the click that may have spaces or be wrapped by Claude before the right edge: from a "/", "~/"
// or "./" before the click to each word end after it, with each line break joined with and without a space.
// Longest first; the caller keeps the first that exists.
function pathCandidates(term, e) {
  const screen = term.element?.querySelector(".xterm-screen");
  if (!screen) return [];
  const r = screen.getBoundingClientRect();
  const col = Math.floor((e.clientX - r.left) / (r.width / term.cols));
  const row = Math.floor((e.clientY - r.top) / (r.height / term.rows));
  if (col < 0 || row < 0 || col >= term.cols || row >= term.rows) return [];
  const buf = term.buffer.active;
  const text = (i) => buf.getLine(i)?.translateToString(true) ?? "";
  const indent = (t) => t.length - t.trimStart().length;
  // A row goes on in the next one: wrapped by the terminal, or the next row is indented text of the same item.
  const goesOn = (i) => {
    const next = buf.getLine(i + 1);
    if (!next) return false;
    if (next.isWrapped) return true;
    const a = text(i), b = text(i + 1);
    if (/^([-*•⎿⏺]|\d+\.)\s/.test(b.trimStart())) return false; // the next item of a list
    return a.trim() && b.trim() && indent(b) > 0 && indent(b) >= indent(a) - 2 && a.trimEnd().length >= term.cols * 0.5;
  };
  const y = buf.viewportY + row;
  if (!(text(y)[col] || "").trim()) return [];
  let top = y, bottom = y;
  while (top > 0 && y - top < 4 && goesOn(top - 1)) top--;
  while (bottom - y < 4 && goesOn(bottom)) bottom++;
  // Each row's text, without its indent (a terminal-wrapped row keeps all of it).
  const parts = [];
  for (let i = top; i <= bottom; i++) {
    const t = text(i).trimEnd(), cut = i > top && buf.getLine(i).isWrapped ? 0 : indent(t);
    parts.push({ s: t.slice(cut), at: i === y ? col - cut : -1, wrapped: i > top && buf.getLine(i).isWrapped });
  }
  const out = new Map();
  const breaks = parts.length - 1;
  for (let mask = 0; mask < 1 << Math.min(breaks, 8); mask++) {
    let s = "", click = -1;
    parts.forEach((p, k) => {
      if (k > 0 && !p.wrapped && mask & (1 << (k - 1))) s += " ";
      if (p.at >= 0) click = s.length + p.at;
      s += p.s;
    });
    if (click < 0) continue;
    // The path's start: the last "/", "~/" or "./" that starts a word, at or before the click.
    let start = -1;
    for (const m of s.matchAll(/(^|[\s'"`(<\[])(~\/|\.{1,2}\/|\/)/g)) {
      const at = m.index + m[1].length;
      if (at <= click) start = at;
    }
    if (start < 0) continue;
    for (let end = click + 1; end <= Math.min(s.length, start + 400); end++) {
      if (end < s.length && !/[\s,;)'"`>\]]/.test(s[end])) continue;
      const word = s.slice(start, end).replace(/[.:]+$/, "");
      const m = word.match(/^(.*?)(?::(\d+))?(?::\d+)?$/);
      if (m[1].length > 1 && !out.has(m[1])) out.set(m[1], { path: m[1], line: m[2] ? +m[2] : 0 });
    }
  }
  return [...out.values()].sort((a, b) => b.path.length - a.path.length).slice(0, 300);
}

// The web address at a click: the whole line it is in (rows the terminal wrapped, or Claude broke at the right edge
// and went on after an indent), so a long address on two rows is found whole.
// With https://, or a bare domain with a usual ending (github.com/awslabs), which gets https:// added; not part of a
// path or a longer name (src/app.dev.md, settings.conf).
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+|(?<![\w./~-])(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|co|edu|gov|aws|cloud|me|us|uk|de)(?![\w-])(?:\/[^\s<>"'`)\]]*)?/gi;
function urlAt(term, e) {
  const screen = term.element?.querySelector(".xterm-screen");
  if (!screen) return null;
  const r = screen.getBoundingClientRect();
  const col = Math.floor((e.clientX - r.left) / (r.width / term.cols));
  const row = Math.floor((e.clientY - r.top) / (r.height / term.rows));
  if (col < 0 || row < 0 || col >= term.cols || row >= term.rows) return null;
  const buf = term.buffer.active, y = buf.viewportY + row;
  const text = (i) => buf.getLine(i)?.translateToString(true) ?? "";
  const full = (i) => text(i).length >= term.cols - 4 && /\S$/.test(text(i));
  const next = (i) => buf.getLine(i + 1) && (buf.getLine(i + 1).isWrapped || (full(i) && /^\s*\S/.test(text(i + 1))));
  let top = y;
  while (top > 0 && top > y - 6 && next(top - 1)) top--;
  let joined = "", at = -1;
  for (let i = top; i <= y + 6; i++) {
    const t = i === top || buf.getLine(i).isWrapped ? text(i) : text(i).trimStart();
    if (i === y) at = joined.length + col - (text(i).length - t.length);
    joined += t;
    if (!next(i)) break;
  }
  for (const m of joined.matchAll(URL_RE)) {
    const url = m[0].replace(/[.,;:!?]+$/, "");
    if (at >= m.index && at < m.index + url.length) return /^https?:/i.test(url) ? url : "https://" + url;
  }
  return null;
}
// The link a program marked (OSC 8) at a click: its address, which can differ from the text shown (a name).
// Read from xterm's own records (not public API, so it fails safe).
function markedLinkAt(term, e) {
  try {
    const r = term.element.querySelector(".xterm-screen").getBoundingClientRect();
    const col = Math.floor((e.clientX - r.left) / (r.width / term.cols));
    const row = Math.floor((e.clientY - r.top) / (r.height / term.rows));
    const cell = term.buffer.active.getLine(term.buffer.active.viewportY + row)?.getCell(col);
    const id = cell?.extended?.urlId;
    const uri = id ? term._core._oscLinkService.getLinkData(id)?.uri : null;
    return uri && /^https?:\/\//i.test(uri) ? uri : null;
  } catch {
    return null;
  }
}
function pathAt(term, e) {
  const screen = term.element?.querySelector(".xterm-screen");
  if (!screen) return null;
  const r = screen.getBoundingClientRect();
  const col = Math.floor((e.clientX - r.left) / (r.width / term.cols));
  const row = Math.floor((e.clientY - r.top) / (r.height / term.rows));
  if (col < 0 || row < 0 || col >= term.cols || row >= term.rows) return null;
  const buf = term.buffer.active;
  const text = (i) => buf.getLine(i)?.translateToString(false).padEnd(term.cols).slice(0, term.cols) ?? "";
  // Row i goes on in row i + 1: wrapped by the terminal, or by Claude, which breaks a long word at the right
  // edge and goes on after the indent on the next row.
  const goesOn = (i) => {
    const next = buf.getLine(i + 1);
    if (!next) return false;
    if (next.isWrapped) return true;
    const t = text(i).trimEnd();
    return t.length >= term.cols - 4 && PATH_CHAR.test(t[t.length - 1]) && PATH_CHAR.test(text(i + 1).trimStart()[0] || " ");
  };
  const y = buf.viewportY + row, t = text(y);
  if (!PATH_CHAR.test(t[col] || " ")) return null;
  let a = col, b = col;
  while (a > 0 && PATH_CHAR.test(t[a - 1])) a--;
  while (b < t.length - 1 && PATH_CHAR.test(t[b + 1])) b++;
  let word = t.slice(a, b + 1);
  // On to the next rows while the word reaches the end of its row.
  for (let i = y, end = b; end >= text(i).trimEnd().length - 1 && goesOn(i); i++) {
    const n = text(i + 1), from = buf.getLine(i + 1).isWrapped ? 0 : n.length - n.trimStart().length;
    let k = from;
    while (k < n.length && PATH_CHAR.test(n[k])) k++;
    word += n.slice(from, k);
    end = k - 1;
  }
  // Back to the rows before while the word starts its row.
  for (let i = y, start = a; i > 0; i--) {
    const own = buf.getLine(i).isWrapped ? 0 : text(i).length - text(i).trimStart().length; // where its text starts
    if (start !== own || !goesOn(i - 1)) break;
    const p = text(i - 1).trimEnd();
    let k = p.length;
    while (k > 0 && PATH_CHAR.test(p[k - 1])) k--;
    word = p.slice(k) + word;
    start = k;
  }
  return pathOf(word);
}
// A word as a path: { path, line } (from "path:line" or "path:line:col"), or null when it does not look like one.
function pathOf(word) {
  word = word.replace(/[.:]+$/, "");
  const m = word.match(/^(.*?)(?::(\d+))?(?::\d+)?$/);
  const p = m[1], line = m[2] ? +m[2] : 0;
  if (!p || /^[a-z]+:\/\//i.test(p)) return null; // a URL: the link handler opens it
  if (!p.includes("/") && !/^[\w.-]+\.[A-Za-z][\w]{0,9}$/.test(p)) return null;
  if (/^\d/.test(p) && !p.includes("/")) return null; // a number like 1.5
  return { path: p, line };
}
// Paths at the mouse in the chat: the whole code span there (it may have spaces), then the word there.
function cvPathsAt(e) {
  const r = document.caretRangeFromPoint?.(e.clientX, e.clientY), n = r?.startContainer;
  if (!n || n.nodeType !== 3) return [];
  const t = n.data;
  let a = r.startOffset, b = r.startOffset;
  while (a > 0 && PATH_CHAR.test(t[a - 1])) a--;
  while (b < t.length && PATH_CHAR.test(t[b])) b++;
  const out = [], code = n.parentElement?.closest("code");
  const c = code && pathOf(code.textContent.trim());
  if (c) out.push(c);
  const w = a < b && pathOf(t.slice(a, b));
  if (w && !out.some((x) => x.path === w.path)) out.push(w);
  return out;
}

let fileCtx = null; // { cwd, host, path (as shown), line }
// Markdown files show formatted (or as source, see the button). HTML in them shows as text, not as HTML.
let mdSource = false;
const isMarkdown = (p) => /\.(md|markdown|mdx)$/i.test(p || "");
const escHtml = (t) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
marked.use({ renderer: { html: ({ text }) => escHtml(text) } });
const dirOf = (p) => p.replace(/\/[^/]*$/, "") || "/";
function renderMarkdown(text, file, cwd, host) {
  const box = el("div", "markdown");
  box.innerHTML = marked.parse(text);
  // Links: web pages in the browser; files beside it in this panel (not in Shelf's window).
  for (const a of box.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href");
    a.title = href;
    a.onclick = (e) => {
      e.preventDefault();
      if (/^[a-z][\w+.-]*:/i.test(href)) { if (/^https?:|^mailto:/i.test(href)) window.api.openUrl(href); return; }
      if (href.startsWith("#")) return box.querySelector(`[id="${CSS.escape(decodePath(href.slice(1)))}"]`)?.scrollIntoView();
      const [p] = href.split("#");
      const q = decodePath(p); // (marked encodes it: "My%20Notes.md")
      openFile(q.startsWith("/") || q.startsWith("~") ? q : dirOf(file) + "/" + q, 0, cwd, host);
    };
  }
  // Images in files beside it: read like any file. Web images do not load (no requests from Shelf's window).
  for (const img of box.querySelectorAll("img[src]")) {
    const src = img.getAttribute("src");
    img.removeAttribute("src");
    if (/^[a-z][\w+.-]*:/i.test(src)) { img.replaceWith(el("span", "note", img.alt || src)); continue; }
    window.api.readPath(decodePath(src).startsWith("/") || decodePath(src).startsWith("~") ? decodePath(src) : dirOf(file) + "/" + decodePath(src), cwd, host)
      .then((r) => { if (r.kind === "image") img.src = r.url; else img.replaceWith(el("span", "note", img.alt || src)); });
  }
  return box;
}
function showRightPanel(name) {
  if (name && name !== "changes") changesOpen.delete(shellContext().host);
  for (const p of ["changes", "filepane"]) if (p !== name) $(p).classList.add("hidden");
  if (name !== "changes") $("changes-btn").classList.remove("on");
  if (name) { shellOpen.delete(shellContext().host); hideShellView(); }
  if (name) $(name).classList.remove("hidden");
  equalLayout();
}
async function openFile(p, line, cwd, host, changes = false) {
  const ctx = fileCtx = { p, line, cwd, host, changes }; // (an older read that ends later: not shown)
  fileHost = host || "";
  showRightPanel("filepane");
  const view = $("fileview");
  $("file-md").classList.add("hidden");
  fileNav.show(false);
  $("file-path").textContent = p;
  view.replaceChildren(el("div", "note", "Reading…"));
  // ⌘⌥-click: the file's uncommitted changes, side by side; the file itself when it has none.
  const diff = changes ? parseDiff(await window.api.fileDiff(p, cwd, host)) : [];
  if (fileCtx !== ctx) return;
  if (diff.length) {
    $("file-path").textContent = baseName(p) || p;
    $("file-path").title = (host ? host + ":" : "") + p;
    const box = el("div", "file-diff"); // the Changes panel's look (style.css)
    box.append(...diff.map((f) => { const b = sideBySide(f); b.querySelector(".file-name").textContent = baseName(p) || p; return b; }));
    view.replaceChildren(box);
    view.scrollTop = 0;
    fileNav.show(true);
    // At the clicked path's line (in the new file), marked; else at the first change.
    const at = line && [...box.querySelectorAll(".sbs .no.right")].find((x) => x.textContent === String(line));
    if (at) at.classList.add("target");
    requestAnimationFrame(() => (at ? (view.scrollTop += at.getBoundingClientRect().top - view.getBoundingClientRect().top - view.clientHeight / 3) : fileNav.first()));
    return;
  }
  fileCtx.changes = false;
  const r = await window.api.readPath(p, cwd, host);
  if (fileCtx !== ctx) return; // another one was opened meanwhile
  const full = (host ? host + ":" : "") + (r.path || p);
  $("file-path").textContent = baseName(r.path || p) || r.path || p;
  $("file-path").title = full;
  fileCtx.full = r.path;
  view.replaceChildren();
  view.scrollTop = 0;
  const loc = el("div", "file-loc", full);
  view.append(loc);
  if (r.kind === "error") return view.append(el("div", "note", `Could not read it: ${r.error}`));
  if (r.kind === "none") return view.append(el("div", "note", "No such file or folder."));
  if (r.kind === "dir") {
    const list = el("div", "file-list");
    const dirs = r.entries.filter((x) => x.endsWith("/")).sort(), files = r.entries.filter((x) => !x.endsWith("/")).sort();
    for (const name of [...dirs, ...files]) {
      const it = el("div", "file-item" + (name.endsWith("/") ? " dir" : ""), name);
      it.onclick = () => openFile(r.path.replace(/\/$/, "") + "/" + name.replace(/\/$/, ""), 0, cwd, host);
      list.append(it);
    }
    if (!r.entries.length) list.append(el("div", "note", "Empty folder."));
    return view.append(list);
  }
  if (r.kind === "image") {
    const img = el("img", "file-img");
    img.onerror = () => img.replaceWith(el("div", "note", `Could not show this image (${r.size.toLocaleString()} bytes read).`));
    img.src = r.url;
    return view.append(img);
  }
  if (r.text == null) return view.append(el("div", "note", `Binary file, ${r.size.toLocaleString()} bytes.`));
  const md = isMarkdown(r.path);
  $("file-md").classList.toggle("hidden", !md);
  $("file-md").textContent = mdSource || line ? "Aa" : "</>";
  $("file-md").title = mdSource || line ? "Show formatted" : "Show the source";
  if (md && !mdSource && !line) {
    view.append(renderMarkdown(r.text, r.path, cwd, host));
    if (r.cut) view.append(el("div", "note", `Showing the first 1 MB of ${r.size.toLocaleString()} bytes.`));
    return;
  }
  const lines = r.text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const grid = el("div", "file-text");
  const segs = HL.lines(lines.join("\n"), r.path);
  let target = null;
  lines.forEach((t, i) => {
    const hl = i + 1 === line ? " target" : "";
    const no = el("span", "no" + hl, String(i + 1)), code = fillCode(el("span", "code" + hl), t, segs?.[i], null);
    if (hl) target = no;
    grid.append(no, code);
  });
  view.append(grid);
  if (r.cut) view.append(el("div", "note", `Showing the first 1 MB of ${r.size.toLocaleString()} bytes.`));
  if (target) requestAnimationFrame(() => target.scrollIntoView({ block: "center" }));
}
const fileNav = diffNav("file", $("fileview"));
$("file-md").onclick = () => {
  if (!fileCtx) return;
  mdSource = !(mdSource || fileCtx.line);
  openFile(fileCtx.full || fileCtx.p, 0, fileCtx.cwd, fileCtx.host);
};
$("file-close").onclick = () => { $("filepane").classList.add("hidden"); fileCtx = null; fileHost = null; equalLayout(); };
$("file-refresh").onclick = () => fileCtx && openFile(fileCtx.changes ? fileCtx.p : fileCtx.full || fileCtx.p, fileCtx.line, fileCtx.cwd, fileCtx.host, fileCtx.changes);
$("file-up").onclick = () => {
  if (!fileCtx?.full) return;
  const up = fileCtx.full.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";
  openFile(up, 0, fileCtx.cwd, fileCtx.host);
};

// Changes and the file panel belong to the host you open them on, as the terminal panel does: each stays
// beside the sessions you open there until you close it or open another right panel, hides on other hosts,
// and is back when you return. The new-session screen (and, for Changes, a chat or a bot) only hide it meanwhile.
function syncChanges() {
  const s = activeId && findSession(activeId);
  const want = !!s && !s.chat && !s.bot && changesOpen.has(s.host || "");
  const file = !!s && !want && fileHost === (s.host || "") && !shellOpen.has(fileHost);
  const changed = want !== !$("changes").classList.contains("hidden") || file !== !$("filepane").classList.contains("hidden");
  if (!changed) return;
  $("changes").classList.toggle("hidden", !want);
  $("changes-btn").classList.toggle("on", want);
  $("filepane").classList.toggle("hidden", !file);
  if (want) { shellOpen.delete(s.host || ""); hideShellView(); } // one right panel at a time
  equalLayout();
}
function toggleChanges() {
  const s = activeId && findSession(activeId);
  if (!s || s.chat || s.bot) return; // sessions only (see renderHeader)
  if ($("changes").classList.contains("hidden")) { shellOpen.delete(shellContext().host); hideShellView(); } // one right panel at a time
  $("filepane").classList.add("hidden");
  if (fileHost === (s.host || "")) fileHost = null;
  const hidden = $("changes").classList.toggle("hidden");
  if (hidden) changesOpen.delete(s.host || ""); else changesOpen.add(s.host || "");
  $("changes-btn").classList.toggle("on", !hidden);
  if (!hidden) { equalLayout(); loadDiff(); }
}
$("changes-btn").onclick = toggleChanges;
$("changes-close").onclick = toggleChanges;
$("changes-refresh").onclick = loadDiff;

// ---------- terminal panel ----------

// Plain shells in tabs, shared by all sessions of one host (this Mac is host ""). The panel stays open
// beside whichever session is open and shows the tabs of that session's host. A new tab starts in the
// open session's folder. Shells keep running while hidden and end when Shelf quits or the tab closes.
// The key names the panel too: Shelf's main process keeps one list of terminals for all windows.
const shells = new Map(); // key "shell:<panel>:<host>#<n>" -> { term, fit, el, alive, cwd, host, name }
const activeShell = new Map(); // host -> key of the tab shown last
let shellCount = 0;
// Hosts where you want the panel shown: opening it beside a Mac session does not open it beside a remote one.
const shellOpen = new Set();
const shellOpenHere = () => shellOpen.has(shellContext().host);

// Where a new terminal opens: the open session's host and folder, or the new-session screen's choice.
function shellContext() {
  const s = activeId && findSession(activeId);
  if (s) return { host: s.host || "", cwd: s.cwd, label: s.host ? s.label : "this Mac" };
  return { host: newHost, cwd: newFolder, label: newHost ? hostLabel(newHost) : "this Mac" };
}

function newShell(s) {
  const host = s.host || "";
  // (The window's number in it too: each window counts from 1, and main's terminals are one list for all windows.)
  const key = `shell:${panel.id}:${host}#${panel.win > 1 ? panel.win + "." : ""}${++shellCount}`;
  const el = document.createElement("div");
  el.className = "shell";
  $("shells").append(el);
  const term = new Terminal({ fontFamily: '"SF Mono", Menlo, monospace', fontSize: 14, lineHeight: 1.15, cursorBlink: true,
    allowProposedApi: true, scrollback: 10000, macOptionIsMeta: true, macOptionClickForcesSelection: true, theme: THEME });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, url) => window.api.openUrl(url)));
  term.options.linkHandler = LINK_HANDLER; // links a program marks itself (OSC 8): to the browser too
  term.open(el);
  allowCopy(term);
  const sh = { term, fit, el, alive: false, cwd: s.cwd, host, name: s.cwd ? baseName(s.cwd) : "~" };
  term.onTitleChange((title) => {
    const n = titleName(title);
    if (n) setShellName(key, n, title.trim());
    else if (/%[a-zA-Z~#?!]/.test(title)) promptName(key); // the title came unexpanded ("%h"): the prompt names the host
  });
  const dictated = dictationFilter(term);
  term.onData((d) => {
    d = dictated(d);
    if (!d) return;
    if (sh.alive) window.api.termWrite(key, d);
    else if (d === "\r") { term.reset(); startShell(key); }
  });
  term.onResize(({ rows, cols }) => resizePty(key, () => sh.alive, rows, cols));
  new ResizeObserver(() => { if (el.classList.contains("show") && !dragging()) fit.fit(); }).observe(el);
  shells.set(key, sh);
  activeShell.set(host, key);
  requestAnimationFrame(() => startShell(key));
  return key;
}

async function startShell(key) {
  const sh = shells.get(key);
  if (!sh) return;
  sh.alive = true;
  sh.fit.fit();
  await window.api.termStart({ key, cwd: sh.cwd, args: [], rows: sh.term.rows, cols: sh.term.cols, host: sh.host, shell: true });
}

function shellExit(key) {
  const sh = shells.get(key);
  if (!sh) return; // tab closed
  sh.alive = false;
  sh.term.write(`\r\n\x1b[90m[Shell ended. Press Enter to start a new one.]\x1b[0m\r\n`);
}

// A tab's name follows where its shell is: the folder it is in, or the host it went to by ssh. From the title a
// shell sets ("user@host: dir", as many hosts' shells do), and, for this Mac's tabs, from where the shell is (see
// shell-where in main.js, asked every 2 s while the panel shows). Whichever changed last names the tab.
function titleName(title) {
  const t = (title || "").trim(), m = t.match(/^[^@\s]+@([^:\s]+):\s*(.+)$/);
  if (/%[a-zA-Z~#?!]/.test(t)) return ""; // a prompt escape the shell sent unexpanded ("%h", "%~"): keep the name it has
  if (m) return `${m[1].split(".")[0]}:${m[2] === "~" ? "~" : baseName(m[2])}`;
  return t.length <= 60 ? t : "";
}
// The host from the prompt at the cursor ("user@host … $"), once the shell has printed it.
function promptName(key, tries = 3) {
  setTimeout(() => {
    const sh = shells.get(key);
    if (!sh) return;
    const b = sh.term.buffer.active, line = b.getLine(b.baseY + b.cursorY)?.translateToString(true) || "";
    const m = line.match(/^\s*[\w.-]+@([\w.-]+)/);
    if (m) setShellName(key, m[1].split(".")[0], line.trim());
    else if (tries > 1) promptName(key, tries - 1);
  }, 200);
}
function setShellName(key, name, tip) {
  const sh = shells.get(key);
  if (!sh || !name || (name === sh.name && tip === sh.tip)) return;
  sh.name = name;
  sh.tip = tip;
  if (sh.tabName) { sh.tabName.textContent = name; sh.tabName.parentElement.title = tip || ""; }
}
setInterval(async () => {
  if ($("shellpane").classList.contains("hidden")) return;
  const keys = [...shells].filter(([, sh]) => sh.alive && !sh.host).map(([k]) => k);
  if (!keys.length) return;
  const where = await window.api.shellWhere(keys).catch(() => ({}));
  for (const [k, w] of Object.entries(where)) {
    const sh = shells.get(k);
    if (!sh || (!w.cwd && !w.ssh)) continue;
    const seen = w.ssh ? "ssh:" + w.ssh : w.cwd;
    if (seen === sh.seen) continue; // unchanged: a title the shell set since stays
    sh.seen = seen;
    if (w.ssh) setShellName(k, w.ssh.split(".")[0], "ssh " + w.ssh);
    else setShellName(k, w.cwd === panel.home ? "~" : baseName(w.cwd), w.cwd);
  }
}, 2000);

function closeShell(key) {
  const sh = shells.get(key);
  if (!sh) return;
  shells.delete(key);
  if (sh.alive) window.api.termKill(key);
  sh.term.dispose();
  sh.el.remove();
  if (activeShell.get(sh.host) === key) {
    const next = [...shells.keys()].filter((k) => shells.get(k).host === sh.host).pop();
    if (next) activeShell.set(sh.host, next); else activeShell.delete(sh.host);
  }
  if (shellOpenHere() && !activeShell.has(shellContext().host)) return toggleShell(); // last tab closed: close the panel
  renderShells();
}

// Show the panel with the tabs of the current host. A host gets terminals only when you open one there.
function renderShells() {
  if (!shellOpenHere()) return hideShellView();
  const ctx = shellContext(), host = ctx.host;
  const cur = activeShell.get(host);
  $("shells").querySelector(".shell-empty")?.remove();
  if (!cur) $("shells").append(el("div", "shell-empty", `No terminal on ${ctx.label} yet. Click ＋ to open one.`));
  $("shellpane").classList.remove("hidden");
  $("shell-btn").classList.add("on");
  const tabs = $("shell-tabs");
  tabs.replaceChildren();
  for (const [k, sh] of shells) {
    sh.el.classList.toggle("show", k === cur);
    if (sh.host !== host) continue;
    const tab = el("div", "shell-tab" + (k === cur ? " on" : ""));
    tab.title = sh.tip || (host ? host + ":" : "") + sh.cwd;
    const x = el("span", "x", "✕");
    x.title = "Close this terminal";
    x.onclick = (e) => { e.stopPropagation(); closeShell(k); };
    sh.tabName = el("span", "name", sh.name);
    tab.append(sh.tabName, x);
    tab.onclick = () => { activeShell.set(host, k); renderShells(); shells.get(k).term.focus(); };
    tabs.append(tab);
  }
  tabs.querySelector(".shell-tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" }); // when they do not all fit
  requestAnimationFrame(() => { const x = shells.get(cur); if (x) fitShown(x); });
}

function hideShellView() {
  $("shellpane").classList.add("hidden");
  $("shell-btn").classList.remove("on");
}

function toggleShell() {
  const here = shellContext().host;
  if (shellOpen.has(here)) shellOpen.delete(here); else shellOpen.add(here);
  if (shellOpen.has(here)) {
    changesOpen.delete(here);
    if (fileHost === here) fileHost = null;
    $("changes").classList.add("hidden"); // one right panel at a time
    $("changes-btn").classList.remove("on");
    $("filepane").classList.add("hidden");
    const ctx = shellContext();
    if (!activeShell.has(ctx.host)) newShell(ctx); // opening the panel opens a terminal on this host
    renderShells();
    equalLayout();
    requestAnimationFrame(() => shells.get(activeShell.get(ctx.host))?.term.focus());
  } else {
    hideShellView();
    openTerm()?.term.focus();
  }
}
$("shell-btn").onclick = toggleShell;
$("shell-close").onclick = toggleShell;
$("shell-add").onclick = () => {
  const key = newShell(shellContext());
  renderShells();
  requestAnimationFrame(() => shells.get(key)?.term.focus());
};

// Drag the left edge of the right panel to resize it. The width is remembered.
const savedPanelW = localStorage.getItem("panelWidth");
if (savedPanelW) $("content").style.setProperty("--panel-w", savedPanelW + "px");
// When the window (or the space beside the sidebar) changes size, the panel keeps its share of it, and leaves the
// session at least 320 px: kept in pixels, a panel sized in a large window took all of a smaller one (as after a
// double-click on the top bar, which zooms the window back to its size).
{
  let lastW = 0;
  new ResizeObserver(() => {
    const W = $("content").getBoundingClientRect().width, cur = parseFloat($("content").style.getPropertyValue("--panel-w"));
    if (W > 0 && cur > 0) {
      let w = lastW > 0 ? (cur * W) / lastW : cur;
      w = Math.round(Math.max(260, Math.min(w, W - 320)));
      if (w !== cur) $("content").style.setProperty("--panel-w", w + "px");
    }
    if (W > 0) lastW = W;
  }).observe($("content"));
}
for (const r of document.querySelectorAll(".resizer")) {
  r.addEventListener("mousedown", (e) => {
    e.preventDefault();
    document.body.classList.add("resizing");
    const box = $("content").getBoundingClientRect();
    const move = (ev) => {
      const w = Math.round(Math.min(Math.max(box.right - ev.clientX, 260), box.width - 320));
      $("content").style.setProperty("--panel-w", w + "px");
      localStorage.setItem("panelWidth", w);
    };
    const up = () => {
      document.body.classList.remove("resizing");
    fitVisible();
      removeEventListener("mousemove", move);
      removeEventListener("mouseup", up);
    };
    addEventListener("mousemove", move);
    addEventListener("mouseup", up);
  });
}

// ---------- sidebar controls ----------

function toggleSidebar() {
  const hide = !$("sidebar").classList.contains("hidden");
  $("sidebar").classList.toggle("hidden", hide);
  $("expand-btn").classList.toggle("hidden", !hide);
  document.body.classList.toggle("no-sidebar", hide);
}
$("collapse-btn").onclick = toggleSidebar;
$("expand-btn").onclick = toggleSidebar;
$("new-btn").onclick = (e) => goNew(e.metaKey ? (e.altKey ? "down" : "right") : false);
$("mode-code").onclick = () => setView("code");
$("mode-chat").onclick = () => setView("chat");
$("mode-bot").onclick = () => setView("bot");
// ✕ in the search box while it has text clears it.
const searchMark = () => {
  const on = !!$("search").value;
  $("search-clear").classList.toggle("hidden", !on);
};
const clearSearch = () => { $("search").value = ""; searchMark(); renderList(); };
// Search (⌕, ⌘K): a small window in the middle, over the rest blurred. What it finds: the sessions of the sidebar's
// kind (code, chats, bots; archived ones while the sidebar shows them) whose name or folder has the text, on every
// connection (this one's first, the others under their names), and from 3 letters those whose conversation has it
// ("In conversation"). Empty, it lists this connection's latest. ↑/↓ and Enter, or a click, open one; Esc, a click
// outside, or ⌘K again close it. (The sidebar no longer filters.)
const sfOpen = () => !$("sfind").classList.contains("hidden");
let sfSel = 0;
function showSearch() {
  if (sfOpen()) return hideSearch();
  $("sfind").classList.remove("hidden");
  $("sfind-q").value = "";
  sfSel = 0;
  sfRender();
  $("sfind-q").focus();
}
function sfHide() {
  $("sfind").classList.add("hidden");
  $("sfind-q").value = "";
  $("sfind-list").replaceChildren();
  contentQ = ""; contentHits.clear(); clearTimeout(contentTimer);
  terms.get(activeId)?.term?.focus?.();
}
function sfRender() {
  const q = $("sfind-q").value.trim().toLowerCase(), list = $("sfind-list");
  const kind = (s) => viewOf(s) === viewMode && (s.chat || s.bot || s.archived === showArchived);
  const groups = [];
  if (!q) groups.push([conn, "", allSessions().filter((s) => (s.host || "") === conn && kind(s)).sort((a, b) => b.mtime - a.mtime).slice(0, 10)]);
  else {
    searchContent(q);
    for (const c of [conn, ...conns().filter((x) => x !== conn)]) {
      const named = allSessions().filter((s) => (s.host || "") === c && kind(s) && nameMatch(s, q)).sort((a, b) => b.mtime - a.mtime).slice(0, 50);
      if (named.length) groups.push([c, c === conn ? "" : c ? hostLabel(c) : "Local", named]);
      const talked = inConversation(c, q).slice(0, 50);
      if (talked.length) groups.push([c, (c === conn ? "" : (c ? hostLabel(c) : "Local") + " · ") + "In conversation", talked]);
    }
  }
  list.replaceChildren();
  const rows = [];
  for (const [c, head, items] of groups) {
    if (head) list.append(el("div", "sfind-head", head));
    for (const s of items) {
      const r = el("div", "sfind-row");
      r.append(el("span", "sfind-name", s.title || "Untitled"), el("span", "sfind-where", s.chat || s.bot ? "" : "\u200e" + tildePath(s) + "\u200e"));
      const st = statusOf(s.id), d = st ? statusDot(s.id, st) : el("span", "dot");
      r.prepend(d); // (as the sidebar shows it; none: an empty space, so the names line up)
      r.onmousemove = () => { if (sfSel !== rows.indexOf(r)) { sfSel = rows.indexOf(r); sfMark(); } };
      r.onclick = () => sfGo(c, s);
      r.sfGo = () => sfGo(c, s);
      rows.push(r);
      list.append(r);
    }
  }
  if (!rows.length) list.append(el("div", "sfind-empty", q ? (q.length < 3 ? "No matching sessions" : contentHits.size < conns().length ? "Searching…" : "No matches") : "No sessions yet"));
  sfSel = Math.min(sfSel, Math.max(0, rows.length - 1));
  sfMark();
}
function sfMark() {
  const rows = [...$("sfind-list").querySelectorAll(".sfind-row")];
  rows.forEach((r, i) => r.classList.toggle("on", i === sfSel));
  rows[sfSel]?.scrollIntoView({ block: "nearest" });
}
function sfGo(c, s) {
  sfHide();
  lastActive.set(c, s.id); // what the connection opens with
  lastSplit.delete(c);
  if (c !== conn) return selectConn(c); // (it opens it)
  if (activeId !== s.id) openSession(s.id);
}
$("sfind-q").oninput = () => { sfSel = 0; sfRender(); };
$("sfind-q").onkeydown = (e) => {
  const n = $("sfind-list").querySelectorAll(".sfind-row").length;
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); sfHide(); }
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (n) { sfSel = (sfSel + (e.key === "ArrowDown" ? 1 : -1) + n) % n; sfMark(); } }
  else if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); $("sfind-list").querySelectorAll(".sfind-row")[sfSel]?.sfGo(); }
  else if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === "KeyC") { e.preventDefault(); $("sfind-q").value = ""; sfSel = 0; sfRender(); } // as at a shell prompt
};
$("sfind").onmousedown = (e) => { if (e.target === $("sfind")) { e.preventDefault(); sfHide(); } };
$("search-btn").onclick = () => showSearch();
function hideSearch() { clearSearch(); $("search").closest(".search-item").classList.add("hidden"); if (sfOpen()) sfHide(); }
$("search").addEventListener("blur", () => { if (!$("search").value) setTimeout(() => { if (document.activeElement !== $("search") && !$("search").value) $("search").closest(".search-item").classList.add("hidden"); }, 150); });
$("search").oninput = () => { searchMark(); renderList(); };
$("search-clear").onmousedown = (e) => e.preventDefault(); // the search box keeps the focus
$("search-clear").onclick = () => { clearSearch(); $("search").focus(); };
$("search").onkeydown = (e) => {
  if (e.key === "Escape") { hideSearch(); e.target.blur(); }
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === "KeyC") { e.preventDefault(); clearSearch(); } // as at a shell prompt
};
$("archived-btn").onclick = () => { showArchived = !showArchived; renderList(); };

const hostLabel = (h) => h.replace(/^.*@/, "").split(".")[0];

// A menu that opens above an element at the bottom of the window.
function openUp(anchor, items) {
  const a = anchor.getBoundingClientRect();
  showMenu({ clientX: a.left, clientY: 0 }, items);
  const m = $("menu");
  m.style.top = Math.max(8, a.top - m.getBoundingClientRect().height - 4) + "px";
}

// Connection picker in the bottom bar of the sidebar: this Mac or one remote host. The sidebar lists the
// sessions of the selected one. A dot on the picker shows that a session elsewhere needs you.
const LAPTOP_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3.5" width="10" height="7" rx="1.3"/><path d="M1.5 12.5h13"/></svg>';
const SERVER_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1"><rect x="2.5" y="2.5" width="11" height="4.5" rx="1.5"/><rect x="2.5" y="9" width="11" height="4.5" rx="1.5"/><circle class="lt" cx="5" cy="4.75" r="1" stroke="none"/><circle class="lt" cx="5" cy="11.25" r="1" stroke="none"/></svg>';
function renderConns() {
  const box = $("conns");
  if (hostsLoaded && !conns().includes(conn)) conn = conns()[0] || "";
  // What a connection's sessions have for you: "input" if any needs input, else "done" if any finished, else null.
  const needs = (h) => {
    const st = allSessions().filter((s) => (s.host || "") === h).map((s) => statusOf(s.id));
    return st.includes("input") ? "input" : st.includes("done") ? "done" : null;
  };
  const btn = el("div", "conn-pick" + (conn ? " remote" : ""));
  btn.title = conn ? `Remote: ${conn}` : "Local: this Mac";
  const down = (h) => !!(h && remote.get(h)?.error);
  // A host has a server icon with two lights: green connected, red not, grey while it connects. This Mac: a laptop.
  const live = !conn ? "on" : down(conn) ? "off" : hostListed.has(conn) ? "on" : ""; // (listed once: connected)
  const ico = el("span", "conn-ico " + (conn ? live : "mac"));
  ico.innerHTML = conn ? SERVER_SVG : LAPTOP_SVG;
  btn.append(ico);
  btn.append(el("span", "conn-name", conn ? hostLabel(conn) : "Local"));
  btn.insertAdjacentHTML("beforeend", '<svg class="caret" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>');
  btn.append(el("span", "conn-gap"));
  // Red: another host is not connected; sand or blue: a session elsewhere needs you or finished.
  if (hosts.some((h) => h !== conn && down(h))) btn.append(el("span", "conn-dot off"));
  const others = conns().filter((h) => h !== conn).map(needs);
  const elsewhere = others.includes("input") ? "input" : others.includes("done") ? "done" : null;
  if (elsewhere) btn.append(el("span", "conn-dot " + elsewhere));
  btn.onclick = (e) => {
    if (menuClosedFor === "conn") return; // its menu was open: this click closed it
    const label = (h) => (h ? hostLabel(h) : "Local") +
      (h && remote.get(h)?.error ? "  (not connected)" : "");
    openUp(btn, [
      ...conns().map((h) => ({ label: label(h), check: h === conn, ico: h ? SERVER_SVG : LAPTOP_SVG, dot: down(h) ? "off" : needs(h), run: () => h !== conn && selectConn(h) })), // (the one shown: as it is; selectConn would drop the split on screen, not drawn again)
      ...(conn ? ["-", { label: "Reconnect now", run: () => pollRemote() }] : []), // hosts are set in Settings
    ]);
    $("menu").dataset.for = "conn";
  };
  box.replaceChildren(btn);
}

// Switching connection also switches the main pane: to the session last open on that connection,
// or to the home screen.
const lastActive = new Map(); // connection -> session id last open there
const lastSplit = new Map(); // connection -> the layout tree of the sessions on screen there
function selectConn(h) {
  if (activeId) { lastActive.set(conn, activeId); const s = findSession(activeId); if (s) lastInView()[viewOf(s)] = activeId; }
  lastSplit.set(conn, layout ? JSON.parse(JSON.stringify(layout)) : homeSplit?.layout || null);
  homeSplit = null; // the split of the new-session screen belongs to the connection left
  conn = h;
  localStorage.setItem(connKey(), h);
  setLayout(null); // the sidebar shows one connection; so does the main pane
  const cur = activeId && findSession(activeId);
  if (!cur || !inConn(cur)) {
    let back = lastActive.get(h);
    // Show again the sessions that were on screen together on this connection, with their sizes.
    const was = lastSplit.get(h);
    if (was) {
      setLayout(was);
      for (const k of leaves(was)) if (!findSession(k) || !terms.has(k)) removeLeaf(k);
      lastSplitKey = split.join(","); // not a new set of sessions: keep the sizes
      if (split.length && !split.includes(back)) back = split[0];
    }
    // The sidebar shows the view of what comes on screen: the one reopened, else the view last used here.
    const s = back && findSession(back);
    if (s) setView(viewOf(s), false); else loadView();
    if (s) openSession(back);
    else goHome(startFolder(h) || (h ? null : newFolder), h);
  } else setView(viewOf(cur), false);
  renderList();
}

window.api.onMenu((action) => {
  if (helpFind && /^find/.test(action)) return helpFind(action); // Shelf Help is open: Find searches it
  if (action.startsWith("session:")) return sessionShortcut(action.slice(8));
  if (action === "new") { setView("code", false); goHome(null, null, false, "session"); }
  if (action === "chat") { setView("chat", false); goHome(null, null, false, "chat"); }
  if (action === "bot") { setView("bot", false); goHome(null, null, false, "bot"); }
  if (action === "view-bot") setView("bot");
  if (action === "view-code") setView("code");
  if (action === "view-chat") setView("chat");
  if (action === "refresh") { refresh(); pollRemote(); }
  if (action === "sidebar") toggleSidebar();
  if (action === "changes") toggleChanges();
  if (action === "shell") $("shellpane").classList.contains("hidden") ? toggleShell() : $("shell-add").click(); // open: a new tab
  if (action === "find") {
    // The chat view: not Claude's find, typed into the terminal hidden under it (its next message would go into that).
    const cvT = activeId && terms.get(activeId);
    if ($("home").classList.contains("hidden") && cvT?.cv && cvOn(activeId) && !cvT.el.classList.contains("cv-raw")) return;
    if ($("home").classList.contains("hidden")) claudeFind("find").then((ok) => ok || openFind());
    else if (homeKind === "session") $("folder-btn").click(); // the new-session page: choose the folder
  }
  if (action === "find-next") claudeFind("next").then((ok) => ok || findStep(true));
  if (action === "find-prev") claudeFind("prev").then((ok) => ok || findStep(false));
  if (action === "search") showSearch();
  if (action === "help") showHelp();
});

// ---------- help ----------

// Help > Shelf Help: HELP.md, formatted, over the window. Esc, Close or a click beside it closes it. Its headings get
// the IDs its links name ("#the-cockpit": the heading's words in lower case, joined with "-").
// The field at its top searches it: every match is highlighted (CSS highlights, so the text
// is not changed), Enter and Shift+Enter (or Find Next and Previous) go to the next and previous one, and Esc clears
// the field, then closes the help. A match is found inside one piece of text, not across formatting.
let helpFind = null; // while the help is open: what the Find menu items do
async function showHelp() {
  if (document.querySelector(".help-pop")) return;
  const r = await window.api.helpText().catch(() => null);
  if (document.querySelector(".help-pop")) return; // (opened twice before the text came)
  if (!r?.text) return alert("Shelf's help was not found.");
  const wrap = el("div", "help-pop"), box = el("div", "help-box"), body = el("div", "help-body");
  const md = renderMarkdown(r.text, r.file, "/", "");
  for (const h of md.querySelectorAll("h1, h2, h3")) if (!h.id) h.id = h.textContent.trim().toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ +/g, "-");
  body.append(md);
  const bar = el("div", "help-find"), q = el("input", "help-q"), count = el("span", "help-count");
  q.type = "text";
  q.placeholder = "Search help";
  q.spellcheck = false;
  bar.append(q, count);
  const foot = el("div", "help-foot"), ok = el("button", "btn", "Close");
  foot.append(ok);
  box.append(bar, body, foot);
  let hits = [], at = -1;
  const paint = () => {
    if (!window.Highlight || !CSS.highlights) return;
    CSS.highlights.set("help-hit", new Highlight(...hits));
    CSS.highlights.set("help-cur", new Highlight(...(at >= 0 ? [hits[at]] : [])));
  };
  const go = (i) => {
    at = hits.length ? (i + hits.length) % hits.length : -1;
    count.textContent = hits.length ? `${at + 1} / ${hits.length}` : q.value.trim() ? "No matches" : "";
    paint();
    if (at < 0) return;
    const hr = hits[at].getBoundingClientRect(), br = body.getBoundingClientRect();
    if (hr.top < br.top || hr.bottom > br.bottom) body.scrollTop += hr.top - br.top - br.height / 3;
  };
  const search = () => {
    hits = [];
    const s = q.value.toLowerCase();
    if (s.trim()) {
      const w = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
      for (let n; (n = w.nextNode()); ) {
        const t = n.data.toLowerCase();
        for (let i = t.indexOf(s); i >= 0; i = t.indexOf(s, i + s.length)) {
          const m = new Range();
          m.setStart(n, i);
          m.setEnd(n, i + s.length);
          hits.push(m);
        }
      }
    }
    go(0);
  };
  q.oninput = search;
  q.onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); go(at + (ev.shiftKey ? -1 : 1)); } };
  const close = () => {
    wrap.remove();
    document.removeEventListener("keydown", esc, true);
    CSS.highlights?.delete("help-hit");
    CSS.highlights?.delete("help-cur");
    helpFind = null;
  };
  const esc = (ev) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    if (q.value) { q.value = ""; search(); q.focus(); } else close();
  };
  helpFind = (action) => {
    if (action === "find") { q.focus(); q.select(); }
    else go(at + (action === "find-prev" ? -1 : 1));
  };
  ok.onclick = close;
  wrap.onclick = (ev) => { if (ev.target === wrap) close(); };
  document.addEventListener("keydown", esc, true);
  wrap.append(box);
  document.body.append(wrap);
  q.focus();
}

// ---------- panel ----------

// A panel with a name shows it in the top bar, on a faded panel color, and in the window title.
function applyPanel() {
  for (const lab of [$("panel-label"), $("panel-label-top")]) {
    lab.textContent = panel.name;
    lab.title = `Workspace: ${panel.name}`;
    lab.classList.toggle("hidden", !panel.name);
    lab.style.color = panel.color;
    lab.style.background = panel.color + "29"; // about 16% opaque
  }
  document.title = (panel.name ? `Shelf: ${panel.name}` : "Shelf") + (panel.win > 1 ? ` (${panel.win})` : "");
  fitPanelLabels();
}
// A long name: smaller, down to 10 px (still easy to read), before it is cut with "…".
function fitPanelLabels() {
  for (const lab of [$("panel-label"), $("panel-label-top")]) {
    lab.style.fontSize = "";
    for (let px = 12; px > 10 && labelCut(lab); ) { px -= 0.5; lab.style.fontSize = px + "px"; }
  }
}
// Is the name wider than its box? In fractions of a pixel: scrollWidth and clientWidth are rounded, so a name
// 0.1 px too wide looked as if it fit, and Chromium still cut it ("Work" showed as "Wo…").
function labelCut(lab) {
  const box = lab.getBoundingClientRect().width;
  if (!box) return false; // hidden
  const text = document.createRange();
  text.selectNodeContents(lab);
  const s = getComputedStyle(lab);
  const room = box - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
  return text.getBoundingClientRect().width > room + 0.01;
}
{ const ro = new ResizeObserver(() => fitPanelLabels()); for (const k of ["sidebar", "topbar"]) ro.observe($(k)); }
// The workspace menu (the icon at the top of the sidebar): each workspace, checked if its
// window is open; picking one brings its window to the front, or opens it.
async function workspaceMenu(e) {
  if (menuClosedFor === "ws") return; // its menu was open: this click closed it
  const r = e.currentTarget.getBoundingClientRect(), list = await window.api.workspaces();
  showMenu({ clientX: r.left, clientY: r.bottom + 4 }, [
    // A workspace with two or more windows (File > New Window): one line each, "Work", "Work 2"; this one marked.
    ...list.flatMap((w) => w.wins?.length > 1
      ? w.wins.map((x, j) => ({ label: x.n > 1 ? `${w.name} ${x.n}` : w.name, check: true, color: w.color, kbd: j ? "" : w.kbd,
        desc: x.me ? "this window" : "", run: () => window.api.workspaceOpen(w.id, x.key) }))
      : [{ label: w.name, check: w.open, color: w.color, kbd: w.kbd, run: () => window.api.workspaceOpen(w.id) }]),
    "-", { label: "Add workspace…", run: () => window.api.openSettings() },
  ]);
  $("menu").dataset.for = "ws";
}
for (const id of ["ws-btn", "ws-btn-top"]) $(id).onclick = workspaceMenu;
// Settings changed this panel: its name, its Mac folder or its hosts.
window.api.onPanelUpdated(async () => {
  panel = await window.api.panelInfo();
  applyPanel();
  hosts = await window.api.hosts();
  // Sessions of a host the panel no longer has: disconnect them (kept ones keep running on the host).
  for (const [id, t] of terms) if (t.host && !hosts.includes(t.host) && t.alive) window.api.termKill(id);
  for (const k of [...split]) if (terms.get(k)?.host && !hosts.includes(terms.get(k).host)) removeLeaf(k);
  if (activeId && terms.get(activeId)?.host && !hosts.includes(terms.get(activeId).host)) goHome();
  remote.clear(); // a host's folder can have changed: list it again
  if (!conns().includes(conn)) selectConn(conns()[0] || "");
  const h = conns().includes(newHost) ? newHost : conn;
  if (h === newHost) setHost(h); else setFolder(startFolder(h), h); // another host: its own start folder
  await refresh();
  await pollLive();
  pollRemote();
});

// ---------- cockpit ----------

// One page with every live session and bot of this workspace, here and on its hosts (not chats, nor those hidden from
// it in their ⋯ menu), each with its one-sentence answer to a status question. Asked when you click, and (when turned
// on, on Settings) each time one finishes work, except the one on screen. The question goes as Claude's /btw, a side
// question: it answers from the whole conversation, in a box over its screen, and nothing is added to the conversation.
// Shelf types it once Claude's prompt is free, reads the answer off the screen, and closes the box (Esc). The rows keep
// their places (a new one goes at the end), so each is where you looked for it last.
const CK_ASK = `/btw In one short sentence (at most 12 words), say where your work stands or what you need from me. ` +
  `Reply as one line: "Summary: <the sentence>". If something is at risk or blocked, say why. ` +
  `Facts only, read-only. Don't change anything.`;
// The other question (see ckChatLinks): what it keeps doing with other agents, set up in chat. Asked as CK_ASK is, its
// answer kept apart (e.q: "links" while it is asked).
// Precise, so that a session does not report what it was only told about, offered, or did once (a link one side
// imagined showed as ongoing both ways). Lines without the last field are dropped (see ckChatLinks).
// (Under 1 KB: typed into a terminal, the start of a longer one was lost.)
const CK_LINKS_ASK = `/btw List each arrangement with another agent in effect now. Count one only if: you exchange ` +
  `messages with it directly (SendMessage, or typing into its terminal), not via the user; it was agreed (by it and ` +
  `you, or the user told you, e.g. "Talk to agent ..."); and it is not finished, cancelled or done: ongoing (recurring ` +
  `updates, scheduled checks) or once (one agreed task still to do; asked again later, it is still once). Not: answered questions, unagreed plans or offers, ` +
  `agents only mentioned. Direction: "to" if you send it messages, "from" if it sends you, "both" only if each sends. ` +
  `One per line: "Link: <its exact name> | to, from or both | ongoing or once | <what, in a few words, no hosts> | <agreed by: ` +
  `agent or user>". When unsure, leave it out. None: "Link: none". Read-only: change nothing.`;
const ckActive = (e) => ["waiting", "asked", "closing", "open"].includes(e?.phase);
let ck = null, ckSig = "", ckBack = null, ckBusy = false;
let ckHidden;
try { ckHidden = new Set(JSON.parse(localStorage.getItem("cockpitHidden")) || []); } catch { ckHidden = new Set(); }
let ckFor = null; // the workspace ck was read for
const ckData = () => { // id -> { summary, reply, at, phase, askedAt, seen, replyAt }
  if (!ck || ckFor !== panel.id) {
    ckFor = panel.id; try { ck = new Map(Object.entries(JSON.parse(localStorage.getItem("cockpit:" + panel.id)) || {})); } catch { ck = new Map(); } }
  return ck;
};
// The Cockpit is the workspace's, in all its windows: each session is asked by the window running it, and one no
// window runs by the panel's first window (ckMine). ckOthers: what the other windows show and run (checked every 2 s).
let ckOthers = { shown: new Set(), running: new Set() };
const ckMine = (id) => !!terms.get(id)?.alive || (panel.lead && !ckOthers.running.has(id));
const ckShownHere = (id) => onScreen(id) && !cockpitShown(); // (the Cockpit covers the sessions)
const ckShownAnywhere = (id) => ckShownHere(id) || ckOthers.shown.has(id);
// On screen in a window of Shelf: you see it, so it is not asked by itself (see ckAuto). Open but not on screen (another
// session shown, the Cockpit up): asked as any other. Also one a terminal shows in Shelf's tmux where it runs: open in
// a Shelf on another Mac, which can't tell if it is on screen there.
// And one marked as on a screen of any Shelf (see markShown in main.js): another Mac's window or phone, a server's
// phone.
const ckOpenAnywhere = (id) => ckShownAnywhere(id) || !!live[id]?.shown || (!!live[id]?.attached && !terms.get(id)?.alive && !ckOthers.running.has(id)); // (attached: by this Mac, when open here)
async function ckLookAround() {
  try {
    const r = await window.api.ckOthers([...terms.keys()].filter(ckShownHere));
    ckOthers = { shown: new Set(r.shown), running: new Set(r.running) };
  } catch {}
}
setInterval(ckLookAround, 2000);
// Saved with what the other windows saved for theirs (each window keeps its own sessions' entries).
const ckSave = () => {
  try {
    const k = "cockpit:" + panel.id, out = JSON.parse(localStorage.getItem(k)) || {};
    for (const [id, e] of ckData()) if (ckMine(id) || !(id in out)) out[id] = e;
    localStorage.setItem(k, JSON.stringify(out));
  } catch {}
};
const cockpitShown = () => !$("cockpit").classList.contains("hidden");
// Every running session and bot (not chats, archived ones, or ones hidden from it).
// (Also one being moved to another host: its Claude stopped for the copy, it stays until it runs there.)
// (Also one being moved to another host: its Claude stopped for the copy, it stays until its copy runs there, for
// up to 5 s after the copy, so it does not blink out and in on the way.)
const ckMovedOn = (s) => { const to = movedAt.get(s.id)?.to; return !!to && allSessions().some((x) => x.id !== s.id && (x.sid || x.id) === to && statusOf(x.id)); };
const ckMoved = (s) => Date.now() - (movedAt.get(s.id)?.at || 0) < 5000 && !ckMovedOn(s);
const ckAgents = () => {
  const all = allSessions(), ids = new Set(all.map((s) => s.id));
  const gone = [...movedAt.values()].map((m) => m.s).filter((s) => !ids.has(s.id) && ckMoved(s)); // (left the list)
  return [...all, ...gone].filter((s) => !s.chat && !s.archived && !ckHidden.has(s.id) && (statusOf(s.id) || moving.has(s.id) || ckMoved(s)));
};
function setCkHidden(id, on) {
  if (on) ckHidden.add(id); else ckHidden.delete(id);
  try { localStorage.setItem("cockpitHidden", JSON.stringify([...ckHidden])); } catch {}
  renderCockpit();
}

function showCockpit() {
  if (cockpitShown()) { // again: back to where you were
    const s = ckBack && findSession(ckBack);
    return s ? ckOpen(s.id) : goHome(); // (ckOpen: the sidebar follows it, if a host's node showed another)
  }
  ckBack = activeId;
  ckCaughtUp.clear(); // each session looked at again (see ckCaughtUp)
  if (layout) homeSplit = { layout: structuredClone(layout), focus: activeId, side: false }; // back when a session opens
  activeId = null;
  setLayout(null);
  closeFind();
  for (const p of ["session", "home", "changes", "filepane"]) $(p).classList.add("hidden");
  $("changes-btn").classList.remove("on");
  hideShellView();
  $("cockpit").classList.remove("hidden");
  for (const b of ["cockpit-btn", "cockpit-btn-top"]) $(b).classList.add("on");
  ckSig = "";
  ckG.replan = true; // (laid out again: see ckPlan)
  renderList();
  renderHeader();
  ckReadJobs(); // (its scheduled jobs: now, then every 10 s)
}
function hideCockpit() {
  ckTipHide();
  $("cockpit").classList.add("hidden");
  for (const b of ["cockpit-btn", "cockpit-btn-top"]) $(b).classList.remove("on");
}
for (const b of ["cockpit-btn", "cockpit-btn-top"]) $(b).onclick = showCockpit;

const ckNone = (x) => !x || /^(none|n\/a|nothing|no\b|—|-)/i.test(x.trim());
function ckParse(text) {
  const o = { state: "", summary: "", reply: text };
  const rest = [];
  for (const line of text.split("\n")) {
    const plain = line.replace(/[*_`]/g, ""), m = plain.match(/^\W*(state|summary)\s*:\s*(.*)/i);
    if (m && !o[m[1].toLowerCase()]) o[m[1].toLowerCase()] = m[2].trim();
    else if (plain.trim()) rest.push(plain.trim());
  }
  if (!o.summary) o.summary = rest.join(" "); // not in the form asked: all of it
  return o;
}

// One another window asks (see ckMine) is passed to it. here: passed from another window, asked here.
function ckAsk(ids, here = false) {
  const away = here ? [] : ids.filter((id) => !ckMine(id));
  if (away.length) { window.api.ckAsk(away); ids = ids.filter((id) => !away.includes(id)); if (!ids.length) return; }
  const d = ckData();
  for (const id of ids) {
    const info = live[id], cur = d.get(id) || {};
    if (ckActive(cur) && cur.q !== "links") continue; // (asked already: a second /btw would close its box, the answer lost)
    // Its other question (see ckChatLinks) asked now: this one after it; not asked yet: this one instead, and that one
    // again later (its newest message counts as not asked about).
    if (cur.q === "links" && ckActive(cur) && cur.phase !== "waiting") { cur.after = true; continue; }
    if (cur.q === "links") { delete cur.q; cur.linksFor = (cur.linksFor || 1) - 1; }
    const can = terms.get(id)?.alive || !!(info?.pid && (info.kept || info.joinable));
    d.set(id, { ...cur, phase: can ? "waiting" : "outside", askedAt: Date.now(), sentTries: 0 });
  }
  ckSave();
  renderCockpit();
  ckTick();
}
// Where the question is typed and the answer read: the terminal open here, else Shelf's tmux (see pane-send in main.js).
// Kept or joinable: always through its tmux, which is Claude itself; a terminal open here can be stale (its connection
// dropped while the Mac slept) and swallow what is typed into it.
const ckViaPane = (id) => { const info = live[id]; return !!(info?.pid && (info.kept || info.joinable)); };
const ckPane = (id, s) => { const info = live[id]; return info?.was ? (s.host ? `${s.host}::${info.was}` : info.was) : id; }; // after /clear: the first one's tmux
// Text to type, in pieces of at most 500 characters (whole characters), as paneType in main.js does.
const typePieces = (text, n = 500) => { const c = Array.from(text), out = []; for (let i = 0; i < c.length; i += n) out.push(c.slice(i, i + n).join("")); return out; };
// One text at a time into a session (the Cockpit's question and a message from ⌘-drag, say): two that both find
// Claude's prompt empty before either one's text shows there would mix into one line.
const ckTyping = new Map(); // session id -> { at } while a text is typed into it
async function ckSend(id, s, text = CK_ASK) {
  const busy = ckTyping.get(id);
  if (busy && Date.now() - busy.at < 20000) return "busy";
  const mine = { at: Date.now() };
  ckTyping.set(id, mine);
  try { return await ckSendNow(id, s, text); }
  finally { setTimeout(() => { if (ckTyping.get(id) === mine) ckTyping.delete(id); }, 1000); } // (time for its echo: the next one sees the prompt as it is)
}
async function ckSendNow(id, s, text) {
  const t = terms.get(id);
  if (t?.alive && !ckViaPane(id)) {
    if (dialogShown(t.term) || !promptEmpty(t.term)) return "busy";
    // In pieces: more than about 1 KB at once, Claude loses its start (seen: of 1,499 characters, the first 1,022 went).
    const parts = typePieces(text);
    for (let i = 0; i < parts.length; i++) {
      if (i) await new Promise((r) => setTimeout(r, 300));
      window.api.termWrite(id, parts[i]);
    }
    await new Promise((r) => setTimeout(r, 600)); // right after the text, Claude takes Enter as a new line in a paste
    window.api.termWrite(id, "\r");
    return "sent";
  }
  const info = live[id];
  if (!info?.pid || !(info.kept || info.joinable)) return "error";
  return window.api.paneSend(ckPane(id, s), s.host || "", text).catch(() => "busy");
}
// The box's line before the answer comes: "✻ Answering…", or a status from Claude in its spinner's place ("✻ Authentication
// failed · retrying in 0s · attempt 1/15"). Not an answer: waited on. (The word alone, or with "…" after it: an answer
// that begins "Thinking of it as…" or "Loading the file is fine" is an answer, not shown as "Answering…" for good.)
const CK_LOADING = /^\W*(answering|thinking|loading)(\s*(…|\.{2,})[^\n]*|\W*)$|^\s*[✻✶✳✢✽✺✹✷✸·]|\bretrying in \d+\s*s\b/i;
async function ckScreen(id, s) {
  const t = terms.get(id);
  if (t?.alive && !ckViaPane(id)) {
    const b = t.term.buffer.active, out = [];
    for (let y = b.baseY; y < b.baseY + t.term.rows; y++) out.push(b.getLine(y)?.translateToString(true) || ""); // (the screen: not where it is scrolled to)
    return out.join("\n");
  }
  return window.api.paneText(ckPane(id, s), s.host || "").catch(() => "");
}
// A key typed into a session (key: as written to its terminal; name: tmux's name for it).
const ckKey = (id, s, key, name) => (terms.get(id)?.alive && !ckViaPane(id) ? window.api.termWrite(id, key) : window.api.paneKey(ckPane(id, s), s.host || "", name));
const ckClose = (id, s) => ckKey(id, s, "\x1b", "Escape");
// Where /btw's box ends on a screen: the first line of its keys line ("⇧←/→ to browse · c to copy · f to fork · x to
// clear history · Esc to close", or "c to copy · f to fork · Esc to close" with no history), which wraps over lines in
// a narrow terminal (the phone's, say). -1 when the box is not there.
// Only near the screen's end (its last 8 lines with text): text above it, a diff of these very words say, is not it.
function ckBoxEnd(lines) {
  const near = lines.map((l, i) => i).filter((i) => lines[i].trim()).slice(-8)[0] ?? 0;
  const k = lines.findLastIndex((l) => /^\s*(\S+ to browse|c to copy)\b/.test(l));
  if (k >= near && /[Ee]sc to close/.test(lines.slice(k, k + 4).map((l) => l.trim()).join(" "))) return k;
  const e = lines.findLastIndex((l) => /(^|·)\s*[Ee]sc to close\s*$/.test(l)); // (its keys line ends so)
  return e >= near ? e : -1;
}
const ckBoxShown = (screen) => ckBoxEnd(screen.split("\n")) >= 0;
// The Cockpit's own questions, as a /btw line shows them (cut short, in the box's history).
const ckAsks = () => [CK_ASK, CK_LINKS_ASK].map((q) => q.slice(5, 30));
// Its box closed: first its history cleared (x) when all the questions in it are the Cockpit's (the last one and any
// before it; those hidden as "+15 earlier /btw" are taken to be too), so yours stay; then Esc.
async function ckCloseBox(id, s, screen) {
  const lines = screen.split("\n"), f = ckBoxEnd(lines);
  let q = f < 0 ? -1 : ckBtwQ(lines, f), asks = 0, ours = true;
  for (; q >= 0 && /\/btw\b/.test(lines[q]); q--) {
    if (/^\s*\(\+\d+ earlier/.test(lines[q])) continue; // "(+12 earlier /btw)": not a question
    asks++;
    if (!ckAsks().some((a) => lines[q].includes(a))) ours = false;
  }
  if (asks > 1 && ours) { ckKey(id, s, "x", "x"); await new Promise((r) => setTimeout(r, 300)); }
  ckClose(id, s);
}
// The line of its question (f: where the box ends, see ckBoxEnd), or -1. The last "/btw" line of the box's first lines,
// under its top edge (▔): its history's questions above it, a blank line under it. Not just the last line with "/btw"
// in it: an answer that names /btw (asked what it does, say) was taken for the question, cut in two.
// No top edge on the screen (Claude's box drawn otherwise): the last line with "/btw" in it, as before.
function ckBtwQ(lines, f) {
  const top = lines.slice(0, f).findLastIndex((l) => /^\s*▔{10,}\s*$/.test(l));
  let i = top + 1;
  while (i < f && !lines[i].trim()) i++;
  let q = -1;
  for (; top >= 0 && i < f && lines[i].trim(); i++) if (/^\s*\/btw\b/.test(lines[i])) q = i; // ("(+12 earlier /btw)" is not one)
  return q >= 0 ? q : lines.slice(0, f).findLastIndex((l) => /\/btw\b/.test(l));
}
// /btw's answer on a screen: the lines after the question (its "/btw" line and the rest of it, up to a blank line) and
// before the box's keys line (see ckBoxEnd). A line that does not start "State:" or "Summary:" goes on the one before
// (the box wraps them). Null while the box is not there.
function ckBtw(screen) {
  const lines = screen.split("\n");
  const f = ckBoxEnd(lines);
  const q = f < 0 ? -1 : ckBtwQ(lines, f);
  if (q < 0) return null;
  let i = q + 1;
  while (i < f && lines[i].trim()) i++;
  const out = [];
  for (; i < f; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (!out.length || /^\W*(state|summary|link)\s*:/i.test(t.replace(/[*_`]/g, ""))) out.push(t); else out[out.length - 1] += " " + t;
  }
  return out.join("\n");
}
// /btw's box for a card in the chat (see cvBtw): { question, text }, or null when no box is there. The answer as the
// box shows it, its lines out of their indent: a line the box wrapped (the next word did not fit in the terminal's cols)
// joined to the one before, a line of its own (a list's item, after a short line) kept so. (Before: on the Mac all of
// it went on one line, a list in it too; on the phone, its lines broke where its narrow terminal had wrapped them.)
// An answer taller than the screen (its question and top scrolled out): still shown, from the screen's top.
function btwCard(lines, cols) {
  const f = ckBoxEnd(lines);
  if (f < 0) return null;
  let q = ckBtwQ(lines, f), i = 0;
  const ql = [];
  if (q >= 0) { for (i = q; i < f && lines[i].trim(); i++) ql.push(lines[i].trim()); }
  else if (!/^\s*(\S+ to browse|c to copy)\b/.test(lines[f])) return null; // (/btw's own keys, not another box's)
  const body = lines.slice(i, f).map((l) => l.trimEnd());
  while (body.length && !body[0]) body.shift();
  while (body.length && !body[body.length - 1]) body.pop();
  const ind = Math.min(...body.filter(Boolean).map((l) => /^ */.exec(l)[0].length)), out = [];
  let prev = "";
  for (const raw of body) {
    const l = raw.slice(Number.isFinite(ind) ? ind : 0), word = (/^\s*(\S+)/.exec(raw) || ["", ""])[1];
    const wrapped = prev && l.trim() && prev.length + 1 + word.length > cols - 2 && !/^([-*•+]|\d+[.)])\s|^[#|>]/.test(l.trimStart());
    if (wrapped) out[out.length - 1] += " " + l.trim(); else out.push(l);
    prev = raw;
  }
  return { question: ql.join(" ").replace(/^.*?\/btw\s*/, ""), text: out.join("\n") };
}
// While Claude answers /btw it can show as working, and then as finished: its dot keeps what it showed before it was
// asked, and goes on from that once Claude is no longer busy with the answer (checked every 2 s, for up to 30 s).
function ckRelease(id, tries = 15) {
  setTimeout(() => {
    const held = ckHold.get(id);
    if (held === undefined) return;
    if (rawStatus(id) === "working" && tries > 1) return ckRelease(id, tries - 1);
    ckHold.delete(id);
    const t = terms.get(id);
    if (t?.alive) t.status = held; // what the next check goes on from: not "was working", so not "finished"
    else if (extStatus.has(id)) extStatus.set(id, held);
    if (!$("list").querySelector("input")) renderList();
  }, 2000);
}
// Its question done (phase: what its row then shows; nothing for the other question): the other one next, if it waits
// (see ckAsk).
function ckEnd(e, phase) {
  const links = e.q === "links";
  delete e.q; delete e.recheck; delete e.endAs;
  if (e.after) { delete e.after; Object.assign(e, { phase: "waiting", askedAt: Date.now(), sentTries: 0 }); }
  else e.phase = links ? "" : phase;
}
// Each session's question goes on by itself (all at once, not one after another: typing one takes 0.6 s). Looked at
// every 250 ms in a terminal open here; through tmux or on a host (a call each time: about 0.2 s over ssh's shared
// connection) every 500 ms.
async function ckTick() {
  if (ckBusy) return;
  ckBusy = true;
  let changed = false;
  const step = async (id, e) => {
    const s = findSession(id), st = statusOf(id);
    if (!s || !ckMine(id)) return;
    // (Not before Shelf knows whether it runs: right after a start, all look stopped, and a question asked before
    // Shelf quit would be dropped with its box left open.)
    if (!(s.host ? hostListed.has(s.host) : localListed)) return;
    const slow = !!s.host || ckViaPane(id) || !terms.get(id)?.alive, now = Date.now();
    if ((e.phase === "waiting" || e.phase === "asked") && !rawStatus(id)) { ckEnd(e, "stopped"); changed = true; ckHold.delete(id); return; }
    if ((e.phase === "closing" || e.phase === "open") && !rawStatus(id)) { ckEnd(e, ""); changed = true; ckHold.delete(id); return; }
    // The answer's box closed? Esc again if not (up to 3 in all); then it is left open, looked at every 5s until it
    // is closed (by you). The status stays held till then, so the box does not show as needing your input.
    // (1 s before Esc again: Esc twice in a row on an empty prompt opens Claude's rewind menu.)
    if ((e.phase === "closing" && now - e.closeAt > 1000) || (e.phase === "open" && now - e.closeAt > 5000)) {
      e.closeAt = now;
      if (!ckBoxShown(await ckScreen(id, s))) { ckEnd(e, e.endAs || ""); changed = true; ckRelease(id); }
      else if (e.phase === "closing" && e.closeTries < 3) { e.closeTries++; ckClose(id, s); }
      else if (e.phase === "closing") { e.phase = "open"; changed = true; }
      return;
    }
    // Not typed into one you look at (in any window), also when typed again: it waits until you don't.
    const free = FREE.includes(st);
    if (e.phase === "waiting" && free && !ckOpenAnywhere(id)) {
      const r = await ckSend(id, s, e.q === "links" ? CK_LINKS_ASK : CK_ASK);
      if (r === "sent") { ckHold.set(id, st); Object.assign(e, { phase: "asked", askedAt: Date.now(), seen: "", boxSeen: false, sentTries: (e.sentTries || 0) + 1 }); changed = true; }
      else if (r === "error") { ckEnd(e, "outside"); changed = true; }
    }
    // Waiting, but a box of the Cockpit's own is open (one it did not see: its keys line wrapped, say), so the question
    // can't be typed (the box can also make it show as needing input): closed. Looked at every 5 s.
    if (e.phase === "waiting" && (free || st === "input") && !ckOpenAnywhere(id) && now - (e.boxAt || 0) > 5000) {
      e.boxAt = now;
      const screen = await ckScreen(id, s);
      if (ckOurs(screen)) ckCloseBox(id, s, screen);
    } else if (e.phase === "asked" && now - e.askedAt > (slow ? 800 : 400) && now - (e.readAt || 0) >= (slow ? 500 : 250)) {
      e.readAt = now;
      const screen = await ckScreen(id, s), text = ckBtw(screen);
      if (text !== null) { e.boxSeen = true; delete e.goneAt; } // its box is there: it arrived
      // No answer 30 s after it was typed (still "Answering…", or no box): given up, and its box closed. (Before, the
      // wait was checked only when no box showed, so a box stuck on "Answering…" stayed open.)
      // (A box seen and now gone: closed by you, below. No box yet: typed again first, up to 3 times.)
      if (now - e.askedAt > 30000 && !(text && !CK_LOADING.test(text)) && (text !== null || (!e.boxSeen && (e.sentTries || 1) >= 3))) {
        if (text !== null) { ckClose(id, s); Object.assign(e, { phase: "closing", closeAt: now, closeTries: 1, seen: "", endAs: "noreply" }); }
        else { ckEnd(e, "noreply"); ckRelease(id); }
        changed = true;
        return;
      }
      // Its box was there and is gone (closed by you, Esc, before the answer came) for 1 s: the question ends, and its
      // dot shows at once what it does now (it can be working on what you typed): not the status held while it asked.
      if (text === null && e.boxSeen && !e.goneAt) e.goneAt = Date.now();
      else if (text === null && e.boxSeen && Date.now() - e.goneAt >= 1000) { delete e.goneAt; ckEnd(e, ""); ckHold.delete(id); changed = true; if (!$("list").querySelector("input")) renderList(); return; }
      // Done: the same text for 0.7 s (it is written out bit by bit), and not the "✻ Answering…" shown before it.
      if (text && !CK_LOADING.test(text) && text === e.seen && Date.now() - (e.seenAt || 0) >= 700) {
        ckCloseBox(id, s, screen);
        if (e.q === "links") { ckChatLinks(id, text, e.recheck); delete e.q; delete e.recheck; Object.assign(e, { phase: "closing", closeAt: Date.now(), closeTries: 1, seen: "" }); }
        else Object.assign(e, ckParse(text), { phase: "closing", closeAt: Date.now(), closeTries: 1, at: Date.now(), seen: "", replyAt: live[id]?.lastReply || e.replyAt });
        changed = true;
      } else if (text && text !== e.seen) Object.assign(e, { seen: text, seenAt: Date.now() });
      else if (text) {} // the same: looked at again
      // Not there 8 s after it was typed (no /btw box): it did not arrive. Typed again when free (up to 3 times in all).
      else if (Date.now() - e.askedAt > 8000 && !e.boxSeen && (e.sentTries || 1) < 3) { Object.assign(e, { phase: "waiting" }); changed = true; }
    }
  };
  try {
    await Promise.all([...ckData()].map(([id, e]) => step(id, e).catch(() => {})));
  } finally { ckBusy = false; }
  if (changed) { ckSave(); renderCockpit(); }
}
setInterval(() => {
  if (ck && [...ck.values()].some((e) => ["waiting", "asked", "closing", "open"].includes(e.phase))) ckTick();
}, 250);
// A box of the Cockpit's left open (the Mac slept or the connection dropped while it waited for the answer, and it
// gave up): its answer taken, and the box closed. Looked at every 10 s in a terminal open here, every minute in others.
// Which of its questions the box is ("summary" or "links"), or "".
// (Also when it shows as needing input: an open box can make it look so.)
const ckOurs = (screen) => {
  const lines = screen.split("\n"), f = ckBoxEnd(lines);
  const q = f < 0 ? "" : lines[ckBtwQ(lines, f)] || "";
  return q.includes(CK_ASK.slice(5, 30)) ? "summary" : q.includes(CK_LINKS_ASK.slice(5, 30)) ? "links" : "";
};
setInterval(async () => {
  if (!ck || ckBusy) return;
  let changed = false;
  for (const s of ckAgents()) {
    const e = ckData().get(s.id);
    if (!e || !ckMine(s.id) || ["waiting", "asked", "closing", "open"].includes(e.phase) || ![...FREE, "input"].includes(rawStatus(s.id))) continue;
    if (Date.now() - (e.boxAt || 0) < (terms.get(s.id)?.alive ? 9000 : 59000)) continue;
    e.boxAt = Date.now();
    const screen = await ckScreen(s.id, s);
    const ours = ckOurs(screen);
    if (!ours) continue;
    const text = ckBtw(screen);
    if (text && !CK_LOADING.test(text)) { if (ours === "links") ckChatLinks(s.id, text); else Object.assign(e, ckParse(text), { at: Date.now() }); }
    ckCloseBox(s.id, s, screen);
    Object.assign(e, { phase: "closing", closeAt: Date.now(), closeTries: 1, seen: "" });
    changed = true;
  }
  if (changed) { ckSave(); renderCockpit(); }
}, 10000);
setInterval(() => renderCockpit(), 30000); // the "5m ago"s
window.api.onCkAsk((ids) => ckAsk(ids, true));
window.api.onLead((on) => { panel.lead = on; ckLookAround(); }); // the first window closed: this one is first now
// What another window saved for its sessions (and its change of order or hidden ones). Their dots are held here too
// while it asks them.
function ckFollow(saved) {
  let o;
  try { o = JSON.parse(saved) || {}; } catch { return; }
  const d = ckData();
  for (const [id, e] of Object.entries(o)) {
    if (ckMine(id)) continue;
    d.set(id, e);
    const busy = ["waiting", "asked", "closing", "open"].includes(e.phase);
    if (busy && !ckHold.has(id)) ckHold.set(id, statusOf(id));
    else if (!busy && ckHold.has(id)) ckRelease(id);
  }
}
window.addEventListener("storage", (ev) => {
  if (ev.key === "cockpit:" + panel.id) ckFollow(ev.newValue);
  else if (ev.key === "cockpitHidden") { try { ckHidden = new Set(JSON.parse(ev.newValue) || []); } catch {} }
  else if (ev.key !== ckLinksKey()) return; // (a connection made or removed in another window: its arrows)
  ckSig = "";
  renderCockpit();
});
// When on (Settings > Sessions; on at first): asked again each time one finishes work (working, then free). Not one
// open in Shelf (you have it at hand), nor one Shelf cannot type into, nor again within a minute of its last answer.
let ckAuto = false;
window.api.cockpitAutoGet().then((on) => { ckAuto = on; ckSig = ""; renderCockpit(); }).catch(() => {});
window.api.onCockpitAuto((on) => { ckAuto = on; ckSig = ""; renderCockpit(); });
// Also when it wrote since its last answer (its transcript's last reply is newer) without Shelf seeing it work: one on a
// host that worked while this Mac slept, say. (/btw does not write there, so its own answer does not count.)
const ckPrev = new Map(); // id -> its status at the last look
// Catch-up: when Shelf starts and each time the Cockpit opens, each session is looked at once (when its live status is
// known: a host's comes later): one that wrote after its last answer is asked again, though Shelf did not see it work
// (it worked while Shelf was off, say). Not one never asked yet.
const ckCaughtUp = new Set(); // ids looked at since the last start or opening
setInterval(() => {
  let save = false;
  for (const s of ckAgents()) {
    if (!ckMine(s.id)) { ckPrev.delete(s.id); continue; }
    const st = statusOf(s.id), was = ckPrev.get(s.id), info = live[s.id], at = info?.lastReply;
    ckPrev.set(s.id, st);
    const d = ckData(), e = d.get(s.id) || {};
    // Where its last reply was when last answered or seen; the first time, now (not asked for what came before).
    if (at && (e.replyAt === undefined || ckOpenAnywhere(s.id)) && e.replyAt !== at) { d.set(s.id, Object.assign(e, { replyAt: at })); save = true; }
    const catchUp = at && !ckCaughtUp.has(s.id) && FREE.includes(st);
    if (catchUp) ckCaughtUp.add(s.id);
    const wrote = at && (at > e.replyAt || (catchUp && e.at && at > e.at));
    if (!ckAuto || !(was === "working" || wrote) || !FREE.includes(st) || ckOpenAnywhere(s.id)) continue;
    if (["waiting", "asked", "closing", "open"].includes(e.phase) || Date.now() - (e.at || 0) < 60000) continue;
    if (!(terms.get(s.id)?.alive || (info?.pid && (info.kept || info.joinable)))) continue;
    if (at) d.set(s.id, Object.assign(e, { replyAt: at })); // asked for it: once, even if no answer comes
    ckAsk([s.id]);
  }
  if (save) ckSave();
}, 2000);

// Connections made in chat: a session with a new message to or from another shown (sent or read since it was last
// asked) is asked CK_LINKS_ASK once it is free and not open in Shelf, once for those messages. Not for messages between two with a
// connection known already, either way (made in the Cockpit or in chat, not a red one), nor for those sent while one
// was (see ckPairEnded): that is what they do. The
// first look asks only about the messages of the last 6 minutes (still shown).
setInterval(() => {
  const agents = ckAgents(), ids = new Set(agents.map((s) => s.id)), d = ckData(), newest = new Map();
  const known = new Set(ckLinks().filter((l) => !l.cant).flatMap((l) => [l.a + ">" + l.b, l.b + ">" + l.a])), ended = ckPairsSeen();
  for (const m of ckMsgs(ids)) {
    if (!ids.has(m.a) || !ids.has(m.b) || !m.at || known.has(m.a + ">" + m.b) || m.at <= (ended[ckPairKey(m.a, m.b)] || 0)) continue;
    for (const id of [m.a, m.b]) if (m.at > (newest.get(id) || 0)) newest.set(id, m.at);
  }
  let save = false;
  for (const s of agents) {
    const at = newest.get(s.id), e = d.get(s.id) || {}, info = live[s.id];
    if (!at || !ckMine(s.id) || ckOpenAnywhere(s.id)) continue; // (one open in Shelf: once it is not, as the status question)
    if (e.linksFor === undefined && Date.now() - at > CK_TALK_MS) { d.set(s.id, Object.assign(e, { linksFor: at })); save = true; continue; }
    if (at <= (e.linksFor || 0) || ckActive(e) || !FREE.includes(statusOf(s.id))) continue;
    if (!(terms.get(s.id)?.alive || (info?.pid && (info.kept || info.joinable)))) continue;
    d.set(s.id, Object.assign(e, { linksFor: at, q: "links", phase: "waiting", askedAt: Date.now(), sentTries: 0 }));
    save = true;
  }
  if (save) ckSave(); // (asked by ckTick, every second while one waits)
}, 5000);
// Its answer: each "Link: <name> | to/from/both | <what>" becomes an ongoing connection marked "in chat", in place of
// what it said before. One the other side says too shows once (see ckTalks).
// recheck (asked after you wrote to it, see ckRecheck): a connection with it that it no longer lists, either way, made
// in the Cockpit or in chat, goes, telling no one (it was ended in chat). Not when the answer has no "Link:" line.
function ckChatLinks(id, text, recheck = false) {
  const S = findSession(id);
  if (!S) return;
  const others = ckAgents().filter((x) => x.id !== id && x.title);
  const byName = (name) => {
    const n = name.toLowerCase();
    return others.find((x) => x.title.toLowerCase() === n) ||
      others.filter((x) => x.title.length >= 3 && (n.includes(x.title.toLowerCase()) || x.title.toLowerCase().includes(n)))
        .sort((x, y) => y.title.length - x.title.length)[0];
  };
  const at = Date.now(), found = [];
  for (const line of text.split("\n")) {
    const m = line.replace(/[*_`]/g, "").match(/^\W*link\s*:\s*(.+?)\s*\|\s*(to|from|both)\s*\|\s*(ongoing|once)\s*\|\s*(.+?)\s*\|\s*(?:agreed by\s*:?\s*)?(agent|user)\b/i);
    const o = m && byName(m[1].replace(/^["'\s]+|["'\s]+$/g, ""));
    if (!o) continue;
    // once: dashed until a later answer of this session no longer lists it (done), as the replace below does.
    const words = m[4].trim().slice(0, 200), dir = m[2].toLowerCase(), l = { words, at, kind: m[3].toLowerCase(), chat: true, by: id };
    if (dir !== "from") found.push({ ...l, a: id, b: o.id });
    if (dir !== "to") found.push({ ...l, a: o.id, b: id });
  }
  let keep = ckLinks().filter((l) => !(l.chat && l.by === id));
  if (recheck && /\blink\s*:/i.test(text.replace(/[*_`]/g, ""))) {
    const listed = new Set(found.flatMap((l) => [l.a, l.b]));
    keep = keep.filter((l) => {
      const other = l.a === id ? l.b : l.b === id ? l.a : null;
      if (!other || listed.has(other) || l.cant || l.kind !== "ongoing") return true;
      ckPairEnded(l.a, l.b);
      return false;
    });
  }
  ckLinksSave([...keep, ...found]);
}
// Connections ended in chat: Shelf can't see that, so a session with an ongoing connection is asked CK_LINKS_ASK again
// (once free and not on screen, at most every 5 minutes) when you wrote to it since: what it no longer lists goes (see
// ckChatLinks). Not for what Shelf or another agent typed into it. Its first look only notes what is there.
const CK_NOT_YOU = /^(\/btw\b|Agent "|Stop what you do with agent|You were moved|You can't reach agent)/;
setInterval(() => {
  // (Also a one-time one a session listed in chat: it goes only when a later answer no longer lists it, so that
  // session is asked again once it has worked since, as when you wrote to it.)
  const links = ckLinks().filter((l) => !l.cant && (l.kind === "ongoing" || (l.chat && l.kind === "once"))), d = ckData();
  let save = false;
  for (const s of ckAgents()) {
    if (!links.some((l) => l.a === s.id || l.b === s.id)) continue;
    const e = d.get(s.id) || {}, info = live[s.id], typed = info?.typedIn || [];
    const newest = Math.max(e.userSeen || 0, ...typed.map((x) => x.at));
    if (e.userSeen === undefined) { d.set(s.id, Object.assign(e, { userSeen: newest })); save = true; continue; }
    const once = links.filter((l) => l.chat && l.kind === "once" && l.by === s.id);
    const worked = once.length > 0 && (info?.lastReply || 0) > Math.max(e.recheckAt || 0, ...once.map((l) => l.at));
    if ((newest <= e.userSeen && !worked) || ckActive(e) || !ckMine(s.id) || ckOpenAnywhere(s.id) || !FREE.includes(statusOf(s.id))) continue;
    if (Date.now() - (e.recheckAt || 0) < 5 * 60e3) continue;
    if (!(terms.get(s.id)?.alive || (info?.pid && (info.kept || info.joinable)))) continue;
    const agents = ckMsgs(new Set([s.id])).filter((m) => m.b === s.id).map((m) => (m.t || "").slice(0, 40)).filter(Boolean);
    const you = typed.some((x) => x.at > e.userSeen && !CK_NOT_YOU.test(x.t) && !x.t.includes('tmux server "shelf"') && !agents.some((f) => x.t.startsWith(f)));
    Object.assign(e, { userSeen: newest });
    if (you || worked) Object.assign(e, { recheckAt: Date.now(), recheck: true, q: "links", phase: "waiting", askedAt: Date.now(), sentTries: 0 });
    d.set(s.id, e);
    save = true;
  }
  if (save) ckSave();
}, 30e3);

const CK_PHASE = { waiting: "Asks when it is free", asked: "Answering…", outside: "Runs outside Shelf: can't ask it",
  noreply: "No reply", stopped: "Stopped before it replied" };
// What a row or card shows for where its question is: closing its answer's box is not shown (the answer is), nor a box
// left open (the answer, with a note where its time goes).
const ckNote = (e) => (e.q === "links" || e.phase === "closing" || e.phase === "open" ? "" : CK_PHASE[e.phase] ? e.phase : "");
const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
function renderCockpit() {
  if (!cockpitShown()) return;
  const d = ckData();
  const items = ckAgents().map((s) => ({ s, e: d.get(s.id) || {}, st: statusOf(s.id) || "idle" }));
  const sig = JSON.stringify(items.map(({ s, e, st }) => [s.id, s.title, st, st === "done" && bgWork(s.id), e.phase, e.at])) +
    allSessions().reduce((m, x) => [x.peers?.at(-1)?.at, x.typed?.at(-1)?.at, m].reduce((a, b) => ((b || "") > a ? b : a), ""), "") + // the newest message
 ckHidden.size + ckAuto + Math.floor(Date.now() / 30000) + items.map(({ s }) => (live[s.id]?.agents || []).map((a) => a.id + a.st).join()).join() + conns().join(",") + "|" + hosts.filter(ckHostDown).join(",") + ckJobSig(); // a host added or removed, going down or back
  if (sig === ckSig) return;
  ckSig = sig;
  const page = $("cockpit"), dots = $("ck-dots");
  const bar = el("div", "ck-bar");
  const all = el("button", "btn", "Ask all");
  all.title = "Ask each one for its status with /btw, a side question: nothing is added to its conversation (a busy one when it is free)";
  all.disabled = !items.length;
  all.onclick = () => ckAsk(items.map((x) => x.s.id));
  bar.append(el("span", "spacer"), all);
  if (!items.length && !conns().length) { page.replaceChildren(dots, bar, el("div", "ck-empty", "No live sessions or bots.")); window.__ckDots?.start(); return; }
  // The graph already on the page stays in it (taken out and put back, a box being typed in would lose its focus).
  const oldBar = ckG.box?.parentNode === page && page.querySelector(".ck-bar");
  if (oldBar) { oldBar.replaceWith(bar); ckGraph(items); }
  else { page.replaceChildren(dots, bar); page.append(ckGraph(items)); }
  window.__ckDots?.start();
}
// Open a card's session; on another connection, the sidebar switches to it first (as a search match does).
function ckOpen(id) {
  const s = findSession(id), c = s?.host || "";
  if (!s) return;
  if (c !== conn) { lastActive.set(c, id); lastSplit.delete(c); return selectConn(c); } // (it opens it, in its view: not twice, a Cancel asked again)
  if (viewOf(s) !== viewMode) setView(viewOf(s), false); // the sidebar in its view: a bot's in Bots, a chat's in Chats
  if (activeId !== id) openSession(id);
}

// What it said (an answer from an older Shelf had three parts: in one); "" while it loads.
const ckText = (e) => (CK_LOADING.test(e.summary || "") ? "" : e.summary ?? [e.changed, ckNone(e.need) ? "" : "Needs: " + e.need, e.next && "Next: " + e.next].filter(Boolean).join(". "));
// What a session's node shows on hover: its dot and name; how long ago it was asked; what it said.
// A host Shelf can't reach (ssh fails): its node is outlined red and its sessions grey, their status the last one seen.
const ckHostDown = (h) => !!(h && remote.get(h)?.error);
function ckTip(n) {
  ckG.tipFor = n;
  const { s, e, st } = n.info, tip = ckG.tip;
  const head = el("div", "ck-tip-head");
  head.append(statusDot(s.id, st), el("span", "ck-tip-name", s.title));
  const when = e.phase === "open" ? "box open" : e.at ? ago(e.at) : "";
  const text = ckText(e), note = ckNote(e) ? CK_PHASE[ckNote(e)] || "" : e.at ? "" : "Not asked yet";
  tip.replaceChildren(head);
  if (s.bot || when || ckHostDown(s.host)) tip.append(el("div", "ck-tip-sub", [ckHostDown(s.host) && "not connected", s.bot && "bot", when].filter(Boolean).join(" · ")));
  if (e.at && text) tip.append(el("div", "ck-tip-sum", text));
  if (note) tip.append(el("div", "ck-tip-sum ck-note", note));
  ckTipPlace(n.x, n.y, n.r);
}
// Beside a point (a node: r its size): on its right, or its left when there is no room; kept inside the graph.
function ckTipPlace(cx, cy, r) {
  const tip = ckG.tip;
  tip.classList.remove("hidden");
  const W = tip.offsetWidth, H = tip.offsetHeight;
  let x = cx + r + 14;
  if (x + W > ckG.w - 8) x = Math.max(8, cx - r - 14 - W);
  tip.style.left = x + "px";
  tip.style.top = Math.min(ckG.h - H - 8, Math.max(8, cy - 24)) + "px";
}
// What an arrow shows on hover: who wrote to whom, when, and the last message.
function ckEdgeTip(ed) {
  ckG.tipFor = ed;
  const a = ckG.nodes.get(ed.a), b = ckG.nodes.get(ed.b);
  if (!a?.info || !b?.info) return;
  const head = el("div", "ck-tip-head");
  head.append(el("span", "ck-tip-name", `${a.info.s.title} → ${b.info.s.title}`));
  ckG.tip.replaceChildren(head);
  if (ed.link?.cant) ckG.tip.append(el("div", "ck-tip-sum", `${a.info.s.title} could not reach ${b.info.s.title}` + (ed.link.why ? `: ${ed.link.why}` : ".")));
  else if (ed.link?.via === "window" && ed.link.ok) ckG.tip.append(el("div", "ck-tip-sub ck-tip-sub0", `${a.info.s.title} can't reach ${b.info.s.title}: it answers in its own window, and ${b.info.s.title} reads it there: ${ed.link.words} · click to remove`));
  else if (ed.link) ckG.tip.append(el("div", "ck-tip-sub ck-tip-sub0", `Connected${ed.link.chat ? " in chat" : ""}${ed.link.kind === "once" ? " (one time)" : ed.link.kind ? " (ongoing)" : ""}${ed.link.ok || ed.link.chat ? "" : ", not confirmed yet"}: ${ed.link.words} · click to remove`));
  if (ed.count) ckG.tip.append(el("div", "ck-tip-sub ck-tip-sub0", (ed.count > 1 ? `${ed.count} messages · last ` : "") + ago(ed.at)), el("div", "ck-tip-sum", ed.t));
  ckTipPlace((a.x + b.x) / 2, (a.y + b.y) / 2, 4);
}
const ckTipHide = () => { ckG.tip?.classList.add("hidden"); ckG.tipFor = null; };
const ckTipGone = (x) => { if (ckG.tipFor === x) ckTipHide(); }; // (its arrow or node removed while the tip showed)

// ---------- cockpit: scheduled jobs ----------
// Claude's durable scheduled jobs (CronCreate, durable): read from each session folder's .claude/scheduled_tasks.json
// (see durable-jobs in main.js), on this Mac every 10 s while the Cockpit shows, and on hosts with their listing.
let ckLocalJobs = [];
async function ckReadJobs() {
  if (!cockpitShown()) return;
  const folders = [...new Set(allSessions().filter((s) => !s.host && s.cwd).map((s) => s.cwd))];
  try { ckLocalJobs = await window.api.durableJobs(folders); } catch { return; }
  renderCockpit();
}
setInterval(ckReadJobs, 10000);
// And session-only ones (CronCreate, not durable), from each session's transcript (see cronJobs in main.js): they run while
// it runs, and come back when it is opened again (resumed) within their time ("temp").
const ckTempLive = (j) => (j.recurring ? Date.now() - j.createdAt < 7 * 24 * 3600 * 1000 : j.next >= Date.now());
const ckJobList = () => [...ckLocalJobs.map((j) => ({ ...j, host: "" })), ...[...remote].flatMap(([h, r]) => (r.jobs || []).map((j) => ({ ...j, host: h }))),
  ...allSessions().filter((s) => !s.archived && s.jobs).flatMap((s) => s.jobs.filter(ckTempLive).map((j) => ({ ...j, host: s.host || "", session: sidOf(s), file: "", temp: true })))];
const ckJobSig = () => ckJobList().map((j) => j.host + j.id + j.cron + j.session).join(",");
// A cron field's values: "*", "*/n", "a-b", "a-b/n", "a,b", numbers.
function cronField(f, lo, hi) {
  const out = new Set();
  for (const part of String(f).split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const a = m[1] === "*" ? lo : Number(m[2]), b = m[1] === "*" ? hi : m[3] !== undefined ? Number(m[3]) : m[4] ? hi : a, step = Number(m[4] || 1);
    if (!(step >= 1)) return null; // ("*/0": no values, not an endless loop)
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}
// When a cron expression next runs after `from` (local time), or null. Claude can start a recurring one up to 30 minutes
// late (seen in its own words), so this is when it is due.
function cronNext(expr, from = Date.now()) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, ho, dom, mo, dow] = [cronField(f[0], 0, 59), cronField(f[1], 0, 23), cronField(f[2], 1, 31), cronField(f[3], 1, 12), cronField(f[4], 0, 7)];
  if (!mi || !ho || !dom || !mo || !dow) return null;
  if (dow.has(7)) dow.add(0);
  const anyDom = f[2] === "*", anyDow = f[4] === "*";
  const d = new Date(from); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const dayOk = anyDom && anyDow ? true : anyDom ? dow.has(d.getDay()) : anyDow ? dom.has(d.getDate()) : dom.has(d.getDate()) || dow.has(d.getDay());
    if (!mo.has(d.getMonth() + 1) || !dayOk) { d.setHours(24, 0, 0, 0); continue; }
    if (!ho.has(d.getHours())) { d.setMinutes(60, 0, 0); continue; }
    if (mi.has(d.getMinutes())) return d.getTime();
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const hm = (h, m) => `${h}:${String(m).padStart(2, "0")}`;
// When it runs, short (in its node): "daily 9:00", "hourly :13", "every 15 min", "weekdays 9:00", "Mon 9:00",
// "once Nov 15 9:00"; else the cron expression.
function cronShort(expr, recurring = true) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) return String(expr);
  const [mi, ho, dom, mo, dow] = f, n = (x) => /^\d+$/.test(x);
  if (!recurring && n(mi) && n(ho) && n(dom) && n(mo)) return `once ${MONTHS[mo - 1] || mo} ${dom} ${hm(ho, mi)}`;
  if (/^\*\/\d+$/.test(mi) && ho === "*" && dom === "*" && mo === "*" && dow === "*") return `every ${mi.slice(2)} min`;
  if (n(mi) && ho === "*" && dom === "*" && mo === "*" && dow === "*") return `hourly :${mi.padStart(2, "0")}`;
  if (n(mi) && /^\*\/\d+$/.test(ho) && dom === "*" && mo === "*" && dow === "*") return `every ${ho.slice(2)} h`;
  if (n(mi) && n(ho) && dom === "*" && mo === "*") {
    if (dow === "*") return `daily ${hm(ho, mi)}`;
    if (dow === "1-5") return `weekdays ${hm(ho, mi)}`;
    if (n(dow)) return `${DAYS[dow % 7]} ${hm(ho, mi)}`;
  }
  if (n(mi) && n(ho) && n(dom) && mo === "*" && dow === "*") return `monthly ${dom}, ${hm(ho, mi)}`;
  // Every n hours between two hours ("17 9-17/2 * * *"), or at a few hours ("0 9,13,17 * * *"): how often, short.
  const hr = /^(\d+)-(\d+)\/(\d+)$/.exec(ho);
  if (n(mi) && hr && dom === "*" && mo === "*") return `${hr[3]}h, ${hr[1]}–${hr[2]}` + (dow === "1-5" ? " wkdays" : "");
  if (n(mi) && /^\d+(,\d+)+$/.test(ho) && dom === "*" && mo === "*") return `${ho.split(",").length}× a day` + (dow === "1-5" ? " wkdays" : "");
  if (/^\*\/\d+$/.test(mi) && dom === "*" && mo === "*") return `every ${mi.slice(2)} min`;
  return "custom";
}
const inTime = (t) => { const m = Math.round((t - Date.now()) / 60000); return m < 1 ? "now" : m < 60 ? `in ${m}m` : m < 1440 ? `in ${Math.round(m / 60)}h` : `in ${Math.round(m / 1440)}d`; };
// On hover: when it runs, next, what it does, where; and whether its session runs.
function ckJobTip(n) {
  ckG.tipFor = n;
  const j = n.job, tip = ckG.tip, next = cronNext(j.cron);
  const head = el("div", "ck-tip-head");
  head.append(el("span", "ck-tip-name", "Scheduled: " + cronShort(j.cron, j.recurring)));
  tip.replaceChildren(head, el("div", "ck-tip-sub", [j.temp ? "session only" : "", j.recurring ? "repeats" : "one time", next ? "next " + inTime(next) : "", "cron " + j.cron, j.host ? hostLabel(j.host) : ""].filter(Boolean).join(" · ")));
  if (j.prompt) tip.append(el("div", "ck-tip-sum", j.prompt.length > 300 ? j.prompt.slice(0, 299) + "…" : j.prompt));
  const owner = findSession(j.host ? `${j.host}::${j.session}` : j.session);
  tip.append(el("div", "ck-tip-sum ck-note", n.owner ? `Runs in ${owner?.title || "its session"}`
    : j.temp ? `Its session does not run: comes back when you open ${owner?.title || "it"}`
    : `${j.session ? "Its session was deleted" : "No session made it"}: right-click to delete it`));
  ckTipPlace(n.x, n.y, n.r);
}
// On hover: a sub-agent's type, how it runs, for how long, its model; what it was asked; its last step; its session.
function ckAgentTip(n) {
  ckG.tipFor = n;
  const a = n.agent, tip = ckG.tip, head = el("div", "ck-tip-head"), mins = Math.max(0, Math.round(((a.endAt || Date.now()) - a.at) / 60000));
  head.append(el("span", "ck-tip-name", a.type));
  const model = a.model.replace(/^.*claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2").replace(/^./, (x) => x.toUpperCase());
  tip.replaceChildren(head, el("div", "ck-tip-sub", [a.bg ? "background" : "foreground", a.st === "running" ? `running ${mins}m` : a.st === "done" ? `done after ${mins}m` : "failed or stopped", model].filter(Boolean).join(" · ")));
  if (a.desc) tip.append(el("div", "ck-tip-sum", a.desc));
  if (a.last) tip.append(el("div", "ck-tip-sum ck-note", "Now: " + a.last));
  tip.append(el("div", "ck-tip-sum ck-note", "From " + (findSession(a.of)?.title || "its session")));
  ckTipPlace(n.x, n.y, n.r);
}
// Right-click: a job whose session does not run can be deleted (taken out of its file, after you confirm).
function ckJobMenu(ev, n) {
  ckTipHide();
  const j = n.job;
  showMenu(ev, [n.owner || j.temp ? { info: n.owner ? "Its session runs: ask it there to delete this job" : "Session only: open its session and ask it there to delete this job" } : { label: "Delete scheduled job…", danger: true, run: async () => {
    if (!confirm(`Delete the scheduled job "${cronShort(j.cron, j.recurring)}" from ${j.file}?\n\n${(j.prompt || "").slice(0, 200)}`)) return;
    if (!(await window.api.durableJobDelete(j.host, j.file, j.id))) return alert(`Shelf could not delete it from ${j.file}.`);
    if (j.host) pollHost(j.host); else ckReadJobs();
  } }]);
}
// It ran: what it does was typed into its session (see typedIn in main.js): a dot along its line to the session.
setInterval(() => {
  if (!cockpitShown()) return;
  for (const n of ckG.nodes.values()) {
    if (!n.job || !n.owner || !n.line) continue;
    const last = (live[n.owner]?.typedIn || []).filter((x) => x.t && n.job.prompt && x.t.startsWith(n.job.prompt.slice(0, 40))).at(-1);
    if (n.fired === undefined) { n.fired = last?.at || 0; continue; } // (where it was when the Cockpit first looked)
    if (last && last.at > n.fired) { n.fired = last.at; ckPulse({ path: n.line, line: true, back: true }); } // (from the job to its session)
  }
}, 2000);

// ---------- cockpit graph ----------
// The Cockpit, a graph: a node per host, linked to a node per session on it, colored as its
// status dot, with a grey ring while it has work in the background; an arrow from a session to one it wrote to. Hover: what it said; a click: its session. A node
// dragged stays where it is dropped, until a node comes or goes.
const svgEl = (tag, attrs = {}) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  return e;
};
const ckG = { box: null, svg: null, links: null, arrows: null, nodesG: null, nodes: new Map(), edges: new Map(), gone: new Map(), w: 800, h: 500, heat: 0, raf: 0, drag: null, scale: 1 };
// The nodes' size (and the room the layout gives them) for the space there is: smaller when the page is small for how
// many there are, down to 60%; back to full size when there is room.
function ckRescale() {
  let need = 0;
  for (const n of ckG.nodes.values()) need += Math.PI * (n.r0 + 45) ** 2;
  // (With room to spare, a little bigger: as one ⌘+, ×1.095.)
  const s = Math.max(0.6, Math.min(1.095, Math.sqrt((ckG.w * ckG.h * 0.45) / (need || 1))));
  if (Math.abs(s - ckG.scale) < 0.01) return;
  ckG.scale = s;
  for (const n of ckG.nodes.values()) { n.r = n.r0 * s; n.inner.setAttribute("transform", `scale(${s.toFixed(3)})`); }
  ckHeat(0.5);
}
// An arrow between sessions: green for a minute after their last message, then dim and dotted for 5 more, then gone.
const CK_RECENT_MS = 60e3, CK_TALK_MS = CK_RECENT_MS + 5 * 60e3;
const CK_LINK_WAIT_MS = 10 * 60e3; // a one-time connection that is not used goes after this
const CK_CANT_MS = 5 * 60e3; // a red one (it can't work) goes after this
function ckGraph(items) {
  if (!ckG.box) {
    ckG.box = el("div", "ck-graph");
    ckG.svg = svgEl("svg");
    ckG.links = svgEl("g");
    ckG.nodesG = svgEl("g");
    ckG.arrows = svgEl("g");
    const defs = svgEl("defs"), mk = svgEl("marker", { id: "ckg-head", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" });
    mk.append(svgEl("path", { d: "M0,0 L10,5 L0,10 z", class: "ckg-head" }));
    const mk3 = svgEl("marker", { id: "ckg-head-new", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" });
    mk3.append(svgEl("path", { d: "M0,0 L10,5 L0,10 z", class: "ckg-head-new" }));
    const mk4 = svgEl("marker", { id: "ckg-head-link", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" });
    mk4.append(svgEl("path", { d: "M0,0 L10,5 L0,10 z", class: "ckg-head-link" }));
    const mk2 = svgEl("marker", { id: "ckg-head-old", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" });
    mk2.append(svgEl("path", { d: "M0,0 L10,5 L0,10 z", class: "ckg-head-old" }));
    const mk5 = svgEl("marker", { id: "ckg-head-cant", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" });
    mk5.append(svgEl("path", { d: "M0,0 L10,5 L0,10 z", class: "ckg-head-cant" }));
    const mk6 = svgEl("marker", { id: "ckg-head-ok", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" });
    mk6.append(svgEl("path", { d: "M0,0 L10,5 L0,10 z", class: "ckg-head-ok" }));
    const mk7 = svgEl("marker", { id: "ckg-head-window", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" });
    mk7.append(svgEl("path", { d: "M0,0 L10,5 L0,10 z", class: "ckg-head-window" }));
    defs.append(mk, mk2, mk3, mk4, mk5, mk6, mk7);
    ckG.svg.append(defs, ckG.links, ckG.arrows, ckG.nodesG);
    ckG.tip = el("div", "ck-tip hidden");
    ckG.box.append(ckG.svg, ckG.tip);
    new ResizeObserver(() => {
      const r = ckG.box.getBoundingClientRect();
      if (!r.width) return;
      ckG.w = r.width; ckG.h = r.height;
      ckG.svg.setAttribute("viewBox", `0 0 ${r.width} ${r.height}`);
      ckRescale();
      ckHeat(0.5);
    }).observe(ckG.box);
    ckG.svg.addEventListener("pointermove", ckDragMove);
    ckG.svg.addEventListener("pointerup", ckDragEnd);
    ckG.svg.addEventListener("pointercancel", () => {
      ckG.drag = null; ckG.link?.line.remove(); ckG.link = null;
      for (const m of ckG.nodes.values()) m.g.classList.remove("target"); // (the outline of the one it was over)
    });
    ckG.svg.addEventListener("pointerleave", ckTipHide);
  }
  if (!ckG.box.isConnected) { const p = $("cockpit"); ckG.w = Math.max(320, p.clientWidth - 46); ckG.h = Math.max(320, p.clientHeight - 82); }
  const talk = ckTalks(items), before = new Set(ckG.nodes.keys());
  // Every connection of this workspace (This Mac, each host), with live sessions or not; then any host a session is on.
  const want = new Set(), hosts = [...new Set([...conns(), ...items.map((x) => x.s.host || "")])];
  ckG.late = ckG.nodes.size > 0; // the graph already shows (see ckNode)
  hosts.forEach((h, i) => {
    // A new host starts on a circle around the middle, apart from the others (so their sessions do not tangle).
    const a = (i / hosts.length) * Math.PI * 2 - Math.PI / 2, far = hosts.length > 1 ? Math.min(ckG.w, ckG.h) * 0.3 : 0;
    want.add("host:" + h);
    ckNode("host:" + h, { host: true, label: h ? hostLabel(h) : "Local", tip: (h || "Local") + (ckHostDown(h) ? " (not connected)" : ""),
      cls: "host" + (ckHostDown(h) ? " down" : ""), r: 40,
      at: { x: ckG.w / 2 + Math.cos(a) * far * 1.3, y: ckG.h / 2 + Math.sin(a) * far } });
  });
  for (const { s, e, st } of items) {
    want.add(s.id);
    // A ring: finished, with work still running in the background (agents, shells, monitors, scheduled jobs), as the
    // sidebar's small badge on a blue dot. Not on one working.
    ckNode(s.id, { parent: "host:" + (s.host || ""), label: s.title, info: { s, e, st }, r: 30, kind: s.chat ? "chat" : s.bot ? "bot" : "",
      cls: "ses " + st + (st === "done" && bgWork(s.id) ? " bg" : "") + (ckHostDown(s.host) ? " stale" : "") });
  }
  // Scheduled jobs (durable, and session-only: "temp", a dashed ring): a node each (a clock and when it runs), by its host, linked to its session while that runs;
  // greyed while it does not (see ckJobs).
  const shown = new Set(items.map((x) => x.s.id));
  for (const j of ckJobList()) {
    const id = "job:" + j.host + ":" + j.file + ":" + j.id, owner = j.session ? (j.host ? `${j.host}::${j.session}` : j.session) : "";
    if (!hosts.includes(j.host)) continue; // (its host not shown: no sessions there)
    // Its session there, running or not, but not on the map: not shown (it belongs to that session, not its host). Only
    // one whose session is gone (deleted: a durable job stays in its file) hangs off its host.
    if (owner && !shown.has(owner) && findSession(owner)) continue;
    want.add(id);
    ckNode(id, { parent: shown.has(owner) ? owner : "host:" + j.host, label: cronShort(j.cron, j.recurring).replace(/(\d) (h|min)\b/, "$1$2"), job: j, owner: shown.has(owner) ? owner : "", r: 21,
      cls: "job" + (shown.has(owner) ? "" : " off") + (j.temp ? " temp" : "") }); // ("off": not "idle", a session status)
  }
  // Sub-agents: a small node each by its session (a session's prompt icon, its type under it): running (a green ring
  // that pulses), done (blue, for a minute) or failed (red, for 5). All of them, no limit. (Sessions on this Mac: see
  // subagentsOf in main.js.)
  for (const { s } of items) for (const a of live[s.id]?.agents || []) {
    const id = "agent:" + s.id + ":" + a.id;
    want.add(id);
    ckNode(id, { parent: s.id, label: a.type, agent: { ...a, of: s.id }, r: 14, cls: "agent " + a.st });
  }
  // One that goes: where it was is kept a while, by its session's ID, so the same session moved to another host (a
  // new key there) starts there and goes over to its new host, not in the middle (see ckNode).
  for (const [id, n] of ckG.nodes) if (!want.has(id)) {
    if (!n.host && !n.sat) ckG.gone.set(id.split("::").pop(), { x: n.x, y: n.y, at: Date.now() });
    ckTipGone(n); n.g.remove(); n.line?.remove(); n.sline?.remove(); ckG.nodes.delete(id);
  }
  // When one comes or goes, all make room again, gently: the ones there stay about where they are (at full heat they
  // jumped, up to 30 px a frame, which showed as a flicker). When the Cockpit opens, all are laid out at full heat.
  const changed = want.size !== before.size || [...want].some((id) => !before.has(id));
  if (changed) for (const n of ckG.nodes.values()) n.fixed = false;
  ckRescale();
  ckEdges(talk.edges);
  // Opened (or opened again): laid out from a good start before it shows; then only settled.
  if (!before.size || ckG.replan) { ckG.replan = false; ckPlan(); ckHeat(0.15); }
  else ckHeat(changed ? 0.35 : 0.15);
  return ckG.box;
}
function ckNode(id, o) {
  let n = ckG.nodes.get(id);
  if (!n) {
    // One that comes while the graph shows starts in the middle (a host) or by its host (a session) and moves out to its
    // place, as all of them do when the Cockpit opens.
    const p = o.parent && ckG.nodes.get(o.parent), a = Math.random() * Math.PI * 2, late = ckG.late, out = late ? 12 : 80;
    const at = o.at && !late ? o.at : { x: ckG.w / 2 + Math.cos(a) * 20, y: ckG.h / 2 + Math.sin(a) * 20 };
    // The same session moved from another host: where its node is (still there, as it goes in this same drawing)
    // or was. It starts there, as it is, and goes over to its new host.
    const sid = movedFrom.get(id.split("::").pop()); // (a moved copy: the original's Claude ID)
    const twin = sid && !o.host && [...ckG.nodes.values()].find((m) => !m.host && m.id !== id && m.id.split("::").pop() === sid);
    const was = twin ? { x: twin.x, y: twin.y, at: Date.now() } : sid && !o.host && ckG.gone.get(sid);
    if (was) ckG.gone.delete(sid);
    n = { id, vx: 0, vy: 0, fixed: false,
      x: was && Date.now() - was.at < 5 * 60e3 ? was.x : p ? p.x + Math.cos(a) * out : at.x,
      y: was && Date.now() - was.at < 5 * 60e3 ? was.y : p ? p.y + Math.sin(a) * out : at.y };
    ckG.nodes.set(id, n);
    n.g = svgEl("g");
    n.tip = svgEl("title");
    n.ring = svgEl("circle", { class: "ckg-ring" });
    n.c = svgEl("circle", { class: "ckg-c" });
    n.t = svgEl("text", { "text-anchor": "middle" });
    const grow = svgEl("g", was ? {} : { class: "ckg-grow" }); // grows in, once (a moved one is there already)
    grow.addEventListener("animationend", () => grow.removeAttribute("class"), { once: true });
    grow.append(n.ring, n.c, n.t);
    // A small icon above its text: a clock (a job), a server (a host, This Mac too), a prompt (a session),
    // a speech bubble (a chat) or a robot (a bot), as the sidebar's.
    const icon = o.job ? [["circle", { r: 4.2 }], ["path", { d: "M0,-2.3 V0 L1.7,1.2" }]]
      : o.host ? [["rect", { x: -5.5, y: -5, width: 11, height: 4.4, rx: 1 }], ["rect", { x: -5.5, y: 0.6, width: 11, height: 4.4, rx: 1 }], ["path", { d: "M-3.3,-2.8 h0.01 M-3.3,2.8 h0.01" }]]
      : o.kind === "chat" ? [["path", { d: "M-5.5,-4 h11 v6.5 h-6 l-3,2.5 v-2.5 h-2 z" }]]
      : o.kind === "bot" ? [["rect", { x: -5, y: -3, width: 10, height: 7.5, rx: 1.5 }], ["path", { d: "M0,-3 V-5.5 M-2.2,0.5 h0.01 M2.2,0.5 h0.01" }]]
      : [["path", { d: "M-5,-3 L-2,0 L-5,3 M0,3.5 H5" }]];
    // (A session's at the top inside its circle, so its name has room for three lines.)
    const ic = svgEl("g", { class: "ckg-icon", transform: `translate(0,${o.host ? -12 : o.job ? -8 : o.agent ? 0 : -o.r + 8})` });
    for (const [tag, a] of icon) ic.append(svgEl(tag, a));
    grow.append(ic);
    n.t.setAttribute("transform", `translate(0,${o.job ? 4 : o.host ? 5 : o.agent ? o.r + 11 : 3})`); // (a sub-agent's type: under it)
    n.inner = svgEl("g", { transform: `scale(${ckG.scale})` }); // its size (see ckRescale); grow scales in it
    n.inner.append(grow);
    n.g.append(n.tip, n.inner);
    n.g.addEventListener("pointerdown", (ev) => ckDragStart(ev, n));
    n.g.addEventListener("contextmenu", (ev) => { ev.preventDefault(); if (n.job) ckJobMenu(ev, n); else if (!n.host && n.info) ckMenu(ev, n.info.s); });
    n.g.addEventListener("pointerenter", () => { if (ckG.drag) return; if (n.job) ckJobTip(n); else if (n.agent) ckAgentTip(n); else if (n.info) ckTip(n); });
    n.g.addEventListener("pointerleave", ckTipHide);
    ckG.nodesG.append(n.g);
    // (A job's line: it belongs there, so no arrowhead: arrows are messages.)
    if (o.parent) { n.line = svgEl("line", o.job ? { class: "ckg-link job" } : o.agent ? { class: "ckg-link agent" } : { class: "ckg-link", "marker-end": "url(#ckg-head)" }); ckG.links.append(n.line); }
  }
  Object.assign(n, { parent: o.parent, host: !!o.host, r0: o.r, r: o.r * ckG.scale, info: o.info, job: o.job || null, owner: o.owner || "", agent: o.agent || null, sat: !!(o.job || o.agent) });
  if (n.agent) n.line?.setAttribute("class", "ckg-link agent " + n.agent.st);
  n.g.setAttribute("class", "ckg-node " + o.cls);
  n.c.setAttribute("r", o.r);
  n.ring.setAttribute("r", o.r + 5);
  n.tip.textContent = o.tip || ""; // a host's; a session's shows on hover (ckTip)
  if (n.label !== o.label) { n.label = o.label; ckLabel(n.t, o.label, o.host ? 11 : o.job ? 9 : o.agent ? 20 : 11, o.agent ? 1 : o.host || o.job ? 2 : 3); }
}
// Who wrote to whom (Claude's SendMessage; see peerMsgs in main.js) in the last 30 minutes, both still running (one that
// has ended goes, with its arrows): { edges: Map "from>to" -> { a, b, at, t, count } }. The writer is found by its session ID (same host,
// then any), else by its name (Claude writes only the name now): a live one first, then one on the reader's host.
// Every message between two sessions Shelf knows of (see peerMsgs and typedMsgs in main.js), however old: { a: the
// writer, b: the reader, at, t: its text }. liveIds: the sessions shown, preferred when a name or ID fits several.
function ckMsgs(liveIds) {
  const all = allSessions().filter((x) => !x.archived && !x.chat), byId = new Map(all.map((x) => [x.id, x])), out = [];
  const writer = (p, r) => {
    if (p.s) {
      const id = r.host ? `${r.host}::${p.s}` : p.s;
      if (byId.has(id)) return id;
      const x = all.find((y) => (y.sid || y.id) === p.s);
      if (x) return x.id;
    }
    const named = all.filter((x) => x.title === p.n || (p.f && p.f.startsWith(x.title + " [")));
    return (named.find((x) => liveIds.has(x.id)) || named.find((x) => (x.host || "") === (r.host || "")) || named[0])?.id;
  };
  for (const r of all) {
    for (const p of r.peers || []) {
      const from = writer(p, r);
      if (from && from !== r.id) out.push({ a: from, b: r.id, at: Date.parse(p.at), t: p.t });
    }
    // Text it typed into another's terminal (an agent on another machine: see typedMsgs in main.js).
    for (const p of r.typed || []) {
      // The one with that ID: a session moved between this Mac and a host keeps it, so a running one first, then
      // one on another host than this (it types over ssh), then any.
      const cands = all.filter((x) => (x.sid || x.id) === p.to);
      const to = (cands.find((x) => liveIds.has(x.id)) || cands.find((x) => (x.host || "") !== (r.host || "")) || cands[0])?.id;
      if (to && to !== r.id) out.push({ a: r.id, b: to, at: Date.parse(p.at), t: p.t || "(typed into its terminal)" });
    }
  }
  return out;
}
function ckTalks(items) {
  const now = Date.now(), liveIds = new Set(items.map((x) => x.s.id)), edges = new Map();
  for (const m of ckMsgs(liveIds)) {
    if (!(now - m.at < CK_TALK_MS) || !liveIds.has(m.a) || !liveIds.has(m.b)) continue;
    const k = m.a + ">" + m.b, ed = edges.get(k);
    if (!ed) edges.set(k, { a: m.a, b: m.b, at: m.at, t: m.t, count: 1 });
    else { ed.count++; if (m.at >= ed.at) Object.assign(ed, { at: m.at, t: m.t }); }
  }
  // Connections you made (⌘-drag: see ckConnect), both running. An ongoing one until removed; a one-time one until it
  // is done (from then on a plain talk arrow, if they talked). Also ongoing ones the sessions made in chat (see
  // ckChatLinks), unless you made one the same way between the two.
  // Confirmed (ok: drawn solid or dashed, else dotted): once a message went that way since it was made, or Haiku read
  // that it reached the other (see ckReach). One they made in chat is confirmed already (see ckEdges).
  const done = [], seen = [], links = ckLinks(), made = new Set(links.filter((l) => !l.chat).map((l) => l.a + ">" + l.b));
  for (const l of links) {
    if (!liveIds.has(l.a) || !liveIds.has(l.b) || (l.chat && made.has(l.a + ">" + l.b))) continue;
    const k = l.a + ">" + l.b, ed = edges.get(k);
    if (!l.ok && !l.cant && ed && ed.at > l.at) { l.ok = true; seen.push(l); }
    // Still waiting for A to reach B after its 15 minutes (Shelf quit meanwhile, say): B was never told, so it goes.
    if (l.waitA && now - l.at > 16 * 60e3 && !ckAfter.has(l.b + ">" + l.a)) { done.push(l); continue; }
    // A one-time one is done once B answered A (a message B to A after A wrote to it), or A is free 2 minutes after it
    // last wrote to B (an ask that needs no answer), or A answered after being told and is free 2 minutes on (it can
    // reach B other ways, such as reading its screen), or after 10 minutes. Until then it shows (dashed once
    // confirmed). With no answer from Haiku in 2 minutes (or made before it was asked): once.
    if (l.cant) { if (now - (l.cantAt || l.at) > CK_CANT_MS) done.push(l); else edges.set(k, { ...(ed || { a: l.a, b: l.b, at: 0, t: "", count: 0 }), link: l }); continue; }
    const kind = l.kind || (now - l.at > 2 * 60e3 ? "once" : null);
    const checking = l.checking && now - l.checking < 15 * 60e3; // whether it reached B: not known yet (see ckReach)
    const free = statusOf(l.a) !== "working", wrote = ed && ed.at > l.at ? ed.at : 0, back = edges.get(l.b + ">" + l.a);
    const replied = !!wrote && ((!!back && back.at > wrote) || l.reply === false); // (only information for B: done once sent)
    const quiet = !!wrote && free && now - wrote > 2 * 60e3;
    const answered = !checking && (live[l.a]?.lastReply || 0) > l.at + 3000 && free && now - l.at > 2 * 60e3;
    if (kind === "once" && !l.chat && (replied || quiet || answered || now - l.at > CK_LINK_WAIT_MS)) { done.push(l); continue; }
    if (ed) ed.link = l;
    else edges.set(k, { a: l.a, b: l.b, at: 0, t: "", count: 0, link: l });
  }
  const same = (l) => (x) => x.a === l.a && x.b === l.b && x.at === l.at;
  for (const l of done) ckPairEnded(l.a, l.b);
  if (done.length || seen.length) try {
    localStorage.setItem(ckLinksKey(), JSON.stringify(ckLinks().filter((l) => !done.some(same(l))).map((l) => (seen.some(same(l)) ? { ...l, ok: true } : l))));
  } catch {}
  return { edges };
}
// The arrows of ckTalks. Drawn again when one of them is due to change (green to dotted, or gone).
let ckEdgeTimer = 0;
function ckEdges(want) {
  const now = Date.now();
  clearTimeout(ckEdgeTimer);
  const due = Math.min(...[...want.values()].filter((w) => w.at).flatMap((w) => [w.at + CK_RECENT_MS, w.at + CK_TALK_MS]).filter((t) => t > now));
  if (due < Infinity) ckEdgeTimer = setTimeout(() => { ckSig = ""; renderCockpit(); }, due - now + 50);
  for (const [k, ed] of ckG.edges) if (!want.has(k)) { ckTipGone(ed); ed.g.remove(); ckG.edges.delete(k); }
  for (const [k, w] of want) {
    let ed = ckG.edges.get(k);
    if (!ed) {
      ed = { g: svgEl("g", { class: "ckg-talk" }), path: svgEl("path", { class: "ckg-arrow", "marker-end": "url(#ckg-head)" }), hit: svgEl("path", { class: "ckg-hit" }) };
      ed.g.append(ed.path, ed.hit);
      ed.hit.addEventListener("pointerenter", () => ckEdgeTip(ckG.edges.get(k)));
      ed.hit.addEventListener("click", () => { const e = ckG.edges.get(k); if (e?.link) ckLinkBox(e); });
      ed.hit.addEventListener("pointerleave", ckTipHide);
      ckG.arrows.append(ed.g);
      ckG.edges.set(k, ed);
    }
    Object.assign(ed, { link: null }, w);
    // Grey for a minute after they talk; then dim and dotted, or for a connection you made, light grey until removed.
    const fresh = now - w.at < CK_RECENT_MS, cls = w.link?.cant ? "cant" : w.link ? "link" : fresh ? "new" : "old"; // (a connection keeps its look while they talk)
    // Not confirmed yet yellow and dotted; then blue (purple through a window): a one-time one dashed, an ongoing one solid.
    const ok = cls === "link" && (w.link.ok || w.link.chat); // (one they made in chat: they said so)
    const win = ok && w.link.via === "window"; // (purple: the other side reads its window, see ckTellA)
    ed.path.setAttribute("class", "ckg-arrow " + cls + (cls !== "link" ? "" : !ok ? " wait" : w.link.kind !== "ongoing" ? " ok once" : " ok") + (win ? " window" : ""));
    ed.path.setAttribute("marker-end", `url(#ckg-head-${win ? "window" : ok ? "ok" : cls})`);
    // A new message that way (in the last 10 s): a dot goes along the arrow once, from the writer to the reader.
    if (w.at && w.at > (ed.pulsed || 0)) { if (now - w.at < 10e3) ckPulse(ed); ed.pulsed = w.at; }
    ed.hit.classList.toggle("link", !!w.link);
  }
  ckDrawEdges();
}
// A dot along an arrow, from its start to its end, in 0.9 s (eased); then gone. Follows the arrow if it moves.
function ckPulse(ed) {
  const dot = svgEl("circle", { class: "ckg-pulse", r: 3.2 }), t0 = performance.now();
  ckG.arrows.append(dot);
  const step = (t) => {
    const p = Math.min(1, (t - t0) / 900), e = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2;
    if (!ed.path.isConnected || p >= 1) return dot.remove();
    const L = ed.path, line = ed.line && ((k) => Number(L.getAttribute(k)));
    const q = ed.back ? 1 - e : e; // (back: from the line's end to its start)
    const pt = line ? { x: line("x1") + (line("x2") - line("x1")) * q, y: line("y1") + (line("y2") - line("y1")) * q } : L.getPointAtLength(L.getTotalLength() * q);
    dot.setAttribute("cx", pt.x.toFixed(1)); dot.setAttribute("cy", pt.y.toFixed(1));
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
// Each arrow from the writer's edge to the reader's: straight when nothing is in the way, else curved around the node
// that most needs room, on the side away from it. Two arrows between the same two sessions bend a little apart.
// (A host's lines to its sessions stay straight.)
function ckDrawEdges() {
  const ns = [...ckG.nodes.values()];
  for (const ed of ckG.edges.values()) {
    const a = ckG.nodes.get(ed.a), b = ckG.nodes.get(ed.b);
    if (!a || !b) continue;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, ux = dx / d, uy = dy / d, nx = -uy, ny = ux;
    let need = 0, side = 1;
    for (const o of ns) {
      if (o === a || o === b) continue;
      const ox = o.x - a.x, oy = o.y - a.y, t = (ox * ux + oy * uy) / d;
      if (t <= 0.05 || t >= 0.95) continue;
      const sd = ox * nx + oy * ny, room = o.r + 18 - Math.abs(sd); // how far the curve must pass it, there
      if (room <= 0) continue;
      const apex = Math.min(d * 0.6, room / (4 * t * (1 - t))); // a curve's offset at t is 4t(1-t) of its middle's
      if (apex > need) { need = apex; side = sd > 0 ? -1 : 1; }
    }
    const h = side * need + (ckG.edges.has(ed.b + ">" + ed.a) ? 12 : 0); // the curve's middle, off the straight line
    const cx = (a.x + b.x) / 2 + nx * 2 * h, cy = (a.y + b.y) / 2 + ny * 2 * h; // its control point
    // Ends on each node's edge, toward the control point (so the arrowhead follows the curve).
    const end = (n, gap) => { const ex = cx - n.x, ey = cy - n.y, e = Math.hypot(ex, ey) || 1; return [n.x + (ex / e) * (n.r + gap), n.y + (ey / e) * (n.r + gap)]; };
    const [x1, y1] = end(a, 6), [x2, y2] = end(b, 7);
    const dd = `M${x1.toFixed(1)},${y1.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`;
    ed.path.setAttribute("d", dd);
    ed.hit.setAttribute("d", dd);
  }
}
// A node's name inside it: up to 2 lines of about per letters, cut with … when longer.
function ckLabel(t, text, per, max = 2) {
  const lines = [""];
  for (const w of text.split(/\s+/)) {
    const cur = lines[lines.length - 1];
    if (!cur) lines[lines.length - 1] = w;
    else if ((cur + " " + w).length <= per) lines[lines.length - 1] = cur + " " + w;
    else lines.push(w);
  }
  const out = lines.slice(0, max).map((l) => (l.length > per ? l.slice(0, per - 1) + "…" : l));
  if (lines.length > max && !out[max - 1].endsWith("…")) out[max - 1] = out[max - 1].slice(0, per - 1) + "…";
  t.replaceChildren(...out.map((l, i) => {
    const sp = svgEl("tspan", { x: 0, dy: i ? "1.15em" : `${(0.35 - (out.length - 1) * 0.575).toFixed(3)}em` }); // (the lines centered)
    sp.textContent = l;
    return sp;
  }));
}
// The layout: nodes push each other apart, each session is pulled to its host, all a little to the middle. It moves
// while "hot" and settles (stops) as it cools.
function ckHeat(h) {
  ckG.heat = Math.max(ckG.heat, h);
  if (!ckG.raf) ckG.raf = requestAnimationFrame(ckGraphTick);
}
// One step of the layout's forces on ns (byId: id -> node; edges: { a, b }, two sessions that talk). still(n): it
// does not move. Used by the graph (ckGraphTick) and to plan a layout before it shows (ckPlan).
function ckStep(ns, byId, edges, heat, still) {
  const { w, h } = ckG, kids = new Map();
  for (const n of ns) if (n.parent) kids.set(n.parent, (kids.get(n.parent) || 0) + 1);
  for (let i = 0; i < ns.length; i++) {
    for (let j = i + 1; j < ns.length; j++) {
      const a = ns[i], b = ns[j];
      let dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
      if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
      const d = Math.sqrt(d2), min = a.r + b.r + 14;
      // (A job and its own session: no push apart, so the job sits close by it, only kept from overlapping.)
      let f = (a.sat && a.parent === b.id) || (b.sat && b.parent === a.id) ? 0 : (7000 * ckG.scale ** 2) / d2;
      if (d < min) f += (min - d) * 0.5;
      if (a.host && b.host) f *= 4;
      // A host pushes away sessions not its own harder, so none sits by another's host with its line across it.
      else if ((a.host && !b.sat && b.parent !== a.id) || (b.host && !a.sat && a.parent !== b.id)) f *= 3;
      a.vx -= (dx / d) * f; a.vy -= (dy / d) * f;
      b.vx += (dx / d) * f; b.vy += (dy / d) * f;
    }
  }
  for (const n of ns) {
    const p = n.parent && byId.get(n.parent);
    if (p) {
      const dx = p.x - n.x, dy = p.y - n.y, d = Math.hypot(dx, dy) || 1, f = (d - (n.sat ? p.r + n.r + 22 * ckG.scale : (130 + 14 * Math.sqrt(kids.get(p.id) || 1)) * ckG.scale)) * 0.04; // (a job or sub-agent close by its session)
      n.vx += (dx / d) * f; n.vy += (dy / d) * f;
      p.vx -= (dx / d) * f * 0.5; p.vy -= (dy / d) * f * 0.5;
    }
    n.vx += (w / 2 - n.x) * 0.004;
    n.vy += (h / 2 - n.y) * 0.004;
  }
  // Two sessions that talk are pulled near each other, so their arrows run beside the host, not across it.
  for (const ed of edges) {
    const a = byId.get(ed.a), b = byId.get(ed.b);
    if (!a || !b) continue;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = (d - (a.r + b.r + 110 * ckG.scale)) * 0.03;
    a.vx += (dx / d) * f; a.vy += (dy / d) * f;
    b.vx -= (dx / d) * f; b.vy -= (dy / d) * f;
  }
  for (const n of ns) {
    if (still(n)) n.vx = n.vy = 0;
    else {
      n.vx *= 0.8; n.vy *= 0.8;
      const sp = Math.hypot(n.vx, n.vy), cap = 30 * heat + 1;
      if (sp > cap) { n.vx *= cap / sp; n.vy *= cap / sp; }
      n.x += n.vx * heat; n.y += n.vy * heat;
    }
    n.x = Math.min(w - n.r - 6, Math.max(n.r + 6, n.x));
    n.y = Math.min(h - n.r - 6, Math.max(n.r + 6, n.y));
  }
}
// The layout when the Cockpit opens: worked out before it shows, from up to 6 starts (the first: each host's sessions
// on its outer side, toward the edge; the others: the hosts turned and the sessions moved a little at random), keeping
// the one with the fewest tangles (see ckTangles). (A layout of forces settles where it starts: from a start where a
// line crosses another, it stayed so. Measured with the same forces, 3 hosts, 9 sessions, 3 jobs, 3 pairs talking:
// tangled 190 times in 300 from one random start; once in 300 so.)
function ckPlan() {
  const { w, h } = ckG, real = [...ckG.nodes.values()], edges = [...ckG.edges.values()].map((e) => ({ a: e.a, b: e.b }));
  const hosts = real.filter((n) => n.host), rest = [...real.filter((n) => !n.host && !n.sat), ...real.filter((n) => n.sat)];
  // Where each was last (shown since Shelf started, else as saved: see ckPlacesSave): hosts start there (the first
  // try exactly, the others moved a little), so a host stays about where it was each time the Cockpit opens.
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(ckPlacesKey())) || {}; } catch {}
  const was = (n) => (n.placed ? { x: n.x, y: n.y } : saved[n.id] ? { x: saved[n.id][0] * w, y: saved[n.id][1] * h } : null);
  const near = (q, k, by) => (k ? { x: q.x + (Math.random() * 2 - 1) * by, y: q.y + (Math.random() * 2 - 1) * by } : q);
  let best = null;
  for (let k = 0; k < 6; k++) {
    const rot = k ? Math.random() * Math.PI * 2 : 0, cp = new Map();
    hosts.forEach((n, i) => {
      const a = (i / hosts.length) * Math.PI * 2 - Math.PI / 2 + rot, far = hosts.length > 1 ? Math.min(w, h) * 0.3 : 0;
      const q = was(n) ? near(was(n), k, Math.min(w, h) * 0.08) : { x: w / 2 + Math.cos(a) * far * 1.3, y: h / 2 + Math.sin(a) * far };
      cp.set(n.id, { id: n.id, host: true, r: n.r, x: q.x, y: q.y, vx: 0, vy: 0 });
    });
    const seen = new Map(), angles = new Map(); // parent -> how many placed by it so far; its sessions' angles
    for (const n of rest) {
      const p = cp.get(n.parent);
      if (!p) continue;
      const m = rest.filter((x) => x.parent === n.parent && x.sat === n.sat).length, i = seen.get(n.parent + n.sat) || 0;
      seen.set(n.parent + n.sat, i + 1);
      // By a host in the middle (This Mac alone, say): all round it, at random angles, at least 55% of an even share apart
      // (so not even, and none on another). Else on its outer side, toward the edge.
      const mid = !n.sat && Math.hypot(p.x - w / 2, p.y - h / 2) < Math.min(w, h) * 0.1;
      if (mid && !angles.has(n.parent)) angles.set(n.parent, ckAngles(m, ((Math.PI * 2) / m) * 0.55));
      const out = Math.hypot(p.x - w / 2, p.y - h / 2) > 1 ? Math.atan2(p.y - h / 2, p.x - w / 2) : -Math.PI / 2;
      const a = mid ? angles.get(n.parent)[i] : out + (i - (m - 1) / 2) * 0.7 + (k ? Math.random() - 0.5 : 0), d = 80 * ckG.scale;
      // (One that was there before, by the same host: where it was, the first try exactly.)
      const q = was(n) && was(real.find((x) => x.id === n.parent) || {}) ? near(was(n), k, 30 * ckG.scale) : { x: p.x + Math.cos(a) * d, y: p.y + Math.sin(a) * d };
      cp.set(n.id, { id: n.id, parent: n.parent, job: n.job, sat: n.sat, r: n.r, x: q.x, y: q.y, vx: 0, vy: 0 });
    }
    const ns = [...cp.values()];
    for (let heat = 1; heat > 0.02; heat *= 0.985) ckStep(ns, cp, edges, heat, () => false);
    const score = ckTangles(cp, edges);
    if (!best || score < best.score) best = { cp, score };
    if (!score) break;
  }
  for (const n of real) { const c = best?.cp.get(n.id); if (c) Object.assign(n, { x: c.x, y: c.y, vx: 0, vy: 0, placed: true }); }
  ckPlacesSave();
}
// Where the hosts and sessions are, kept for the next time the Cockpit opens, also after Shelf restarts (as parts of
// its width and height: the window can be another size then). Saved when the graph settles.
const ckPlacesKey = () => "cockpitPlaces:" + panel.id;
function ckPlacesSave() {
  let o = {};
  try { o = JSON.parse(localStorage.getItem(ckPlacesKey())) || {}; } catch {}
  for (const n of ckG.nodes.values()) if (n.placed && !n.sat) o[n.id] = [+(n.x / ckG.w).toFixed(4), +(n.y / ckG.h).toFixed(4)];
  const keys = Object.keys(o);
  for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete o[k]; // (the last 300)
  try { localStorage.setItem(ckPlacesKey(), JSON.stringify(o)); } catch {}
}
// m random angles all round, each at least gap from the others (tried 100 times; else even, turned at random, each
// moved at random by up to half of what an even share has over gap: still gap apart, and not even. With many
// sessions the tries mostly fail: of 9, 84% of the time).
function ckAngles(m, gap) {
  for (let t = 0; t < 100; t++) {
    const a = [...Array(m)].map(() => Math.random() * Math.PI * 2).sort((x, y) => x - y);
    if (a.every((x, i) => (i ? x - a[i - 1] : x + Math.PI * 2 - a[m - 1]) >= gap)) return a.sort(() => Math.random() - 0.5);
  }
  const share = (Math.PI * 2) / m, slack = Math.max(0, share - gap) / 2, r = Math.random() * Math.PI * 2;
  return [...Array(m)].map((_, i) => r + i * share + (Math.random() * 2 - 1) * slack);
}
// How tangled a layout is: a host's or session's line crossing another line (two that talk may cross each other), and
// a line running through a node not its own.
function ckTangles(byId, edges) {
  const lines = [...[...byId.values()].filter((n) => n.parent).map((n) => [n.parent, n.id, true]), ...edges.map((e) => [e.a, e.b, false])];
  const side = (a, b, c) => Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
  const near = (q, a, b) => { const dx = b.x - a.x, dy = b.y - a.y, t = Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(q.x - a.x - t * dx, q.y - a.y - t * dy); };
  let bad = 0;
  for (let i = 0; i < lines.length; i++) {
    const [a, b, tree] = lines[i], A = byId.get(a), B = byId.get(b);
    if (!A || !B) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const [c, d, tree2] = lines[j], C = byId.get(c), D = byId.get(d);
      if (!C || !D || (!tree && !tree2) || new Set([a, b, c, d]).size < 4) continue;
      if (side(A, B, C) !== side(A, B, D) && side(C, D, A) !== side(C, D, B)) bad++;
    }
    for (const q of byId.values()) if (q.id !== a && q.id !== b && near(q, A, B) < q.r * 0.9) bad++;
  }
  return bad;
}
function ckGraphTick() {
  ckG.raf = 0;
  if (!ckG.box?.isConnected) return;
  const ns = [...ckG.nodes.values()];
  // While a session is dragged, hosts hold still, so one can be dropped on (see ckMoveTarget).
  ckStep(ns, ckG.nodes, [...ckG.edges.values()], ckG.heat, (n) => n.fixed || n === ckG.drag?.n || (n.host && ckG.drag?.moved && !ckG.drag.n.host));
  for (const n of ns) n.g.setAttribute("transform", `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
  for (const n of ns) {
    const p = n.line && ckG.nodes.get(n.parent);
    if (!p) continue;
    // From the host's edge to the session's (its arrowhead there).
    const dx = n.x - p.x, dy = n.y - p.y, d = Math.hypot(dx, dy) || 1, ux = dx / d, uy = dy / d;
    const pts = [p.x + ux * (p.r + 2), p.y + uy * (p.r + 2), n.x - ux * (n.r + 7), n.y - uy * (n.r + 7)];
    ["x1", "y1", "x2", "y2"].forEach((k, i) => n.line.setAttribute(k, pts[i].toFixed(1)));
  }
  ckDrawEdges();
  if (ckG.link) ckLinkDraw();
  if (ckG.pend) ckPendDraw();
  ckG.heat *= 0.985;
  if (ckG.heat > 0.02 || ckG.drag) ckG.raf = requestAnimationFrame(ckGraphTick);
  else { ckG.heat = 0; for (const n of ns) n.placed = true; ckPlacesSave(); }
}
const ckPt = (ev) => { const r = ckG.svg.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };
function ckDragStart(ev, n) {
  if (ev.button !== 0) return;
  ev.preventDefault();
  ckG.svg.setPointerCapture(ev.pointerId);
  const pt = ckPt(ev);
  if (ev.metaKey && !n.host && !n.sat) { // ⌘-drag: a line to the session to connect it with (see ckConnect)
    ckTipHide();
    const line = svgEl("line", { class: "ckg-temp", "marker-end": "url(#ckg-head-link)" });
    ckG.svg.append(line); // over the nodes
    ckG.link = { n, line, pt };
    ckLinkDraw();
    return;
  }
  ckG.drag = { n, dx: n.x - pt.x, dy: n.y - pt.y, x0: ev.clientX, y0: ev.clientY, moved: false };
}
// The session under the pointer while ⌘-dragging (not the one dragged from, nor a host).
const ckLinkTarget = () => { const { n, pt } = ckG.link; return [...ckG.nodes.values()].find((m) => !m.host && !m.sat && m !== n && Math.hypot(m.x - pt.x, m.y - pt.y) <= m.r + 6); };
// The ⌘-drag line, dropped on a session: from one's edge to the other's, while the box is open.
function ckPendDraw() {
  const { n, to, line } = ckG.pend, dx = to.x - n.x, dy = to.y - n.y, d = Math.hypot(dx, dy) || 1;
  for (const [k, v] of [["x1", n.x + (dx / d) * (n.r + 6)], ["y1", n.y + (dy / d) * (n.r + 6)], ["x2", to.x - (dx / d) * (to.r + 7)], ["y2", to.y - (dy / d) * (to.r + 7)]])
    line.setAttribute(k, v.toFixed(1));
}
// The ⌘-drag line: from the node's edge to the pointer, or to the edge of the session under it (outlined). Drawn
// again as the nodes move.
function ckLinkDraw() {
  const { n, line, pt } = ckG.link, to = ckLinkTarget();
  for (const m of ckG.nodes.values()) m.g.classList.toggle("target", m === to);
  const tx = to ? to.x : pt.x, ty = to ? to.y : pt.y, dx = tx - n.x, dy = ty - n.y, d = Math.hypot(dx, dy) || 1;
  if (d <= n.r + 4) { line.setAttribute("visibility", "hidden"); return; }
  line.removeAttribute("visibility");
  const end = to ? d - to.r - 7 : d;
  for (const [k, v] of [["x1", n.x + (dx / d) * (n.r + 6)], ["y1", n.y + (dy / d) * (n.r + 6)], ["x2", n.x + (dx / d) * end], ["y2", n.y + (dy / d) * end]])
    line.setAttribute(k, v.toFixed(1));
}
function ckDragMove(ev) {
  if (ckG.link) { ckG.link.pt = ckPt(ev); ckLinkDraw(); return; }
  const d = ckG.drag;
  if (!d || (!d.moved && Math.hypot(ev.clientX - d.x0, ev.clientY - d.y0) < 4)) return;
  const pt = ckPt(ev);
  if (!d.moved) ckTipHide();
  d.moved = true;
  d.n.x = pt.x + d.dx; d.n.y = pt.y + d.dy;
  const to = ckMoveTarget(d.n);
  for (const m of ckG.nodes.values()) if (m.host) m.g.classList.toggle("target", m === to);
  ckHeat(0.3);
}
// The host under a session node being dragged, other than its own: dropped there, the session moves to it.
const ckMoveTarget = (n) => !n.host && n.info ? [...ckG.nodes.values()].find((m) => m.host && m.id !== "host:" + (n.info.s.host || "") && Math.hypot(m.x - n.x, m.y - n.y) <= m.r + 6) : null;
// The sidebar shows another connection, the Cockpit staying on screen (selectConn would open one of its sessions).
function ckShowConn(c) {
  // The split saved when the Cockpit opened belongs to the connection left (as in selectConn): kept for it, not
  // brought back on this one with its sessions.
  if (c !== conn) {
    lastSplit.set(conn, homeSplit?.layout || null);
    const b = ckBack && findSession(ckBack);
    if (b && (b.host || "") === conn) lastActive.set(conn, ckBack);
    homeSplit = null;
  }
  conn = c;
  try { localStorage.setItem(connKey(), c); } catch {}
  setFolder(startFolder(c) || (c ? null : newFolder), c); // (new sessions and terminals: on it too, as selectConn does)
  loadView();
  renderList();
  if (!$("shellpane").classList.contains("hidden")) renderShells(); // (the terminal panel: its tabs)
}
// Not moved: a click, which opens its session; on a host's node, shows that host in the sidebar.
function ckDragEnd(ev) {
  if (ckG.link) {
    const { n, line } = ckG.link;
    ckG.link.pt = ckPt(ev);
    const to = ckLinkTarget();
    ckG.link = null;
    for (const m of ckG.nodes.values()) m.g.classList.remove("target");
    if (!to) { line.remove(); return; }
    if (!ckCanType(n.id)) { line.remove(); return alert(`Shelf can't type into "${n.info.s.title}" to tell it: open it in Shelf, or keep it running (∞).`); }
    // The line stays, from one to the other, while the box asks how they work together (gone with the box).
    ckG.pend = { n, to, line };
    ckPendDraw();
    const box = ckConnect(n, to), close = box.remove.bind(box);
    box.remove = () => { close(); line.remove(); if (ckG.pend?.line === line) ckG.pend = null; };
    return;
  }
  const d = ckG.drag;
  ckG.drag = null;
  if (d?.moved) {
    const to = ckMoveTarget(d.n);
    if (!to) { ckHeat(0.3); return; } // let go: it goes back to its place
    to.g.classList.remove("target");
    d.n.fixed = false; // back by its host, until the move lists it on the other
    ckHeat(0.3);
    const s = d.n.info.s, h = to.id.slice("host:".length);
    if (h) continueOn(s, h, true); else continueHere(s, true);
    return;
  }
  if (!d) return;
  if (d.n.job) { ckJobTip(d.n); return; } // (a job: its details, as on hover; not its session)
  if (d.n.agent) { ckAgentTip(d.n); return; } // (a sub-agent: likewise)
  if (d.n.host) { const c = d.n.id.slice("host:".length); if (c !== conn) ckShowConn(c); return; }
  ckTipHide();
  ckOpen(d.n.id);
}

// Right-click on a session's node: its menu, as in the sidebar. Rename needs its row there (not shown: left out).
async function ckMenu(ev, s) {
  ckTipHide();
  const rowEl = [...$("list").querySelectorAll(".row")].find((r) => r.dataset.id === s.id) || null;
  showMenu(ev, (await sessionItems(s, rowEl)).filter((x) => rowEl || x?.key !== "rename"));
}

// ---------- cockpit: connect two agents ----------
// ⌘-drag from one session's node onto another's: a box asks how the first should work with the second, and Shelf
// tells the first, as you would: "Talk to agent "B" on host H and <what you wrote>". It works out how to reach B.
// Haiku reads what you wrote and what is in effect between the two (see ckLinkPlan): a one-time ask's arrow goes once it
// is done (see ckTalks); an ongoing one's stays until you click it and remove it.
const ckLinksKey = () => "cockpitLinks:" + panel.id;
// Whether Shelf can type into a session: open here, or in its tmux (kept, or one it can join).
const ckCanType = (id) => !!terms.get(id)?.alive || !!(live[id]?.pid && (live[id].kept || live[id].joinable));
// When each pair's last connection ended ("a|b", sorted): their messages until then were part of it, so they do not
// ask them about connections made in chat (see the /btw links question).
const ckPairKey = (a, b) => [a, b].sort().join("|");
function ckPairsSeen() { try { return JSON.parse(localStorage.getItem("cockpitPairs:" + panel.id)) || {}; } catch { return {}; } }
function ckPairEnded(a, b) {
  const o = ckPairsSeen();
  o[ckPairKey(a, b)] = Date.now();
  try { localStorage.setItem("cockpitPairs:" + panel.id, JSON.stringify(o)); } catch {}
}
function ckLinks() { try { return JSON.parse(localStorage.getItem(ckLinksKey())) || []; } catch { return []; } }
function ckLinksSave(list) { try { localStorage.setItem(ckLinksKey(), JSON.stringify(list)); } catch {} ckSig = ""; renderCockpit(); }
// A small box in the graph, near (x, y), with a line of text, maybe a text field, and buttons. Esc or a click
// elsewhere closes it.
function ckBox(x, y, build) {
  $("ck-box")?.remove();
  ckTipHide();
  const box = el("form", "ck-box");
  box.id = "ck-box";
  box.onsubmit = (ev) => ev.preventDefault();
  box.onkeydown = (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); box.remove(); } };
  build(box);
  ckG.box.append(box);
  // A click anywhere else closes it.
  const away = (ev) => { if (!box.isConnected) return document.removeEventListener("pointerdown", away, true); if (!box.contains(ev.target)) { box.remove(); document.removeEventListener("pointerdown", away, true); } };
  setTimeout(() => document.addEventListener("pointerdown", away, true));
  box.style.left = Math.max(8, Math.min(ckG.w - box.offsetWidth - 8, x - box.offsetWidth / 2)) + "px";
  box.style.top = Math.max(8, Math.min(ckG.h - box.offsetHeight - 8, y + 20)) + "px";
  (box.querySelector("input") || box.querySelector("button.primary"))?.focus();
  return box;
}
function ckConnect(a, b) {
  const A = a.info.s, B = b.info.s;
  return ckBox((a.x + b.x) / 2, (a.y + b.y) / 2, (box) => {
    const input = el("input", "ck-box-in");
    input.placeholder = "e.g. ask it to review your changes before you push";
    const cancel = el("button", "btn", "Cancel"), send = el("button", "btn primary", "Connect");
    cancel.type = "button";
    cancel.onclick = () => box.remove();
    const foot = el("div", "ck-box-foot");
    foot.append(cancel, send);
    box.append(el("div", "ck-box-q", `How should ${A.title} work with ${B.title}?`), input, foot);
    box.onsubmit = (ev) => {
      ev.preventDefault();
      const words = input.value.replace(/\s+/g, " ").trim();
      if (!words) return input.focus();
      box.remove();
      ckLinkPlan(A, B, words);
    };
  });
}
// Where one session is, as another would say it.
const ckWhere = (to, from) => (to.host ? `on host ${to.host}` : from.host ? "on the Mac that runs Shelf" : "on this Mac");
// What happens on a new connection A to B: Haiku reads what you wrote and what is in effect between the two already
// (each way), and says what each way is from now on and what to tell each side; Shelf updates the arrows and types
// the messages when each is free. The new arrow shows at once (yellow) while it answers. Without an answer: A is told
// what you wrote (with what it replaces, if A had an ongoing ask of B), once and one way. With nothing in effect
// between them yet, A is told that at once, without waiting for Haiku.
async function ckLinkPlan(A, B, words) {
  const at = Date.now(), list = ckLinks(), pair = (l, x, y) => l.a === x && l.b === y;
  ckAfter.delete(A.id + ">" + B.id); // (what waited from an earlier one between the two: this one decides now)
  ckAfter.delete(B.id + ">" + A.id);
  ckReach.delete(A.id + ">" + B.id); // (a check of an earlier one: not of this one)
  ckReach.delete(B.id + ">" + A.id);
  // In effect each way: one you made, else one they made in chat (see ckChatLinks).
  const find = (x, y) => list.find((l) => pair(l, x, y) && !l.chat) || list.find((l) => pair(l, x, y));
  const ab = find(A.id, B.id), ba = find(B.id, A.id);
  // Their last messages to each other, either way (oldest first).
  const msgs = ckMsgs(new Set([A.id, B.id])).filter((m) => pair(m, A.id, B.id) || pair(m, B.id, A.id))
    .sort((x, y) => x.at - y.at).slice(-6).map((m) => ({ from: m.a === A.id ? "A" : "B", t: m.t }));
  ckLinksSave([...list.filter((l) => !pair(l, A.id, B.id)), { a: A.id, b: B.id, words, at }]); // (no kind yet: see ckTalks)
  // A is told at once, always (Haiku takes seconds): what you wrote, with what it was asked before, if anything, for it
  // to keep or drop. Haiku's answer then sets the arrows, and tells B when B has a part in it.
  const fresh = true, before = ab && !ab.chat && ab.kind !== "once" ? ab.words : "";
  ckTellA(A, B, ckTellText(A, B, words, before));
  const now = (l) => (l ? { words: l.words, ongoing: l.kind !== "once", chat: !!l.chat } : null);
  const plan = await window.api.linkPlan({ a: { title: A.title, where: ckWhere(A, B) }, b: { title: B.title, where: ckWhere(B, A) },
    ab: now(ab), ba: now(ba), msgs, words, fresh }).catch(() => null);
  // Removed while Haiku answered, or made again (that one decides): this answer is for nothing now.
  if (!ckLinks().some((l) => pair(l, A.id, B.id) && l.at === at)) return;
  const rest = ckLinks().filter((l) => !pair(l, A.id, B.id) && !pair(l, B.id, A.id));
  const was = ckLinks().find((l) => pair(l, A.id, B.id)), checking = was?.checking, ok = was?.ok, via = was?.via; // (A told meanwhile: see ckTellA)
  if (!plan) { // (B to A stays as it is now: not as it was before Haiku was asked, which can have changed meanwhile)
    ckLinksSave([...ckLinks().filter((l) => !pair(l, A.id, B.id)), { a: A.id, b: B.id, words, at, kind: "once", checking }]);
    return;
  }
  const link = (a, b, x) => (x ? [{ a, b, words: x.words, at, kind: x.ongoing ? "ongoing" : "once", ...(x.ongoing ? {} : { reply: x.reply !== false }) }] : []);
  // A new B to A that B is to be told of waits for A to reach B (waitA): dropped if A can't (see ckAfterDone).
  const waitA = !ba && !!plan.tellB;
  ckLinksSave([...rest, ...link(A.id, B.id, plan.ab || { words, ongoing: false }).map((l) => ({ ...l, checking, ok, ...(via ? { via } : {}) })),
    ...link(B.id, A.id, plan.ba).map((l) => (waitA ? { ...l, waitA } : l))]);
  // B is told only once A has reached it (see ckAfter); then whether B reaches A is checked too (see ckTellA).
  if (plan.tellB) ckAfterReach(A, B, () => {
    const list = ckLinks(), l = list.find((x) => x.a === B.id && x.b === A.id && x.waitA);
    if (l) { delete l.waitA; ckLinksSave(list); }
    plan.ba ? ckTellA(B, A, plan.tellB) : ckTell(B, plan.tellB, () => ckLinks().some((x) => x.a === A.id && x.b === B.id && x.at === at));
  });
}
// What runs once A has reached B: Haiku read that it did (see ckReach), or a message went from A to B. Dropped when A
// could not, or after 15 minutes. "a>b" -> { run, at }.
const ckAfter = new Map();
function ckAfterReach(A, B, run) {
  const k = A.id + ">" + B.id;
  if (ckLinks().find((l) => l.a === A.id && l.b === B.id)?.ok) return run();
  ckAfter.set(k, { run, at: Date.now() });
}
function ckAfterDone(k, reached) {
  const w = ckAfter.get(k);
  ckAfter.delete(k);
  if (w && reached) return w.run();
  // A did not reach B: B is not told, and the way back that waited for it goes (B never knew of it).
  const [a, b] = k.split(">");
  if (ckLinks().some((l) => l.a === b && l.b === a && l.waitA)) { ckPairEnded(a, b); ckLinksSave(ckLinks().filter((l) => !(l.a === b && l.b === a && l.waitA))); }
}
setInterval(() => {
  if (!ckAfter.size) return;
  const ids = new Set([...ckAfter.keys()].flatMap((k) => k.split(">"))), msgs = ckMsgs(ids);
  for (const [k, w] of ckAfter) {
    if (Date.now() - w.at > 15 * 60e3) ckAfterDone(k, false);
    else if (msgs.some((m) => m.a + ">" + m.b === k && m.at > w.at - 60e3)) ckAfterDone(k, true);
  }
}, 3000);
// The tmux to name to an agent for Shelf's server on a host ("" : this Mac): the one Shelf found reaches it there (the one
// on the PATH can be another version, which fails against it, silently or with "protocol version mismatch"; see
// REMOTE_PATH in main.js). "tmux" while not known yet (the host not listed yet, or an older Shelf's list).
let localTmuxPath = "";
window.api.tmuxPath?.().then((p) => { localTmuxPath = p || ""; }).catch(() => {});
const ckTmux = (host) => (host ? remote.get(host)?.tmuxPath : localTmuxPath) || "tmux";
// How Shelf reaches S, from T: the facts an agent needs to reach it the same way (its tmux session; for one on a host
// T is not on, how Shelf gets there), and how to type into it as Shelf does (see paneType in main.js): agents that
// made up their own way lost the start of long messages.
function ckFacts(S, T) {
  const sid = ckPane(S.id, S).split("::").pop();
  return `It runs in Claude Code in tmux session "shelf-${sid}" (or "shelfx-${sid}") of tmux server "shelf" (${ckTmux(S.host)} -L shelf)` +
    (S.host && S.host !== T.host ? ` on host ${S.host}, which Shelf reaches with "ssh ${S.host}".` : ".") +
    " To type into it: only when its prompt is free (capture-pane -p shows an empty ❯ line, no box open), send the whole" +
    " message as one line with send-keys -l, in pieces of at most 500 characters 0.3 s apart (more at once loses its start)," +
    " wait a second, then send Enter alone with send-keys; one message per send.";
}
// A on a host can't reach B on the Mac that runs Shelf (no way back to it), but B can read A's window over ssh: then A
// answers in its window and B reads it there (a purple arrow: see ckTellA).
const ckViaWindow = (A, B) => !!A.host && !B.host;
const ckWinFacts = (B) => `You can't reach agent "${B.title}" from here: don't try or look for a way. Write what you ` +
  "have for it in your reply here: it reads your window.";
function ckReadFacts(A, words) {
  const sid = ckPane(A.id, A).split("::").pop();
  return `Agent "${A.title}" on host ${A.host} works with you ("${words}") but can't send you messages: it writes them in ` +
    `its own window. Read that when you expect something from it: ssh ${A.host} "${ckTmux(A.host)} -L shelf capture-pane -p -t ` +
    `shelf-${sid}" (or "shelfx-${sid}"). Don't reply to it about this.`;
}
// What A is told without Haiku: who B is and where it runs, and what you wrote; replaced: what it was asked before.
function ckTellText(A, B, words, replaced = "") {
  return `Talk to agent "${B.title}" ${ckWhere(B, A)} and ${words.replace(/[.\s]+$/, "")}.` +
    (replaced ? ` Before this you were asked: "${replaced.replace(/[.\s]+$/, "")}": keep doing that too if this adds to it, else this replaces it.` : "");
}
// Typed into S when its prompt is free, for up to 10 minutes: tried every 0.5 s in a terminal open here (it only
// looks at the screen), every 2 s through tmux here, every 5 s on a host (each try there is an ssh). Not while the Cockpit's own /btw question to it is typed or open (typing then would
// close that box, and this text would be lost). still: false once it is no longer wanted (the connection removed or
// made again meanwhile): then not typed. True once typed; "cancelled" when no longer wanted; else false.
async function ckTell(S, text, still = () => true) {
  const end = Date.now() + 10 * 60e3, every = S.host ? 5000 : ckViaPane(S.id) ? 2000 : 500;
  while (Date.now() < end) {
    if (!still()) return "cancelled";
    const q = ckData().get(S.id);
    const r = ckActive(q) && q.phase !== "waiting" ? "busy" : await ckSend(S.id, S, text);
    if (r === "sent") return true;
    if (r === "error") { alert(`Shelf can't type into "${S.title}": open it in Shelf, or keep it running (∞).`); return false; }
    await new Promise((res) => setTimeout(res, every));
  }
  return false;
}
// Connections whose message to A is not typed yet: "a>b" -> the connection's at (see ckUnlink).
const ckTelling = new Map();
// A told to talk to B: once it has answered (wrote since, and is free), Haiku reads the end of its terminal; if A says it
// could not reach B, the arrow turns red, with why, and it goes as a one-time one does (see ckTalks); when B works with
// A too, B is told A can't send it messages, and no more. Watched for up to 15 minutes.
const ckReach = new Map(); // "a>b" -> { A, B, text, at }
async function ckTellA(A, B, text) {
  const k = A.id + ">" + B.id, list = ckLinks(), l = list.find((x) => x.a === A.id && x.b === B.id);
  if (l) { l.checking = Date.now(); ckLinksSave(list); ckTelling.set(k, l.at); }
  // Only for this connection: not once it is removed, or made again (that one tells A itself).
  const still = () => !l || ckLinks().some((x) => x.a === A.id && x.b === B.id && x.at === l.at);
  const win = ckViaWindow(A, B);
  const r = await ckTell(A, `${text.replace(/\s+$/, "")} ${win ? ckWinFacts(B) : ckFacts(B, A)}`, still);
  if (l && ckTelling.get(k) === l.at) ckTelling.delete(k);
  // Removed (not made again, which has its own wait): what waited for A to reach B goes too.
  if (r === "cancelled") { if (!ckLinks().some((x) => x.a === A.id && x.b === B.id)) ckAfterDone(k, false); return; }
  // Through A's window: it works once A is told (nothing to check), and B is told where to read it.
  if (r && win) {
    const now = ckLinks(), x = now.find((y) => y.a === A.id && y.b === B.id);
    if (x) { delete x.checking; Object.assign(x, { ok: true, via: "window" }); ckLinksSave(now); }
    ckTell(B, ckReadFacts(A, (x?.words || l?.words || "").replace(/[.\s]+$/, "")));
    return ckAfterDone(k, true);
  }
  if (r) return ckReach.set(k, { A, B, text, at: Date.now(), linkAt: l?.at });
  // Not typed (Shelf can't type into it, or it stayed busy 10 minutes): red, with why, and what waited for it goes.
  const now = ckLinks(), x = now.find((y) => y.a === A.id && y.b === B.id);
  if (x) { delete x.checking; Object.assign(x, { cant: true, why: `Shelf could not tell ${A.title}`, cantAt: Date.now(), kind: "once" }); ckLinksSave(now); }
  ckAfterDone(k, false);
}
setInterval(async () => {
  for (const [k, w] of ckReach) {
    // (Only the connection it checks: not one made again between the two meanwhile.)
    const mine = (x) => x.a + ">" + x.b === k && (w.linkAt === undefined || x.at === w.linkAt);
    const l = ckLinks().find(mine);
    if (!l || Date.now() - (w.from || w.at) > 15 * 60e3) { ckReach.delete(k); continue; }
    if (!((live[w.A.id]?.lastReply || 0) > w.at + 1000) || statusOf(w.A.id) === "working") continue;
    ckReach.delete(k);
    // (With how A was told to reach B: its tmux session's name, so a send-keys to it reads as reaching B.)
    const r = await window.api.linkReach(`${w.text.replace(/\s+$/, "")} ${ckFacts(w.B, w.A)}`, w.B.title, await ckScreen(w.A.id, w.A)).catch(() => ({ cant: false }));
    // Not sent yet (B busy, or text on its input line): looked at again after A's next answer, up to 15 minutes in all.
    if (r.wait && !r.ok && !r.cant) { ckReach.set(k, { ...w, from: w.from || w.at, at: Date.now() }); continue; }
    const list = ckLinks(), x = list.find(mine);
    if (!x) continue;
    delete x.checking;
    if (r.ok) x.ok = true;
    if (r.cant) {
      Object.assign(x, { cant: true, why: r.why || "", cantAt: Date.now(), kind: "once" });
      if (list.some((y) => y.a === x.b && y.b === x.a && !y.cant && !y.waitA)) ckTell(w.B, `Agent "${w.A.title}" ${ckWhere(w.A, w.B)} can't send you messages.`);
    }
    ckLinksSave(list);
    if (r.ok || r.cant) ckAfterDone(k, !!r.ok);
  }
}, 3000);
// A connection removed (made in the Cockpit or in chat): A is told to stop, and B that A stopped when B is part of it
// (it said so in chat, or it works with A the other way); typed when each is free. When Shelf can't type into A, it
// says so and the arrow stays.
// One that never took effect (red, or waiting for the other way to reach) goes without telling anyone. What waited
// for it goes too (B not told yet, a check of it, a way back waiting for it).
function ckUnlink(ed) {
  const A = findSession(ed.a), B = findSession(ed.b), k = ed.a + ">" + ed.b, l = ed.link || {};
  if (!A || !B) return;
  // (Also one whose message to A is not typed yet: that message is then dropped, so A never knew of it.)
  const quiet = l.cant || l.waitA || (l.at !== undefined && ckTelling.get(k) === l.at);
  if (!quiet && !ckCanType(A.id))
    return alert(`Shelf can't type into "${A.title}" to tell it to stop: open it in Shelf, or keep it running (∞). The connection stays.`);
  const list = ckLinks(), words = (l.words || "").replace(/[.\s]+$/, "");
  const bIn = list.some((x) => (x.a === ed.a && x.b === ed.b && x.by === B.id) || (x.a === ed.b && x.b === ed.a && !x.waitA && !x.cant));
  ckReach.delete(k);
  ckPairEnded(ed.a, ed.b);
  ckLinksSave(list.filter((x) => !(x.a === ed.a && x.b === ed.b)));
  ckAfterDone(k, false);
  if (l.waitA) ckAfter.delete(ed.b + ">" + ed.a); // (B was to be told once A reached it: not now)
  ckTelling.delete(k);
  if (quiet) return;
  // Not typed when you connect the two again before it is (the new one tells them what is in effect then).
  const t0 = Date.now(), still = () => !ckLinks().some((x) => !x.chat && ((x.a === ed.a && x.b === ed.b) || (x.a === ed.b && x.b === ed.a)) && x.at >= t0);
  const what = words ? `: "${words}"` : "";
  ckTell(A, `Stop what you do with agent "${B.title}" ${ckWhere(B, A)}${what}. Do not message it about this.`, still);
  if (bIn) ckTell(B, `Agent "${A.title}" ${ckWhere(A, B)} has stopped what it did with you${what}. Stop your part of it too.`, still);
}
// A session moved to another host or this Mac: its ID changes (host::sid, or sid here), so its connections go to the
// new one, as they were. The way between it and each one it works with on and on changed: the one that contacts the
// other is told again how to reach it now, once the moved one runs (checked as a new connection is: red when it
// can't, see ckTellA). One-time ones and red ones are not told.
async function ckRelink(oldId, M) {
  if (oldId === M.id) return;
  const swap = (x) => (x === oldId ? M.id : x), has = (l) => l.a === oldId || l.b === oldId || l.by === oldId;
  const list = ckLinks();
  if (!list.some(has)) return;
  // (One the new ID had already, between the same two, gives way to the moved one's.)
  const moved = list.filter(has).map((l) => ({ ...l, a: swap(l.a), b: swap(l.b), ...(l.by ? { by: swap(l.by) } : {}) }));
  const same = (x) => moved.some((l) => l.a === x.a && l.b === x.b && !!l.chat === !!x.chat);
  const pairs = ckPairsSeen(), pairsNew = {};
  for (const [k, at] of Object.entries(pairs)) { const [a, b] = k.split("|").map(swap); pairsNew[ckPairKey(a, b)] = Math.max(at, pairsNew[ckPairKey(a, b)] || 0); }
  try { localStorage.setItem("cockpitPairs:" + panel.id, JSON.stringify(pairsNew)); } catch {}
  // What was under way for the old ID (a message not typed yet, a check of it): for nothing now.
  for (const m of [ckAfter, ckReach, ckTelling]) for (const k of [...m.keys()]) if (k.split(">").includes(oldId)) m.delete(k);
  ckLinksSave([...list.filter((l) => !has(l) && !same(l)), ...moved]);
  const tell = moved.filter((l) => !l.cant && !l.waitA && l.kind !== "once" && l.kind !== undefined);
  if (!tell.length) return;
  // Once Shelf can type into it (it starts after the copy): for up to 2 minutes.
  for (const end = Date.now() + 120e3; !ckCanType(M.id) && Date.now() < end;) await new Promise((r) => setTimeout(r, 1000));
  for (const l of tell) {
    const A = findSession(l.a), B = findSession(l.b), words = (l.words || "").replace(/[.\s]+$/, "");
    if (!A || !B || !ckLinks().some((x) => x.a === l.a && x.b === l.b && x.at === l.at)) continue;
    ckTellA(A, B, A.id === M.id
      ? `You were moved: you now run ${ckWhere(M, M)}. Keep working with agent "${B.title}" ${ckWhere(B, A)} as before: "${words}".`
      : `Agent "${B.title}" was moved: it now runs ${ckWhere(B, A)}. Keep working with it as before: "${words}".`);
  }
}
// A connection's arrow, clicked: what it is, and Remove (a click elsewhere keeps it).
function ckLinkBox(ed) {
  const a = ckG.nodes.get(ed.a), b = ckG.nodes.get(ed.b);
  if (!a || !b) return;
  ckBox((a.x + b.x) / 2, (a.y + b.y) / 2, (box) => {
    const rm = el("button", "btn primary", "Remove");
    rm.type = "button";
    rm.onclick = () => { box.remove(); ckUnlink(ed); };
    const foot = el("div", "ck-box-foot");
    foot.append(rm);
    box.append(el("div", "ck-box-q", `${a.info.s.title} → ${b.info.s.title}`), el("div", "ck-box-words", ed.link.words), foot);
  });
}

// ---------- what's new ----------

// Shown once after an update: the notes of each version since the last one shown, newest first. Each build adds its own.
const WHATS_NEW = [
  { v: "1.476.0", items: [
    "Phone: the ⋯ menu lists the model families (Opus, Sonnet, Haiku, Fable), each one the newest model of its family. In 1.475 only the Mac had this.",
    "Chat view (Mac and phone): a model or effort chosen in the chat stays for this session only, also when Claude is slow to take it. Before, it could stay as the default for new sessions.",
    "Chat view (Mac and phone): \"for this session only\" shows only for a change made in the chat. A /model typed in the terminal shows as saved as your default.",
    "Chat view (Mac and phone): the ⋯ menu ticks the model also after Claude's new \"Set model to…\" message.",
  ] },
  { v: "1.475.0", items: [
    "Chat view (Mac and phone): the ⋯ menu lists the model families (Opus, Sonnet, Haiku, Fable), and each one picks the newest model of its family. A new model, as a new Opus, is there without an update of Shelf.",
  ] },
  { v: "1.474.0", items: [
    "Chat view (Mac and phone): a long /btw question (about 800 characters or more) is asked as a side question. Before, it went into the conversation as a message, and Claude started working on it. The same for other long slash commands, such as /goal.",
    "Chat view: the /btw card keeps the answer's lines and lists. On the Mac the answer showed as one paragraph. On the phone its lines broke where the narrow terminal wrapped them.",
    "Chat view: an answer that mentions /btw no longer shows part of the answer as the question.",
    "Chat view: an answer that starts with \"Thinking\" or \"Loading\" no longer shows as \"Answering…\" until it is closed.",
    "Chat view: a /btw box with earlier questions in its history shows as the /btw card, not as a panel with ‹ › buttons.",
    "Chat view: an answer taller than the screen still shows in its card.",
    "Phone: the /btw card shows when the terminal was scrolled up before you switched to the chat.",
    "Chat view (Mac and phone): a message or /btw sent while a box is open waits until the box has closed. Before, on a slow connection, it could go into the box, where Claude drops it, and it was lost with no \"Not sent\". If the box does not close, the text goes back into the message box.",
    "Shelf no longer types into a session while a box (/btw's, a panel's) is open over its prompt: a rename or the Cockpit's question waits until it closes.",
  ] },
  { v: "1.473.0", items: [
    "This Mac is now called Local: in the sidebar, the menus, the new-session page, the Cockpit and Settings.",
  ] },
  { v: "1.472.0", items: [
    "On the new-session page, the computer menu shows a laptop for This Mac and a server for each host, and no longer repeats a host's name.",
  ] },
  { v: "1.471.0", items: [
    "No more lines beside the sidebar and under the top bar: the areas are set apart by their shade.",
  ] },
  { v: "1.470.0", items: [
    "This Mac has a laptop icon in the connection button and its menu, as hosts have a server icon.",
  ] },
  { v: "1.469.0", items: [
    "The bottom of the sidebar is cleaner: no line above it, the list fades out above it instead, and the connection name stays quiet until you point at it.",
  ] },
  { v: "1.468.0", items: [
    "The connection button at the bottom of the sidebar has one larger ⌄ after the name, instead of the small double arrow, and its hover fits the name instead of the whole bar.",
  ] },
  { v: "1.467.0", items: [
    "Talk reconnects after its connection drops, instead of staying on with no voice.",
    "A terminal without tmux (the side terminal, say) ends \"yes | head\" and the like cleanly, without \"Broken pipe\".",
    "Server: shelf-server start no longer says Shelf did not start while it is starting.",
  ] },
  { v: "1.466.0", items: [
    "The connection button shows a host with a small server picture and a light: green connected, red not.",
    "Phone: /usage, /cost and /status show their card in chat view again, and the workspace picker keeps its list.",
    "Turning Keep running off for a session that is open no longer offers to stop it when the switch fails.",
    "Many smaller fixes: Talk turned off while starting stays off, hosts whose shell prints a greeting work everywhere, a job with \"*/0\" no longer freezes the Cockpit, and more.",
  ] },
  { v: "1.465.0", items: [
    "The connection picker at the bottom of the sidebar is flat, without a border; it and the archive button next to it get a soft background when the pointer is on them.",
  ] },
  { v: "1.464.0", items: [
    "Chat view (Mac and phone): the pictures in your messages show as small thumbnails above the text, also for those sent from the terminal and long ago. Click or touch one to see it whole.",
    "A message with a picture shows its thumbnail at once while it is on its way, instead of \"[1 file]\".",
  ] },
  { v: "1.463.0", items: [
    "Search (⌘K or ⌕) opens a small window in the middle, with the rest of Shelf blurred. ↑/↓ and Enter (or a click) open a session; Esc or a click outside closes it. The sidebar no longer filters while you search.",
  ] },
  { v: "1.462.0", items: [
    "Chat: a background task that ends (a shell, an agent) shows its summary, with ✓ done, ✗ failed or ■ stopped.",
    "Chat: a check-back Claude sets (/loop) shows when and why (\"Will check back in 20 min (at 2:35 PM)\"), then \"Woke up\" when it comes.",
    "Fixed: with a newer Claude Code (its /btw box says \"esc to close\" in lowercase), the Cockpit's summary question stayed open in the session, was asked again, and blocked your next message (\"Not sent\"). Its box is now read and closed again, and a message from the chat closes it first.",
  ] },
  { v: "1.461.0", items: [
    "Chat view (Mac and phone): /cost, /status, /stats, /usage and /config show their panel as a card, with its tabs (click one to switch), its text and Close. Before, nothing showed in the chat: Claude Code writes none of it to the conversation.",
  ] },
  { v: "1.460.0", items: [
    "Chat view (Mac and phone): a message you paste that has Claude Code's tags in it (such as \"<bash-stdout>\" in a terminal's output) no longer goes missing from the chat, and one that starts with \"<\" (pasted HTML or XML) shows too.",
    "Chat view (Mac and phone): a message no longer shows \"Not sent\" for a moment when you come back to a session; it says so only when a read of the conversation 30 s after it went does not have it.",
    "Status and chat view: words such as \"Esc to cancel\" or \"esc to interrupt\" in Claude's reply or at its prompt no longer show the session as needing input or working, and a bulleted reply line no longer counts as Claude's spinner.",
    "A session's name from a pasted first message no longer shows Claude Code's paste tags.",
    "Deleting a session no longer shows it in the sidebar for a moment before it goes.",
    "New-session page: keep running stays as you left it, for each host and this Mac.",
  ] },
  { v: "1.459.0", items: [
    "A session read in another Shelf (your phone on another Mac's Shelf or a server, say) is no longer blue here a few seconds later, and the other way around. Shelf keeps what you read in ~/.cache/shelf/seen.json on the computer where the session runs.",
  ] },
  { v: "1.458.0", items: [
    "Chat view (Mac and phone): a turn that ends with no reply text, only thinking, shows its thinking, dimmed (as the terminal's \"· summary\").",
    "Chat view: questions with several answers have boxes to tick and a Submit button, and the \"Review your answers\" step shows.",
    "Chat view (Mac and phone): text mentioning /btw and \"Esc to close\" higher up on the screen no longer shows as a /btw card.",
  ] },
  { v: "1.457.0", items: [
    "Phone, Home Screen app: the swipe back from the left edge is Shelf's own again, in its colors, without iOS's white edges.",
  ] },
  { v: "1.456.0", items: [
    "Phone: the swipe back from the left edge is iOS's own, so the list no longer shows twice while swiping.",
  ] },
  { v: "1.455.0", items: [
    "Phone, Home Screen app: swipe from the left edge of a session to go back to the list.",
    "Phone, Safari: the back gesture and back button return to the session list.",
  ] },
  { v: "1.454.0", items: [
    "Phone, Home Screen app: the chat box shows when iOS opens the page below the status bar (from Amin, PR #13).",
  ] },
  { v: "1.453.0", items: [
    "Chat view of a new session: the first message (typed on the new-session page) shows at once, not when Claude has written it.",
  ] },
  { v: "1.452.0", items: [
    "A host's connection that drops connects again by itself: after 2 s, then 5, 10, 30, then every minute (Enter: at once).",
    "Chat view: while not connected it says \"Disconnected · reconnecting…\", not Working from the last screen.",
  ] },
  { v: "1.451.0", items: [
    "Chat view: earlier messages load again (1.450 stopped them), past a very large message too.",
    "Installing an update: the question no longer shows the link or the warning, just your version.",
  ] },
  { v: "1.450.0", items: [
    "Chat view: loading earlier messages no longer sticks at \"Loading earlier messages…\" past a very large message.",
  ] },
  { v: "1.449.0", items: [
    "Dragging a pane: no more white dotted outline (that one is for dropping files).",
  ] },
  { v: "1.448.0", items: [
    "Chat view: a reply after a very large message (a PDF Claude read) no longer stays hidden; it showed only in the terminal.",
    "Side by side: dragging a pane, where it will go shows as a soft rounded panel that slides between the halves.",
  ] },
  { v: "1.447.0", items: [
    "Side by side: each pane's chat or terminal switch is at the right of its bar, before the ✕, wherever the title ends.",
  ] },
  { v: "1.446.0", items: [
    "Dragging a session's title: outside Shelf's windows an outline of the new window shows, full size, where it will open. Inside, no card.",
  ] },
  { v: "1.445.0", items: [
    "Dragging a session's title shows a small window with its name and \"Let go outside: new window\".",
    "A session open in another window of this Shelf moves without asking (it said it was open in Shelf on another Mac).",
  ] },
  { v: "1.444.0", items: [
    "Drag a session's title out of the window: it opens in a new window there. Drop it on another Shelf window to move it there.",
    "A session opened in another window moves to it, still running (before, the window that had it came to the front).",
    "Workspace menu: a workspace with more than one window lists each (\"Work\", \"Work 2\"); click one to bring it up.",
    "File menu: Open Workspace removed (the workspace menu has it; ⌥⌘1 to ⌥⌘5 still work).",
    "Chat view: the default effort shows right when Claude keeps it per model (medium, not high).",
  ] },
  { v: "1.443.0", items: [
    "Chat view (Mac and phone): a message you stop (Esc) before Claude answers goes back into the box and out of the chat, so sent again it shows once.",
  ] },
  { v: "1.442.0", items: [
    "Sidebar: the open session's row is marked with a clearly lighter background.",
    "Shell panel: no white square in its bottom right corner.",
  ] },
  { v: "1.441.0", items: [
    "Sidebar: the status dots stay in place as the list starts or stops scrolling.",
    "Sidebar: the workspace name at the top shows in full (\"Work\", not \"Wo…\").",
  ] },
  { v: "1.440.0", items: [
    "Chat view: a message left at Claude's prompt unsent (its Enter missed, on a host) is sent with Enter again; putting a \"Not sent\" one back in the box also takes it out of Claude's prompt, so it does not go twice.",
  ] },
  { v: "1.439.0", items: [
    "Chat view: code blocks wrap to its width, no sideways scrolling (on the phone too).",
    "Chat view: when something other than Claude asks in the terminal (a login check before Claude starts, say), the Mac shows the terminal to answer it, and the phone says so with a button to it.",
    "A session open in a window shows green while its screen shows Claude at work, even when Claude's status on a host lags.",
  ] },
  { v: "1.438.0", items: [
    "Phone (on the Home Screen): the page fills the whole screen, from behind the status bar to just above the home bar.",
  ] },
  { v: "1.437.0", items: [
    "Phone (on the Home Screen): Shelf's color goes up behind the status bar, with no black strip at the top. Remove and add it to the Home Screen again if the strip stays.",
  ] },
  { v: "1.436.0", items: [
    "Chat view of a host's session: reads that fail or are slow are noted in chat.log in Shelf's data folder, to find why a reply can show late.",
  ] },
  { v: "1.435.0", items: [
    "Phone notifications: fewer while you use Shelf on another computer that has this Mac as a host.",
  ] },
  { v: "1.434.0", items: [
    "The grey Shelf icon is back, in the app, on the phone, and in the Dock and Finder (from the next start).",
  ] },
  { v: "1.432.0", items: [
    "Phone: the terminal button is now at the top of the list, in place of ↻ (the list updates by itself).",
  ] },
  { v: "1.431.0", items: [
    "Phone terminal: ✕ at the top ends the shell; ‹ goes back and leaves it running.",
  ] },
  { v: "1.430.0", items: [
    "Phone: a terminal button beside ⚙ opens a shell on the machine the list shows. It keeps running when you leave; type exit to end it.",
    "Phone: ⚙ > Usage shows your Claude plan limits and when they reset.",
    "Phone notifications: no \"finished\" for sessions that did nothing, with two workspaces open.",
  ] },
  { v: "1.429.0", items: [
    "Moving a bot or a chat to another host (or this Mac), from the Cockpit too, asks first.",
  ] },
  { v: "1.428.0", items: [
    "Moving a bot or a chat to another host (or this Mac) no longer asks for a folder: its own folder and memory go with it, to the same place there.",
  ] },
  { v: "1.427.0", items: [
    "Chat view: a long pasted message sent while Claude works shows as queued, then as sent (before, it stayed dashed, though Claude had it).",
  ] },
  { v: "1.426.0", items: [
    "Chat view: a message sent after the session's connection dropped reconnects it first, then goes to Claude (before, it went nowhere until you pressed Enter in the terminal).",
    "Phone notifications: none while you used Shelf on the Mac (or on a computer that has it as a host) in the last 10 minutes (was 2).",
  ] },
  { v: "1.425.0", items: [
    "The session list stays fast after an update: Shelf keeps what it read of each conversation (before, the first list after an update read them all again, slow on a server).",
    "Phone: the list says Loading… until it comes.",
  ] },
  { v: "1.424.0", items: [
    "Phone: touch and hold a session, then Delete… removes it for good (as on the Mac).",
    "Phone: in a session, the top bar has the session's buttons first, then a thin line, then Talk.",
  ] },
  { v: "1.423.0", items: [
    "Server: shelf-server update no longer prints the QR code again (shelf-server status shows it). This needs the new Shelf-headless.tgz once.",
  ] },
  { v: "1.422.0", items: [
    "Talk: the button is a sound wave instead of a microphone; while the voice works, its bars rise and fall slowly.",
    "Phone notifications: none while you use Shelf on another computer that has this Mac as a host (over SSH).",
  ] },
  { v: "1.421.0", items: [
    "Phone notifications: a quick reply (a second or two) notifies too, about 15 s after it; before, it waited until the session turned blue.",
    "Phone notifications: Shelf's phone log says when one is planned, held back, or sent.",
  ] },
  { v: "1.420.0", items: [
    "Phone: Settings (⚙) has only Notifications; the test notification is gone.",
  ] },
  { v: "1.419.0", items: [
    "Talk: the microphone beats slowly while the voice works, instead of a circling dot. On the phone too.",
  ] },
  { v: "1.418.0", items: [
    "The chat and </> switch of a session alone is now really at the right of the top bar.",
  ] },
  { v: "1.417.0", items: [
    "Talk: a dot circles the microphone while the voice works (it thinks, or waits for Claude's answer). On the phone too.",
    "Talk follows the session you select, also side by side or in another workspace, within a second; asked which session is open, it checks.",
    "The chat and </> switch of a session alone is at the right of the top bar, before the app's buttons.",
  ] },
  { v: "1.416.0", items: [
    "The new-session page and the Cockpit are solid, no longer see-through.",
  ] },
  { v: "1.415.0", items: [
    "Side by side: each session's chat and </> switch is as small as its ✕, and a line sets the last ✕ apart from the app's buttons.",
  ] },
  { v: "1.414.0", items: [
    "The chat and </> switch is beside the session's name: in the top bar, and in each side-by-side session's own bar.",
  ] },
  { v: "1.413.0", items: [
    "Check for updates no longer says \"up to date\" right after a new release (GitHub's cached copy is skipped).",
  ] },
  { v: "1.412.0", items: [
    "Top right: the session's chat or terminal switch, a thin line, then what is for the whole app (terminal panel, changes, Talk's microphone).",
  ] },
  { v: "1.411.0", items: [
    "Settings > Sessions: a font size for the terminal and one for the chat (14 px each by default). The sidebar's text is 14 px.",
  ] },
  { v: "1.410.0", items: [
    "The system font everywhere (as on the phone and on every Mac), no longer Anthropic Sans from the Claude app.",
    "Font size (Settings > Sessions) is 14 px by default, and the chat and the sidebar's sessions use it too.",
  ] },
  { v: "1.409.0", items: [
    "The top bar over the new-session page and the Cockpit is see-through as the page (no dark band).",
  ] },
  { v: "1.408.0", items: [
    "A cleaner look: the sidebar and top bar in the system font, larger icons of one size and one style, the top bar in the page's color with a thin line under it, and more room between turns in the chat.",
    "Chat view: the chat and </> icons at the top right switch between the chat and the terminal (as in Claude's app). On the phone too.",
    "Chat view: the text is 1 px larger than the terminal's (14 px by default); the Working line, code and tables follow it.",
    "Chat view (Mac and phone): bold with code in it, bold with a * in it, \\| in a table, and \\* or \\_ now show as they should.",
    "The new-session page and the Cockpit are 28% see-through, with no setting for it.",
  ] },
  { v: "1.407.0", items: [
    "Phone: notifications when a session finishes or asks you something (touch ⚙ at the bottom of the list; open Shelf from its Home Screen icon). By Amin Tabrizian.",
    "Phone: questions with several answers have boxes to tick and a Submit button, and the \"Review your answers\" step shows.",
    "Phone: words stay whole in a table's cells; a wide table scrolls.",
    "Phone: a session read on the phone is no longer blue afterwards.",
    "Phone: a link opens in iOS's browser, with Done to come back (remove the Home Screen icon and add it again).",
    "Settings > Talk > Bill: what AWS billed for Nova Sonic, by month.",
  ] },
  { v: "1.406.0", items: [
    "Phone terminal: dictated or predicted text on an iPhone no longer comes out twice.",
  ] },
  { v: "1.405.0", items: [
    "Phone: a message is no longer lost without a word. Shelf confirms each one; one sent just after the page reconnected is sent again, and one with no answer shows \"Not sent\" (touch it to put it back in the box).",
  ] },
  { v: "1.404.0", items: [
    "Phone: the ＋ beside each project folder is smaller.",
  ] },
  { v: "1.403.0", items: [
    "Chat view (Mac and phone): a reply taller than the chat shows from its start, so you read it down instead of scrolling up. ↓ goes to the end.",
    "Phone: a session under Active or Pinned no longer shows again in its project folder (as on the Mac).",
    "Phone: the page no longer stays black on first opening through a tunnel; it shows at once, and reloads itself if it can't connect.",
  ] },
  { v: "1.402.0", items: [
    "Many fixes: chat questions show even when the terminal is scrolled up; phone sessions stay listed after a reconnect; Keep running stays off when turned off; hosts with chatty shell startup files or tmux in ~/.local/bin work.",
  ] },
  { v: "1.401.0", items: [
    "Chat view (Mac and phone): a permission question (\"Do you want to proceed?\") shows what it is about: the tool, its description, the command or file, and a hook's note.",
    "Chat view (Mac and phone): /model or /effort for this session only says so (\"this session only\"), not Claude's \"saved as your default\".",
  ] },
  { v: "1.400.0", items: [
    "Chat view: a chat at its end stays at its end when you make the window or its pane smaller or larger.",
    "Chat view (Mac and phone): a slash command (/effort medium, say) typed while Claude works no longer shows twice.",
    "Model and effort for one session: the chat's ⋯ menu (Mac and phone) and /model or /effort with a value change only that session. Claude saves the choice as your default too; Shelf puts your default back.",
    "New-session page: an effort choice (⌘E) next to the model, for that session only.",
  ] },
  { v: "1.399.0", items: [
    "Chat view: ⌘-click a file path (as file.js:120 too) to open it in the file panel, and ⌘⌥-click to see its changes, as in the terminal.",
  ] },
  { v: "1.398.0", items: [
    "Talk: the voice no longer says that it checks something without a request to the session. A conversation no longer ends when its connection is renewed after the voice spoke last.",
    "Cockpit: a session open on any screen (a window or a phone, of this Mac, another Mac or a server) is no longer asked with /btw. Before, another Mac's chat view could close the question and the Cockpit showed \"No reply\".",
    "Settings: the Updates card is gone. Shelf > Check for Updates… checks now.",
  ] },
  { v: "1.397.0", items: [
    "Updates come only from Shelf's GitHub release. Settings > Updates has no link field, and Shelf > Install Update from File is gone.",
    "Phone access without the app: shelf-server update gets the update from the GitHub release too.",
  ] },
  { v: "1.395.0", items: [
    "New-session page and Cockpit: the patches of dots move calmer: they roam and sparkle at half the speed, and a large one changes its shape no faster than a mid-size one.",
  ] },
  { v: "1.394.0", items: [
    "Talk: a session's name that the voice heard wrong (\"hider\" for \"Hi there\") opens the session whose name sounds the same. A long session name is said by its first words.",
    "Talk: the voice no longer answers from its own knowledge. A general question goes to the open session, as each other request does.",
    "Talk: of a long list of sessions the voice gets those that run first, and each one's machine when the list has more than one.",
  ] },
  { v: "1.393.0", items: [
    "Talk: the voice is now matthew.",
  ] },
  { v: "1.392.0", items: [
    "Talk: the voice speaks 15% slower, and it is the same voice (its pitch does not change). The longer pauses between sentences stay.",
  ] },
  { v: "1.391.0", items: [
    "Talk: the voice no longer says its own reasoning out loud (\"Okay, the user said…\"), which it did after a remark such as \"that's it\". Such sentences are not played.",
  ] },
  { v: "1.390.0", items: [
    "Talk: it waits 2 seconds of silence before it takes your sentence as ended, so that it acts on all of what you said.",
    "Talk: it says less twice. What Claude writes on the way is said only when it is more than a few words, and the answer at the end does not repeat it.",
    "Talk: for a session on a host, the answer comes sooner after Claude ends (Shelf asked the host for its whole list each time).",
    "Talk: what the voice heard, said and did is in the file talk.log in Shelf's data folder, to see why it did not understand.",
  ] },
  { v: "1.389.0", items: [
    "Talk: the voice is the same voice again (it was played slower, which made it lower). Its pauses between sentences stay longer.",
    "Talk: it waits longer before it takes your sentence as ended, so that a pause in the middle no longer cuts you off. When it does not understand you, it asks you to say it again, and it no longer answers a question with only \"Okay\".",
  ] },
  { v: "1.388.0", items: [
    "Talk: while Claude works, the voice now tells you what Claude writes on the way, as it comes, not only the answer at the end.",
    "Talk has its own card in Settings now (it was under Phone access): it is for Shelf's windows and for the phone.",
    "Talk: the voice is a little slower, with longer pauses between sentences. In the chat view, what the voice gives to Claude now shows at once, before Claude starts.",
    "Talk: no welcome message at the start. When you open another session by hand while you talk, the voice follows: your next request goes there.",
    "Talk: your words reach Claude as you said them (the voice no longer rewords them), and the voice sends Claude nothing that you did not say.",
  ] },
  { v: "1.387.0", items: [
    "Talk is now a voice chat with one assistant, not a transcriber. It sends on what is work for Claude and says the answer as its own; \"Wait\", \"Say that again\" and \"How is it going?\" it handles itself, and it answers a general question at once.",
    "Talk: it remembers the conversation (also when its connection is renewed), and it knows the last messages of the session it opens. A request you gave before a session was open goes to the session when it opens.",
    "Talk: the voice no longer reads code blocks and folder paths aloud, and the microphone pulses while it speaks.",
  ] },
  { v: "1.386.0", items: [
    "Talk: in a session you now speak with Claude itself. Your words go to Claude as you say them, and the voice tells you Claude's answer; the voice itself only opens a session by its name, starts a new one (\"Start a new session in the billing folder\"), tells your sessions, and stops Claude.",
    "Talk: it starts with \"It's Shelf here. How can I help?\", and says a few words such as \"Working on it.\" when your words go to Claude. Nothing is written on the screen: the microphone's color says that the conversation runs.",
    "Talk: after it opens a session that did not run, it waits until Claude is ready there (your first words could be lost before). Words said while Claude works wait their turn, and each gets its answer.",
    "Talk in the Mac app: with Talk on (Settings > Phone access), each window has a microphone at the top right. Click it and speak, as on the phone: ask for your sessions, open one by its name, give a request and hear the answer.",
  ] },
  { v: "1.385.0", items: [
    "Phone, Talk: the voice now talks as your assistant, in a normal conversation. It no longer names Claude or says again and again that it works: it says a short word such as \"Let me look.\", then gives the answer as its own.",
    "Phone, Talk: the sound of the voice no longer clicks where its pieces meet, and it starts once the microphone runs (a phone could distort it before).",
  ] },
  { v: "1.384.0", items: [
    "Phone: Talk. With it on (Settings > Phone access, with your AWS profile), a microphone at the top of the phone page starts a conversation in speech: ask for your sessions, open one by its name, give Claude a request and hear its reply, or stop Claude. See Talk in the help.",
  ] },
  { v: "1.383.0", items: [
    "Phone: an update icon (↑) at the top when a newer Shelf is available; touch it to install it on the Mac or server, which then starts again.",
    "Chat view (Mac and phone): /model or /effort typed alone opens the ⋯ menu (Claude's own picker for them is a full screen the chat can't show).",
    "Chat view (Mac and phone): a message sent right after Stop no longer also comes back into the box.",
    "Phone: the folder rows no longer have the small arrow; touch a folder to open or close it.",
  ] },
  { v: "1.382.0", items: [
    "Chat view (Mac and phone): the ⋯ menu shows how full the context is (\"Context: 4% used (43k of 1M)\").",
    "Chat view (Mac and phone): the Working line counts running sub-agents and shells (\"Working in the background · 2 agents, 1 shell\").",
    "Chat view (Mac and phone): a message you stop before Claude starts on it comes back into the box, as in the terminal.",
    "Chat view: a sub-agent's report no longer shows as a message of yours.",
  ] },
  { v: "1.381.0", items: [
    "Sessions that start with a command such as /goal <what> now show in the list (they were hidden as empty), titled with the command until they get a name. A session named with /rename shows too.",
  ] },
  { v: "1.380.0", items: [
    "Chat view (Mac and phone): Copy on each code block in a reply copies all of it (on the Mac, it shows when you point at the block).",
    "Chat view (Mac and phone): a shell command you send with ! shows as your message, its output as a line under it (it said \"Not sent\" before).",
  ] },
  { v: "1.379.0", items: [
    "Chat view (Mac and phone): a message you send while Claude works shows grey (queued) at once.",
    "Cockpit: when it connects two agents, it names the tmux that reaches Shelf's server on that machine (the one on the PATH can be another version that fails).",
  ] },
  { v: "1.378.0", items: [
    "Chat view (Mac and phone): a message you send shows in its normal color at once (no grey while it goes to Claude). One that does not arrive still says \"Not sent\".",
  ] },
  { v: "1.377.0", items: [
    "Chat view (Mac and phone): a message you send is no longer grey once Claude is working on it (before, it stayed grey until Shelf read it in the conversation, up to a few seconds on a host).",
  ] },
  { v: "1.376.0", items: [
    "Chat view (Mac and phone): a side question (/btw) shows as a card with its answer and Close, instead of a box hidden in the terminal that held Claude until you switched to it. The Cockpit's own /btw boxes are closed for you.",
    "Chat view (Mac and phone): replies show when they are complete again (the reply as Claude wrote it, from 1.374, kept changing on screen).",
  ] },
  { v: "1.375.0", items: [
    "Chat view (Mac and phone): fixed in 1.374's live replies: \"[object Object]\" under a reply, the chat flashing, and text you could not select. The menu's model and effort read right again.",
    "Chat view (Mac and phone): text you select in the chat stays selected while new messages come in.",
  ] },
  { v: "1.374.0", items: [
    "Chat view (Mac and phone): Claude's reply shows as Claude writes it, then with its formatting once it is complete.",
    "Phone: search the list (names and folders at once; the conversations too, from 3 letters), and ＋ on each project folder starts a new session there.",
    "Chat view (Mac): no scroll bar in the message box until the text fills it.",
  ] },
  { v: "1.373.0", items: [
    "Chat view (Mac): with Claude's voice dictation on (/voice), hold Space in the empty box to speak, as in Claude's terminal. The line says \"Listening…\", and the text goes into the box to read before you send it. Sessions on this Mac only.",
    "Phone chat: no more jitter when you drag past the end of the chat.",
    "New session page: no grey scroll bar beside the box.",
  ] },
  { v: "1.372.0", items: [
    "Phone access without the app: shelf-server update installs a newer Shelf from a .shelfupdate file or link (the same file that updates the app), and starts Shelf again. If the new version does not start, Shelf goes back to the one before it. See Help.",
  ] },
  { v: "1.371.0", items: [
    "build-app.sh puts the files it makes (Shelf.shelfupdate, Shelf.zip, Shelf-headless.tgz) in the Shelf code folder, not on the Desktop.",
  ] },
  { v: "1.370.0", items: [
    "Chat view (Mac and phone): when you stop Claude (■, Esc in the chat, or Esc in the terminal), the Working line says \"Interrupted\" with a red dot until your next message.",
    "Phone access without the app: ./build-app.sh --headless makes a package for a computer with no screen (a Linux server, a cloud desktop), started with shelf-server. See Help.",
  ] },
  { v: "1.369.0", items: [
    "Chat view (Mac and phone): the Working line keeps its place at the bottom, empty while Claude is idle, so the chat no longer jumps as Claude starts and stops.",
  ] },
  { v: "1.368.0", items: [
    "Chat view (Mac and phone): while Claude compacts the conversation, it says \"Compacting conversation…\", and a message you send meanwhile shows \"Queued · sends after compacting\".",
  ] },
  { v: "1.367.0", items: [
    "Top bar: a line between the side panel's buttons (+, ×) and the buttons at the far right.",
  ] },
  { v: "1.366.0", items: [
    "Chat view (Mac and phone): the ⋯ menu knows the model also by the names Bedrock and Vertex use (as us.anthropic.claude-fable-5-2-v1:0). A model not in its list shows at the top, ticked.",
  ] },
  { v: "1.365.0", items: [
    "Chat view (Mac and phone): the ⋯ menu ticks the session's real model and effort, read from Claude's status line, also after /effort \"for this session only\". Sessions started before this update show it after a restart.",
    "When the session's model or effort cannot be read, the menu ticks Claude's default, greyed and marked \"default\".",
    "Your own Claude status line still shows as before (Shelf runs it after saving what the chat view needs).",
  ] },
  { v: "1.364.0", items: [
    "Chat view (Mac and phone): when the conversation does not say which model and effort it uses, the ⋯ menu ticks Claude's defaults on that machine.",
  ] },
  { v: "1.363.0", items: [
    "Top bar: no icon before the session's name (the sidebar shows which kind it is).",
  ] },
  { v: "1.362.0", items: [
    "Chat view (Mac and phone): the settings button next to the box is now ⋯. Its menu shows Mode, Model and Effort as separate sections, with lines between them.",
  ] },
  { v: "1.361.0", items: [
    "Chat view (Mac and phone): change Claude's mode (manual, accept edits, plan, auto) from the model button's menu, with model and effort. The separate mode button is gone. Before the first reply the button shows \"Settings\".",
    "Phone: the mode is read from the session on the Mac, so it is right also while a window there shows the same session.",
  ] },
  { v: "1.360.0", items: [
    "Phone: on a narrow phone the model button leaves out the effort, so the session's name has room next to the mode and model.",
  ] },
  { v: "1.359.0", items: [
    "Phone: the chat follows /clear at once also when the session is open on the Mac (it stayed on the old conversation).",
  ] },
  { v: "1.358.0", items: [
    "Chat view (Mac and phone): Claude's mode (plan, auto, …) shows next to the box; click it for the next mode, as Shift-Tab.",
    "Chat view: the text follows Settings > Sessions > Font size (on the phone, a little larger).",
    "Chat view: replies show quotes, rules and struck-out text; numbered lists with blank lines keep their numbers; indented code blocks show as code.",
    "Chat view: Enter completes a / command from the list, Esc closes it; ↑ no longer replaces a recalled message you changed.",
    "Phone: the chat follows /clear in a session on a host, and checks for it less often.",
  ] },
  { v: "1.357.0", items: [
    "Chat view (Mac and phone): no more growing empty space above the goal and Working lines (each request to the model added a blank message).",
  ] },
  { v: "1.356.0", items: [
    "Chat view (Mac and phone): \"Working\" shows while Claude works also with a custom status line (its spinner line and the session's status count, not only \"esc to interrupt\").",
    "Chat view: \"Working in the background…\" shows only while agents or shells run, not for a session that has scheduled jobs (it stayed on).",
  ] },
  { v: "1.355.0", items: [
    "The chat/terminal icon in the top bar is there with Chat view off too: any session can show as a chat. Chat view (Settings > Sessions) sets where sessions start.",
  ] },
  { v: "1.354.0", items: [
    "Phone access: when the keyboard comes up in the chat, the last message stays in view (it went behind the box).",
  ] },
  { v: "1.353.0", items: [
    "Chat view: an image in your message shows as a small picture icon and \"Image\" (its path on hover), not a long file name.",
    "Chat view: text is in the text color of Settings > Colors, as in the terminal (it was a lighter grey, close to white).",
  ] },
  { v: "1.352.0", items: [
    "Chat view: a goal that was cleared no longer shows as on (Claude Code can note a goal from the queue after it ended).",
  ] },
  { v: "1.351.0", items: [
    "Chat view (Mac and phone): Claude's model and effort show next to the box (on the phone, at the top), as \"Opus 5.5 · high\". Click to choose another model or effort (typed as /model or /effort; Claude Code saves it as the default for new sessions too).",
    "Chat view: an icon in the top bar switches a session between its chat and its terminal; Shelf remembers it for each session. Sessions start as a chat.",
  ] },
  { v: "1.350.0", items: [
    "Chat view (Mac and phone): while a goal is on, \"◎ Goal: …\" shows above the box, as the terminal shows it; each check that finds it not met yet shows its reason in a short line; \"Goal met\" or \"Goal cleared\" when it ends (a cleared goal showed as met).",
    "Chat view: Claude's replies are formatted for reading: paragraphs with space between them, lists (nested too), headings, tables.",
    "Chat view: Claude's mode is no longer shown (⇧Tab in the box still changes it on the Mac).",
    "Chat view: a command such as /goal clear no longer stays shown as on its way.",
  ] },
  { v: "1.349.0", items: [
    "Phone access: paste a photo into the chat box, or choose one with the photo icon: it shows above the box as a small picture (× to remove) and goes with your next message.",
    "Fixed: a session could show as needing input (yellow), and a message sent from the chat view could stop Claude and get lost, when its conversation had words like \"Esc to cancel\" in it. Only Claude's last lines count now.",
    "Chat view: Claude's questions show their question and each choice's description; \"Type something\" and \"Chat about this\" are left out (type in the box instead).",
    "Chat view: a pasted image no longer stays faded after it is sent (Claude shows it as \"[Image #1]\").",
  ] },
  { v: "1.348.0", items: [
    "Chat view: paste an image, or drop a file on the session: it shows above the box (an image as a thumbnail, × to remove) and goes with your next message. For a session on a host, Shelf copies it there first.",
    "Chat view: a message that does not arrive (a /btw box took it, say) shows \"Not sent\"; click it to put it back in the box. An open /btw box is closed before a message is sent.",
    "Chat view: a wider column, and your images show as their names in your messages.",
    "Chat view (Mac and phone): what happens shows as colored lines: a command's output (\"Goal set: …\"), \"Goal met\", \"Interrupted\", a compaction, Claude's recap, errors.",
    "Chat view (Mac and phone): a message sent while Claude works shows \"Queued\" until Claude takes it, as in the terminal. Click Send now to give it to Claude at once (Ctrl-X Ctrl-S in the terminal), or Edit to take the queued messages back into the box (↑ there).",
    "Chat view (Mac and phone): Claude's mode (auto, plan…) shows next to the box (on the phone, at the top); click it, or push ⇧Tab, for the next one. Esc or Ctrl-C stops Claude.",
    "Chat view (Mac and phone): more of Shelf's theme colors, and links you can click.",
  ] },
  { v: "1.347.0", items: [
    "Chat view (Settings > Sessions, off at first): sessions show as a chat, as on the phone. Your messages and Claude's replies, \"Working · <step>\" while it works, its questions as buttons. Off: the terminals, as before.",
    "Phone access: a session that Claude says is working shows the green dot in the list, even when a Mac window shows it late.",
  ] },
  { v: "1.346.0", items: [
    "Phone access: while Claude works, the chat shows its current step (\"Working · Edit phone.html\"). Touch it to see the steps since your last message.",
    "Phone access: scroll up in the chat for earlier messages (before, only the last part of a long session showed).",
    "Phone access: the page has the colors chosen in Settings > Colors, and changes with them.",
  ] },
  { v: "1.345.0", items: [
    "Phone access: the chat shows \"Working in the background…\" (grey) when only background work runs, and no longer has a second status dot at the top.",
    "Phone access: green dots no longer have a glow, only the pulse.",
  ] },
  { v: "1.344.0", items: [
    "Phone access: a session opens as a chat, with only your messages and Claude's replies. \"Working…\" shows while Claude works, and its questions show as buttons. The >_ icon at the top right shows the terminal.",
  ] },
  { v: "1.343.0", items: [
    "Cockpit: the /btw history is now cleared when it has more questions than it shows (\"+12 earlier /btw\").",
  ] },
  { v: "1.342.0", items: [
    "Cockpit: a /btw box no longer stays open in a narrow session (the phone's, say), where Claude's longer keys line wraps.",
    "Cockpit: summaries no longer end with part of the keys line (\"⇧←/→ to browse · c to copy…\").",
    "Cockpit: when all the /btw questions in a session's history are Shelf's, Shelf clears the history as it closes the box. Your own /btw questions are kept.",
    "After a monitor is connected or removed, each session shown is drawn again, so its bottom is no longer cut off.",
  ] },
  { v: "1.341.0", items: [
    "Phone access: each session has the same status dot as on the Mac, background work (grey, or blue with a grey badge) included.",
  ] },
  { v: "1.340.0", items: [
    "Phone access: touch and hold a session for its menu: Keep running, Pin, Rename (Claude gets the name too), and Stop session.",
  ] },
  { v: "1.339.0", items: [
    "Phone access: a smaller Shelf logo and name at the top of the session list.",
  ] },
  { v: "1.338.0", items: [
    "Dictation without duplicates on a phone too, and no doubled first letter or repeated final text when dictation ends.",
  ] },
  { v: "1.337.0", items: [
    "Dictation into a session (the Mac's, or a phone's) no longer types each partial version of the text: only the changes go to Claude.",
  ] },
  { v: "1.336.0", items: [
    "Phone access: the Shelf logo at the top of the session list.",
  ] },
  { v: "1.335.0", items: [
    "Phone access: the workspace and machine open Shelf's own menu instead of the phone's pop-up; no gap between the keys and the keyboard.",
  ] },
  { v: "1.334.0", items: [
    "Phone access: ＋ New starts a session (in a project folder), a chat, or a bot; the Sessions, Bots and Chats icons switch the list, as in the sidebar.",
  ] },
  { v: "1.333.0", items: [
    "Phone access: Add to Home Screen shows the Shelf icon.",
  ] },
  { v: "1.332.0", items: [
    "Phone access: the mark before Claude's replies is a plain dot, not an emoji.",
  ] },
  { v: "1.331.0", items: [
    "Phone access: a pinned session shows under Pinned only, as in the sidebar; the photo and ↵ keys look like the others.",
  ] },
  { v: "1.330.0", items: [
    "Phone access: type in the terminal (touch it for the keyboard); the text box is gone. The key bar has the photo icon and ↵.",
  ] },
  { v: "1.329.0", items: [
    "Phone access: a photo icon beside the text box sends photos to the session; their paths go into the box, to send with your words.",
  ] },
  { v: "1.328.0", items: [
    "Phone access: the session list looks like the sidebar: Active, Pinned and Projects, with the same status dots and ∞. Opening a session on the phone counts as seen.",
    "Phone access: one row of the keys Claude needs (Esc, ↑, ↓, ⇧Tab, ^C), and a round ↵ button that sends, or presses Enter when the box is empty.",
  ] },
  { v: "1.327.0", items: [
    "Settings > Phone access: see and use your sessions in a phone's browser, through a tunnel whose command you give. Help > Shelf Help has the steps.",
    "A session shown at a smaller size elsewhere (on a phone) has empty space around it here, not dots.",
    "Cockpit: a session open on a phone is not asked for its status.",
  ] },
  { v: "1.326.0", items: [
    "The window stays see-through when you click away from it.",
  ] },
  { v: "1.325.0", items: [
    "Settings > Colors > See-through: how much of the desktop shows behind the new-session page and the Cockpit (12% as before).",
  ] },
  { v: "1.324.0", items: [
    "A session open in two workspaces is no longer left blue in one after you look at it in the other.",
  ] },
  { v: "1.323.0", items: [
    "After a monitor is connected or disconnected, sessions are measured again, so their bottom is no longer cut off.",
  ] },
  { v: "1.322.0", items: [
    "Cockpit: a session that does not answer its /btw question within 30 seconds has the box closed, instead of left on \"Answering…\".",
  ] },
  { v: "1.321.0", items: [
    "The right panel keeps its share of the window when the window changes size; it no longer covers the session in a smaller window.",
  ] },
  { v: "1.320.0", items: [
    "Diffs and the file panel have more space between lines, as in IntelliJ.",
  ] },
  { v: "1.319.0", items: [
    "Diffs: a long line that wraps goes on under its own text, and each difference has a stronger tint with an edge above and below it.",
  ] },
  { v: "1.318.0", items: [
    "Shelf Help tells how to search it, and that the Cockpit shows sub-agents of sessions on other hosts.",
  ] },
  { v: "1.317.0", items: [
    "Cockpit: sub-agents of sessions on other hosts are shown too, as for this Mac's sessions.",
  ] },
  { v: "1.316.0", items: [
    "A test update: no other changes.",
  ] },
  { v: "1.315.0", items: [
    "Shelf Help no longer names the path of its saved copy.",
  ] },
  { v: "1.314.0", items: [
    "Shelf Help no longer shows its file's path at the bottom.",
  ] },
  { v: "1.313.0", items: [
    "The Help menu no longer shows the Mac's own search box (1.312 did not remove it).",
  ] },
  { v: "1.312.0", items: [
    "Shelf Help has a search field: matches are highlighted, Enter and Shift+Enter go to the next and previous one, and Command-F and Command-G work in it.",
    "The Help menu no longer shows the Mac's own search box.",
  ] },
  { v: "1.311.0", items: [
    "Updates: a Shelf app can come with its own update link, and with a cookie file for a link that needs a login.",
  ] },
  { v: "1.310.0", items: [
    "Help > Shelf Help: a guide to every feature and shortcut, shown over the window.",
    "Shelf keeps a copy of the help at ~/Library/Application Support/Shelf/HELP.md, for agents to read.",
  ] },
  { v: "1.309.0", items: [
    "Settings: the Claude command can be just a name, such as claude-shared: Shelf runs it from the workspace's config folder if it's there, else from the PATH.",
  ] },
  { v: "1.308.0", items: [
    "A test update: nothing else changed.",
  ] },
  { v: "1.307.0", items: [
    "Settings: a Claude command for This Mac and for each host (empty: claude), used to start and resume sessions and for Shelf's own Claude calls.",
  ] },
  { v: "1.306.0", items: [
    "Cockpit: each session's sub-agents show as small nodes beside it: green while running, blue when done, red if failed or stopped.",
    "Hover or click a sub-agent for its task, time, model and last step (sessions on this Mac).",
  ] },
  { v: "1.305.0", items: [
    "Cockpit: hosts and sessions open where they were last, also after a restart.",
  ] },
  { v: "1.304.0", items: [
    "Cockpit: closing its question box with Esc before the answer comes shows the session's real status right away.",
  ] },
  { v: "1.303.0", items: [
    "Cockpit: many sessions around a host in the middle also start at uneven angles, never an even ring.",
  ] },
  { v: "1.302.0", items: [
    "Cockpit: sessions around a host in the middle start at natural, uneven angles instead of an even ring.",
  ] },
  { v: "1.301.0", items: [
    "Cockpit: a typed message with an apostrophe in it shows whole, not cut at the apostrophe.",
    "Cockpit: a one-time task asked about again is no longer taken for an ongoing connection.",
  ] },
  { v: "1.300.0", items: [
    "Cockpit: every host shows, even with no live sessions.",
    "Cockpit: a cleaner layout when it opens, with fewer crossing lines.",
    "Sidebar: the Sessions, Chats and Bots tabs get a dot when that view has something for you.",
  ] },
  { v: "1.299.0", items: [
    "Cockpit: a one-time connection agreed in chat goes away once it is done.",
  ] },
  { v: "1.298.0", items: [
    "Cockpit: a message one agent typed into another shows the right text, not another part of the command.",
  ] },
  { v: "1.297.0", items: [
    "Long messages typed into a session go in pieces, so the start is no longer lost.",
    "Cockpit: a scheduled job sits closer to its session.",
  ] },
  { v: "1.296.0", items: [
    "Starting a session on another host switches the sidebar to that host.",
    "Cockpit: a connection not confirmed yet is yellow, apart from the purple \"through a window\" one; session circles are a bit smaller.",
    "Connections no longer name hosts, and when a new one replaces an older order, both sides are told.",
    "A scheduled job hangs off its host only when its session was deleted.",
  ] },
  { v: "1.295.0", items: [
    "Cockpit: sessions sit a little farther from their host, to fit the bigger circles.",
  ] },
  { v: "1.294.0", items: [
    "Cockpit: bigger session circles, with names on up to three lines.",
    "The graph grows a little when the window has room.",
  ] },
  { v: "1.293.0", items: [
    "Cockpit: session-only scheduled jobs show too (dashed ring), and come back when you reopen their session.",
    "Job nodes are smaller and sit right next to their session.",
    "Each node has a small icon: host, session, chat, bot or job.",
  ] },
  { v: "1.292.0", items: [
    "A resumed session's scheduled jobs are counted again (they showed as 0).",
    "Cockpit: clicking a job node shows its details, including the cron line; schedules read more clearly.",
    "Job nodes are lighter and a bit larger.",
  ] },
  { v: "1.291.0", items: [
    "Cockpit: Claude's scheduled jobs show as orange clock nodes, linked to their session, with when they run next on hover.",
    "A job whose session no longer runs is greyed; right-click it to delete it.",
    "Unconfirmed connections are now violet (orange is for scheduled jobs).",
  ] },
  { v: "1.290.0", items: [
    "Cockpit: a connection that says \"each other\" (or both, together, sync) is set up both ways, and both sessions are told.",
  ] },
  { v: "1.289.0", items: [
    "Moving a session to another host makes the copy a session of its own (a new ID): opening the original again no longer mixes up the two.",
  ] },
  { v: "1.288.0", items: [
    "Cockpit: a connection you end in chat goes away: after you write to a connected session, Shelf asks it again (at most every 5 minutes, when it is free and not on screen).",
  ] },
  { v: "1.287.0", items: [
    "Cockpit: a connection no longer turns red when the agent is only waiting to send (the other was busy): it is looked at again later.",
    "Cockpit: an agent that got what it needed another way (reading the other's window) counts as reached.",
  ] },
  { v: "1.286.0", items: [
    "Cockpit: Shelf no longer types its questions into a session you have on screen.",
    "Cockpit: the links question is no longer cut off at the start.",
    "Cockpit: a session on a host connected to one on this Mac now gets a purple arrow: it answers in its own window, and the other reads it there.",
    "Cockpit: fewer false red arrows: an agent that can't be answered back still counts as reached.",
  ] },
  { v: "1.285.0", items: [
    "Cockpit: a session moved to another host keeps its connections, and the agents it works with are told where it runs now.",
  ] },
  { v: "1.284.0", items: [
    "Cockpit: clicking a host's circle also makes new sessions and terminals open on that host.",
  ] },
  { v: "1.283.0", items: [
    "Cockpit: a dot travels along an arrow when a message goes between two sessions.",
    "Cockpit: a one-time connection stays until the other side answers (or the message was only information), not as soon as it is sent.",
    "Cockpit: recent plain messages are grey; a connection keeps its color while the two talk.",
  ] },
  { v: "1.282.0", items: [
    "Cockpit: a status question in progress when Shelf restarts no longer leaves its box open in the session.",
  ] },
  { v: "1.281.0", items: [
    "No more flash of the desktop when a window opens: it shows in its colors first, then turns see-through.",
  ] },
  { v: "1.280.0", items: [
    "Cockpit: a session moved to another host stays in view and glides over to its new host, without blinking out.",
    "Cockpit: status answers come in faster, and all sessions are asked at once.",
    "Cockpit: nodes no longer jump when one comes or goes.",
  ] },
  { v: "1.278.0", items: [
    "Cockpit: a one-time sync agreed in chat shows as a dashed blue arrow until it is done; ongoing ones stay solid.",
    "Agents told to reach another session are told how to type into it safely, so long messages arrive whole.",
  ] },
  { v: "1.277.0", items: [
    "Cockpit: connections made in chat are checked more strictly, so one-sided or imagined ones no longer show.",
  ] },
  { v: "1.276.0", items: [
    "Cockpit: answers come back again (an extra Enter was closing the question's box).",
  ] },
  { v: "1.275.0", items: [
    "Cockpit: questions to kept (∞) sessions go through tmux, so a stale tab no longer swallows them.",
    "Cockpit: a question that didn't arrive is sent again instead of waiting on \"Answering…\".",
  ] },
  { v: "1.274.0", items: [
    "Cockpit: when Shelf starts or the Cockpit opens, sessions that wrote since their last summary are asked again.",
  ] },
  { v: "1.273.0", items: [
    "Cockpit: a host Shelf can't reach has a red dotted outline; its sessions are greyed.",
    "Cockpit: sessions open in Shelf but not on screen are asked when they finish too.",
  ] },
  { v: "1.272.0", items: [
    "Cockpit: connections you make are orange until confirmed (they were violet).",
  ] },
  { v: "1.271.0", items: [
    "Cockpit: session names no longer flicker while the circles move.",
  ] },
  { v: "1.270.0", items: [
    "Moving a kept (∞) session off this Mac stops it here too.",
    "Cockpit: dragging a running session to another host moves it without asking.",
    "Generated session names no longer start with \"Session title:\".",
  ] },
  { v: "1.269.0", items: [
    "Cockpit: a session dragged to another host starts running there, in the background.",
    "Cockpit: a circle you drag and let go floats back to its place.",
  ] },
  { v: "1.268.0", items: [
    "Cockpit: right-click a session for its menu (stop, delete, move, and more).",
    "Moving a session copies it compressed, and its row shows \"Moving to…\" meanwhile.",
    "Dragging a session to a host in the Cockpit no longer switches you to it.",
  ] },
  { v: "1.267.0", items: [
    "Cockpit: hosts hold still while you drag a session, so you can drop it on one.",
  ] },
  { v: "1.266.0", items: [
    "Cockpit: drag a session onto another host's node to continue it there.",
    "Sessions can move from one host straight to another (right-click: Continue on <host>…).",
  ] },
  { v: "1.265.0", items: [
    "Cockpit: when the first session can't reach the other, a way back that waited for it goes, and the other is not told.",
    "Connecting from a session Shelf can't type into says so instead of making the arrow; one that can't be told in time turns red.",
    "Removing a red or waiting connection tells no one; connecting the same two again replaces what was still waiting.",
    "Messages sent during a connection no longer start a question about connections once it ends.",
  ] },
  { v: "1.264.0", items: [
    "Cockpit: an arrow goes from the session that starts contact; a reply is part of the ask, not an arrow back.",
    "For a one-time ask (such as \"sync up\"), only the first session is told; it is checked for whether it got what it asked.",
    "Sessions open in Shelf are not asked about their connections until you leave them.",
  ] },
  { v: "1.263.0", items: [
    "Cockpit: a session told to talk to another is also told where that one runs (its tmux session, and the host's ssh name), so a new session can reach it too.",
    "The other session is told about a connection only once the first one has reached it.",
  ] },
  { v: "1.262.0", items: [
    "Cockpit: a connection the sessions made in chat shows as confirmed (blue) at once.",
  ] },
  { v: "1.261.0", items: [
    "Cockpit: a connection is violet and dotted until it is confirmed, then blue: dashed for one time, solid for ongoing.",
    "Removing a connection tells the session to stop (and the other one, when it is part of it); if Shelf can't type into it, the connection stays.",
    "Sessions already connected are no longer asked again about their connections on each message.",
    "The grey dotted arrow after a talk and the red one each last 5 minutes.",
  ] },
  { v: "1.260.0", items: [
    "Cockpit: a connection that doesn't work is now a clear red, dotted arrow.",
  ] },
  { v: "1.259.0", items: [
    "Cockpit: when sessions talk, Shelf asks them (with /btw, when free) what they keep doing together, and shows it as a connection.",
    "⌘-drag now takes into account connections made in chat and the sessions' last messages to each other.",
    "Both directions of a new connection are checked; one that fails turns red, and the other side is told it can't receive messages that way.",
  ] },
  { v: "1.258.0", items: [
    "Cockpit: when the first session answers that it can't reach the other, the connection turns red and says why.",
    "The ⌘-drag line stays while the box asks how they work together.",
  ] },
  { v: "1.257.0", items: [
    "Cockpit: connecting two sessions with nothing between them yet tells the first one at once.",
  ] },
  { v: "1.256.0", items: [
    "Cockpit: on a new connection, Haiku looks at what is in effect between the two sessions each way and decides what changes on both sides, and what each is told.",
  ] },
  { v: "1.255.0", items: [
    "Cockpit: connecting two sessions again either replaces what the first was asked or adds to it, and it is told which.",
    "A one-time connection goes once the first session has done it, however it reached the other.",
  ] },
  { v: "1.254.0", items: [
    "Cockpit: a connection to work together (both ways) gets an arrow each way, and both sessions are told.",
    "Text Shelf types into a session (connections, /btw) is sent reliably, not left in its prompt.",
  ] },
  { v: "1.253.0", items: [
    "Cockpit no longer asks a session with /btw while a Shelf on another Mac has it open.",
  ] },
  { v: "1.252.0", items: [
    "Cockpit: a one-time connection (check status, review this) goes once it is used; an ongoing one stays until you remove it.",
  ] },
  { v: "1.251.0", items: [
    "Cockpit: connections you make are violet; the ⌘-drag line snaps to the session it would connect.",
    "Click a connection to remove it; a click elsewhere closes the box.",
    "Sessions open in Shelf are no longer asked automatically with /btw.",
  ] },
  { v: "1.250.0", items: [
    "Cockpit: ⌘-drag from one session onto another to connect them. Say how the first should work with the second, and Shelf tells it.",
    "A connection's arrow stays until you click it and remove it; it turns green while they talk.",
  ] },
  { v: "1.249.0", items: [
    "The new-session page is a little see-through too, like the Cockpit.",
    "Cockpit: opening a bot or chat switches the sidebar to Bots or Chats.",
  ] },
  { v: "1.248.0", items: [
    "Cockpit: no dark shade around the circles.",
  ] },
  { v: "1.247.0", items: [
    "Cockpit: a little see-through, so the wallpaper's blur shows behind it.",
  ] },
  { v: "1.246.0", items: [
    "Cockpit: circles get smaller when space is tight and back to full size when there is room.",
    "The graph's spacing is back to how it was before 1.244.",
  ] },
  { v: "1.245.0", items: [
    "Cockpit: click a host to show it in the sidebar (the Cockpit stays on screen).",
  ] },
  { v: "1.244.0", items: [
    "Cockpit: the graph spreads out over the page.",
    "A node you drag stays put until a session comes or goes; then all move again.",
    "The live count at the top is gone.",
  ] },
  { v: "1.243.0", items: [
    "Cockpit: an arrow between sessions is green for a minute after they talk, then dotted grey for 10 minutes.",
  ] },
  { v: "1.242.0", items: [
    "Cockpit arrows curve around nodes in their way, and are straight otherwise.",
    "All arrows are light grey; one between sessions turns dim and dotted 5 minutes after their last message.",
  ] },
  { v: "1.241.0", items: [
    "Cockpit: an arrow for typed text goes to the running copy of a session moved between this Mac and a host.",
  ] },
  { v: "1.240.0", items: [
    "Cockpit arrows also show when an agent types into another session's terminal (as tasks does to sessions on a host).",
    "The ring only marks a finished (blue) session with work in the background.",
    "Cockpit art covers the whole page.",
  ] },
  { v: "1.239.0", items: [
    "Cockpit: a session that ended leaves the graph with its arrows; arrows fade over 30 minutes.",
  ] },
  { v: "1.238.0", items: [
    "Cockpit: sessions that talk sit next to each other, so their arrows no longer cross the host.",
  ] },
  { v: "1.237.0", items: [
    "Cockpit arrows point the right way: the session that wrote is found even when its name differs.",
    "A ring around a session now means work running in the background.",
    "Cockpit always shows every running session (its setting is gone).",
  ] },
  { v: "1.236.0", items: [
    "Cockpit arrows now include agents that already finished: they show as small faded nodes.",
    "An arrow stays for an hour after the last message.",
  ] },
  { v: "1.235.0", items: [
    "Cockpit: arrows from each host to its sessions; no pulsing; smaller summary on hover, without the host.",
    "Arrows between sessions also count messages sent before the last update.",
  ] },
  { v: "1.234.0", items: [
    "Cockpit is now the graph only, over the background art. Hover a session for its summary; click to open it.",
    "Arrows show when one session messages another (for 30 minutes); hover one for the message.",
    "Sessions that show up later grow in and move into place.",
  ] },
  { v: "1.233.0", items: [
    "Cockpit: a Graph view (List | Graph at its top). Each host with its sessions around it; click one for its summary, double-click to open it.",
  ] },
  { v: "1.232.0", items: [
    "Cockpit: a grey bar at the left of each row that changed since you last looked.",
  ] },
  { v: "1.231.0", items: [
    "Cockpit updates each session automatically when it finishes work (now on by default; Settings > Sessions turns it off).",
  ] },
  { v: "1.230.0", items: [
    "Cockpit now shows only sessions working on their own: bots, ones kept running, and ones with scheduled or background work. Settings > Sessions can show all running ones again.",
  ] },
  { v: "1.229.0", items: [
    "In a session's ⋯ menu, Stop session is now just above Delete.",
  ] },
  { v: "1.228.0", items: [
    "Cockpit asks each agent again (with /btw), now for one short sentence, shown on one line.",
    "Sessions whose folder no longer exists are no longer listed or found by search (they could not be opened).",
  ] },
  { v: "1.227.0", items: [
    "Cockpit: each summary now comes from the session's transcript (its last reply, summed up by Haiku). Nothing is typed into your sessions anymore.",
    "Each window keeps its own zoom (⌘+ / ⌘−).",
  ] },
  { v: "1.226.0", items: [
    "Fixed: deleting a session shown side by side no longer closes the other one.",
    "Fixed: chat folders of other workspaces, and a chat's conversation after /clear, are no longer removed at start.",
    "Fixed: pasting several images at once; Markdown files with a \"%\" in a link; dragging a pinned session.",
    "Fixed: long or non-English output from remote Macs could arrive cut off or garbled.",
  ] },
  { v: "1.225.0", items: [
    "Fixed: after Redraw screen (or a display change) in one session, other sessions could show wrong letters until redrawn.",
  ] },
  { v: "1.224.0", items: [
    "File > New Window opens another window of a workspace, for another screen or desktop. Each has its own sessions on screen; the list, pins and Cockpit are shared.",
    "Cockpit: a /btw box left open (after sleep or a dropped connection) is now closed, and its answer kept.",
    "Terminals redraw their letters after the Mac wakes, instead of showing scrambled characters.",
  ] },
  { v: "1.223.0", items: [
    "Cockpit: a status from Claude while it answers (like \"Authentication failed · retrying\") is no longer taken as the agent's answer; it waits for the real one.",
  ] },
  { v: "1.222.0", items: [
    "What's new: this window, once after each update.",
    "Cockpit: the box of an agent's answer is closed again if it stays open; if it still won't close, its row says \"box open\" (Esc in the session closes it).",
    "Cockpit is a list: a row per session, its answer in up to 2 lines, in your text color, with no state labels.",
  ] },
];
const verNum = (v) => v.split(".").reduce((n, x) => n * 1000 + (+x || 0), 0);
function showWhatsNew(since, current) {
  const list = WHATS_NEW.filter((x) => verNum(x.v) > verNum(since) && verNum(x.v) <= verNum(current));
  if (!list.length) return;
  const wrap = el("div", "wn-pop"), box = el("div", "wn-box");
  box.append(el("h2", "", `What's new in Shelf ${current.replace(/\.0$/, "")}`));
  for (const x of list) {
    if (list.length > 1) box.append(el("div", "wn-ver", x.v.replace(/\.0$/, "")));
    const ul = el("ul");
    for (const t of x.items) ul.append(el("li", "", t));
    box.append(ul);
  }
  const ok = el("button", "btn", "OK"), foot = el("div", "wn-foot");
  foot.append(ok);
  box.append(foot);
  const close = () => { wrap.remove(); document.removeEventListener("keydown", esc, true); };
  const esc = (ev) => { if (ev.key === "Escape" || ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); close(); } };
  ok.onclick = close;
  wrap.onclick = (ev) => { if (ev.target === wrap) close(); };
  document.addEventListener("keydown", esc, true);
  wrap.append(box);
  document.body.append(wrap);
  ok.focus();
}
setTimeout(() => window.api.whatsNew().then((r) => r && showWhatsNew(r.since, r.current)).catch(() => {}), 1500);

// ---------- start ----------

(async () => {
  // Load the terminal font before any terminal measures its character size.
  await Promise.all(["13px", "bold 13px"].map((f) => document.fonts.load(`${f} "SF Mono"`).catch(() => null)));
  const roots = await window.api.getRoots();
  $("roots").textContent = roots.length ? "Folders: " + roots.join(", ") : "";
  $("roots").classList.toggle("hidden", !roots.length);
  $("roots").title = roots.join("\n");
  setTermFont(await window.api.termFontGet());
  userName = await window.api.whoami();
  panel = await window.api.panelInfo();
  applyPanel();
  await ckLookAround();
  try { activeOrder = JSON.parse(localStorage.getItem("activeOrder:" + panel.id)) || []; } catch {}
  folderView = await window.api.folderViewGet();
  conn = localStorage.getItem(connKey()) ?? localStorage.getItem(connKey(1)) ?? "";
  loadView();
  setHomeKind(viewKind()); // the first page, as the view
  syncPick("mode-select", "mode-text");
  syncPick("model-select", "model-text");
  syncPick("effort-select", "effort-text");
  setFolder(null);
  await refresh();
  // Default the new-session folder to the most recent session's folder.
  if (!newFolder) { const f = startFolder(""); if (f) setFolder(f); }
  $("prompt").focus();
  requestAnimationFrame(homeDots.start); // the new-session page's backdrop
  setInterval(() => { if (document.hasFocus()) refresh(); }, POLL_MS);
  await pollLive();
  setInterval(pollLive, 2000);
  localTmux = await window.api.localTmux();
  hosts = await window.api.hosts();
  hostsLoaded = true;
  if (!conns().includes(conn)) { conn = conns()[0] || ""; loadView(); if (!activeId) setHomeKind(viewKind()); }
  // The connection shown last: its own start folder (the folder chosen above is on this Mac). A host's "~" is known
  // after its first listing; pollRemote fills it in then.
  if (conn) setFolder(startFolder(conn), conn); else setHost("");
  renderList();
  window.api.started();
  pollRemote();
  popOpen();
  // Remote calls go over the network: every 2 s while the window is in front, else every 10 s.
  let lastRemote = Date.now();
  setInterval(() => {
    if (Date.now() - lastRemote >= (document.hasFocus() ? 2000 : 10000)) { lastRemote = Date.now(); pollRemote(); }
  }, 1000);
})();

// ---------- chat view (Settings > Sessions > Chat view: where sessions start) ----------
// A session can show as a chat, as on the phone (see phone.html): your messages and Claude's replies,
// read from its transcript (see readChat in main.js); while Claude works, "Working · <its step>" (click: the steps of
// this turn); its questions as buttons. The terminal goes on underneath, unseen: the chat's box types into it, and its
// screen says whether Claude works or asks. A question the chat cannot show as buttons: the terminal shows until it
// is answered. The icon in the top bar switches a session between its chat and its terminal (with the setting on or
// off), kept for it on this Mac; the setting says where the others start.
// (var: showTerm and renderHeader use these, and can run before this part of the file has.)
var cvSetting = false;
// A session's own choice ({ id: "chat" | "term" }, kept on this Mac): the setting is only where each one starts.
var cvPick = (() => {
  try {
    const p = JSON.parse(localStorage.getItem("chatViewPick") || "null");
    if (p) return p;
    return Object.fromEntries((JSON.parse(localStorage.getItem("chatViewTerm") || "[]")).map((id) => [id, "term"])); // (as before: those switched to the terminal)
  } catch { return {}; }
})();
function cvOn(id) { return terms.has(id) && (cvPick?.[id] ? cvPick[id] === "chat" : !!cvSetting); }
window.api.chatViewGet().then((on) => { cvSetting = on; cvShow(); }).catch(() => {});
window.api.onChatView((on) => { cvSetting = on; cvShow(); if (activeId && !cvFocus(activeId)) terms.get(activeId)?.term.focus(); });
var CV_CHAT_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5c3.3 0 6 2.1 6 4.8s-2.7 4.8-6 4.8c-.7 0-1.4-.1-2-.3L3 13.3l.8-2.6C2.7 9.8 2 8.6 2 7.3 2 4.6 4.7 2.5 8 2.5z"/></svg>';
var CV_CODE_ICON = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9 3 7 13"/></svg>';
var CV_TERM_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 4 4 4-4 4"/><path d="M8.5 12.5H13"/></svg>';
// Two icons side by side, as Claude's app: the chat and the terminal (</>); the one shown is lit, a click on the other
// switches. Beside a session's name: in the top bar (the session in front), and in each side-by-side pane's bar.
function cvSetView(id, view) {
  if (!id || !terms.has(id) || cvOn(id) === (view === "chat")) return;
  if (view === (cvSetting ? "chat" : "term")) delete cvPick[id]; else cvPick[id] = view; // (as the setting: no choice of its own)
  const keys = Object.keys(cvPick);
  for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete cvPick[k];
  try { localStorage.setItem("chatViewPick", JSON.stringify(cvPick)); } catch {}
  cvShow();
  if (id === activeId && !cvFocus(id)) terms.get(id)?.term.focus();
}
function cvSeg(idOf) {
  const b = el("span", "seg view-seg");
  for (const [view, icon, title] of [["chat", CV_CHAT_ICON, "Chat"], ["term", CV_CODE_ICON, "Terminal"]]) {
    const o = el("button", "seg-opt");
    o.dataset.view = view;
    o.innerHTML = icon;
    o.title = title;
    o.setAttribute("aria-label", title);
    o.onmousedown = (e) => e.stopPropagation(); // (in a pane's bar: not a drag, nor a click that focuses or renames)
    o.onclick = (e) => { e.stopPropagation(); cvSetView(idOf(), view); };
    b.append(o);
  }
  b.draggable = false;
  return b;
}
const cvSegShow = (b, id) => { const chat = cvOn(id); for (const o of b.children) o.classList.toggle("on", (o.dataset.view === "chat") === chat); };
{
  const b = cvSeg(() => activeId);
  b.id = "chat-btn";
  b.classList.add("hidden", "no-drag");
  document.querySelector("#topbar > .spacer").after(b); // (after the free room: at the right of the session's part of the bar)
}
// The top bar's chat/terminal icon: with Chat view on, for a session open here. It shows what a click switches to.
function cvButton() {
  const b = $("chat-btn");
  if (!b) return;
  const on = !!activeId && terms.has(activeId); // (with Chat view off too: a session can be shown as a chat)
  b.classList.toggle("hidden", !on);
  if (!on) return;
  cvSegShow(b, activeId);
}
// Each session: its view as the setting says; a chat view made the first time it shows.
function cvShow() {
  for (const [id, t] of terms) {
    const on = cvOn(id);
    t.el.classList.toggle("chat-on", on);
    if (on && !t.cv) cvMake(id, t);
    if (on && t.el.classList.contains("show")) { cvRender(t, true); cvPoll(id, t); }
    if (t.seg) cvSegShow(t.seg, id); // (its pane's bar)
  }
  cvButton();
}
function cvFocus(id) {
  const t = terms.get(id);
  if (!cvOn(id) || !t?.cv || t.el.classList.contains("cv-raw")) return false;
  t.cv.ta.focus();
  return true;
}
function cvMake(id, t) {
  const root = el("div", "cv"), list = el("div", "cv-list"), col = el("div", "cv-col");
  const btw = el("div", "cv-ask cv-btw hidden"), panel = el("div", "cv-ask cv-panel hidden"), ask = el("div", "cv-ask hidden"), working = el("div", "cv-working idle"), steps = el("div", "cv-steps hidden"), goal = el("div", "cv-goal hidden");
  const line = el("div", "cv-working-line"), wdot = el("span", "dot working"), wtext = el("span", "cv-working-text", "Working…");
  line.append(wdot, wtext);
  working.append(steps, line);
  list.append(col);
  const bar = el("form", "cv-bar"), ta = el("textarea"), go = el("button", "cv-go", "↑"), filesRow = el("div", "cv-files hidden");
  ta.rows = 1;
  ta.placeholder = "Message Claude";
  go.type = "submit";
  // The model and effort (as the conversation says), next to the box; click: a menu to change them.
  const meta = el("button", "cv-meta hidden");
  meta.type = "button";
  meta.title = "Claude's mode, model and effort: click to change";
  meta.onclick = (e) => { e.stopPropagation(); cvMetaMenu(t, meta); };
  bar.append(meta, ta, go);
  // ↓: to the end, while the chat is not at it (a long reply shows from its start, see cvReplyTop).
  const down = el("button", "cv-down hidden", "↓");
  down.type = "button";
  down.title = "To the end";
  down.onclick = () => { list.scrollTop = list.scrollHeight; };
  root.append(list, filesRow, bar, down);
  t.el.querySelector(".term-body").append(root);
  const cv = t.cv = { root, list, col, ask, btw, panel, working, steps, line, wdot, wtext, ta, go, goal,
    meta, filesRow, files: [], unqueued: new Map(), items: [], from: -1, start: 0, loaded: false, busy: false, olderBusy: 0, pending: [], hist: [], histAt: -1, stepsOpen: false, scr: { sig: "" }, bg: false, polledAt: 0 };
  // The first message, typed on the new-session page (Claude starts with it): on its way at once, as one typed here;
  // its conversation shows it only once Claude has written it (on a host, some seconds later).
  if (t.firstPrompt) { cv.pending.push({ t: t.firstPrompt, match: t.firstPrompt, at: Date.now(), q: false }); delete t.firstPrompt; }
  const key = () => [...terms].find(([, x]) => x === t)?.[0]; // (its id now: /clear gives it a new one)
  // (a scroll bar only at its tallest: at a laptop's scale one line can be a fraction of a pixel too tall, as in fitPrompt)
  // (and its border on top: the box's height takes it in, so the text alone was 2 px too tall for it)
  const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(200, ta.scrollHeight + ta.offsetHeight - ta.clientHeight) + "px"; ta.style.overflowY = ta.scrollHeight > ta.clientHeight + 2 ? "auto" : "hidden"; };
  const submit = () => {
    const id2 = key(), typed = ta.value.trim();
    if (!id2) return;
    // /effort or /model alone: the ⋯ menu (Claude's own picker for them is a full screen the chat can't show).
    if (/^\/(effort|model)$/i.test(typed) && !cv.files.length) { ta.value = ""; grow(); cvSlash(t); setTimeout(() => cvMetaMenu(t, cv.meta), 0); return; }
    // Its files (pasted images, dropped files) go first, as their paths: Claude reads them from there.
    const text = [...cv.files.map((f) => f.path.replace(/([^\w@%+=:,./-])/g, "\\$1")), typed].filter(Boolean).join(" ");
    if (!cv.files.length && /^\/(model|effort)\s+\S/i.test(typed)) { ta.value = ""; grow(); cvOnly(id2, typed).then(() => cvSend(id2, t, typed)); return; }
    if (!text) { if (cv.scr.working) cvStop(t, id2); return; }
    cvSend(id2, t, text);
    if (typed && cv.hist[cv.hist.length - 1] !== typed) cv.hist.push(typed);
    cv.histAt = -1;
    // (a command such as /goal clear can run at once and leave no message in the conversation: not shown as on its way)
    // (its pictures as thumbnails; other files as "[2 files]")
    const imgs = cv.files.filter((f) => f.url).map((f) => f.url), other = cv.files.length - imgs.length;
    if (!typed.startsWith("/")) cv.pending.push({ t: (other ? `[${other === 1 ? "1 file" : other + " files"}] ` : "") + typed, imgs, match: typed || text, at: Date.now(), q: !!cv.scr.working }); // (q: sent while Claude works: it waits in its queue)
    for (const f of cv.files) if (f.url?.startsWith("blob:")) setTimeout(() => URL.revokeObjectURL(f.url), 600000); // (shown while it is on its way: 10 min at most)
    cv.files = [];
    cvFiles(t);
    ta.value = "";
    grow();
    cvSlash(t);
    cvRender(t, true);
  };
  bar.onsubmit = (e) => { e.preventDefault(); submit(); };
  list.addEventListener("click", (e) => { const a = e.target.closest("a[href]"); if (a) { e.preventDefault(); window.api.openUrl(a.href); } });
  // ⌘-click a path in the chat: it opens in the file panel; ⌘⌥-click: its changes, if it has any. As in the terminal.
  list.addEventListener("mousedown", (e) => {
    if (!e.metaKey || e.button !== 0 || e.target.closest("a[href]")) return;
    const cands = cvPathsAt(e);
    if (!cands.length) return;
    e.preventDefault();
    const s = findSession(key()), where = s?.cwd || "", host = s?.host || "";
    window.api.firstExisting(cands.map((c) => c.path), where, host).then((i) => {
      const pick = cands[i >= 0 ? i : cands.length - 1];
      openFile(pick.path, pick.line, where, host, e.altKey);
    });
  });
  list.addEventListener("mousemove", (e) => { list.style.cursor = e.metaKey && cvPathsAt(e).length ? "pointer" : ""; });
  ta.addEventListener("input", () => { if (cv.histAt >= 0 && ta.value !== cv.hist[cv.histAt]) cv.histAt = -1; grow(); cvGoIcon(t); cvSlash(t); }); // (an edited recalled message is no longer "in the history")
  ta.addEventListener("blur", () => setTimeout(() => t.cv.root.querySelector(".cv-slash")?.remove(), 150));
  ta.addEventListener("keyup", (e) => { if (e.key === " ") cvVoice(t, key(), e, false); });
  ta.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === " " && cvVoice(t, key(), e, true)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (/^\/(effort|model)$/i.test(ta.value.trim()) || !cvSlash(t, true)) submit(); } // (/effort, /model alone: the ⋯ menu at once, see submit)
    else if (e.key === "Escape" && cv.root.querySelector(".cv-slash")) { e.preventDefault(); cv.root.querySelector(".cv-slash").remove(); }
    else if (e.key === "Escape" && (!cv.btw.classList.contains("hidden") || !cv.panel.classList.contains("hidden"))) { e.preventDefault(); window.api.termWrite(key(), "\x1b"); } // (closes /btw's box or a panel: see cvBtw, cvPanel)
    else if (e.key === "Escape" && (cv.scr.working || cv.scr.ask)) { e.preventDefault(); cvStop(t, key()); }
    else if (e.key === "Tab" && !e.shiftKey && cvSlash(t)) { e.preventDefault(); cvSlash(t, true); }
    else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing && cv.hist.length &&
      (e.key === "ArrowUp" ? (!ta.value || cv.histAt >= 0) && !ta.value.slice(0, ta.selectionStart).includes("\n") : cv.histAt >= 0 && !ta.value.slice(ta.selectionEnd).includes("\n"))) { // earlier messages of yours, as in the terminal
      e.preventDefault();
      cv.histAt = e.key === "ArrowUp" ? (cv.histAt < 0 ? cv.hist.length - 1 : Math.max(0, cv.histAt - 1)) : cv.histAt + 1 >= cv.hist.length ? -1 : cv.histAt + 1;
      ta.value = cv.histAt < 0 ? "" : cv.hist[cv.histAt];
      ta.dispatchEvent(new Event("input"));
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
    else if (e.key === "Tab" && e.shiftKey) { e.preventDefault(); window.api.termWrite(key(), "\x1b[Z"); } // its mode, as in the terminal
    else if (e.key === "c" && e.ctrlKey && !ta.value && (cv.scr.working || cv.scr.ask)) { e.preventDefault(); cvStop(t, key()); }
  });
  list.addEventListener("scroll", () => { cv.atEnd = cvAtEnd(cv); cvDown(cv); cvOlder(key(), t); }, { passive: true });
  // The window or the pane made smaller (or larger): a chat at its end stays at its end (the Working line, Claude's
  // last words), not left where it was with them under the box.
  cv.atEnd = true;
  new ResizeObserver(() => { if (cv.atEnd) list.scrollTop = list.scrollHeight; cvDown(cv); }).observe(list);
  // A pasted image (a screenshot copied to the clipboard): saved to a file (copied to the host, for a session there)
  // and its path added to the box, as when an image is dropped on the session (Claude reads images from a path).
  ta.addEventListener("paste", async (e) => {
    const files = [...e.clipboardData.items].filter((i) => i.kind === "file" && i.type.startsWith("image/")).map((i) => i.getAsFile()).filter(Boolean);
    if (!files.length) return; // text: pasted as usual
    e.preventDefault();
    for (const f of files) { // (taken before any await: after it the clipboard data can't be read)
      const r = await window.api.savePastedImage(new Uint8Array(await f.arrayBuffer()), f.type);
      if (r.error) { alert(`Could not save the pasted image:\n${r.error}`); return; }
      let path = r.path;
      if (t.host) {
        const up = await window.api.remoteUpload(t.host, r.path);
        if (up.error) { alert(`Could not copy the image to ${t.host}:\n${up.error}`); return; }
        path = up.path;
      }
      cvAddFile(t, path, URL.createObjectURL(f));
    }
  });
  line.onclick = () => { const end = cvAtEnd(cv); cv.stepsOpen = !cv.stepsOpen; cvWorking(t); if (end) list.scrollTop = list.scrollHeight; };
  root.addEventListener("mousedown", (e) => { if (e.target === list || e.target === col) setTimeout(() => { if (!getSelection().toString()) ta.focus(); }, 0); });
}
// Voice (Claude's /voice, on in its settings): Space held in the empty box goes to Claude as in its terminal (a press,
// then the keyboard's repeats), and Claude listens until it stops; a short press takes its space back out. In tap mode
// each press starts or stops it. Only for a session on this Mac: Claude listens with this Mac's microphone.
function cvVoice(t, id, e, down) {
  const cv = t.cv, v = cv.def?.voice;
  if (!down) {
    if (cv.voiceKey === 1 && id) window.api.termWrite(id, "\x7f"); // (a short press: no space left at Claude's prompt)
    cv.voiceKey = 0;
    return false;
  }
  if (!v?.on || t.host || !id || cv.ta.value || cv.files.length || cv.scr.ask || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  e.preventDefault();
  if (v.mode === "tap") { if (!e.repeat) window.api.termWrite(id, " "); return true; }
  cv.voiceKey = e.repeat ? 2 : 1;
  window.api.termWrite(id, " ");
  return true;
}
// A file for the next message (a pasted image, a dropped file): shown above the box, a thumbnail for an image, × to
// take it off; its path goes with the message (see submit).
function cvAddFile(t, path, url) {
  t.cv.files.push({ path, url });
  cvFiles(t);
  t.cv.ta.focus();
  cvGoIcon(t);
}
function cvFiles(t) {
  const cv = t.cv;
  cv.filesRow.classList.toggle("hidden", !cv.files.length);
  cv.filesRow.replaceChildren(...cv.files.map((f) => {
    const chip = el("div", "cv-file");
    chip.title = f.path;
    if (f.url) { const img = el("img"); img.src = f.url; chip.append(img); } else chip.append(el("span", "cv-file-name", f.path.split("/").pop()));
    const x = el("button", "cv-file-x", "×");
    x.type = "button";
    x.title = "Remove";
    x.onclick = () => { if (f.url?.startsWith("blob:")) URL.revokeObjectURL(f.url); cv.files.splice(cv.files.indexOf(f), 1); cvFiles(t); cvGoIcon(t); };
    chip.append(x);
    return chip;
  }));
}
// A message from the chat view, made sure to arrive: a box of /btw's open (the Cockpit's, say) would take it, so it is
// closed first; and if the text still sits at Claude's prompt after it is sent, Enter again.
// Esc into its terminal: stops Claude (or closes its question). Stopped at work: the Working line says "Interrupted" at
// once (see cvWorking), not "Working…" until Claude's screen and conversation say so.
function cvStop(t, id) {
  if (!id) return;
  if (t.cv.scr.working && !t.cv.scr.ask) { t.cv.stopAt = t.cv.stopTake = Date.now(); cvWorking(t); }
  window.api.termWrite(id, "\x1b");
}
async function cvSend(id, t, text) {
  t.cv.stopAt = t.cv.stopTake = 0; // (a message: no longer "Interrupted"; and Claude's prompt is not taken back into the box: it is this message)
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const screen = () => { const b = t.term.buffer.active, out = []; for (let y = b.baseY; y < b.baseY + t.term.rows; y++) out.push(b.getLine(y)?.translateToString(true) || ""); return out; };
  // Its connection dropped (or it ended): connect again first, as Enter in the terminal does, then send when Claude's
  // prompt shows (up to 30 s; else the message shows "Not sent"). Before, the message went nowhere.
  if (!t.alive) {
    resume(id);
    for (let i = 0; i < 60 && !(t.alive && screen().some((l) => l.trimStart().startsWith("❯"))); i++) await pause(500);
    if (!t.alive) return;
    await pause(500);
  }
  // A box open (/btw's, a panel's): closed first, and the text sent only once it is gone. Typed into the box, Claude
  // drops the text and its Enter closes the box: the message was lost, with nothing said (Esc and a set 0.7 s, on a
  // slow host, say). Esc again only while the box still shows 1.5 s on (so never twice on an empty prompt: that opens
  // Claude's rewind menu); still there after 3: not sent, the text back in the box.
  const boxOpen = () => screen().filter((l) => l.trim()).slice(-3).some((l) => /(^\s*|·\s*)[Ee]sc to close\b/.test(l));
  for (let i = 0; boxOpen(); i++) {
    if (i === 3) { const cv = t.cv; if (!cv.ta.value.trim()) { cv.ta.value = text; cv.ta.dispatchEvent(new Event("input")); } return; }
    window.api.termWrite(id, "\x1b");
    for (let w = 0; w < 10 && boxOpen(); w++) await pause(150);
    if (!boxOpen()) await pause(200); // (Claude's prompt back first)
  }
  await window.api.chatSay(id, text, !!t.cv.scr.ask);
  // Its Enter can be missed (on a host the paste takes longer to land, and Claude took Enter as part of it): the
  // message then sits at Claude's prompt, unsent. Looked at for 10 s; still there with Claude free: Enter again.
  for (const wait of [900, 1500, 2500, 5000]) {
    await pause(wait);
    const s = cvScreenNow(t.term);
    if (s.working || s.ask) return; // (it went: Claude works on it, or asks something)
    if (cvInPrompt(s.input, text)) window.api.termWrite(id, "\r");
  }
}
// Text of yours sitting at Claude's prompt (input: as cvScreenNow reads it): its start, or Claude's "[Pasted text #1 …]"
// for a long one.
function cvInPrompt(input, text) {
  const norm = (x) => String(x || "").replace(/\s+/g, " ").trim();
  return !!input && (norm(input).includes(norm(text).slice(0, 30)) || /\[Pasted text #\d+/.test(input));
}
// A message of yours in the conversation (or its queue): the one sent from here that it is, no longer shown as on its
// way. Its text, or (Claude changes some: a pasted image's path becomes "[Image #3]") the oldest sent before it.
function cvArrived(pending, it) {
  let i = pending.findIndex((p) => it.t.includes((p.match || p.t).slice(0, 40)));
  if (i < 0) i = pending.findIndex((p) => !it.ts || p.at <= it.ts + 60000);
  if (i >= 0) pending.splice(i, 1);
}
// The goal that is on, from the conversation: the last "Goal set: …" (what /goal answers), unless met or cleared since.
// By their times, not their order: Claude Code can write a goal's "now active" note after the goal has ended, with the
// time it was set (a goal that waited in the queue, then cleared, showed as on).
function cvGoal(items) {
  let g = "", setAt = -1, endAt = -1;
  for (const it of items) {
    const m = /^Goal set: ([\s\S]+)/.exec(it.t), at = it.ts || 0;
    if (m && (it.who === "event" || it.who === "me")) { if (at >= setAt) { setAt = at; g = m[1].trim(); } }
    else if ((it.who === "event" && (it.kind === "goal" || /^Goal (cleared|removed|stopped)/i.test(it.t))) || (it.who === "me" && /^\/goal\s+clear\b/.test(it.t))) endAt = Math.max(endAt, at);
  }
  return setAt > endAt ? g : "";
}
// Claude's model and effort, from the conversation: its last request to the model, or a /model or /effort since.
const CV_MODELS = ["opus", "sonnet", "haiku", "fable"]; // (aliases: Claude resolves each to the newest model of its family)
const CV_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const cvModelName = (id) => {
  // (Also as Bedrock or Vertex name it: "us.anthropic.claude-opus-5-5-v1:0", "claude-opus-5-5@…"; a: an alias, as "opus".)
  const m = /claude-([a-z]+)-(\d+)-(\d+)/.exec(id || ""), a = /^(opus|sonnet|haiku|fable)\b/i.exec(id || "");
  if (a) return a[1][0].toUpperCase() + a[1].slice(1).toLowerCase();
  return m ? m[1][0].toUpperCase() + m[1].slice(1) + " " + m[2] + "." + m[3] + (/\[1m\]/i.test(id) ? " (1M)" : "") : id || "";
};
// live: as Claude's status line last said (see chatLive in main.js): the session's own. Else the conversation's last
// request to the model, or a /model or /effort since; else Claude's defaults on that machine (def, see chatDefaults),
// marked as such (guess: the session can differ, as with /effort for this session only).
function cvModel(items, def, live) {
  let model = "", effort = "";
  for (const it of items) {
    if (it.who === "meta") { model = cvModelName(it.model); effort = it.effort || ""; continue; }
    if (it.who !== "event" || it.kind !== "cmd") continue;
    const m = /^Set model to `?(.+?)`?(?: and saved\b| for this session\b| \(|$)/.exec(it.t), e = /^Set effort level to ([a-z]+)/.exec(it.t);
    if (m) model = m[1].trim();
    if (e) effort = e[1];
  }
  if (live?.model) model = /claude-[a-z]+-\d+-\d+|^(opus|sonnet|haiku|fable)\b/i.test(live.model) ? cvModelName(live.model) : live.name || live.model;
  if (live?.effort) effort = live.effort;
  const guess = {};
  if (!model && def?.model) { model = cvModelName(def.model); guess.model = true; }
  if (!effort && def?.effort) { effort = def.effort; guess.effort = true; }
  return { model, effort, guess };
}
// Its menu: a model or an effort, typed as /model or /effort (as in the terminal: Claude Code saves it as the default
// for new sessions too).
// Claude's modes, in the order Shift-Tab goes through them (auto only when Claude has it on); a mode is chosen by
// pressing Shift-Tab until the footer shows it.
const CV_MODES = ["manual", "accept edits", "plan", "auto"];
const cvModeName = (m) => (m || "").replace(/ mode$/, "").replace(/^(accept edits?|default)$/, (x) => (x === "default" ? "manual" : "accept edits")) || "manual"; // (an older Claude shows no mode for its default one)
async function cvSetMode(t, want) {
  const id = cvKey(t);
  const now = () => cvModeName(cvScreenNow(t.term).mode);
  for (let i = 0; id && i < 6; i++) {
    const was = now();
    if (was === want) return;
    window.api.termWrite(id, "\x1b[Z");
    for (let k = 0; k < 25 && now() === was; k++) await new Promise((r) => setTimeout(r, 100)); // (its footer redrawn)
    await new Promise((r) => setTimeout(r, 150));
  }
}
// A model not in the menu's list (another one, or a name not known here): shown ticked, to see; not one to choose.
function cvMenuOther(name) {
  const b = el("button", "on");
  b.type = "button";
  b.disabled = true;
  b.append(el("span", "cv-menu-check", "✓"), name);
  return b;
}
const cvTokens = (n) => (n >= 1e6 ? +(n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n));
function cvMetaMenu(t, anchor) {
  document.querySelector(".cv-menu")?.remove();
  const id = cvKey(t), now = cvModel(t.cv.items, t.cv.def, t.cv.live), menu = el("div", "cv-menu");
  const item = (label, on, cmd, guess) => {
    const b = el("button", on ? (guess ? "on guess" : "on") : "");
    b.append(el("span", "cv-menu-check", on ? "✓" : ""), label);
    if (on && guess) { b.append(el("span", "cv-menu-def", "default")); b.title = "Claude's default: this session may use another"; }
    b.type = "button";
    b.onclick = async () => { menu.remove(); await cvOnly(id, cmd); cvSend(id, t, cmd); t.cv.ta.focus(); };
    return b;
  };
  const mode = (m) => {
    const b = el("button", t.cv.mode === m ? "on" : "");
    b.append(el("span", "cv-menu-check", t.cv.mode === m ? "✓" : ""), m);
    b.type = "button";
    b.onclick = () => { menu.remove(); cvSetMode(t, m); t.cv.ta.focus(); };
    return b;
  };
  const sep = () => el("div", "cv-menu-sep");
  // How full its context is, as Claude's status line says (sessions Shelf started: see STATUS_SH in main.js).
  const ctx = t.cv.live?.ctx;
  if (ctx) menu.append(el("div", "cv-menu-ctx", `Context: ${Math.round(ctx.pct)}% used` + (ctx.size ? ` (${cvTokens(ctx.used)} of ${cvTokens(ctx.size)})` : "")), sep());
  menu.append(el("div", "cv-menu-head", "Mode"), ...CV_MODES.map(mode), sep(), el("div", "cv-menu-head", "Model"), ...(now.model && !CV_MODELS.some((f) => now.model.toLowerCase().startsWith(f)) ? [cvMenuOther(now.model)] : []),
    ...CV_MODELS.map((f) => item(f[0].toUpperCase() + f.slice(1), now.model.toLowerCase().startsWith(f), "/model " + f, now.guess.model)),
    sep(), el("div", "cv-menu-head", "Effort"), ...CV_EFFORTS.map((x) => item(x, now.effort === x, "/effort " + x, now.guess.effort)),
    sep(), el("div", "cv-menu-note", "Model and effort: for this session only."));
  t.cv.root.append(menu);
  const r = anchor.getBoundingClientRect(), box = t.cv.root.getBoundingClientRect();
  menu.style.left = Math.max(8, r.left - box.left) + "px";
  menu.style.bottom = box.bottom - r.top + 6 + "px";
  setTimeout(() => document.addEventListener("click", function off(e) { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener("click", off); } }), 0);
}
// Commands to complete when the box starts with "/" (a short list, the ones that make sense in a chat): a menu above the
// box, a click (or Tab: the first) puts the command in the box. Returns whether the menu shows.
const CV_SLASH = [["/compact", "Free up context"], ["/clear", "Start a new conversation"], ["/goal", "Keep going until a condition holds"],
  ["/context", "What fills the context"], ["/cost", "Usage of this session"], ["/init", "Create a CLAUDE.md"], ["/review", "Review the changes"]];
function cvSlash(t, take) {
  t.cv.root.querySelector(".cv-slash")?.remove();
  const ta = t.cv.ta, m = /^\/[a-z-]*$/.exec(ta.value);
  const hits = m ? CV_SLASH.filter(([c]) => c.startsWith(ta.value) && c !== ta.value) : [];
  if (!hits.length) return false;
  const put = (c) => { ta.value = c + " "; ta.dispatchEvent(new Event("input")); ta.focus(); };
  if (take) { put(hits[0][0]); return true; }
  const menu = el("div", "cv-menu cv-slash");
  for (const [c, d] of hits) { const b = el("button", "", c); b.type = "button"; b.title = d; b.append(el("span", "cv-slash-d", "  " + d)); b.onmousedown = (e) => { e.preventDefault(); put(c); }; menu.append(b); }
  t.cv.root.append(menu);
  const box = t.cv.root.getBoundingClientRect(), r = ta.getBoundingClientRect();
  menu.style.left = Math.max(8, r.left - box.left) + "px";
  menu.style.bottom = box.bottom - r.top + 6 + "px";
  return true;
}
const cvKey = (t) => [...terms].find(([, x]) => x === t)?.[0];
// /model or /effort with a value: for this session only. Claude saves it as the default too; Shelf puts the default
// back (see keepDefaults in main.js).
const cvOnly = (id, text) => (/^\/(model|effort)\s+\S/i.test(String(text || "").trim()) ? window.api.keepDefaults(findSession(id)?.host || "", id, text).catch(() => {}) : Promise.resolve());
// The queued messages back into the box to change them: ↑ in Claude's prompt takes them all out of its queue (into
// its prompt, a line each), cleared there at once (Ctrl-U a line, Backspace to the one before); they go into the box.
async function cvEditQueue(t, texts) {
  const id = cvKey(t);
  if (!id || !texts.length) return;
  for (const q of texts) t.cv.unqueued.set(q, Date.now()); // (no longer shown as queued; the transcript says so a little later)
  cvRender(t);
  window.api.termWrite(id, "\x1b[A");
  await new Promise((r) => setTimeout(r, 700));
  const lines = texts.join("\n").split("\n").length;
  window.api.termWrite(id, Array(lines).fill("\x15").join("\x7f"));
  const ta = t.cv.ta, text = texts.join("\n");
  ta.value = ta.value.trim() ? text + "\n" + ta.value : text;
  ta.dispatchEvent(new Event("input"));
  ta.focus();
}
// Text added to the chat view's box, at its end.
function cvInsert(t, text) {
  const ta = t.cv.ta;
  ta.value += (ta.value && !/\s$/.test(ta.value) ? " " : "") + text;
  ta.dispatchEvent(new Event("input"));
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
const cvAtEnd = (cv) => cv.list.scrollHeight - cv.list.scrollTop - cv.list.clientHeight < 80;
// The ↓ button: shown while the chat is not at its end, just above the box.
function cvDown(cv) {
  const b = cv.root.querySelector(".cv-down");
  if (!b) return;
  b.classList.toggle("hidden", cv.atEnd);
  b.style.top = cv.list.offsetTop + cv.list.clientHeight - 44 + "px";
}
// Claude's reply to your last message, once it is taller than the chat: shown from its start (read down from there),
// once per reply, instead of its end. (The key: your last message.) Returns true when it did.
function cvReplyTop(st, list, items, node, follow) {
  if (!node) return false;
  const me = items.findLast((it) => it.who === "me"), k = me ? `${me.ts}|${me.t}` : "";
  if (st.topOf === k || node.offsetHeight < list.clientHeight - 40) return false;
  st.topOf = k;
  if (!follow) return false;
  list.scrollTop = node.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - 8;
  return true;
}
// The conversation: asked for every 1.5 s (on a host every 3 s) while it shows, from where it was read to.
function cvPoll(id, t) {
  const cv = t.cv;
  if (!cv || cv.busy || Date.now() - cv.polledAt < (id.includes("::") ? 3000 : 1300)) return;
  cv.busy = true;
  const at = cv.polledAt = Date.now();
  window.api.chatRead(id, { from: cv.from }).then((m) => {
    cv.busy = false;
    if (!m || m.error) return;
    cv.readAt = at; // (a read begun then: what was in the conversation by that time is in it; see the "Not sent" check)
    if (m.reset) { cv.items = []; cv.start = m.start || 0; cv.unqueued.clear(); }
    if (m.def) cv.def = m.def;
    if ("live" in m) cv.live = m.live;
    cv.from = m.from;
    const first = !cv.loaded;
    cv.loaded = true;
    if (!m.items.length && !first && !m.reset) return;
    cv.items.push(...m.items);
    // (At most 50000, and then no earlier ones loaded: they would come in above the ones dropped, with a gap.)
    if (cv.items.length > 50000) { cv.items = cv.items.slice(-50000); cv.start = 0; }
    for (const it of m.items) if (it.who === "me" || it.who === "queued") cvArrived(cv.pending, it);
    cvRender(t, first);
    if (first) cvOlder(id, t);
  }, () => { cv.busy = false; });
}
setInterval(() => {
  if (document.hidden) return;
  for (const [id, t] of terms) if (t.cv && cvOn(id) && t.el.classList.contains("show")) {
    cvPoll(id, t);
    cvScreen(t);
    if (cvPanel(t, id)) { t.cv.btw.classList.add("hidden"); t.cv.btwSig = ""; } else cvBtw(t, id);
    // Not sent: not in a read of the conversation begun 30 s after it went (not just 30 s on: back to a session after a
    // while, it said "Not sent" until the next read brought it in, with Claude's answer).
    const lost = t.cv.pending.filter((p) => !p.lost && !p.ok && (t.cv.readAt || 0) - p.at > 30000 && !t.cv.scr.working);
    if (lost.length) { for (const p of lost) p.lost = true; cvRender(t); }
  }
}, 700);
// Scrolled to the top (or too few to fill it): the earlier messages, 2 MB of its transcript at a time, kept in place.
function cvOlder(id, t) {
  const cv = t.cv;
  if (!id || !cv || !cv.loaded || !(cv.start > 0) || (cv.olderBusy && Date.now() - cv.olderBusy < 20000) || cv.list.scrollTop > 400) return;
  cv.olderBusy = Date.now();
  cvRender(t);
  window.api.chatRead(id, { before: cv.start }).then((m) => {
    cv.olderBusy = 0;
    if (!m || m.error || !(m.start < cv.start)) return cvRender(t); // (not further back: no reading the same part again)
    const h = cv.list.scrollHeight, top = cv.list.scrollTop;
    cv.start = m.start;
    cv.items = [...m.items, ...cv.items];
    cvRender(t);
    cv.list.scrollTop = top + (cv.list.scrollHeight - h);
    cvOlder(id, t);
  }, () => { cv.olderBusy = 0; });
}
// Of each turn (from one message of yours to the next) only Claude's last text: its notes as it works give way to
// its answer. Its steps show under Working (see cvWorking).
function cvRender(t, toEnd) {
  const cv = t.cv;
  if (!cv) return;
  // Text selected in it (to copy): not drawn again under it (that took the selection away); once it is let go.
  const sel = getSelection();
  if (!toEnd && sel && !sel.isCollapsed && cv.list.contains(sel.anchorNode)) {
    if (!cv.heldSel) { cv.heldSel = true; const go = () => { if (getSelection().isCollapsed) { document.removeEventListener("selectionchange", go); cv.heldSel = false; cvRender(t); } }; document.addEventListener("selectionchange", go); }
    return;
  }
  const end = toEnd || cvAtEnd(cv), shown = [], queue = [];
  const lastMe = cv.items.findLastIndex((it) => it.who === "me");
  let backAt = -1;
  let seg = {}; // (the turn so far: its last thinking, whether Claude said something)
  for (let [i, it] of cv.items.entries()) {
    if (it.who === "step" || it.who === "meta") continue; // (meta: the model and effort, shown by the box)
    if (it.who === "me" && cv.takenBack?.has(`${it.ts}|${it.t}`)) { backAt = i; continue; } // (stopped and put back in the box: see cvTakenBack; its "Interrupted" too)
    if (it.kind === "interrupt" && backAt >= 0 && !cv.items.slice(backAt + 1, i).some((x) => x.who === "me" || x.who === "claude")) continue;
    if (it.kind === "interrupt" && i > lastMe && !cv.pending.length) continue; // (the Working line says so, see cvWorking)
    // Messages waiting while Claude works (typed in the chat or the terminal): shown last, "Queued", until they go.
    if (it.who === "queued") { queue.push(it.t); continue; }
    if (it.who === "unqueued") { const i = it.t ? queue.indexOf(it.t) : 0; if (i >= 0) queue.splice(i, 1); continue; } // (no text: the first)
    if (it.who === "me") { const i = queue.indexOf(it.t); if (i >= 0) queue.splice(i, 1); } // (it went to Claude)
    // A turn with no text of Claude's, only thinking: its last thinking, at its end (see chatItems in main.js).
    if (it.who === "thought") { seg.thought = it; continue; }
    if (it.who === "turnend") { const th = !seg.said && seg.thought; seg = {}; if (!th) continue; it = th; }
    if (it.who === "me") seg = {};
    if (it.who === "claude") seg.said = true;
    // (Claude's: the last of a turn; a thinking one after a reply, no message of yours between, a wakeup's say: both)
    const prev = shown[shown.length - 1], said = (x) => x?.who === "claude" || x?.who === "thought";
    if (said(it) && said(prev) && !(it.who === "thought" && prev.who === "claude")) shown[shown.length - 1] = it; else shown.push(it);
  }
  const lastShown = shown[shown.length - 1];
  const replyItem = (lastShown?.who === "claude" || lastShown?.who === "thought") && cv.items.lastIndexOf(lastShown) > lastMe ? lastShown : null;
  let replyNode = null;
  const nodes = shown.slice(-2000).map((it) => {
    if (it.who === "event") return cvEvent(it);
    const d = el("div", it.who === "me" ? "cv-msg me" : it.who === "thought" ? "cv-msg sum" : "cv-msg"); // (sum: its thinking, a turn with no text)
    if (it === replyItem) replyNode = d;
    // (your images as a small picture mark and their names, not their long paths: see cvMeText)
    if (it.who === "me" && it.imgs?.length) { cvThumbs(t, d, it.imgs, it.ref); cvMeText(d, it.t.replace(/\[Image #\d+\]\s*/g, "").trim()); } // (its pictures: small, above its text)
    else if (it.who === "me") cvMeText(d, it.t);
    else { d.innerHTML = cvMd(it.t); cvCopyButtons(d); }
    return d;
  });
  // (Taken back in the last 15 s only: the transcript says so by then. Later, a message with the same text queued again shows.)
  const waiting = queue.filter((q) => !(Date.now() - (cv.unqueued.get(q) || 0) < 15000));
  for (const q of waiting) {
    const d = el("div", "cv-msg me queued", q), acts = el("div", "cv-q-acts");
    const btn = (label, title, run) => { const b = el("button", "", label); b.type = "button"; b.title = title; b.onclick = run; return b; };
    acts.append(btn("Send now", "Send it to Claude now, without waiting (as Ctrl-X Ctrl-S in the terminal)", () => window.api.termWrite(cvKey(t), "\x18\x13")),
      btn("Edit", "Take the queued messages back into the box (as ↑ in the terminal)", () => cvEditQueue(t, waiting)));
    d.prepend(el("div", "cv-tag", "Queued"));
    d.append(acts);
    nodes.push(d);
  }
  cv.pending = cv.pending.filter((p) => Date.now() - p.at < 600000);
  for (const p of cv.pending) {
    // (sent while Claude worked: grey, as a queued one, until its conversation shows it queued)
    const d = el("div", "cv-msg me" + (p.ok ? "" : " pending") + (p.q && !p.lost ? " queued" : "") + (p.lost ? " lost" : ""), p.t); // (p.ok: Claude has it, see cvScreen)
    if (p.imgs?.length) cvThumbs(t, d, p.imgs.map((src) => ({ src }))); // (the pictures you added, from here)
    if (p.lost) { // not in the conversation 30 s on, Claude free: lost (a box took it, say). Click: back in the box.
      d.append(el("div", "cv-lost", "Not sent · click to put it back in the box"));
      // (and out of Claude's prompt, when it sits there unsent: else sent again, it went twice, run together)
      d.onclick = () => {
        const at = cv.pending.indexOf(p);
        if (at < 0) return cvRender(t); // (already taken back: see cvTakenBack)
        cv.pending.splice(at, 1);
        const id = cvKey(t), input = cvScreenNow(t.term).input;
        if (id && cvInPrompt(input, p.match)) window.api.termWrite(id, "\x05" + "\x15".repeat(Math.ceil(input.length / 40) + 2));
        cvInsert(t, p.match);
        cvRender(t);
      };
    } else if (cv.scr.compacting) d.append(el("div", "cv-wait", "Queued · sends after compacting")); // (Claude queues it; its conversation says so only without the text)
    nodes.push(d);
  }
  if (!nodes.length) nodes.push(el("div", "cv-empty", cv.loaded ? "No messages yet." : "Loading…"));
  if (cv.olderBusy) nodes.unshift(el("div", "cv-empty", "Loading earlier messages…"));
  cv.col.replaceChildren(...nodes, cv.btw, cv.panel, cv.ask, cv.goal, cv.working);
  // A goal of /goal's still on (set, and not met or cleared since): shown above Working, as the terminal does.
  cv.meta.classList.remove("hidden");
  cv.meta.textContent = "⋯"; // (what is chosen: in its menu, see cvMetaMenu)
  const g = cvGoal(cv.items);
  cv.goal.classList.toggle("hidden", !g);
  cv.goal.replaceChildren(el("span", "cv-ev-mark", "◎"), el("span", "", g ? "Goal: " + g : ""));
  cv.goal.title = g ? "Claude goes on until this holds. To stop it early: /goal clear" : "";
  cvWorking(t);
  // (first showing: at its end, as before; its last reply counts as read from there)
  if (toEnd || !cv.loaded) cvReplyTop(cv, cv.list, cv.items, replyNode, false);
  if (cvReplyTop(cv, cv.list, cv.items, replyNode, end)) cv.atEnd = false;
  else if (end) cv.list.scrollTop = cv.list.scrollHeight;
  cvDown(cv);
}
// A code block in a reply: Copy (at its top right, on hover) puts all of it on the clipboard.
function cvCopyButtons(d) {
  for (const pre of d.querySelectorAll("pre")) {
    const box = el("div", "cv-code"), b = el("button", "cv-copy", "Copy");
    b.type = "button";
    b.title = "Copy the whole block";
    b.onclick = () => {
      const done = () => { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1500); };
      navigator.clipboard.writeText(pre.textContent).then(done, () => {
        const r = document.createRange(); r.selectNodeContents(pre); const s = getSelection(); s.removeAllRanges(); s.addRange(r);
        if (document.execCommand("copy")) done();
        s.removeAllRanges();
      });
    };
    pre.replaceWith(box);
    box.append(pre, b);
  }
}
// Your message's text, its images (their paths) as a small picture mark and "Image": the path on hover.
const CV_IMG_MARK = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="6" cy="6.5" r="1"/><path d="m14 11-3.5-3.5L4 13"/></svg>';
// Your pictures in a message: small, in a row above its text. A click shows one whole over the window (its thumbnail
// first, then the picture itself, asked of the transcript: see chatImage in main.js); Esc or a click closes it. One too
// large to send small (a headless server's): a tile with a picture mark.
function cvThumbs(t, d, imgs, ref) {
  const row = el("div", "cv-thumbs");
  imgs.forEach((m, i) => {
    const b = el("button", "cv-thumb" + (m.src ? "" : " big"));
    b.type = "button";
    b.title = "Show the picture";
    if (m.src) { const img = el("img"); img.src = m.src; img.alt = "Image"; b.append(img); }
    else { b.innerHTML = CV_IMG_MARK; b.append(el("span", "", "Image")); }
    b.onclick = (e) => {
      e.stopPropagation();
      const show = cvViewImage(m.src);
      if (ref) window.api.chatImage(cvKey(t), ref, i).then((src) => show(src)).catch(() => {});
    };
    row.append(b);
  });
  d.prepend(row);
}
function cvViewImage(src) {
  const wrap = el("div", "cv-imgview"), img = el("img");
  if (src) img.src = src;
  wrap.append(img);
  const close = () => { wrap.remove(); document.removeEventListener("keydown", esc, true); };
  const esc = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
  wrap.onclick = close;
  document.addEventListener("keydown", esc, true);
  document.body.append(wrap);
  return (s) => { if (s && wrap.isConnected) img.src = s; };
}
function cvMeText(d, text) {
  const re = /(?:^|(?<=\s))\/(?:\\.|\S)+\.(png|jpe?g|gif|webp|heic)\b/gi;
  let at = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > at) d.append(text.slice(at, m.index));
    const path = m[0].replace(/\\(.)/g, "$1"), chip = el("span", "cv-img");
    chip.innerHTML = CV_IMG_MARK;
    chip.append("Image");
    chip.title = path;
    d.append(chip);
    at = m.index + m[0].length;
  }
  d.append(text.slice(at));
}
// What happens that matters, as one line with its mark, in its color (see .cv-ev in style.css): a command's output
// ("Goal set: …"), a goal met, an interrupt, a compaction, a recap, an error.
const CV_EV_MARK = { goal: "◎", wait: "○", cmd: "›", info: "·", recap: "※", error: "⚠", interrupt: "■", taskdone: "✓", taskfail: "✗", taskstop: "■", wake: "◷" };
// A check-back (ScheduleWakeup): its time, as this clock says (" at 14:35").
const cvDueAt = (it) => (it.due ? " (at " + new Date(it.due).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) + ")" : "");
function cvEvent(it) {
  const d = el("div", "cv-ev " + (it.kind || "info"));
  d.append(el("span", "cv-ev-mark", CV_EV_MARK[it.kind] || "·"), el("span", "cv-ev-text", it.t.replace(/^(Will check back in [^:]+)/, (w) => w + cvDueAt(it))));
  d.title = it.t; // (a long one shows its first lines: all of it here)
  return d;
}
// Claude's Markdown, as a reader expects it: paragraphs, lists (in lists too), headings, tables, code blocks, `code`,
// **bold**, *italics*, links.
function cvMd(text, linkAttrs = "") {
  const esc = (x) => x.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  const fmt = (x) => esc(x).replace(/\*\*(?![\s*])([^\n]*?[^\s*])\*\*/g, "<b>$1</b>") // (a * inside too: "**2*3 = 6**")
    .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
    .replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,;:!?]|$)/g, "$1<i>$2</i>")
    // Links, and bare web addresses, in one pass: a second one would find an address again inside the first one's
    // <a href="…"> (a link to "https://a/(https://b…") and break out of its href.
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(^|[\s(])(https?:\/\/[^\s<)]+)/g,
      (_m, t, u, pre, bare) => (u ? `<a href="${u}"${linkAttrs}>${t}</a>` : `${pre}<a href="${bare}"${linkAttrs}>${bare}</a>`));
  // Code spans as they are: set aside first, so bold or a link around one still works ("**the `x` switch**").
  const inline = (x) => {
    const codes = [];
    // (and a \ before a mark is that mark as it is: "2\*3" is "2*3", as plain text)
    const y = x.replace(/\0/g, "").replace(/`[^`\n]+`|\\([\\`*_~#|[\]()<>!.+-])/g, (m, ch) => { codes.push(ch ? [ch] : m.slice(1, -1)); return `\0${codes.length - 1}\0`; });
    return fmt(y).replace(/\0(\d+)\0/g, (_m, n) => (Array.isArray(codes[n]) ? esc(codes[n][0]) : `<code>${esc(codes[n])}</code>`));
  };
  const out = [];
  text.split(/^[ \t]*```[^\n]*\n?/m).forEach((part, k) => {
    if (k % 2) { out.push(`<pre>${esc(part.replace(/\n$/, ""))}</pre>`); return; }
    const lines = part.split("\n");
    for (let i = 0; i < lines.length; ) {
      const l = lines[i];
      if (!l.trim()) { i++; continue; }
      const h = /^(#{1,6})\s+(.+?)\s*$/.exec(l); // (\s*: a line that ends in "\r" too)
      if (h) { out.push(`<div class="h">${inline(h[2])}</div>`); i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push("<hr>"); i++; continue; }
      if (/^\s*>/.test(l)) { // a quote: its lines, the > taken off
        const q = [];
        for (; i < lines.length && /^\s*>/.test(lines[i]); i++) q.push(inline(lines[i].replace(/^\s*>\s?/, "")));
        out.push(`<blockquote>${q.join("<br>")}</blockquote>`);
        continue;
      }
      // A table: its rows, the line of dashes under the header left out.
      if (/^\s*\|.*\|\s*$/.test(l)) {
        const rows = [];
        for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) rows.push(lines[i].trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => inline(c.trim().replace(/\\\|/g, "|")))); // (\| is a | in its cell)
        out.push(`<table>${rows.map((r, j) => `<tr>${r.map((c) => (j ? `<td>${c}</td>` : `<th>${c}</th>`)).join("")}</tr>`).join("")}</table>`);
        continue;
      }
      // A list: its items (a line under one, indented, goes on with it); a list inside one, by its indent.
      const item = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
      if (item.test(l)) {
        const items = [];
        for (; i < lines.length && (lines[i].trim() || (items.length && item.test(lines[i + 1] || ""))); i++) {
          if (!lines[i].trim()) continue;
          const m = item.exec(lines[i]);
          if (m) items.push({ d: m[1].length, n: /\d/.test(m[2]), num: parseInt(m[2]) || 1, t: m[3] });
          else if (items.length) items[items.length - 1].t += " " + lines[i].trim();
        }
        let html = "", stack = [];
        for (const it of items) {
          while (stack.length && it.d < stack[stack.length - 1].d) html += `</li></${stack.pop().tag}>`;
          if (!stack.length || it.d > stack[stack.length - 1].d) { const tag = it.n ? "ol" : "ul"; stack.push({ d: it.d, tag }); html += tag === "ol" && it.num > 1 ? `<ol start="${it.num}">` : `<${tag}>`; }
          else html += "</li>";
          html += `<li>${inline(it.t)}`;
        }
        while (stack.length) html += `</li></${stack.pop().tag}>`;
        out.push(html);
        continue;
      }
      // A paragraph: its lines, up to an empty line or another block; its line breaks kept.
      const para = [];
      for (; i < lines.length && lines[i].trim() && !/^(#{1,6})\s/.test(lines[i]) && !item.test(lines[i]) && !/^\s*\|.*\|\s*$/.test(lines[i]) && !/^\s*>/.test(lines[i]); i++) para.push(inline(lines[i]));
      if (!para.length) para.push(inline(lines[i++])); // (a line no block took, such as "# " alone: else this loop never ends)
      out.push(`<p>${para.join("<br>")}</p>`);
    }
  });
  return out.join("");
}
// "Working · <its current step>" while Claude works (green), "Working in the background…" (grey) while only background
// work runs; clicked, the steps since your last message above it.
function cvWorking(t) {
  const cv = t.cv, s = cv.scr;
  let k = cv.items.length;
  while (k > 0 && cv.items[k - 1].who !== "me") k--;
  // Interrupted: stopped from here (Esc, ■: at once, while Claude's screen still says it works), or its conversation
  // says so since your last message (Esc in the terminal); until you send again, or Claude works again.
  if (cv.stopAt && s.working && Date.now() - cv.stopAt > 5000) cv.stopAt = 0;
  if (s.voice) { // (Claude listens: Space held in the box, see cvVoice)
    cv.working.classList.remove("idle");
    cv.wdot.className = "dot voice";
    cv.wtext.textContent = "Listening…";
    cv.steps.classList.add("hidden");
    return;
  }
  if (s.off) {
    cv.working.classList.toggle("idle", !t.host);
    cv.wdot.className = "dot off";
    cv.wtext.textContent = s.off;
    cv.steps.classList.add("hidden");
    return;
  }
  const stopped = !s.ask && !cv.pending.length && (cv.stopAt ? true : !s.working && cv.items.slice(k).some((it) => it.who === "event" && it.kind === "interrupt"));
  const bg = !stopped && !s.working && !s.ask && cv.bg;
  cv.working.classList.toggle("idle", !s.working && !bg && !stopped); // (its line kept, empty: the chat does not move as it comes and goes)
  cv.wdot.className = "dot " + (stopped ? "interrupted" : bg ? "background" : "working");
  const steps = cv.items.slice(k).filter((it) => it.who === "step").map((it) => it.t);
  const id = cvKey(t), more = id ? bgLabel(id) : ""; // (its sub-agents and shells running: see bgLabel)
  cv.wtext.textContent = stopped ? "Interrupted" : bg ? (more ? "Working in the background · " + more : "Working in the background…")
    : s.compacting ? "Compacting conversation…" : (steps.length ? "Working · " + steps[steps.length - 1] : "Working…") + (more ? " · " + more : "");
  if (!s.working) cv.stepsOpen = false;
  cv.steps.classList.toggle("hidden", !cv.stepsOpen);
  if (cv.stepsOpen) cv.steps.replaceChildren(...steps.slice(-30, -1).map((x) => el("div", "", x)));
}
// A permission question's box ("Do you want to proceed?", "Do you want to make this edit to …?"): what it is about, from
// the box's top edge down to the question: its title and description ("Bash command", "Commit the change"), the
// command or file (lines marked │: as one block, its wrapped lines joined), notes (a hook's). Blocks end at an empty
// or a dashed line. [{ code, t }]; [] for another question.
function askDetail(lines, qi, q) {
  if (!/^do you want\b/i.test(q) || qi < 1) return [];
  let i = qi - 1;
  for (; i >= Math.max(0, qi - 40); i--) if (/^\s*─{10,}/.test(lines[i])) break;
  if (i < Math.max(0, qi - 40)) return [];
  const out = [];
  let cur = null;
  for (let k = i + 1; k < qi; k++) {
    const raw = lines[k], x = raw.replace(/^[\s│┃|]+|[\s│┃|]+$/g, "");
    if (!x || /^[\s╌┄┈╍┅┉·─-]{5,}$/.test(raw)) { cur = null; continue; }
    const code = /^\s*[│┃|]/.test(raw);
    if (!cur || cur.code !== code) { cur = { code, t: [] }; out.push(cur); }
    cur.t.push(x);
  }
  return out.slice(0, 6).map((b) => ({ code: b.code, t: (b.code ? b.t.join(" ") : b.t.join("\n")).slice(0, 800) }));
}
// What the terminal underneath shows: Claude at work ("esc to interrupt"), or asking something (a box with "Esc to
// cancel"): its question and numbered choices, as buttons; a choice is its number, typed.
// Something other than Claude asking in its terminal (Claude's screen not there yet: no prompt, footer or spinner),
// such as a login check before it starts ("… credentials? [y/n]", "Password:"): its last lines, as a question that
// is answered in the terminal.
function notClaudeAsk(lines, working) {
  if (working || lines.some((l, i) => /^❯/.test(l) && i > 0 && /^─{3,}/.test(lines[i - 1])) || lines.some((l) => /(^\s*|·\s*)\? for shortcuts\b/.test(l) || /(^\s*|[·(]\s*)esc to interrupt\b/i.test(l) || /(^[\s│┃|]*|·\s*)[Ee]sc to cancel\b/.test(l))) return null;
  const text = lines.map((l) => l.trim()).filter(Boolean);
  if (!text.length || !/(\[[yn]\/[yn]\]|\([yn]\/[yn]\)|[?:])$/i.test(text[text.length - 1])) return null;
  return { q: text.slice(-3).join(" ").slice(0, 400), detail: [], opts: [], other: true };
}
function cvScreenNow(term) {
  const b = term.buffer.active, lines = [];
  for (let y = b.baseY; y < b.baseY + term.rows; y++) lines.push(b.getLine(y)?.translateToString(true) || ""); // (the screen: not where it is scrolled to)
  // Only Claude's last lines say how it is (its footer, a question's keys line): the conversation above can have the
  // same words in it (this one did: Esc went before a message, and stopped Claude).
  const last = lines.map((l, i) => i).filter((i) => lines[i].trim()).slice(-4);
  // (or its spinner line above the prompt: "✻ Whirlpooling… (running Stop hook · 15s …)")
  const working = last.some((i) => /(^\s*|[·(]\s*)esc to interrupt\b/i.test(lines[i])) ||
    lines.map((l, i) => i).filter((i) => lines[i].trim()).slice(-10).some((i) => /^\s*[·✢✳✶✻✽*]\s+\w[\w ]*…\s*\(/.test(lines[i]));
  // Compacting (/compact, or on its own): its spinner line, "✶ Compacting conversation… (5s · ↓ 364 tokens)".
  const compacting = working && lines.map((l, i) => i).filter((i) => lines[i].trim()).slice(-10).some((i) => /^\s*\S\s+Compacting conversation…/.test(lines[i]));
  // Claude's mode, from its footer ("⏵⏵ auto mode on", "⏸ plan mode on"; none shown: the default one).
  let mode = "";
  const foot = lines.filter((l) => l.trim()).slice(-6); // (its last lines with text)
  for (const l of foot) { const m = /(?:⏵⏵|⏸|⏵)\s*([^·(]+?)\s+on\b/.exec(l); if (m) mode = m[1].trim(); }
  if (!mode && foot.some((l) => /(^\s*|·\s*)\? for shortcuts\b/.test(l))) mode = "default mode";
  // Voice (/voice, Space held at its prompt): "keep holding…" in the footer, then "listening…" above the prompt.
  const voice = foot.some((l) => /\b(?:keep holding|listening|transcribing)…/i.test(l));
  // What sits at Claude's prompt: the line after the rule above it ("❯" and a no-break space: your earlier messages in
  // the conversation have "❯" and a plain one), and the lines under it to the rule under it.
  let input = "";
  const pi = lines.findLastIndex((l, i) => /^❯\u00a0/.test(l) && i > 0 && /^─{3,}/.test(lines[i - 1]));
  if (pi >= 0 && lines.findLastIndex((l) => l.trim()) - pi <= 12) { // (near Claude's last line: the rows under it can be empty)
    const out = [lines[pi].slice(2)];
    for (let i = pi + 1; i < lines.length && !/^─{10,}/.test(lines[i]); i++) out.push(lines[i]);
    input = out.map((l) => l.trim()).filter(Boolean).join(" ");
  }
  let h = last.findLast((i) => /(^[\s│┃|]*|·\s*)[Ee]sc to cancel\b/.test(lines[i])) ?? -1;
  const strip = (l) => l.replace(/^[\s│┃|]+|[\s│┃|]+$/g, "");
  const opts = [], CHOICE = /^(?:[❯›>]\s*)?(\d{1,2})\.\s+(.+)$/;
  // A form's last step, "Review your answers" (after its last question, or its Submit row): no hint under it; its
  // choices ("1. Submit answers", "2. Cancel") are Claude's last lines, and the form's tabs ("✔ Submit") are above it.
  // (As on the phone: see screenNow in phone.html.)
  let review = -1;
  if (h < 0 && last.length) {
    const end = last[last.length - 1], r = lines.findLastIndex((l) => /^\s*Review your answers\s*$/.test(l));
    if (r > 0 && end - r < 40 && CHOICE.test(strip(lines[end])) && lines.slice(Math.max(0, r - 3), r).some((l) => /✔ Submit/.test(l))) { review = r; h = end + 1; }
  }
  if (h < 0) return { working, mode, ask: notClaudeAsk(lines, working), compacting, voice, input };
  // A question with many answers: its choices are boxes ("[ ]", "[✔]": a number toggles one), and a row under them,
  // "Submit" (or "Next", in a form with more questions), goes on (as → does).
  const BOX = /^\[([^\]])\]\s*/, GO = /^(?:[❯›>]\s*)?(Submit|Next)$/;
  let go = "", top = -1;
  for (let i = h - 1; i >= Math.max(0, h - 40); i--) {
    const m = CHOICE.exec(strip(lines[i]));
    if (!m) continue;
    // The lines under a choice (to the next one, an empty line, a rule or the Submit row): its description, or the
    // rest of a long one.
    const more = [];
    let k = i + 1;
    for (; k < h && strip(lines[k]) && !CHOICE.test(strip(lines[k])) && !GO.test(strip(lines[k])) && !/^[─━╌╍╰╯-]+$/.test(strip(lines[k])); k++) more.push(strip(lines[k]));
    if (k < h && GO.test(strip(lines[k]))) go = GO.exec(strip(lines[k]))[1];
    const o = { n: m[1], label: m[2], desc: more.join(" ") }, b = BOX.exec(o.label);
    if (b) { o.on = b[1] !== " "; o.label = o.label.slice(b[0].length); }
    opts.unshift(o);
    top = i;
    if (m[1] === "1") break;
  }
  const many = opts.some((o) => "on" in o);
  // The review: the answers (each "● question" and "→ answer" under it, maybe on more lines) under its title.
  if (review >= 0) {
    const answers = [];
    for (let k = review + 1; k < top; k++) {
      const x = strip(lines[k]);
      if (!x || /^Ready to submit/i.test(x)) continue; // (its question to the choices: not an answer)
      if (/^[●⚠]/.test(x) || !answers.length) answers.push(x.replace(/^●\s*/, "")); else answers[answers.length - 1] += " " + x;
    }
    return { working: false, mode, ask: { q: "Review your answers", detail: [], answers, opts: top >= 0 ? opts : [] }, voice: false, input: "" };
  }
  // The question: the lines above the choices (past empty lines right above them), up to an empty line or a rule.
  const q = [];
  let qi = top;
  for (let i = top - 1; i >= 0 && q.length < 3; i--) { const x = strip(lines[i]); if (!x && !q.length) continue; if (!x || /^[─━╌╍╭╮-]+$/.test(x) || /^[☐☒✔←]/.test(x)) break; q.unshift(x); qi = i; }
  // "Type something." and "Chat about this" (a question's own way to answer in words): the box does that (text sent
  // while it asks goes instead of an answer).
  const shown = opts.filter((o) => !/^(type something|chat about this)\.?$/i.test(o.label));
  return { working: false, mode, ask: { q: q.join(" "), detail: askDetail(lines, qi, q.join(" ")), opts: top >= 0 ? shown : [], many, go: many ? go || "Submit" : "" }, voice: false, input: "" };
}
function cvScreen(t) {
  const cv = t.cv, id = [...terms].find(([, x]) => x === t)?.[0];
  if (!cv || !id) return;
  const s = cvScreenNow(t.term);
  // Not connected: its screen is the last one before (it can still say Claude works); "Disconnected" instead.
  if (!t.alive) Object.assign(s, { working: false, ask: null, compacting: false, off: t.host ? "Disconnected · reconnecting…" : "Not running" });
  // Working: Claude's footer or spinner says so, or Shelf's own status for it does (a custom status line can leave
  // "esc to interrupt" out of the footer).
  if (t.alive && !s.working && !s.ask && statusOf(id) === "working") s.working = true;
  cv.bg = t.alive && !s.working && bgActive(id);
  const sig = JSON.stringify(s) + cv.bg;
  if (sig === cv.scr.sig) return;
  const end = cvAtEnd(cv), was = !!cv.scr.compacting, wasVoice = !!cv.scr.voice;
  cv.scr = { ...s, sig };
  // Claude at work after you sent: it has your messages (its conversation shows them a moment later): not grey now.
  if (s.working && cv.pending.some((p) => !p.ok)) { for (const p of cv.pending) p.ok = true; cvRender(t); }
  // Voice: what Claude wrote of it goes into the box (an empty one), out of Claude's prompt, to read before it goes.
  if (wasVoice && !s.voice) cv.voiceEnd = Date.now();
  if (cv.voiceEnd && !s.voice && Date.now() - cv.voiceEnd > 15000) cv.voiceEnd = 0; // (no speech: nothing came)
  if (cv.voiceEnd && !s.voice && s.input && !cv.ta.value) { cv.voiceEnd = 0; cvTakeInput(t, id, s.input); }
  // Stopped (■, Esc): Claude puts a message it had not started on back at its prompt, as the terminal shows: into the
  // box with it, here too (for a few seconds after the stop).
  if (cv.stopTake && Date.now() - cv.stopTake > 6000) cv.stopTake = 0;
  if (cv.stopTake && !s.working && !s.voice && s.input && !cv.ta.value) { cv.stopTake = 0; cvTakeInput(t, id, s.input); }
  if (was !== !!s.compacting && cv.pending.length) cvRender(t); // (its messages' "Queued · sends after compacting")
  if (!s.ask) cv.mode = cvModeName(s.mode); // (a question box hides the footer: the mode before it is kept)
  // A question without numbered choices (one the chat cannot show): its terminal, until it is answered.
  const raw = !!s.ask && !s.ask.opts.length;
  if (raw !== t.el.classList.contains("cv-raw")) {
    t.el.classList.toggle("cv-raw", raw);
    if (id === activeId) { if (raw) t.term.focus(); else cvFocus(id); }
  }
  cv.ask.classList.toggle("hidden", !s.ask || raw);
  if (s.ask) {
    const btn = (label, cls, run) => { const b = el("button", cls, label); b.type = "button"; b.onclick = run; return b; };
    // Many answers: a box on each choice, filled when chosen (a click toggles it); Submit or Next (→) is the green one.
    const pick = (o, i) => {
      const b = btn(o.label, s.ask.many ? (o.on ? "box on" : "box") : i ? "" : "first", () => window.api.termWrite(id, o.n));
      if (s.ask.many) b.prepend(el("span", "tick", o.on ? "✓" : ""));
      if (o.desc) b.append(el("span", "cv-desc", o.desc));
      return b;
    };
    cv.ask.replaceChildren(...(s.ask.detail || []).map((d) => el("div", d.code ? "cv-detail code" : "cv-detail", d.t)), el("div", "cv-q", s.ask.q || "Claude asks:"),
      ...(s.ask.answers || []).map((a) => el("div", "cv-answer", a)),
      ...s.ask.opts.map(pick), ...(s.ask.go ? [btn(s.ask.go, "first", () => window.api.termWrite(id, "\x1b[C"))] : []));
  }
  cvWorking(t);
  cvGoIcon(t);
  if (end) cv.list.scrollTop = cv.list.scrollHeight;
}
// A panel of Claude Code's open under the chat: /cost, /status, /stats, /usage or /config (tabs "Settings  Status
// Config  Usage  Stats", keys "←/→ to switch · Esc to close"). It writes nothing to the conversation, so the chat showed
// nothing; it shows it from the screen now: its tabs (the one shown has a background), its text, Close.
// lines: the screen; sel(y): the text of line y that has a background. Null when no panel is open (or it is /btw's box).
function cvPanelNow(lines, sel = () => "") {
  const near = lines.map((l, i) => i).filter((i) => lines[i].trim()).slice(-8)[0] ?? 0;
  const k = lines.findLastIndex((l) => /(^|·)\s*[Ee]sc to close\s*$/.test(l));
  if (k < 0 || k < near) return null;
  const top = lines.slice(0, k).findLastIndex((l) => /^\s*▔{10,}\s*$/.test(l)); // (its top edge)
  if (top < 0) return null;
  const body = lines.slice(top + 1, k), first = body.findIndex((l) => l.trim());
  if (first < 0 || /^\s*(\/btw\b|\(\+\d+ earlier)/.test(body[first]) || body.some((l) => /^\s*─{10,}/.test(l))) return null; // (/btw's box, its history's "(+3 earlier /btw)" too; Claude's prompt in it: an edge left from before)
  let tabs = [], cur = "", from = first;
  if (/^\s*\S+(\s{2,}\S+){2,}\s*$/.test(body[first])) { tabs = body[first].trim().split(/\s{2,}/); cur = sel(top + 1 + first).trim(); from = first + 1; }
  const rest = body.slice(from);
  while (rest.length && !rest[rest.length - 1].trim()) rest.pop();
  while (rest.length && !rest[0].trim()) rest.shift();
  const ind = Math.min(...rest.filter((l) => l.trim()).map((l) => /^ */.exec(l)[0].length));
  return { tabs, cur: tabs.includes(cur) ? cur : "", text: rest.map((l) => l.slice(Number.isFinite(ind) ? ind : 0).trimEnd()).join("\n"), keys: lines[k].trim() };
}
// Its card in the chat (see cvPanelNow): a tab clicked is reached with ← or → as often as needed. True while it shows.
function cvPanel(t, id) {
  const cv = t.cv, b = t.term.buffer.active, lines = [];
  for (let y = b.baseY; y < b.baseY + t.term.rows; y++) lines.push(b.getLine(y)?.translateToString(true) || "");
  const sel = (y) => {
    const L = b.getLine(b.baseY + y);
    let out = "";
    for (let x = 0; L && x < L.length; x++) { const c = L.getCell(x); if (c && !c.isBgDefault()) out += c.getChars() || " "; }
    return out;
  };
  const p = cvPanelNow(lines, sel);
  cv.panel.classList.toggle("hidden", !p);
  if (!p) { cv.panelSig = ""; return false; }
  const sig = JSON.stringify(p);
  if (sig === cv.panelSig) return true;
  const end = cvAtEnd(cv), key = (d) => window.api.termWrite(id, d), btn = (label, cls, run) => { const x = el("button", cls, label); x.type = "button"; x.onclick = run; return x; };
  cv.panelSig = sig;
  const tabs = el("div", "cv-panel-tabs");
  if (p.cur) for (const [i, n] of p.tabs.entries()) tabs.append(btn(n, n === p.cur ? "on" : "", () => { const d = i - p.tabs.indexOf(p.cur); if (d) key((d > 0 ? "\x1b[C" : "\x1b[D").repeat(Math.abs(d))); }));
  else if (/←\/→/.test(p.keys)) tabs.append(btn("‹", "", () => key("\x1b[D")), btn("›", "", () => key("\x1b[C")));
  const close = btn("Close", "", () => key("\x1b"));
  close.title = "Close it (Esc)";
  cv.panel.replaceChildren(...(tabs.childElementCount ? [tabs] : []), el("pre", "cv-panel-text", p.text), close);
  if (end) cv.list.scrollTop = cv.list.scrollHeight;
  return true;
}
// A /btw box open under the chat. Yours: shown in the chat as a card (its question, its answer as it comes, Close),
// until you close it (Close, or Esc in the box) or send a message (cvSend closes it first). The Cockpit's: it reads
// that answer and closes the box itself; one of its boxes left open (its question given up) holds Claude's prompt, so
// it is closed here (Esc) once its answer is written (the same for 2 s), or after 30 s.
function cvBtw(t, id) {
  const cv = t.cv, b = t.term.buffer.active, lines = [];
  for (let y = b.baseY; y < b.baseY + t.term.rows; y++) lines.push(b.getLine(y)?.translateToString(true) || "");
  const screen = lines.join("\n"), text = ckBtw(screen), now = Date.now();
  const ours = text !== null && ckOurs(screen);
  const box = !ours && btwCard(lines, t.term.cols);
  cv.btw.classList.toggle("hidden", !box);
  if (box) {
    const { question, text } = box, sig = question + "\n" + text;
    if (sig !== cv.btwSig) {
      const end = cvAtEnd(cv);
      cv.btwSig = sig;
      const close = el("button", "", "Close");
      close.type = "button";
      close.title = "Close the answer (Esc)";
      close.onclick = () => window.api.termWrite(id, "\x1b");
      const ans = el("div", "cv-btw-a");
      if (text && !CK_LOADING.test(text)) ans.innerHTML = cvMd(text); else ans.textContent = "Answering…";
      cv.btw.replaceChildren(el("div", "cv-q", "/btw " + question), ans, close);
      if (end) cv.list.scrollTop = cv.list.scrollHeight;
    }
  } else cv.btwSig = "";
  const e = ckData().get(id);
  if (!ours || (e && ["asked", "closing"].includes(e.phase) && now - (e.askedAt || 0) < 40000)) { cv.btwFirst = 0; return; }
  if (!cv.btwFirst) Object.assign(cv, { btwFirst: now, btwAt: now, btwText: text });
  else if (text !== cv.btwText) Object.assign(cv, { btwAt: now, btwText: text });
  // (Esc again 2 s on if it is still there; never twice in a row on an empty prompt: that opens Claude's rewind menu)
  if ((text && !CK_LOADING.test(text) && now - cv.btwAt > 2000) || now - cv.btwFirst > 30000) {
    if (now - (cv.btwEsc || 0) > 2000) { cv.btwEsc = now; window.api.termWrite(id, "\x1b"); }
  }
}
// Text at Claude's prompt (what it wrote of your voice, or your message put back after a stop) taken into the box, and
// out of Claude's prompt.
function cvTakeInput(t, id, text) {
  const cv = t.cv;
  cvTakenBack(t, text);
  cv.ta.value = text;
  cv.ta.dispatchEvent(new Event("input"));
  window.api.termWrite(id, "\x05" + "\x15".repeat(Math.ceil(text.length / 40) + 2)); // (Ctrl-E: to its end; Ctrl-U takes out one line on the screen: one for each, and more)
  if (id === activeId) cv.ta.focus();
}
// Stopped before Claude answered: your message went back into the box, so its bubble goes from the chat (Claude's
// transcript keeps it; sent again, it shows once, as the new one). The last message of yours with nothing from Claude
// after it, when its text starts as the taken one does.
function cvTakenBack(t, text) {
  const cv = t.cv;
  const norm = (x) => x.replace(/\s+/g, " ").trim().slice(0, 40), want = norm(text);
  if (!want) return;
  const was = cv.pending.length;
  cv.pending = cv.pending.filter((p) => norm(p.match || p.t) !== want);
  const i = cv.items.findLastIndex((it) => it.who === "me");
  if (i < 0 || cv.items.slice(i + 1).some((it) => it.who === "claude") || norm(cv.items[i].t) !== want) return void (cv.pending.length !== was && cvRender(t));
  (cv.takenBack ||= new Set()).add(`${cv.items[i].ts}|${cv.items[i].t}`);
  cvRender(t);
}
// The box's button: ↑ sends; empty while Claude works, ■ stops it (Esc).
function cvGoIcon(t) {
  const cv = t.cv, stop = !cv.ta.value.trim() && !cv.files.length && cv.scr.working;
  cv.go.innerHTML = stop ? '<span class="cv-stop"></span>' : "↑";
  cv.go.title = stop ? "Stop (Esc)" : "Send (Enter)";
  cv.ta.placeholder = cv.scr.ask ? "Or tell Claude what to do instead" : "Message Claude";
}


// ---------- talk ----------

// A spoken conversation in this window: the microphone at the top (there only when Talk is on, in Settings > Talk). Its color says that it runs; nothing else shows. As on the phone page (see "talk" in phone.html, whose
// sound code this is): the Mac's microphone goes to Shelf as 16 kHz sound; a speech model hears it and speaks (24 kHz
// sound, played here). In a session, what you say goes to Claude as it is, and you hear Claude's answer. The voice
// itself only opens and starts sessions (see talkEngine in main.js). Speak over it and it stops.
const vox = { able: false, on: false, wait: false, ctx: null, stream: null, src: null, node: null, mute: null,
  base: 0, played: 0, rs: null, br: null, ts: null, flush: 0, playing: [], lineTimer: 0, gen: 0 }; // (base, played, rs, br, ts, flush: the voice's stream as it plays, see voxPlay)
function voxShow() {
  const b = $("talk-btn");
  b.classList.toggle("hidden", !vox.able);
  b.classList.toggle("on", vox.on);
  b.classList.toggle("wait", vox.wait);
  b.classList.toggle("busy", vox.on && !!vox.busy); // (it beats slowly: the voice thinks, or waits for Claude's answer)
  b.title = vox.on || vox.wait ? (vox.on && vox.busy ? "Working… (click to stop talking)" : "Stop talking") : "Talk";
}
// A line under the top, for some seconds: why a conversation did not start, or why it ended.
function voxLine(text) {
  const e = $("talk-line");
  e.textContent = String(text || "").replace(/\s+/g, " ");
  e.classList.remove("hidden");
  clearTimeout(vox.lineTimer);
  vox.lineTimer = setTimeout(() => { vox.lineTimer = 0; e.classList.add("hidden"); }, 8000);
}
async function voxBegin() {
  if (vox.on || vox.wait) return;
  vox.wait = true;
  const gen = ++vox.gen; // (stopped and started again meanwhile: this start's microphone is let go, not kept running)
  voxShow();
  let stream = null, ctx = null;
  const drop = () => { if (stream) for (const tr of stream.getTracks()) tr.stop(); if (ctx) ctx.close().catch(() => {}); };
  try {
    if (!(await window.api.talkMic())) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    ctx = new AudioContext(); // (once the microphone runs: see the phone page)
    await ctx.resume().catch(() => {});
  } catch (e) {
    drop();
    if (gen !== vox.gen) return;
    voxEnd();
    return voxLine(e && e.name === "NotAllowedError" ? "Shelf has no access to the microphone. Allow it in System Settings > Privacy & Security > Microphone." : "The microphone did not start: " + ((e && e.message) || e));
  }
  if (gen !== vox.gen || !vox.wait) { drop(); return gen === vox.gen ? voxEnd() : undefined; } // (stopped meanwhile)
  vox.stream = stream; vox.ctx = ctx;
  for (const tr of vox.stream.getAudioTracks()) tr.onended = () => { window.api.talkSend({ t: "talk", on: false }); voxEnd(); };
  window.api.talkSend({ t: "talk", on: true });
}
const voxB64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
// The microphone's sound, brought down to 16 kHz (each sample: the mean of the ones it stands for) and sent in
// blocks of about 40 ms.
function voxCapture() {
  const ctx = vox.ctx, step = ctx.sampleRate / 16000;
  vox.src = ctx.createMediaStreamSource(vox.stream);
  vox.node = ctx.createScriptProcessor(2048, 1, 1);
  vox.mute = ctx.createGain();
  vox.mute.gain.value = 0; // (the block node runs only when it leads to the output: with no sound of its own)
  let pos = 0; // where the next 16 kHz sample starts in the block (it can start in the block before)
  vox.node.onaudioprocess = (e) => {
    if (!vox.on) return;
    const x = e.inputBuffer.getChannelData(0), out = new Int16Array(Math.ceil(x.length / step) + 1);
    let n = 0;
    for (; pos < x.length; pos += step) {
      const a = Math.max(0, Math.floor(pos)), b = Math.max(a + 1, Math.min(x.length, Math.floor(pos + step)));
      let s = 0;
      for (let i = a; i < b; i++) s += x[i];
      const v = Math.max(-1, Math.min(1, s / (b - a)));
      out[n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    pos -= x.length;
    if (n) window.api.talkSend({ t: "ta", d: voxB64(new Uint8Array(out.buffer, 0, n * 2)) });
  };
  vox.src.connect(vox.node);
  vox.node.connect(vox.mute);
  vox.mute.connect(ctx.destination);
}
// A piece of sound brought to another rate, as one stream with the pieces before it (as talkRate in phone.html).
function voxRate(st, x, step) {
  const n = x.length, out = new Float32Array(Math.max(0, Math.ceil((n - st.pos) / step)) + 1);
  let k = 0, q = st.pos; // q: a place in the stream where sample 0 is st.last and sample i + 1 is x[i]
  for (; q < n; q += step) {
    const i = Math.floor(q), f = q - i, a = i ? x[i - 1] : st.last;
    out[k++] = a + (x[i] - a) * f;
  }
  st.pos = q - n;
  st.last = n ? x[n - 1] : st.last;
  return out.subarray(0, k);
}
// A piece of the voice's sound with its pauses made longer (as talkBreath in phone.html): where it is silent for 150 ms after it spoke, 300 ms of
// silence more go in, once for each pause. (The voice speaks fast, over 200 words a minute, and telling it to speak
// slower does not change that: a listener needs the time between the sentences.) st: { quiet, done, spoke } (a new
// stream: { quiet: 0, done: false, spoke: false }).
function voxBreath(st, x) {
  const QUIET = 0.012, AFTER = 3600, MORE = 7200; // (at 24 kHz)
  const at = [];
  for (let i = 0; i < x.length; i++) {
    if (Math.abs(x[i]) >= QUIET) { st.quiet = 0; st.done = false; st.spoke = true; }
    else if (++st.quiet >= AFTER && st.spoke && !st.done) { st.done = true; at.push(i + 1); }
  }
  if (!at.length) return x;
  const out = new Float32Array(x.length + at.length * MORE);
  let from = 0, to = 0;
  for (const i of at) { out.set(x.subarray(from, i), to); to += i - from + MORE; from = i; }
  out.set(x.subarray(from), to);
  return out;
}
// (As talkStretch in phone.html.) A piece of the voice's sound made longer in time with its pitch kept, as one stream: the
// voice speaks slower and stays the same voice. (Played slower, its pitch was lower and it was another voice.) The
// sound goes out as it is, in runs of 30 ms; each run starts a little earlier in the sound than the run before ends
// (so some of the sound is there twice, and it lasts longer), at the place within 10 ms where the sound is most like
// what came just before, so that a period of the voice repeats whole. Only where two runs meet, for 6 ms, are they
// mixed. (Frames that overlap by half, mixed all the way, made a metallic ringing: two copies of the sound that do
// not fit exactly, on top of each other.)
// st: the stream ({} for a new one). x: the piece (24 kHz). by: how much longer (1.15: 15%). end: the stream ends
// (no more sound comes: what is left is given out, and st is a new stream again). Gives the sound to play.
function voxStretch(st, x, by, end) {
  const H = 720, O = 144, T = 360, D = 240, hop = H / by;
  if (!st.buf) Object.assign(st, { buf: new Float32Array(0), base: 0, k: 0, prev: -1, tail: new Float32Array(O) });
  if (!st.up) { st.up = new Float32Array(O); for (let i = 0; i < O; i++) st.up[i] = 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / O); }
  if (x && x.length) { const b = new Float32Array(st.buf.length + x.length); b.set(st.buf); b.set(x, st.buf.length); st.buf = b; }
  const have = st.base + st.buf.length, at = (i) => { const j = i - st.base; return j >= 0 && j < st.buf.length ? st.buf[j] : 0; };
  const out = [];
  for (;;) {
    const a = Math.round(st.k * hop), next = st.prev + H; // next: where the sound goes on after the run before
    if (!end && have < Math.max(a + D, next) + H + O) break;  // (the run and the places around it are not all here yet)
    if (end && a >= have) break;                              // (past the end of the sound)
    let s = a;
    if (st.prev >= 0) {
      // The place near a where the sound is most like how it goes on after the run before.
      let best = -Infinity;
      for (let c = Math.max(st.base, a - D); c <= a + D; c++) {
        let dot = 0, pow = 1e-9;
        for (let i = 0; i < T; i++) { const v = at(c + i); dot += v * at(next + i); pow += v * v; }
        const fit = dot / Math.sqrt(pow);
        if (fit > best) { best = fit; s = c; }
      }
    }
    const run = new Float32Array(H);
    for (let i = 0; i < O; i++) run[i] = st.tail[i] + at(s + i) * st.up[i];        // mixed with the end of the run before
    for (let i = O; i < H; i++) run[i] = at(s + i);                                  // as it is
    for (let i = 0; i < O; i++) st.tail[i] = at(s + H + i) * (1 - st.up[i]);         // its end, for the next run
    out.push(run);
    st.prev = s;
    st.k++;
    // What is no longer needed of the sound goes.
    const keep = Math.max(st.base, Math.min(Math.round(st.k * hop) - D, st.prev + H));
    if (keep > st.base) { st.buf = st.buf.subarray(Math.min(st.buf.length, keep - st.base)); st.base = keep; }
  }
  if (end) { if (st.k) out.push(Float32Array.from(st.tail)); for (const key of Object.keys(st)) if (key !== "up") delete st[key]; }
  const y = new Float32Array(out.reduce((n, p) => n + p.length, 0));
  let to = 0;
  for (const p of out) { y.set(p, to); to += p.length; }
  return y;
}
// Its voice: each piece plays right after the one before, to the sample. The first piece (and the first after the
// sound ran out) waits a moment, so that the next ones are here before it ends. 15% slower than the model speaks, at
// its own pitch (see voxStretch), with longer pauses (see voxBreath).
const VOX_BY = 1.15;
function voxPlay(d) {
  const ctx = vox.ctx;
  if (!vox.on || !ctx || typeof d !== "string") return;
  let bin;
  try { bin = atob(d); } catch { return; }
  const n = bin.length >> 1;
  if (!n) return;
  const x = new Float32Array(n), rate = ctx.sampleRate;
  for (let i = 0; i < n; i++) { let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8); if (v & 0x8000) v -= 0x10000; x[i] = v / 32768; }
  if (vox.base + vox.played / rate < ctx.currentTime + 0.01) { // nothing plays (the start, or it ran out): a new stream
    vox.base = Math.ceil((ctx.currentTime + 0.15) * rate) / rate;
    vox.played = 0;
    vox.rs = { last: 0, pos: 1 };
    vox.br = { quiet: 0, done: false, spoke: false };
    vox.ts = {};
  }
  voxQueue(voxRate(vox.rs, voxStretch(vox.ts, voxBreath(vox.br, x), VOX_BY, false), 24000 / rate));
  // (The stretch keeps the sound's last 40 ms until more comes: when no more comes, they are played.)
  clearTimeout(vox.flush);
  vox.flush = setTimeout(() => { if (vox.on && vox.ctx === ctx && vox.ts) voxQueue(voxRate(vox.rs, voxStretch(vox.ts, null, VOX_BY, true), 24000 / rate)); }, 250);
}
// A part of the stream, at the device's rate: played right after what was put there before.
function voxQueue(y) {
  const ctx = vox.ctx;
  if (!ctx || !y.length) return;
  const rate = ctx.sampleRate;
  if (vox.base + vox.played / rate < ctx.currentTime + 0.01) { vox.base = Math.ceil((ctx.currentTime + 0.02) * rate) / rate; vox.played = 0; } // (it ran out meanwhile)
  const buf = ctx.createBuffer(1, y.length, rate), src = ctx.createBufferSource();
  buf.getChannelData(0).set(y);
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start(vox.base + vox.played / rate);
  vox.played += y.length;
  vox.playing.push(src);
  $("talk-btn").classList.add("speak"); // (the voice speaks: the microphone pulses)
  src.onended = () => { const i = vox.playing.indexOf(src); if (i >= 0) vox.playing.splice(i, 1); if (!vox.playing.length) $("talk-btn").classList.remove("speak"); };
}
// You spoke over it: what plays, and what waits to play, stops.
function voxHush() {
  $("talk-btn").classList.remove("speak");
  clearTimeout(vox.flush);
  vox.ts = {};
  for (const s of vox.playing.splice(0)) { s.onended = null; try { s.stop(); } catch {} }
  vox.base = 0;
  vox.played = 0;
}
function voxEnd() {
  vox.gen++;
  voxHush();
  if (vox.node) vox.node.onaudioprocess = null;
  for (const n of [vox.src, vox.node, vox.mute]) { try { if (n) n.disconnect(); } catch {} }
  if (vox.stream) for (const tr of vox.stream.getTracks()) { tr.onended = null; tr.stop(); }
  if (vox.ctx) vox.ctx.close().catch(() => {});
  Object.assign(vox, { on: false, wait: false, busy: false, ctx: null, stream: null, src: null, node: null, mute: null });
  voxShow();
}
// Shelf's messages (see talkEngine in main.js): its answer to the microphone's click, the end of a conversation
// (with why), Talk turned on or off in Settings, and the voice's sound.
function gotVox(m) {
  if (!m || typeof m !== "object") return;
  if (m.t === "ta") return voxPlay(m.d);
  if (m.t === "ti") return voxHush();
  if (m.t === "tbusy") { vox.busy = !!m.on; return voxShow(); }
  // What the voice gives to Claude: in that session's chat at once, as a message sent from its box (see the box's submit).
  if (m.t === "tsaid") {
    const t = terms.get(String(m.id || "")), cv = t && t.cv;
    if (cv && Array.isArray(cv.pending) && typeof m.text === "string" && !m.text.startsWith("/")) { cv.pending.push({ t: m.text, match: m.text, at: Date.now(), q: !!cv.scr.working }); cvRender(t, true); }
    return;
  }
  if (m.t !== "talk") return;
  if (m.able !== undefined) vox.able = !!m.able;
  if (m.state === "on") {
    if (vox.wait && vox.stream) { vox.wait = false; vox.on = true; voxCapture(); }
    else if (!vox.on) window.api.talkSend({ t: "talk", on: false }); // (no longer wanted here)
  } else {
    const was = vox.on || vox.wait;
    voxEnd();
    if (m.error && was) voxLine("Talk: " + m.error);
  }
  voxShow();
}
// What the conversation asks of this window's sessions: "rows" (the sessions, those that run first), "current" (the
// one open here, when its terminal runs), "open" (open one, as a click on it: true when its terminal runs), "new"
// (start one in a folder, as New session there with nothing typed: true when its terminal runs).
async function voxAsk(what, arg) {
  if (what === "rows") {
    return allSessions().filter((s) => !s.archived)
      .map((s) => ({ id: s.id, title: s.title || "", cwd: s.cwd || "", host: s.host || "", mtime: s.mtime || 0, status: statusOf(s.id) || (live[s.id] ? fileStatus(live[s.id].status) : "") }))
      .sort((a, b) => (!!b.status - !!a.status) || b.mtime - a.mtime).slice(0, 150).map(({ mtime, ...r }) => r);
  }
  if (what === "current") return activeId && terms.get(activeId)?.alive && findSession(activeId) ? activeId : null;
  if (what === "open") {
    const id = String(arg || ""), here = () => !!terms.get(id)?.alive;
    if (!findSession(id)) return false;
    // One that runs in another window, another Shelf or a terminal: opening it asks you first, in a box. Not by voice.
    if (!here() && (running.has(id) || (live[id] && (live[id].joinable || !live[id].kept)))) return false;
    ckOpen(id); // (as a click on its card: on another connection, the sidebar switches to it first)
    for (let i = 0; i < 50 && !(activeId === id && here()); i++) await new Promise((r) => setTimeout(r, 200));
    return activeId === id && here();
  }
  if (what === "new") {
    const cwd = String((arg && arg.cwd) || ""), host = String((arg && arg.host) || ""), up = () => !!(activeId && terms.get(activeId)?.alive && activeId !== was);
    const was = activeId, typed = $("prompt").value; // (what you typed on the new-session page stays for you)
    if (!cwd) return false;
    goHome(cwd, host, false, "session");
    $("prompt").value = "";
    await startNew();
    $("prompt").value = typed;
    for (let i = 0; i < 75 && !up(); i++) await new Promise((r) => setTimeout(r, 200));
    return up();
  }
  return null;
}
if (window.api.onTalk) { // (a Shelf not restarted since Talk came has none of these)
  window.api.onTalk(gotVox);
  window.api.onTalkAsk(voxAsk);
  $("talk-btn").onclick = () => { if (vox.on || vox.wait) { window.api.talkSend({ t: "talk", on: false }); voxEnd(); } else voxBegin(); };
  window.api.talkAble().then((able) => { vox.able = !!able; voxShow(); }).catch(() => {});
}
