let pointerHeld = false; // (see the host field's onchange)
addEventListener("pointerdown", () => (pointerHeld = true), true);
addEventListener("pointerup", () => (pointerHeld = false), true);
// Settings window: the panels (see "panels" in main.js). Changes are saved with Save.
const $ = (id) => document.getElementById(id);
let panels = [], max = 5, palette = [];

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function input(value, placeholder, cls = "") {
  const i = el("input", "s-in " + cls);
  i.value = value || "";
  i.placeholder = placeholder;
  i.spellcheck = false;
  return i;
}
function button(text, onclick, cls = "") {
  const b = el("button", "s-btn " + cls, text);
  b.onclick = onclick;
  return b;
}

function render() {
  const box = $("panels");
  box.replaceChildren();
  panels.forEach((p, i) => {
    const card = el("div", "s-card");
    const head = el("div", "s-head");
    const dot = el("span", "s-dot");
    dot.style.background = palette[i % palette.length];
    const name = input(p.name, i === 0 ? "Name (optional)" : "Name, for example Work", "s-title");
    name.oninput = () => (p.name = name.value);
    head.append(dot, name);
    if (i > 0) head.append(button("Remove", () => { panels.splice(i, 1); render(); }, "s-danger"));
    card.append(head);

    card.append(el("div", "s-section", "Local"));
    const mac = el("div", "s-row");
    const local = input(p.local, "Empty: this Mac is not in this workspace");
    local.oninput = () => (p.local = local.value);
    mac.append(el("span", "s-label", "Claude config folder"), local);
    card.append(mac);
    const macStart = el("div", "s-row");
    const start = input(p.localStart, "~");
    start.oninput = () => (p.localStart = start.value);
    macStart.append(el("span", "s-label", "New sessions start in"), start);
    card.append(macStart);
    // The command that starts Claude here (empty: claude): a program or its path, with arguments if any.
    const CMD_TIP = "The command Shelf runs to start Claude here. Empty: claude. A program in the config folder, on the PATH, or its path (not an alias), with arguments if any, for example claude-shared";
    const macCmd = el("div", "s-row"), lc = input(p.localCmd, "claude");
    lc.oninput = () => (p.localCmd = lc.value);
    lc.title = CMD_TIP;
    macCmd.append(el("span", "s-label", "Claude command"), lc);
    card.append(macCmd);
    if (p.local) card.append(quickRow(p, ""));

    // Each host as a block shaped like This Mac: a label for each field, and the fields in one column.
    const labeled = (label, field) => { const r = el("div", "s-row"); r.append(el("span", "s-label", label), field); return r; };
    p.hosts.forEach((h, j) => {
      const head = el("div", "s-section s-host-head");
      head.append(el("span", null, "Host"), button("Remove", () => { p.hosts.splice(j, 1); render(); }, "s-danger s-small"));
      card.append(head);
      const host = input(h.host, "my-server or user@host");
      host.oninput = () => (h.host = host.value);
      // (Drawn again once a click that ended the typing is done: drawn at once, the button clicked would be gone.)
      host.onchange = () => (pointerHeld ? addEventListener("pointerup", () => setTimeout(render), { once: true }) : render()); // its Chat row is for this host
      const cfg = input(h.config, "~/.claude");
      cfg.oninput = () => (h.config = cfg.value);
      const st = input(h.start, "~");
      st.oninput = () => (h.start = st.value);
      const hc = input(h.cmd, "claude");
      hc.oninput = () => (h.cmd = hc.value);
      hc.title = CMD_TIP;
      card.append(labeled("SSH host", host), labeled("Claude config folder", cfg), labeled("New sessions start in", st), labeled("Claude command", hc));
      if (h.host) card.append(quickRow(p, h.host));
    });
    card.append(button("＋ Add host", () => { p.hosts.push({ host: "", config: "~/.claude" }); render(); }));
    box.append(card);
  });
  $("add-panel").disabled = panels.length >= max;
  $("add-panel").textContent = panels.length >= max ? `Up to ${max} workspaces` : "＋ Add workspace";
}

$("add-panel").onclick = () => {
  if (panels.length >= max) return;
  panels.push({ id: "", name: "", local: "", hosts: [] });
  render();
  const names = document.querySelectorAll(".s-title");
  names[names.length - 1].focus();
};
$("cancel").onclick = async () => { await window.api.colorsSet(colorsWas); window.close(); };

// Colors apply as they change; Cancel puts back the ones from when Settings opened.
// Themes: a background and a text color each (Graphite is the default; Reset goes back to it). Colors set by hand: Custom.
const THEMES = { graphite: { bg: "#181818", fg: "#dddddd" }, slate: { bg: "#1e1f22", fg: "#bcbec4" }, dark: { bg: "#151515", fg: "#cccccc" } };
const COLORS_DEFAULT = THEMES.graphite;
const showTheme = () => {
  const k = Object.keys(THEMES).find((t) => THEMES[t].bg === $("bg-pick").value.toLowerCase() && THEMES[t].fg === $("fg-pick").value.toLowerCase());
  $("theme").value = k || "custom";
};
$("theme").onchange = () => { if (THEMES[$("theme").value]) { showColors(THEMES[$("theme").value]); pushColors(); } };
let colorsWas = COLORS_DEFAULT;
const isHex = (v) => /^#[0-9a-f]{6}$/i.test(v);
function showColors(c) { for (const k of ["bg", "fg"]) { $(`${k}-pick`).value = c[k]; $(`${k}-hex`).value = c[k]; } showTheme(); }
const pushColors = () => window.api.colorsSet({ bg: $("bg-pick").value, fg: $("fg-pick").value });
for (const k of ["bg", "fg"]) {
  $(`${k}-pick`).oninput = () => { $(`${k}-hex`).value = $(`${k}-pick`).value; showTheme(); pushColors(); };
  $(`${k}-hex`).oninput = () => {
    let v = $(`${k}-hex`).value.trim();
    if (v && v[0] !== "#") v = "#" + v;
    if (isHex(v)) { $(`${k}-pick`).value = v.toLowerCase(); showTheme(); pushColors(); }
  };
  $(`${k}-hex`).onblur = () => { $(`${k}-hex`).value = $(`${k}-pick`).value; };
}
// Sidebar folders (see folder-view in main.js): applied at once, like the colors.
let fview = { collapsed: false, open: {}, hidden: [] };
function showFolderView() {
  $("folders-start").value = fview.collapsed ? "collapsed" : "open";
  $("folders-sort").value = fview.sort;
}
$("folders-sort").onchange = async () => {
  fview = await window.api.folderViewSet({ ...fview, sort: $("folders-sort").value });
  showFolderView();
};
$("folders-start").onchange = async () => {
  fview = await window.api.folderViewSet({ ...fview, collapsed: $("folders-start").value === "collapsed", open: {} });
  showFolderView();
};
window.api.onFolderView((v) => { fview = v; showFolderView(); });
// Chats on a machine (this Mac: host ""): with a key saved for it, or Claude there set up for Bedrock,
// Vertex or Foundry (see quick-info in main.js). A host's key is the host's: the same in every workspace with it.
const quickState = new Map(); // "<panel id>|<host>" -> its quick-info (a promise)
function quickRow(p, host) {
  const row = el("div", "s-row");
  const status = el("span", "s-quick-status");
  const key = input("", "API key (optional)", "s-key");
  key.type = "password";
  key.autocomplete = "off";
  const save = button("Save", async () => {
    const r = await window.api.quickKeySet(host, key.value);
    if (r.error) { status.textContent = r.error; status.className = "s-quick-status"; return; }
    for (const k of [...quickState.keys()]) if (k.endsWith("|" + host)) quickState.delete(k); // shared by workspaces
    render();
  });
  const remove = button("Remove", async () => {
    await window.api.quickKeyRemove(host);
    for (const k of [...quickState.keys()]) if (k.endsWith("|" + host)) quickState.delete(k);
    render();
  }, "s-danger");
  row.append(el("span", "s-label", "Chat"), key, save, remove, status);
  const show = (i) => {
    remove.classList.toggle("hidden", !i?.key);
    key.placeholder = i?.key ? "Key saved" : "API key (optional)";
    status.className = "s-quick-status" + (i?.bare ? " ok" : "");
    status.className = "s-quick-status" + (i?.bare || i?.tried ? " ok" : "");
    // Only what works; the key is optional (without one, a chat is tried).
    status.textContent = !i || i.error ? "" : i.key ? "✓ key saved" : i.provider ? "✓ Bedrock: no key needed"
      : i.tried === true ? "✓ signed in last time" : "";
  };
  const id = `${p.id}|${host}`;
  if (!quickState.has(id)) quickState.set(id, window.api.quickInfo(host, p.id));
  quickState.get(id).then((i) => { if (row.isConnected) show(i); });
  return row;
}

$("fullscreen").onchange = async () => {
  $("fullscreen").checked = await window.api.fullscreenSet($("fullscreen").checked);
  $("speed-row").classList.toggle("hidden", !$("fullscreen").checked); // the speed is Claude's, in fullscreen only
};
$("chat-view").onchange = async () => { $("chat-view").checked = await window.api.chatViewSet($("chat-view").checked); };
$("cockpit-auto").onchange = async () => { $("cockpit-auto").checked = await window.api.cockpitAutoSet($("cockpit-auto").checked); };
$("term-font").onchange = async () => { $("term-font").value = await window.api.termFontSet(Number($("term-font").value)); };
$("chat-font").onchange = async () => { $("chat-font").value = await window.api.chatFontSet(Number($("chat-font").value)); };
$("scroll-speed").oninput = () => ($("scroll-speed-val").textContent = $("scroll-speed").value);
$("scroll-speed").onchange = async () => { $("scroll-speed").value = await window.api.scrollSpeedSet($("scroll-speed").value); };
$("color-reset").onclick = () => { showColors(COLORS_DEFAULT); pushColors(); };
// Phone access: Apply (and Save) send the fields; the status below them updates while the window is open.
let phoneWas = null; // the values the fields were last filled from (a field the user edits is left alone)
const phoneFields = () => ({ on: $("phone-on").checked, port: $("phone-port").value, cmd: $("phone-cmd").value.trim() });
function showPhone(p, fill) {
  if (fill || !phoneWas) { $("phone-on").checked = p.on; $("phone-port").value = p.port; $("phone-cmd").value = p.cmd; }
  phoneWas = p;
  const msg = $("phone-msg");
  const parts = [], error = p.error || phoneErr;
  if (error) parts.push(error);
  else if (!p.on) parts.push("Off.");
  else {
    parts.push(p.listening ? `On: port ${p.port} on this Mac.` : "Starting…");
    if (p.tunnel) parts.push(p.tunnel === "running" ? "The tunnel command runs." : p.tunnel);
    if (!p.link && p.tunnel === "running") parts.push("No link from the tunnel command yet.");
    else if (p.clients) parts.push(p.clients === 1 ? "1 page is connected." : `${p.clients} pages are connected.`);
    if (p.refused) parts.push(`Refused a page of ${p.refused}: its address is not the tunnel link.`);
  }
  msg.textContent = parts.join(" ");
  msg.className = "s-sub" + (error ? " s-warn" : "");
  const row = $("phone-qr-row"), show = p.on && !p.error && !!p.qr;
  row.classList.toggle("hidden", !show);
  if (!show) return;
  $("phone-link").textContent = p.link;
  // The code: dark on white with a margin of 4 modules, whatever Shelf's colors are.
  const c = $("phone-qr"), n = p.qr.length, scale = Math.max(2, Math.floor(168 / (n + 8))), size = (n + 8) * scale, g = c.getContext("2d");
  if (c.dataset.code === p.qr.join("")) return; // drawn already
  c.dataset.code = p.qr.join("");
  c.width = c.height = size;
  c.style.width = c.style.height = size + "px";
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, size, size);
  g.fillStyle = "#000000";
  p.qr.forEach((r, y) => { for (let x = 0; x < n; x++) if (r[x] === "1") g.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale); });
}
let phoneErr = ""; // why the last Apply was refused: shown until the next one
async function applyPhone() {
  const p = await window.api.phoneSet(phoneFields());
  phoneErr = p.invalid || "";
  showPhone(p, !p.invalid);
  return p;
}
$("phone-apply").onclick = applyPhone;
setInterval(() => { if (phoneWas) window.api.phoneGet().then((p) => showPhone(p)).catch(() => {}); }, 2000);

// Talk: a card of its own (it is for Shelf's windows and for the phone page). Apply (and Save) send its fields.
let talkWas = null, talkErr = ""; // talkErr: why the last Apply was refused, shown until the next one
const talkFields = () => ({ on: $("talk-on").checked, profile: $("talk-profile").value, region: $("talk-region").value, model: $("talk-model").value });
function showTalk(p, fill) {
  if (fill || !talkWas) { $("talk-on").checked = p.on; $("talk-profile").value = p.profile; $("talk-region").value = p.region; $("talk-model").value = p.model; }
  talkWas = p;
  $("talk-card").classList.remove("hidden");
  const msg = $("talk-msg");
  msg.textContent = talkErr || (!p.has ? "This copy of Shelf was built without Talk (the AWS SDK was not there at the build)."
    : "With Talk on, each Shelf window and the phone page have a microphone at the top: click or touch it, and speak. What you say goes to Amazon Bedrock in your AWS account, and AWS bills that account. " +
      "The voice answers, opens a session by its name and gives your requests to Claude. The profile is one of your AWS config; its role needs only bedrock:InvokeModel on the model, and ce:GetCostAndUsage for the bill.");
  msg.className = "s-sub" + (talkErr ? " s-warn" : "");
}
async function applyTalk() {
  const p = await window.api.talkSet(talkFields());
  talkErr = p.invalid || "";
  showTalk(p, !p.invalid);
  return p;
}
$("talk-apply").onclick = applyTalk;

// Talk's bill: what AWS billed for Nova Sonic, by month (see "talk-bill" in main.js). A click asks AWS (and costs
// $0.01 there); the last bill shows again when Settings opens.
// (Under a dollar, to a tenth of a cent: a month of talk is often a few cents.)
const billMoney = (n) => (n === 0 ? "$0.00" : n < 0.001 ? "< $0.001" : n < 1 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);
const billMonth = (m) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
// "USE1-NovaSonic2.0-speech-output-tokens" -> "Nova Sonic 2.0 · speech output"
function billUsage(t) {
  const [model, ...kind] = t.replace(/^[A-Z]{2,4}\d-/, "").split("-");
  const name = model.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Za-z])(\d)/g, "$1 $2");
  return [name, kind.filter((k) => k !== "tokens").join(" ")].filter(Boolean).join(" · ");
}
// 4.494 "1K tokens" -> "4,494 tokens"
const billQty = (q, unit) => (/^1k tokens$/i.test(unit) ? `${Math.round(q * 1000).toLocaleString()} tokens` : `${+q.toFixed(3)} ${unit}`);
function showBill(b) {
  const out = $("talk-bill-out"), note = $("talk-bill-note");
  out.replaceChildren();
  out.className = "s-bill" + (b.error ? " s-warn" : "");
  if (b.error) { out.textContent = b.error; note.textContent = ""; return; }
  const table = document.createElement("table");
  const row = (cls, left, right) => {
    const tr = table.insertRow();
    tr.className = cls;
    tr.insertCell().textContent = left;
    const c = tr.insertCell();
    c.className = "s-amt";
    c.textContent = right;
  };
  for (const m of b.months) {
    row("s-month", billMonth(m.month) + (m.estimated ? " (so far)" : ""), billMoney(m.total));
    if (!m.lines.length) row("s-line", "No Nova Sonic use billed", "");
    for (const l of [...m.lines].sort((x, y) => y.cost - x.cost)) row("s-line", `${billUsage(l.type)} · ${billQty(l.qty, l.unit)}`, billMoney(l.cost));
  }
  out.append(table);
  note.textContent = `From AWS Cost Explorer at ${new Date(b.asOf).toLocaleString()}. It is about a day behind; each check costs $0.01.`;
}
$("talk-bill").onclick = async () => {
  const btn = $("talk-bill");
  btn.disabled = true;
  $("talk-bill-note").textContent = "Asking AWS…";
  try { showBill(await window.api.talkBill(true)); } catch (e) { showBill({ error: String((e && e.message) || e) }); }
  btn.disabled = false;
};
if (window.api.talkBill) window.api.talkBill(false).then((b) => b && showBill(b)).catch(() => {});

$("save").onclick = async () => {
  // (a Shelf not restarted since Talk's card came has no talkSet: the rest still saves)
  const tk = talkWas ? await applyTalk().catch(() => null) : null;
  if (tk && tk.invalid) { $("msg").className = "s-err"; $("msg").textContent = `Talk: ${tk.invalid}`; return; }
  // (a Shelf not restarted since this setting came has no phoneSet: the rest still saves)
  const ph = phoneWas ? await applyPhone().catch(() => null) : null;
  if (ph && ph.invalid) { $("msg").className = "s-err"; $("msg").textContent = `Phone access: ${ph.invalid}`; return; }
  const r = await window.api.panelsSave(panels);
  const msg = $("msg");
  if (r.error) { msg.className = "s-err"; msg.textContent = r.error; return; }
  // (Its server's own trouble, such as a port in use, does not keep the rest from being saved: said, the window open.)
  if (ph && ph.error) { msg.className = "s-err"; msg.textContent = `Saved. Phone access: ${ph.error}`; return; }
  window.close();
};

async function load() {
  const d = await window.api.panelsGet();
  panels = JSON.parse(JSON.stringify(d.panels));
  max = d.max;
  palette = d.palette;
  window.api.phoneGet().then((p) => showPhone(p, true)).catch(() => {}); // (a Shelf not restarted since: the rest still loads)
  if (window.api.talkGet) window.api.talkGet().then((p) => showTalk(p, true)).catch(() => {});
  colorsWas = window.api.colorsGet();
  fview = await window.api.folderViewGet();
  showFolderView();
  $("cockpit-auto").checked = await window.api.cockpitAutoGet().catch(() => false);
  $("chat-view").checked = await window.api.chatViewGet().catch(() => false);
  $("term-font").value = await window.api.termFontGet().catch(() => 14); // (a Shelf not restarted since: the rest still loads)
  $("chat-font").value = await window.api.chatFontGet?.().catch(() => 14) ?? 14;
  $("fullscreen").checked = await window.api.fullscreenGet();
  $("speed-row").classList.toggle("hidden", !$("fullscreen").checked);
  $("scroll-speed").value = await window.api.scrollSpeedGet();
  $("scroll-speed-val").textContent = $("scroll-speed").value;
  showColors(colorsWas);
  render();
}
load();

// Drop-downs open Shelf's own menu under them (not the system's), as on the new-session page.
const menu = document.getElementById("menu");
const hideSelMenu = () => menu.classList.add("hidden");
document.addEventListener("mousedown", (e) => { if (!menu.contains(e.target)) hideSelMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideSelMenu(); });
window.addEventListener("blur", hideSelMenu);
for (const sel of document.querySelectorAll("select.s-select")) {
  sel.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!menu.classList.contains("hidden")) { hideSelMenu(); return; }
    menu.replaceChildren();
    for (const o of sel.options) {
      if (o.disabled && !o.selected) continue; // (Custom, under Theme: shown only while it is the case)
      const i = document.createElement("div");
      i.className = "item pickable";
      const c = document.createElement("span"); c.className = "check"; c.textContent = o.selected ? "✓" : "";
      const l = document.createElement("span"); l.className = "label"; l.textContent = o.textContent;
      i.append(c, l);
      i.onclick = () => { hideSelMenu(); if (sel.value !== o.value) { sel.value = o.value; sel.dispatchEvent(new Event("change")); } };
      menu.append(i);
    }
    const r = sel.getBoundingClientRect();
    menu.style.minWidth = r.width + "px";
    menu.style.left = r.left + "px";
    menu.style.top = Math.min(r.bottom + 4, innerHeight - menu.offsetHeight - 8) + "px";
    menu.classList.remove("hidden");
    menu.style.top = Math.min(r.bottom + 4, innerHeight - menu.getBoundingClientRect().height - 8) + "px";
  });
}
