// Samples tab: every WAV on the card, where it is used, its info, play, edit, copy, rename, delete.
// A sample folder on the computer can be the source instead: read only, compared with the card, copied onto it

const lib = {
  source: "card", // "card" or the id of a library folder (lib1, lib2 ...)
  libraries: [], // sample folders on the computer, from /api/libraries
  cardItems: null, // samples of the card while a library is shown, for the numbers of new names
  items: null,
  factory: false,
  loadToken: 0, // the newest load; an older one that ends later is dropped
  folder: "", // selected folder in the tree, "" for all
  open: new Set(["Projects", "Samples", "UserPatches"]),
  sel: new Set(), // sources of the selected rows
  info: null, // source whose info row is open
  dupes: null, // Map path -> number of files with the same audio, loaded on demand
  dupeGroups: [], // lists of paths with the same audio
  dupeDiffers: new Set(), // paths in groups whose files differ in name or info
  scheme: null, // name scheme from the settings
  peaks: new Map(), // source -> small waveform (base64 levels) or null when unreadable
  peaksToken: 0,
};

const $ = (id) => document.getElementById(id);

function fmtDuration(seconds) {
  if (seconds == null) return "";
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`;
  const m = Math.floor(seconds / 60);
  return `${m}:${String(Math.round(seconds - m * 60)).padStart(2, "0")} min`;
}

async function loadScheme(force = false) {
  if (!lib.scheme || force) lib.scheme = await api("GET", "/api/naming");
  return lib.scheme;
}

async function loadLibraries() {
  try { lib.libraries = await api("GET", "/api/libraries"); } catch (_) { lib.libraries = []; }
  const select = $("smp-source");
  select.replaceChildren(el("option", { value: "card" }, "Card"),
    ...lib.libraries.map((l) => el("option", { value: l.id, title: l.path }, `Library: ${l.name}${l.exists ? "" : " (not found)"}`)));
  if (!lib.libraries.some((l) => l.id === lib.source)) lib.source = "card";
  select.value = lib.source;
  applySource();
}

function applySource() {
  const card = lib.source === "card";
  document.querySelectorAll("#view-samples .card-only").forEach((n) => { n.hidden = !card; });
  document.querySelectorAll("#view-samples .lib-only").forEach((n) => { n.hidden = card; });
  $("smp-search").placeholder = card ? "Search file, folder, project, patch" : "Search file or folder";
}

async function loadLibrarySamples(force) {
  const list = $("smp-list");
  if (lib.items && !force) { renderSamples(); return; }
  const token = ++lib.loadToken;
  const current = lib.libraries.find((l) => l.id === lib.source);
  list.replaceChildren(el("p", { class: "muted", style: "padding:12px" }, `Reading ${current ? current.path : "the folder"} ... The first time takes a while for a large folder.`));
  try {
    const [found] = await Promise.all([api("GET", `/api/library/${lib.source}/samples`), loadScheme(),
      lib.cardItems ? null : api("GET", "/api/samples").then((items) => { lib.cardItems = items; }).catch(() => {})]);
    if (token !== lib.loadToken) return;
    lib.items = found.items;
    lib.peaks.clear();
    lib.sel.clear();
    if (current) lib.open.add(current.name);
  } catch (err) {
    if (token !== lib.loadToken) return;
    lib.items = null;
    list.replaceChildren(el("p", { class: "err", style: "padding:12px" }, err.message));
    return;
  }
  renderSamples();
}

async function loadSamples(force = false) {
  if (lib.source !== "card") { await loadLibrarySamples(force); return; }
  const list = $("smp-list");
  const wantFactory = $("smp-factory").checked;
  if (lib.items && !force && lib.factory === wantFactory) { renderSamples(); return; }
  const token = ++lib.loadToken;
  if (!lib.items) list.replaceChildren(el("p", { class: "muted", style: "padding:12px" }, "Reading the card ..."));
  try {
    const [items] = await Promise.all([api("GET", "/api/samples" + (wantFactory ? "?factory=true" : "")), loadScheme()]);
    if (token !== lib.loadToken) return;
    lib.items = items;
    lib.cardItems = lib.items;
    lib.factory = wantFactory;
    lib.dupes = null;
    lib.peaks.clear();
    const present = new Set(lib.items.map((s) => s.source));
    lib.sel = new Set([...lib.sel].filter((s) => present.has(s)));
    if ($("smp-dupes").checked) await loadDupes();
    if (token !== lib.loadToken) return;
  } catch (err) {
    if (token !== lib.loadToken) return;
    list.replaceChildren(el("p", { class: "err", style: "padding:12px" }, err.message));
    return;
  }
  fillFilters();
  renderSamples();
}

async function loadDupes() {
  const groups = await api("GET", "/api/samples/duplicates");
  lib.dupeGroups = groups;
  markDiffering();
  lib.dupes = new Map(groups.flatMap((g) => g.map((p) => [p, g.length])));
}

// A group is settled when every file has the same name and the same info
function markDiffering() {
  const byPath = new Map(lib.items.map((s) => [s.path, s]));
  const infoKey = (s) => JSON.stringify(Object.entries((s && s.meta) || {}).filter(([k]) => k !== "origin").sort());
  lib.dupeDiffers = new Set();
  for (const group of lib.dupeGroups) {
    const names = new Set(group.map((p) => p.split("/").pop().toLowerCase()));
    const infos = new Set(group.map((p) => infoKey(byPath.get(p))));
    if (names.size > 1 || infos.size > 1) group.forEach((p) => lib.dupeDiffers.add(p));
  }
}

function fillSelect(select, first, values) {
  const current = select.value;
  select.replaceChildren(el("option", { value: "" }, first), ...values.map((v) => el("option", { value: v }, v)));
  select.value = [...select.options].some((o) => o.value === current) ? current : "";
}

function fillFilters() {
  const uses = lib.items.flatMap((s) => s.uses.filter((u) => u.kind === "project").map((u) => u.name));
  fillSelect($("smp-project"), "Any project or none", [...new Set(uses)].sort());
  const meta = lib.items.map((s) => s.meta || {});
  const sorted = (values) => [...new Set(values.filter(Boolean))].sort();
  fillSelect($("smp-device"), "Any", sorted([...lib.scheme.devices.map((d) => d.code), ...meta.map((m) => m.device)]));
  fillSelect($("smp-type"), "Any", sorted(meta.map((m) => m.type)));
  fillSelect($("smp-tag"), "Any", sorted(meta.flatMap((m) => m.tags || [])));
}

function hasInfo(s) {
  return s.meta && Object.keys(s.meta).some((k) => k !== "origin");
}

function sampleMatches(s, ignoreFolder = false) {
  const q = $("smp-search").value.trim().toLowerCase();
  if (s.library) {
    if ($("smp-notoncard").checked && s.on_card.length) return false;
    if (!ignoreFolder && lib.folder && s.folder !== lib.folder && !s.folder.startsWith(lib.folder + "/")) return false;
    return !q || q.split(/\s+/).every((word) => s.path.toLowerCase().includes(word));
  }
  const where = $("smp-project").value;
  const m = s.meta || {};
  if ($("smp-recordings").checked && !s.recording) return false;
  if ($("smp-unused").checked && s.uses.length) return false;
  if ($("smp-noinfo").checked && hasInfo(s)) return false;
  if ($("smp-dupes").checked && !(lib.dupes && lib.dupes.has(s.path))) return false;
  if ($("smp-dupes").checked && $("smp-dupes-diff").checked && !lib.dupeDiffers.has(s.path)) return false;
  if ($("smp-device").value && m.device !== $("smp-device").value) return false;
  if ($("smp-type").value && m.type !== $("smp-type").value) return false;
  if ($("smp-tag").value && !(m.tags || []).includes($("smp-tag").value)) return false;
  if (!ignoreFolder && lib.folder && s.folder !== lib.folder && !s.folder.startsWith(lib.folder + "/")) return false;
  if (where && !s.uses.some((u) => u.kind === "project" && u.name === where)) return false;
  if (q) {
    const text = [s.path, ...s.uses.map((u) => u.name), m.device, m.type, ...(m.tags || []), m.key, m.notes].filter(Boolean).join(" ").toLowerCase();
    if (!q.split(/\s+/).every((word) => text.includes(word))) return false;
  }
  return true;
}

// Folder tree of all folders that hold samples; the counts follow every filter except the folder itself
function renderTree() {
  const tree = $("smp-tree");
  const root = { name: "", path: "", count: 0, children: new Map() };
  for (const s of lib.items) {
    if (!sampleMatches(s, true)) continue;
    let node = root;
    root.count += 1;
    let path = "";
    for (const part of s.folder.split("/")) {
      path = path ? `${path}/${part}` : part;
      if (!node.children.has(part)) node.children.set(part, { name: part, path, count: 0, children: new Map() });
      node = node.children.get(part);
      node.count += 1;
    }
  }
  const row = (node, depth) => {
    const kids = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const isOpen = lib.open.has(node.path);
    const item = el("div", {
      class: "tree-row" + (lib.folder === node.path ? " selected" : ""),
      style: `padding-left:${6 + depth * 14}px`,
      title: node.path || "All samples",
      onclick: () => { lib.folder = node.path; if (kids.length) lib.open.add(node.path); renderTree(); renderSamples(); },
    },
      kids.length && node.path
        ? el("span", { class: "tree-toggle", onclick: (e) => { e.stopPropagation(); if (isOpen) lib.open.delete(node.path); else lib.open.add(node.path); renderTree(); } }, isOpen ? "▾" : "▸")
        : el("span", { class: "tree-toggle" }, ""),
      el("span", { class: "tree-name" }, node.path ? node.name : "All samples"),
      el("span", { class: "tree-count" }, String(node.count)));
    return [item, ...(isOpen || !node.path ? kids.flatMap((k) => row(k, depth + 1)) : [])];
  };
  fill(tree, row(root, 0));
}

function metaPills(s) {
  const m = s.meta || {};
  const pills = [];
  if (m.type) pills.push(el("span", { class: "meta-pill type", title: "Type" }, m.type));
  if (m.device) pills.push(el("span", { class: "meta-pill device", title: deviceName(m.device) || "Device" }, m.device));
  (m.tags || []).forEach((t) => pills.push(el("span", { class: "meta-pill", title: "Tag" }, t)));
  if (m.bpm) pills.push(el("span", { class: "meta-pill", title: "Tempo" }, `${+m.bpm.toFixed(1)} BPM`));
  if (m.key) pills.push(el("span", { class: "meta-pill", title: "Key or note" }, m.key));
  if (s.library && s.on_card.length) {
    pills.push(el("span", { class: "meta-pill dupe same", title: "The same audio is on the card:\n" + s.on_card.join("\n") }, `on the card${s.on_card.length > 1 ? ` ×${s.on_card.length}` : ""}`));
  }
  const same = lib.dupes && lib.dupes.get(s.path);
  if (same) {
    const differs = lib.dupeDiffers.has(s.path);
    pills.push(el("span", { class: "meta-pill dupe" + (differs ? "" : " same"), title: differs ? "Files with exactly the same audio, but other names or info; Info lists them" : "Files with exactly the same audio, name and info; Info lists them" },
      `identical ×${same}${differs ? " · differs" : ""}`));
  }
  return pills.length ? el("div", { class: "meta-pills" }, pills) : null;
}

// Number of projects and patches that use a sample; Info lists them by name
function useSummary(s) {
  if (!s.uses.length) return el("span", { class: "use-pill unused" }, "unused");
  const count = (kind) => s.uses.filter((u) => u.kind === kind).length;
  const names = (kind) => s.uses.filter((u) => u.kind === kind).map((u) => u.name).join("\n");
  const pill = (kind, one, many) => {
    const n = count(kind);
    return n ? el("span", { class: "use-pill " + kind, title: names(kind) }, `${n} ${n === 1 ? one : many}`) : null;
  };
  return [pill("project", "project", "projects"), pill("patch", "patch", "patches")];
}

function deviceName(code) {
  const d = lib.scheme && lib.scheme.devices.find((x) => x.code === code);
  return d ? d.name : "";
}

function renderSamples() {
  const list = $("smp-list");
  if (!lib.items) return;
  renderTree();
  const sort = $("smp-sort").value;
  const items = lib.items.filter((s) => sampleMatches(s));
  const by = {
    name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
    folder: (a, b) => a.folder.localeCompare(b.folder) || a.name.localeCompare(b.name, undefined, { numeric: true }),
    duration: (a, b) => (b.duration ?? 0) - (a.duration ?? 0),
  }[sort];
  items.sort(by);
  const shown = items.slice(0, 1000);
  if (lib.source !== "card") { renderLibraryRows(list, items, shown); return; }
  const unused = items.filter((s) => !s.uses.length && !s.factory).length;
  const selectable = shown.filter((s) => !s.factory);
  const allOn = selectable.length > 0 && selectable.every((s) => lib.sel.has(s.source));
  const rows = [];
  for (const s of shown) {
    rows.push(el("tr", { class: lib.sel.has(s.source) ? "picked" : "" },
      el("td", { class: "smp-pick" }, s.factory ? null : el("input", {
        type: "checkbox", checked: lib.sel.has(s.source), title: "Select for Auto trim and Auto gain",
        onchange: (ev) => { if (ev.target.checked) lib.sel.add(s.source); else lib.sel.delete(s.source); renderSamples(); },
      })),
      el("td", { class: "smp-play" }, el("button", { class: "small playbtn", "data-src": s.source, onclick: () => play(s.source) })),
      el("td", { class: "smp-name" },
        el("div", {}, s.recording ? el("span", { class: "rec-dot", title: "Recording" }) : null, s.name),
        el("div", { class: "muted smp-folder" }, s.folder),
        metaPills(s)),
      el("td", { class: "smp-wave" }, el("canvas", { class: "smp-mini", "data-src": s.source, title: "Click to play", onclick: () => play(s.source) })),
      el("td", { class: "muted smp-dur" }, fmtDuration(s.duration)),
      el("td", { class: "smp-uses" }, useSummary(s)),
      el("td", { class: "sample-actions" },
        el("button", { class: "small" + (lib.info === s.source ? " on" : ""), title: "Format, info, tempo and files with the same audio", onclick: () => { lib.info = lib.info === s.source ? null : s.source; renderSamples(); } }, "Info"),
        el("button", { class: "small", title: s.factory ? "Edit and save as a new file; factory samples stay unchanged" : "Edit the sample", onclick: () => openAudioEditor(s.source, { card: true, onWritten: () => loadSamples(true) }) }, "Edit wave"),
        el("button", { class: "small", title: "Copy into your sample library under a name from the name scheme; patches and projects keep the original", onclick: () => namingDialog(s, "copy") }, "Copy to ..."),
        s.factory ? null : el("button", { class: "small", title: "Rename the file and every reference to it", onclick: () => namingDialog(s, "rename") }, "Rename"),
        s.factory ? null : el("button", {
          class: "small", disabled: s.uses.length > 0,
          title: s.uses.length ? "Used by a patch or project, it cannot be deleted" : "Delete the file from the card",
          onclick: () => deleteSample(s),
        }, "Delete"))));
    if (lib.info === s.source) rows.push(el("tr", { class: "smp-info-row" }, el("td", { colspan: 7 }, infoPanel(s))));
  }
  fill(list,
    el("div", { class: "smp-head" },
      lib.folder ? el("b", {}, lib.folder + "  ") : null,
      el("span", {}, `${items.length} sample${items.length === 1 ? "" : "s"}`),
      unused ? el("span", { class: "muted" }, ` · ${unused} not used by any patch or project`) : null),
    batchBar(selectable, allOn),
    el("table", { class: "samples-table smp-table" }, el("tbody", {}, rows)),
    items.length > 1000 ? el("p", { class: "muted", style: "padding:8px" }, `Showing the first 1000 of ${items.length}. Narrow the search.`) : null);
  markPlaying();
  loadPeaks(shown);
}

// Rows of a sample folder on the computer: play, info, copy onto the card; nothing there is changed
function renderLibraryRows(list, items, shown) {
  const current = lib.libraries.find((l) => l.id === lib.source);
  const onCard = items.filter((s) => s.on_card.length).length;
  const rows = [];
  for (const s of shown) {
    rows.push(el("tr", {},
      el("td", { class: "smp-pick" }),
      el("td", { class: "smp-play" }, el("button", { class: "small playbtn", "data-src": s.source, onclick: () => play(s.source) })),
      el("td", { class: "smp-name" },
        el("div", {}, s.name),
        el("div", { class: "muted smp-folder" }, s.folder),
        metaPills(s)),
      el("td", { class: "smp-wave" }, el("canvas", { class: "smp-mini", "data-src": s.source, title: "Click to play", onclick: () => play(s.source) })),
      el("td", { class: "muted smp-dur" }, fmtDuration(s.duration)),
      el("td", { class: "smp-uses" }, s.frames == null ? el("span", { class: "use-pill unused", title: "Not a WAV the device can read" }, "unreadable") : null),
      el("td", { class: "sample-actions" },
        el("button", { class: "small" + (lib.info === s.source ? " on" : ""), title: "Format, tempo and files on the card with the same audio", onclick: () => { lib.info = lib.info === s.source ? null : s.source; renderSamples(); } }, "Info"),
        el("button", { class: "small", disabled: s.frames == null, title: "Copy onto the card under a name from the name scheme; the file here stays as it is", onclick: () => namingDialog(s, "copy") }, "Copy to card ..."))));
    if (lib.info === s.source) rows.push(el("tr", { class: "smp-info-row" }, el("td", { colspan: 7 }, libraryInfoPanel(s))));
  }
  fill(list,
    el("div", { class: "smp-head" },
      lib.folder ? el("b", {}, lib.folder + "  ") : null,
      el("span", {}, `${items.length} sample${items.length === 1 ? "" : "s"}`),
      onCard ? el("span", { class: "muted" }, ` · ${onCard} already on the card`) : null,
      current ? el("div", { class: "muted hint-small" }, `${current.path} · read only, blackbook never changes files here`) : null),
    el("table", { class: "samples-table smp-table" }, el("tbody", {}, rows)),
    items.length > 1000 ? el("p", { class: "muted", style: "padding:8px" }, `Showing the first 1000 of ${items.length}. Narrow the search or choose a folder.`) : null);
  markPlaying();
  loadPeaks(shown);
}

function libraryInfoPanel(s) {
  const row = (label, value) => (value == null || value === "" ? null : el("tr", {}, el("td", { class: "muted" }, label), el("td", {}, value)));
  const tempo = el("span", { class: "muted" }, "analyzing ...");
  const format = s.frames == null ? "not readable" : `${s.channels === 1 ? "mono" : s.channels === 2 ? "stereo" : `${s.channels} channels`}, ${s.rate} Hz, ${s.bits} bit`;
  api("GET", "/api/bpm?src=" + encodeURIComponent(s.source)).then((r) => {
    tempo.textContent = r.uncertain || !r.bpm ? "no clear pulse" : `${r.bpm.toFixed(1)} BPM${r.beats ? `, ${r.beats} beats` : ""}`;
  }).catch(() => { tempo.textContent = "not readable"; });
  return el("div", { class: "smp-info" },
    el("table", { class: "smp-info-table" }, el("tbody", {},
      row("Format", format),
      row("Length", s.frames == null ? "" : `${fmtDuration(s.duration)} · ${s.frames} frames · ${fmtBytes(s.size)}`),
      row("Analysis", tempo),
      row("On the card", s.on_card.length ? el("div", {}, s.on_card.map((p) => el("div", { class: "smp-same" }, p))) : el("span", { class: "muted" }, "no file with the same audio")))),
    el("div", { class: "smp-info-actions" },
      el("button", { class: "small primary", disabled: s.frames == null, onclick: () => namingDialog(s, "copy") }, "Copy to card ...")));
}

// The roots of the sample browser in Build follow the library folders
async function refreshBrowserRoots() {
  try { state.roots = (await api("GET", "/api/info")).roots; } catch (_) { return; }
  const select = document.getElementById("br-root");
  if (!select) return;
  const label = (r) => (r.id === "card" ? "Card" : r.id === "inbox" ? "Inbox" : r.path);
  const before = select.value;
  const beforePath = select.selectedOptions[0] ? select.selectedOptions[0].textContent : "";
  select.replaceChildren(...state.roots.map((r) => el("option", { value: r.id }, label(r))));
  const same = state.roots.find((r) => r.id === before && label(r) === beforePath);
  select.value = same ? before : "card";
  if (!same) select.dispatchEvent(new Event("change"));
}

// Sample folders on the computer; blackbook only reads them
async function librariesDialog() {
  await loadLibraries();
  const paths = lib.libraries.filter((l) => !l.fixed).map((l) => l.path);
  const fixed = lib.libraries.filter((l) => l.fixed);
  const body = $("smp-dialog-body");
  const actions = $("smp-dialog-actions");
  const render = (done) => {
    fill(body,
      el("h2", {}, "Library folders"),
      el("p", { class: "muted" }, "Folders with samples on this computer. Each one is a source in the Samples tab: listen, analyze the tempo, see what is already on the card and copy files onto the card under a name from the name scheme. blackbook only reads these folders, it never changes, moves or deletes anything there."),
      fixed.length ? el("div", {}, el("div", { class: "label" }, "From the command line (--library)"), fixed.map((l) => el("div", { class: "muted" }, l.path))) : null,
      el("div", { class: "label" }, "Folders"),
      el("table", { class: "nd-table" }, el("tbody", {}, paths.map((p, i) => el("tr", {},
        el("td", {}, el("input", { type: "text", value: p, class: "nd-comment", placeholder: "Full path, e.g. /home/me/Samples", oninput: (ev) => { paths[i] = ev.target.value; } })),
        el("td", {}, el("button", { class: "small", title: "Remove from the list; the folder stays as it is", onclick: () => { paths.splice(i, 1); render(done); } }, "✕")))))),
      el("button", { class: "small", onclick: () => { paths.push(""); render(done); } }, "+ Folder"));
    fill(actions,
      el("button", { onclick: () => done(null) }, "Cancel"),
      el("button", { class: "primary", onclick: (ev) => busyWhile(ev.currentTarget, async () => {
        try { await api("PUT", "/api/libraries", { paths }); } catch (err) { toast(err.message, true); return; }
        done(true);
        toast("Library folders saved");
        // The ids lib1, lib2 ... follow the order of the list and can point to other folders now
        const wasLibrary = lib.source !== "card";
        await loadLibraries();
        if (wasLibrary) {
          lib.items = null;
          lib.folder = "";
          lib.info = null;
          loadSamples(true);
        }
        refreshBrowserRoots();
      }) }, "Save"));
  };
  return smpDialog(render);
}

// Small waveforms: known ones are drawn at once, the rest is fetched in chunks from the top
// A canvas drawn while its view is hidden has no size; it draws again as soon as it gets one
const miniObserver = new ResizeObserver((entries) => entries.forEach((e) => {
  if (e.contentRect.width > 0 && e.target.miniPeaks !== undefined) drawMini(e.target, e.target.miniPeaks);
}));

function drawMini(canvas, b64) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.miniPeaks === undefined) miniObserver.observe(canvas);
  canvas.miniPeaks = b64;
  if (!w || !h) return;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  if (!b64) return;
  const raw = atob(b64);
  const n = raw.length;
  ctx.fillStyle = getComputedStyle(canvas).color;
  const step = w / n;
  for (let i = 0; i < n; i++) {
    const v = raw.charCodeAt(i) / 255;
    const bar = Math.max(1, v * (h - 2));
    ctx.fillRect(i * step, (h - bar) / 2, Math.max(1, step - 0.5), bar);
  }
}

async function loadPeaks(items) {
  const token = ++lib.peaksToken;
  const paint = (source) => {
    document.querySelectorAll(`#smp-list canvas.smp-mini[data-src="${CSS.escape(source)}"]`).forEach((c) => drawMini(c, lib.peaks.get(source)));
  };
  items.forEach((s) => { if (lib.peaks.has(s.source)) paint(s.source); });
  const missing = items.map((s) => s.source).filter((src) => !lib.peaks.has(src));
  for (let i = 0; i < missing.length; i += 40) {
    const chunk = missing.slice(i, i + 40);
    let found;
    try {
      found = await api("GET", "/api/samples/peaks?" + chunk.map((src) => "src=" + encodeURIComponent(src)).join("&"));
    } catch (_) { return; }
    chunk.forEach((src) => lib.peaks.set(src, found[src] ?? null));
    if (token !== lib.peaksToken) return;
    chunk.forEach(paint);
  }
}

// Selection and Auto trim / Auto gain for the selected samples
function batchBar(selectable, allOn) {
  const count = lib.sel.size;
  const threshold = el("input", { type: "number", value: -60, step: 1, min: -96, max: -20, title: "Level in dBFS below which the start and the end count as silence" });
  const target = el("input", { type: "number", value: -0.3, step: 0.1, max: 0, title: "Peak level in dBFS for Auto gain" });
  const go = (trim, gain) => (ev) => busyWhile(ev.currentTarget, () => runBatch(trim, gain, Number(threshold.value), Number(target.value)));
  return el("div", { class: "smp-batch" },
    el("label", { class: "check", title: "Select or clear every sample shown (factory samples are never changed)" },
      el("input", { type: "checkbox", checked: allOn, disabled: !selectable.length, onchange: (ev) => {
        selectable.forEach((s) => (ev.target.checked ? lib.sel.add(s.source) : lib.sel.delete(s.source)));
        renderSamples();
      } }), "All shown"),
    el("span", { class: count ? "" : "muted" }, `${count} selected`),
    count ? el("button", { class: "small", onclick: () => { lib.sel.clear(); renderSamples(); } }, "Clear") : null,
    el("span", { class: "grow" }),
    el("label", { class: "smp-field" }, el("span", { class: "muted" }, "Trim below"), threshold, el("span", { class: "muted" }, "dB")),
    el("label", { class: "smp-field" }, el("span", { class: "muted" }, "Gain to"), target, el("span", { class: "muted" }, "dBFS")),
    el("button", { class: "small", disabled: !count, onclick: go(true, false), title: "Cut the silence at the start and the end of every selected sample" }, "Auto trim"),
    el("button", { class: "small", disabled: !count, onclick: go(false, true), title: "Bring the loudest peak of every selected sample to the level, as loud as it gets without clipping" }, "Auto gain"),
    el("button", { class: "small", disabled: !count, onclick: go(true, true) }, "Trim + gain"),
    el("button", { class: "small", disabled: !count, title: "Rename the selected samples by the name scheme, each in its folder; patches and projects follow", onclick: () => batchRenameDialog() }, "Rename ..."),
    $("smp-dupes").checked ? el("button", { class: "small primary", title: "Per group of identical files keep one; projects use it instead of the others", onclick: () => mergeDialog(visibleGroups()) }, "Merge duplicates ...") : null);
}

async function runBatch(trim, gain, threshold, target) {
  const chosen = lib.items.filter((s) => lib.sel.has(s.source) && !s.factory);
  if (!chosen.length) return;
  const used = chosen.filter((s) => s.uses.length);
  const what = trim && gain ? "Auto trim and Auto gain" : trim ? "Auto trim" : "Auto gain";
  const lines = [
    `${what} on ${chosen.length} sample${chosen.length > 1 ? "s" : ""}. Each file is written over its original.`,
    trim ? `Silence below ${threshold} dB at the start and the end is cut; the attack stays whole, a cut end gets a 5 ms fade.` : null,
    gain ? `The loudest peak goes to ${target} dBFS.` : null,
    "",
    used.length
      ? `${used.length} of them are used by patches or projects; start, length, loop and slice positions there are adjusted.`
      : "No patch or project uses them.",
    "",
    "A snapshot of the card is taken before and after, if the backup is set up, and every original is copied to the local backup folder.",
  ].filter((l) => l != null);
  if (!(await confirmDialog(`${what}?`, lines.join("\n"), "Run"))) return;
  let result;
  try {
    result = await api("POST", "/api/samples/batch", { sources: chosen.map((s) => s.source), trim, gain, threshold, target });
  } catch (err) { toast(err.message, true); return; }
  stop();
  const report = [`Changed: ${result.done.length}`];
  result.done.forEach((d) => report.push(`  ${d.path}: ${d.notes.join(", ")}${d.adjusted.length ? `; adjusted ${d.adjusted.join(", ")}` : ""}`));
  if (result.skipped.length) {
    report.push("", `Unchanged: ${result.skipped.length}`);
    result.skipped.forEach((d) => report.push(`  ${d.path}: ${d.reason}`));
  }
  await showMessage(`${what} done`, report.join("\n"));
  loadSamples(true);
}

function infoPanel(s) {
  const box = el("div", { class: "smp-info" }, el("span", { class: "muted" }, "Reading ..."));
  api("GET", "/api/sample/info?src=" + encodeURIComponent(s.source)).then((info) => {
    if (lib.info !== s.source) return;
    const m = info.meta || {};
    const row = (label, value) => (value == null || value === "" ? null : el("tr", {}, el("td", { class: "muted" }, label), el("td", {}, value)));
    const tempo = el("span", { class: "muted" }, "analyzing ...");
    fill(box,
      el("table", { class: "smp-info-table" }, el("tbody", {},
        row("Used by", s.uses.length ? el("div", { class: "smp-info-uses" }, s.uses.map((u) => el("span", { class: "use-pill " + u.kind, title: `${u.kind === "project" ? "Project" : "Patch"}: ${u.xml}` }, u.name))) : el("span", { class: "muted" }, "nothing, unused")),
        row("Format", info.format),
        row("Length", `${fmtDuration(info.duration)} · ${info.frames} frames · ${fmtBytes(info.size)}`),
        row("Device", m.device ? `${m.device}${deviceName(m.device) ? " · " + deviceName(m.device) : ""}` : ""),
        row("Type", m.type),
        row("Tags", (m.tags || []).join(", ")),
        row("Tempo", m.bpm ? `${m.bpm} BPM` : ""),
        row("Key, note", m.key),
        row("Notes", m.notes ? el("div", { class: "nd-notes-text" }, m.notes) : ""),
        row("Copied from", m.origin),
        row("Analysis", tempo),
        row("Audio hash", el("code", { title: info.hash }, info.hash.slice(0, 12))),
        row("Same audio", info.identical.length
          ? el("div", {}, info.identical.map((x) => el("div", { class: "smp-same" },
            el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); $("smp-search").value = x.path.split("/").pop(); lib.folder = ""; renderSamples(); } }, x.path),
            x.same_name && x.same_info
              ? el("span", { class: "meta-pill same", title: "Same audio, same file name, same info" }, "same name and info")
              : [x.same_name ? null : el("span", { class: "meta-pill differs", title: "Same audio under another file name" }, "other name"),
                x.same_info ? null : el("span", { class: "meta-pill differs", title: "Device, type, tags, tempo, key or notes differ" }, "other info")])),
            el("button", { class: "small", style: "margin-top:4px", title: "Keep one of these files; projects use it instead of the others, copies that stay get its name and info", onclick: () => mergeDialog([[info.path, ...info.identical.map((x) => x.path)]]) }, "Merge ..."))
          : el("span", { class: "muted" }, "no other file")))),
      el("div", { class: "smp-info-actions" },
        el("button", { class: "small primary", onclick: () => namingDialog(s, "info") }, "Edit info"),
        el("button", { class: "small", onclick: () => namingDialog(s, "copy") }, "Copy to ...")));
    api("GET", "/api/bpm?src=" + encodeURIComponent(s.source)).then((r) => {
      tempo.textContent = r.uncertain || !r.bpm ? "no clear pulse" : `${r.bpm.toFixed(1)} BPM${r.beats ? `, ${r.beats} beats` : ""}`;
    }).catch(() => { tempo.textContent = "not readable"; });
  }).catch((err) => fill(box, el("span", { class: "err" }, err.message)));
  return box;
}

async function deleteSample(s) {
  const text = [`${s.path}`, "", "No patch or project uses this file. It is removed from the card; a copy stays in the local backup folder of this session, and a snapshot is taken before and after if the backup is set up."].join("\n");
  if (!(await confirmDialog("Delete sample?", text, "Delete"))) return;
  try {
    await api("POST", "/api/sample/delete", { source: s.source });
    toast(`Deleted ${s.name}`);
    stop();
    loadSamples(true);
  } catch (err) { toast(err.message, true); }
}

// ---- Merge duplicates: keep one file per group, projects use it instead of the others ----

function visibleGroups() {
  const shown = new Set(lib.items.filter((s) => sampleMatches(s)).map((s) => s.path));
  const picked = new Set(lib.items.filter((s) => lib.sel.has(s.source)).map((s) => s.path));
  return lib.dupeGroups.filter((g) => g.some((p) => (picked.size ? picked.has(p) : shown.has(p))));
}

// The file to keep: in Samples, with info, used most, not in an autosave copy, shortest path
function keeperOf(group) {
  const byPath = new Map(lib.items.map((s) => [s.path, s]));
  const score = (p) => {
    const s = byPath.get(p) || { uses: [], meta: {} };
    return [p.startsWith("Samples/") ? 0 : 1, hasInfo(s) ? 0 : 1, -s.uses.length, / - autosave\//.test(p) ? 1 : 0, p.length];
  };
  return [...group].sort((a, b) => {
    const x = score(a), y = score(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return a.localeCompare(b);
  })[0];
}

// A kept file inside a project folder ties other projects to that folder: deleting the project or
// Clean there leaves them with a missing sample
function projectHomeWarning(group, kept, byPath) {
  const m = /^Projects\/([^/]+)\//.exec(kept);
  if (!m) return null;
  const home = m[1];
  const others = new Set();
  group.forEach((p) => (byPath.get(p)?.uses || []).forEach((u) => { if (u.kind === "project" && u.name !== home) others.add(u.name); }));
  if (!others.size) return null;
  return el("div", { class: "mg-warn" },
    `The kept file lies in the folder of project ${home}. ${[...others].join(", ")} would then use a file inside ${home}; deleting ${home} or Pack and Clean there can leave them without it. Better keep a file in Samples/, or Copy to ... first and merge then.`);
}

async function mergeDialog(groups) {
  if (!groups.length) { toast("No identical files in the list", true); return; }
  const byPath = new Map(lib.items.map((s) => [s.path, s]));
  const keep = groups.map(keeperOf);
  let deleteUnused = true;
  let align = true;
  let plan = null;
  const body = $("smp-dialog-body");
  const actions = $("smp-dialog-actions");
  const request = (apply) => ({
    groups: groups.map((g, i) => ({ keep: "card:" + keep[i], replace: g.filter((p) => p !== keep[i]).map((p) => "card:" + p) })),
    delete_unused: deleteUnused, align, apply,
  });
  const usePills = (p) => useSummary(byPath.get(p) || { uses: [] });
  const render = (done) => {
    const planFor = (p) => plan && plan.find((x) => x.path === p);
    fill(body,
      el("h2", {}, "Merge duplicates"),
      el("p", { class: "muted" }, `${groups.length} group${groups.length > 1 ? "s" : ""} of files with exactly the same audio. Choose the file to keep in each group. Every project that uses one of the others uses the kept file instead. A patch keeps its own copy, because its samples belong in its folder.`),
      groups.map((g, i) => el("div", { class: "mg-group" }, projectHomeWarning(g, keep[i], byPath), g.map((p) => {
        const step = planFor(p);
        return el("label", { class: "mg-row" + (keep[i] === p ? " keep" : "") },
          el("input", { type: "radio", name: `mg-${i}`, checked: keep[i] === p, onchange: () => { keep[i] = p; plan = null; render(done); } }),
          el("div", { class: "mg-body" },
          el("div", { class: "mg-path" }, p),
          el("div", { class: "mg-line" },
          el("span", { class: "mg-uses" }, usePills(p)),
          keep[i] === p ? el("span", { class: "mg-note keep" }, "keep")
            : step ? el("span", { class: "mg-note" }, [
              step.references.length ? `${step.references.length} file${step.references.length > 1 ? "s" : ""} updated` : "nothing to update",
              step.skipped.length ? ` · stays in ${step.skipped.map((x) => x.split("/").slice(-2, -1)[0]).join(", ")}` : "",
              step.delete ? " · deleted" : step.rename ? ` · stays, renamed to ${step.rename}, same info` : step.align ? " · stays, same info" : " · stays on the card",
            ].join("")) : null)));
      }))),
      el("label", { class: "check mg-option", style: "margin-top:10px" },
        el("input", { type: "checkbox", checked: deleteUnused, onchange: (ev) => { deleteUnused = ev.target.checked; plan = null; render(done); } }),
        "Delete copies nobody uses afterwards"),
      el("label", { class: "check mg-option" },
        el("input", { type: "checkbox", checked: align, onchange: (ev) => { align = ev.target.checked; plan = null; render(done); } }),
        "Copies that stay get the name and the info of the kept file"),
      el("p", { class: "muted hint-small" }, "A copy stays when a patch needs it in its own folder; renaming it updates that patch. Info of a deleted copy moves to the kept file where the kept file has none. A snapshot is taken before and after, deleted files are copied to the local backup folder."));
    fill(actions,
      el("button", { onclick: () => done(null) }, "Cancel"),
      plan
        ? el("button", { class: "primary", onclick: (ev) => busyWhile(ev.currentTarget, async () => {
          try { await api("POST", "/api/samples/merge", request(true)); } catch (err) { toast(err.message, true); return; }
          done(true);
          stop();
          const removed = plan.filter((x) => x.delete).length;
          toast(`Merged ${plan.length} file${plan.length > 1 ? "s" : ""}${removed ? `, ${removed} deleted` : ""}`);
          lib.info = null;
          loadSamples(true);
        }) }, "Merge")
        : el("button", { class: "primary", onclick: (ev) => busyWhile(ev.currentTarget, async () => {
          try { plan = (await api("POST", "/api/samples/merge", request(false))).plan; } catch (err) { toast(err.message, true); return; }
          render(done);
        }) }, "Check"));
  };
  return smpDialog(render);
}

// ---- Name scheme: TYPE_DEVICE[_TAG][_TEMPOBPM][_KEY]_NNN.wav ----

const NAME_LIMIT = 31;
const KEY_PATTERN = /^[A-G](#|b)?(m|-?\d)?$/;

function schemeName(f) {
  const parts = [f.type, f.device];
  if (f.tags.length) parts.push(f.tags[0]);
  if (f.useBpm && f.bpm) parts.push(`${Math.round(f.bpm)}BPM`);
  if (f.key) parts.push(f.key);
  return parts.filter(Boolean).join("_");
}

function nextNumber(folder, prefix, exceptSource) {
  const pattern = new RegExp("^" + prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "_(\\d{3,})\\.wav$", "i");
  let high = 0;
  for (const s of lib.cardItems || lib.items || []) {
    if (s.folder.toLowerCase() !== folder.toLowerCase() || s.source === exceptSource) continue;
    const m = pattern.exec(s.name);
    if (m) high = Math.max(high, Number(m[1]));
  }
  return high + 1;
}

function smpDialog(build) {
  const dialog = $("smp-dialog");
  return new Promise((resolve) => {
    const done = (value) => { dialog.onclose = null; dialog.close(); resolve(value); };
    build(done);
    dialog.onclose = () => { if (!dialog.open) resolve(null); };
    if (!dialog.open) dialog.showModal();
  });
}

// One dialog for Copy to, Rename and Edit info: chips for device, type and tags, tempo and key
async function namingDialog(s, mode) {
  const scheme = await loadScheme();
  const m = s.meta || {};
  const f = {
    device: m.device || "", type: m.type || "", tags: [...(m.tags || [])], key: m.key || "",
    bpm: m.bpm || null, useBpm: !!m.bpm, notes: m.notes || "", folder: null, folderEdited: false,
  };
  let analysis = null;
  let identical = null; // files with the same audio, shown before a copy
  let addingDevice = false;
  const titles = { copy: s.library ? "Copy to card" : "Copy to the sample library", rename: "Rename sample", info: "Sample info" };
  const action = { copy: "Copy", rename: "Rename", info: "Save info" }[mode];
  const body = $("smp-dialog-body");
  const actions = $("smp-dialog-actions");

  const folderOf = () => (mode === "rename" ? s.folder : f.folderEdited && f.folder ? f.folder : (f.device ? scheme.folder.replace("{device}", f.device) : "Samples"));
  const fullName = () => {
    const prefix = schemeName(f);
    const folder = folderOf();
    return `${prefix}_${String(nextNumber(folder, prefix, mode === "rename" ? s.source : null)).padStart(3, "0")}.wav`;
  };
  const fields = () => ({ device: f.device, type: f.type, tags: f.tags, key: f.key, bpm: f.useBpm || mode === "info" ? f.bpm : (m.bpm || null), notes: f.notes });

  const chip = (label, on, title, onclick) => el("button", { type: "button", class: "chip" + (on ? " on" : ""), title, onclick }, label);
  const section = (label, ...content) => el("div", { class: "nd-section" }, el("div", { class: "label" }, label), ...content);

  const render = (done) => {
    const keyBad = f.key && !KEY_PATTERN.test(f.key);
    const ready = mode === "info" || (f.device && f.type && !keyBad);
    const name = ready && mode !== "info" ? fullName() : "";
    const tooLong = name.length > NAME_LIMIT;
    const groups = [...new Set(scheme.types.map((t) => t.group))];
    const deviceForm = addingDevice ? (() => {
      const code = el("input", { type: "text", placeholder: "Code, e.g. MIBR", maxlength: 8, class: "nd-code" });
      const label = el("input", { type: "text", placeholder: "Name, e.g. MiniBrute 2S" });
      const save = async () => {
        const c = code.value.trim().toUpperCase();
        if (!c) return;
        try {
          lib.scheme = await api("PUT", "/api/naming", { ...scheme, devices: [...scheme.devices, { code: c, name: label.value.trim() }] });
          Object.assign(scheme, lib.scheme);
          f.device = c;
          addingDevice = false;
          fillFilters();
          render(done);
        } catch (err) { toast(err.message, true); }
      };
      code.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); save(); } });
      label.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); save(); } });
      setTimeout(() => code.focus(), 0);
      return el("div", { class: "nd-inline" }, code, label, el("button", { type: "button", class: "small primary", onclick: save }, "Add device"),
        el("button", { type: "button", class: "small", onclick: () => { addingDevice = false; render(done); } }, "Cancel"));
    })() : null;

    fill(body,
      el("h2", {}, titles[mode]),
      el("div", { class: "muted path" }, s.path),
      section("Device",
        el("div", { class: "chips" },
          scheme.devices.map((d) => chip(d.code, f.device === d.code, d.name, () => { f.device = f.device === d.code ? "" : d.code; render(done); })),
          chip("+ New device", false, "Add a device with name and code to the name scheme", () => { addingDevice = true; render(done); })),
        deviceForm),
      section("Type",
        groups.map((g) => el("div", { class: "chips nd-group" }, el("span", { class: "muted nd-group-name" }, g),
          scheme.types.filter((t) => t.group === g).map((t) => chip(t.code, f.type === t.code, t.name, () => { f.type = f.type === t.code ? "" : t.code; render(done); }))))),
      section("Tags",
        el("div", { class: "chips" }, scheme.tags.map((t) => chip(t, f.tags.includes(t), f.tags[0] === t ? "In the name" : "Click to add", () => {
          f.tags = f.tags.includes(t) ? f.tags.filter((x) => x !== t) : [...f.tags, t];
          render(done);
        }))),
        el("div", { class: "muted hint-small" }, "The first tag goes into the name, all of them are kept as info.")),
      section("Tempo and key",
        el("div", { class: "nd-inline" },
          el("input", { type: "number", min: 20, max: 400, step: 0.1, value: f.bpm ?? "", placeholder: "BPM", class: "nd-bpm",
            oninput: (ev) => { f.bpm = ev.target.value ? Number(ev.target.value) : null; f.useBpm = !!f.bpm; refresh(); } }),
          mode === "info" ? null : el("label", { class: "check", title: "Write the tempo into the name, as 124BPM" },
            el("input", { type: "checkbox", checked: f.useBpm, onchange: (ev) => { f.useBpm = ev.target.checked; refresh(); } }), "in name"),
          analysis === null ? el("span", { class: "muted" }, "analyzing ...")
            : analysis.uncertain || !analysis.bpm ? el("span", { class: "muted" }, "no clear pulse")
              : el("span", { class: "chips" }, [{ bpm: analysis.bpm }, ...analysis.alternatives.filter((a) => a.bpm !== analysis.bpm)].slice(0, 3)
                .map((c) => chip(`${c.bpm.toFixed(1)}`, f.bpm && Math.abs(f.bpm - c.bpm) < 0.05, "From the tempo analysis", () => { f.bpm = c.bpm; f.useBpm = true; render(done); }))),
          el("input", { type: "text", value: f.key, placeholder: "Key or note: Am, C2", class: "nd-key" + (keyBad ? " bad" : ""), maxlength: 4,
            oninput: (ev) => { f.key = ev.target.value.trim(); refresh(); } }))),
      section("Notes", el("textarea", { class: "nd-notes", rows: 4, placeholder: "Free notes: patch settings, how it was recorded, ideas. Only in blackbook, not in the name", oninput: (ev) => { f.notes = ev.target.value; } }, f.notes)),
      mode === "copy" ? section("Folder", el("input", { type: "text", value: folderOf(), class: "nd-folder", oninput: (ev) => { f.folder = ev.target.value.trim().replace(/\/+$/, ""); f.folderEdited = true; refresh(); } })) : null,
      mode === "info" ? null : el("div", { class: "nd-preview" + (tooLong ? " warn" : "") },
        ready ? [el("span", { class: "muted" }, folderOf() + "/"), el("b", {}, name), el("span", { class: "nd-count" }, ` ${name.length} / ${NAME_LIMIT}`)]
          : el("span", { class: "muted" }, keyBad ? "Key or note looks wrong: a letter A to G, optional # or b, then m or an octave (Am, F#m, C2)." : "Choose a device and a type."),
        tooLong ? el("div", { class: "hint-small" }, "Longer than the device shows; it is cut on the screen.") : null),
      identical && identical.length ? el("div", { class: "nd-dupes" },
        el("b", {}, "The same audio is already on the card:"), identical.map((p) => el("div", {}, p)),
        el("div", { class: "hint-small" }, "Copy anyway, or cancel and give the existing file its info.")) : null);

    fill(actions,
      el("button", { onclick: () => done(null) }, "Cancel"),
      el("button", { class: "primary", disabled: !ready, onclick: (ev) => busyWhile(ev.currentTarget, () => submit(done)) },
        identical && identical.length ? "Copy anyway" : action));
  };
  let current = null;
  const refresh = () => {
    // Re-render keeps the focus in the field being typed in
    const active = document.activeElement;
    const cls = active && active.className && active.closest && active.closest("#smp-dialog") ? active.className.split(" ")[0] : null;
    const pos = active && "selectionStart" in active ? active.selectionStart : null;
    render(current);
    if (cls) {
      const again = body.querySelector("." + cls);
      if (again) { again.focus(); if (pos != null && again.setSelectionRange && again.type === "text") again.setSelectionRange(pos, pos); }
    }
  };

  const submit = async (done) => {
    if (mode === "info") {
      try { await api("PUT", "/api/sample/meta", { source: s.source, fields: fields() }); } catch (err) { toast(err.message, true); return; }
      done(true);
      toast("Info saved");
      loadSamples(true);
      return;
    }
    const name = fullName();
    if (mode === "rename") {
      done(true);
      const result = await renameSample(s.source, name);
      if (!result) return;
      try { await api("PUT", "/api/sample/meta", { source: result.source, fields: fields() }); } catch (err) { toast(err.message, true); }
      loadSamples(true);
      return;
    }
    const request = { source: s.source, folder: folderOf(), name, fields: fields() };
    if (identical === null) {
      let plan;
      try { plan = await api("POST", "/api/sample/copy", request); } catch (err) { toast(err.message, true); return; }
      identical = plan.identical.filter((p) => p !== s.path);
      if (identical.length) { render(done); return; }
    }
    try {
      const result = await api("POST", "/api/sample/copy", { ...request, apply: true });
      done(true);
      toast(`Copied to ${result.new_path}`);
      lib.cardItems = null;
      if (lib.source === "card") lib.folder = folderOf();
      loadSamples(true);
    } catch (err) { toast(err.message, true); }
  };

  api("GET", "/api/bpm?src=" + encodeURIComponent(s.source)).then((r) => { analysis = r; refresh(); }).catch(() => { analysis = { uncertain: true }; refresh(); });
  return smpDialog((done) => { current = done; render(done); });
}

// Several samples renamed by the name scheme: what the dialog sets applies to all, the rest comes from the info of each file
async function batchRenameDialog() {
  const scheme = await loadScheme();
  const chosen = lib.items.filter((s) => lib.sel.has(s.source) && !s.factory);
  if (!chosen.length) return;
  const sources = chosen.map((s) => s.source);
  const f = { device: "", type: "", tags: [], key: "", useBpm: false };
  let plan = null;
  let token = 0;
  const body = $("smp-dialog-body");
  const actions = $("smp-dialog-actions");
  const common = () => ({ device: f.device, type: f.type, tags: f.tags, key: f.key });
  const chip = (label, on, title, onclick) => el("button", { type: "button", class: "chip" + (on ? " on" : ""), title, onclick }, label);
  const section = (label, ...content) => el("div", { class: "nd-section" }, el("div", { class: "label" }, label), ...content);
  let current = null;

  const preview = async () => {
    const mine = ++token;
    try {
      const result = await api("POST", "/api/samples/rename", { sources, common: common(), use_bpm: f.useBpm });
      if (mine !== token) return;
      plan = result;
    } catch (err) { plan = { error: err.message, items: [] }; }
    render(current);
  };
  const render = (done) => {
    const items = plan ? plan.items : [];
    const todo = items.filter((i) => i.new_name);
    const groups = [...new Set(scheme.types.map((t) => t.group))];
    const keyBad = f.key && !KEY_PATTERN.test(f.key);
    fill(body,
      el("h2", {}, `Rename ${chosen.length} sample${chosen.length > 1 ? "s" : ""}`),
      el("p", { class: "muted hint-small" }, "What you choose here applies to every file; what you leave open comes from the sample info of each file. Each file stays in its folder, numbers count up per folder. Patches and projects follow, the info of each file is updated."),
      section("Device",
        el("div", { class: "chips" }, scheme.devices.map((d) => chip(d.code, f.device === d.code, d.name, () => { f.device = f.device === d.code ? "" : d.code; preview(); })))),
      section("Type",
        groups.map((g) => el("div", { class: "chips nd-group" }, el("span", { class: "muted nd-group-name" }, g),
          scheme.types.filter((t) => t.group === g).map((t) => chip(t.code, f.type === t.code, t.name, () => { f.type = f.type === t.code ? "" : t.code; preview(); }))))),
      section("Tags",
        el("div", { class: "chips" }, scheme.tags.map((t) => chip(t, f.tags.includes(t), f.tags[0] === t ? "In the name" : "Click to add", () => {
          f.tags = f.tags.includes(t) ? f.tags.filter((x) => x !== t) : [...f.tags, t];
          preview();
        }))),
        el("div", { class: "muted hint-small" }, "Chosen tags replace the tags of every file; the first goes into the name.")),
      section("Tempo and key",
        el("div", { class: "nd-inline" },
          el("label", { class: "check", title: "Write the tempo from the info of each file into its name, as 124BPM" },
            el("input", { type: "checkbox", checked: f.useBpm, onchange: (ev) => { f.useBpm = ev.target.checked; preview(); } }), "Tempo in name"),
          el("input", { type: "text", value: f.key, placeholder: "Key for all: Am, C2", class: "nd-key" + (keyBad ? " bad" : ""), maxlength: 4,
            onchange: (ev) => { f.key = ev.target.value.trim(); preview(); } }))),
      section("New names",
        !plan ? el("p", { class: "muted" }, "Building the names ...")
          : plan.error ? el("p", { class: "err" }, plan.error)
            : el("table", { class: "nd-table nd-rename" }, el("tbody", {}, items.map((i) => el("tr", {},
              el("td", { class: "muted" }, i.path.replace(/\/[^/]*$/, "/")),
              el("td", {}, i.name),
              el("td", {}, "→"),
              i.new_name
                ? el("td", { class: i.too_long ? "warn" : "", title: i.too_long ? "Longer than the device shows; it is cut on the screen" : "" }, el("b", {}, i.new_name))
                : el("td", { class: "muted" }, i.reason === "already named" ? "stays, already named" : `skipped: ${i.reason}`)))))));
    fill(actions,
      el("button", { onclick: () => done(null) }, "Cancel"),
      el("button", { class: "primary", disabled: !todo.length, onclick: (ev) => busyWhile(ev.currentTarget, () => submit(done)) },
        todo.length ? `Rename ${todo.length}` : "Rename"));
  };
  const submit = async (done) => {
    let result;
    try {
      result = await api("POST", "/api/samples/rename", { sources, common: common(), use_bpm: f.useBpm, apply: true });
    } catch (err) { toast(err.message, true); return; }
    done(true);
    const renamed = result.renamed || [];
    lib.sel.clear();
    toast(`Renamed ${renamed.length} sample${renamed.length === 1 ? "" : "s"}`);
    loadSamples(true);
  };
  preview();
  return smpDialog((done) => { current = done; render(done); });
}

// Devices, types, tags and folder of the name scheme, stored in the settings of this installation
async function schemeDialog() {
  const scheme = structuredClone(await loadScheme(true));
  const body = $("smp-dialog-body");
  const actions = $("smp-dialog-actions");
  const input = (value, attrs, set) => el("input", { type: "text", value, ...attrs, oninput: (ev) => set(ev.target.value) });
  const render = (done) => {
    fill(body,
      el("h2", {}, "Name scheme"),
      el("p", { class: "muted" }, "Sample names are built as TYPE_DEVICE_TAG_TEMPO_KEY_NNN.wav, for example BD_LXR_DIRT_001.wav or LOOP_LABY_124BPM_Am_002.wav. The device shows about 31 characters. Codes are 1 to 8 letters or digits."),
      el("div", { class: "label" }, "Devices"),
      el("table", { class: "nd-table" }, el("tbody", {}, scheme.devices.map((d, i) => el("tr", {},
        el("td", {}, input(d.code, { class: "nd-code", maxlength: 8 }, (v) => { d.code = v.toUpperCase(); })),
        el("td", {}, input(d.name, { placeholder: "Name" }, (v) => { d.name = v; })),
        el("td", {}, el("button", { class: "small", title: "Remove", onclick: () => { scheme.devices.splice(i, 1); render(done); } }, "✕")))))),
      el("button", { class: "small", onclick: () => { scheme.devices.push({ code: "", name: "" }); render(done); } }, "+ Device"),
      el("div", { class: "label" }, "Types"),
      el("table", { class: "nd-table" }, el("tbody", {}, scheme.types.map((t, i) => el("tr", {},
        el("td", {}, input(t.code, { class: "nd-code", maxlength: 8 }, (v) => { t.code = v.toUpperCase(); })),
        el("td", {}, input(t.name, { placeholder: "Name" }, (v) => { t.name = v; })),
        el("td", {}, input(t.group, { placeholder: "Group", class: "nd-groupin" }, (v) => { t.group = v; })),
        el("td", {}, el("button", { class: "small", title: "Remove", onclick: () => { scheme.types.splice(i, 1); render(done); } }, "✕")))))),
      el("button", { class: "small", onclick: () => { scheme.types.push({ code: "", name: "", group: "Other" }); render(done); } }, "+ Type"),
      el("div", { class: "label" }, "Tags, separated by commas"),
      input(scheme.tags.join(", "), { class: "nd-comment" }, (v) => { scheme.tags = v.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean); }),
      el("div", { class: "label" }, "Folder for copies, {device} is the device code"),
      input(scheme.folder, { class: "nd-comment" }, (v) => { scheme.folder = v; }));
    fill(actions,
      el("button", { onclick: () => done(null) }, "Cancel"),
      el("button", { class: "primary", onclick: async () => {
        try {
          lib.scheme = await api("PUT", "/api/naming", scheme);
          done(true);
          toast("Name scheme saved");
          if (lib.items) { fillFilters(); renderSamples(); }
        } catch (err) { toast(err.message, true); }
      } }, "Save"));
  };
  return smpDialog(render);
}

["smp-search", "smp-project", "smp-sort", "smp-recordings", "smp-unused", "smp-noinfo", "smp-device", "smp-type", "smp-tag"].forEach((id) =>
  $(id).addEventListener("input", renderSamples));
$("smp-dupes-diff").addEventListener("change", renderSamples);
$("smp-dupes").addEventListener("change", async () => {
  if ($("smp-dupes").checked && !lib.dupes) {
    try { await loadDupes(); } catch (err) { toast(err.message, true); }
  }
  renderSamples();
});
$("smp-factory").addEventListener("change", () => loadSamples(true));
$("smp-reload").addEventListener("click", () => loadSamples(true));
$("smp-scheme").addEventListener("click", () => schemeDialog());
$("smp-libs").addEventListener("click", () => librariesDialog());
$("smp-notoncard").addEventListener("change", renderSamples);
$("smp-source").addEventListener("change", () => {
  lib.source = $("smp-source").value;
  lib.items = null;
  lib.folder = "";
  lib.info = null;
  lib.sel.clear();
  lib.dupes = null;
  applySource();
  loadSamples(true);
});
loadLibraries();
document.querySelectorAll("nav button").forEach((button) => button.addEventListener("click", () => {
  if (button.dataset.view === "samples") loadSamples(!lib.items);
}));
