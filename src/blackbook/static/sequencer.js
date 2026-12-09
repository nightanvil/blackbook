// Project view: tracks, MIDI channels, sequences and the step editor for one-shot tracks

const TICKS = 960;
const OFFSET_UNIT = 10;
// Length of one step in quarter notes, by notesteplen index
const STEP_QUARTERS = [32, 16, 8, 4, 2, 4 / 3, 1, 2 / 3, 0.5, 1 / 3, 0.25, 1 / 6, 0.125, 1 / 12, 0.0625, 1 / 24];
// Length of the quant size in quarter notes, by quantsizeseq index
const QUANT_QUARTERS = [8, 4, 2, 4 / 3, 1, 2 / 3, 0.5, 1 / 3, 0.25, 1 / 6, 0.125, 1 / 12, 0.0625];

// With Snap off the device plays steps of 1/16 whatever the stored step length; Step Len cannot be set then
const FREE_STEPLEN = 10;
function stepLenOf(seq) { return seq.snap === false ? FREE_STEPLEN : seq.steplen; }

// Snap on or off keeps every note at its time: the step length in force changes, so ticks are rescaled
function setSnap(seq, snap) {
  const before = STEP_QUARTERS[stepLenOf(seq)];
  seq.snap = snap;
  const factor = before / STEP_QUARTERS[stepLenOf(seq)];
  if (factor === 1) return;
  for (const e of seq.events) {
    e.strtks = Math.round(e.strtks * factor);
    e.lentks = Math.max(1, Math.round((e.lentks || (e.lencount || 1) * TICKS) * factor));
    e.step = Math.max(0, Math.floor((e.strtks + TICKS / 2) / TICKS));
    e.offset = Math.round((e.strtks - e.step * TICKS) / OFFSET_UNIT);
    e.lencount = e.lentks % TICKS === 0 ? e.lentks / TICKS : 0;
  }
}

// The device starts and repeats a sequence on the quant boundary: a sequence shorter than a
// multiple of the quant size waits until the next boundary
function loopTiming(seq) {
  const steps = gridSteps(seq);
  const seqQuarters = steps * STEP_QUARTERS[stepLenOf(seq)];
  const quant = QUANT_QUARTERS[seq.quant] ?? seqQuarters;
  const loopQuarters = Math.ceil(seqQuarters / quant - 1e-9) * quant;
  return { steps, seqQuarters, loopQuarters, waitQuarters: loopQuarters - seqQuarters };
}

function fmtQuarters(q) {
  if (q >= 4 && Math.abs(q / 4 - Math.round(q / 4)) < 1e-9) return `${q / 4} bar${q / 4 === 1 ? "" : "s"}`;
  const sixteenths = Math.round(q * 4 * 100) / 100;
  return Number.isInteger(sixteenths) ? `${sixteenths}/16` : `${Math.round(q * 1000) / 1000} beats`;
}

const CELL_PITCH = 28; // grid column width plus gap in pixels
const ROW_PITCH = 24;
// Grid for moving notes, in ticks
const NUDGE = [
  { label: "Step", ticks: TICKS },
  { label: "1/2 step", ticks: TICKS / 2 },
  { label: "1/4 step", ticks: TICKS / 4 },
  { label: "1/8 step", ticks: TICKS / 8 },
  { label: "Free (1 offset)", ticks: OFFSET_UNIT },
];

const proj = {
  nudge: 0, // index into NUDGE
  euclid: null, // open Euclid panel: { chan, hits, length, rotate, velocity, before }
  name: null,
  data: null,
  track: null, // index into data.tracks
  slot: 0,
  selected: null, // the note selected last, shown in the velocity lane
  sel: new Set(), // all selected notes
  dirty: false,
  tempo: 120,
  swing: 50,
};

// View settings per project in this browser, such as the grid for moving notes
function projectPrefs(name) {
  try {
    return JSON.parse(localStorage.getItem("blackbook-projects") || "{}")[name] || {};
  } catch (_) {
    return {};
  }
}

function saveProjectPrefs(name, values) {
  try {
    const all = JSON.parse(localStorage.getItem("blackbook-projects") || "{}");
    all[name] = { ...(all[name] || {}), ...values };
    localStorage.setItem("blackbook-projects", JSON.stringify(all));
  } catch (_) {
    // Storage blocked or full: the setting lasts until the page is reloaded
  }
}

// Pad slots in the order pad 1 to pad 16
const PAD_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

function midiOptions(value) {
  const options = [el("option", { value: 0 }, "None")];
  for (let c = 1; c <= 16; c++) options.push(el("option", { value: c }, String(c)));
  const select = el("select", {}, options);
  select.value = String(value);
  return select;
}

// Master FX, playback tempo, master level and mixer values of a project track for fxEngine
function projectFxContext(track) {
  const fx = proj.data && proj.data.fx;
  // A project without FX cells plays with the settings of Build
  return { fx: fx && (fx.delay || fx.reverb) ? fx : builderFx(), tempo: proj.tempo, mix: track ? track.mix : null, main: (proj.data && proj.data.maingain) || 0 };
}

function currentTrack() { return proj.data ? proj.data.tracks[proj.track] : null; }

function currentSeq(create = false) {
  const track = currentTrack();
  if (!track) return null;
  let seq = track.sequences.find((s) => s.slot === proj.slot);
  if (!seq && create) {
    seq = { slot: proj.slot, name: `Seq ${proj.slot + 1}`, steplen: 10, stepcount: 16, quant: 1, snap: true, automation: false, events: [], isNew: true };
    track.sequences.push(seq);
    track.sequences.sort((a, b) => a.slot - b.slot);
  }
  return seq;
}

function markDirty(seq) {
  if (seq) seq.changed = true;
  proj.dirty = true;
  historyPush();
  renderProjectHead();
}

// ---------- undo and redo of sequence and MIDI changes ----------

const HISTORY_MAX = 100;

// Pads count only once they differ from the project, so opening the Pads tab is no change
function projState() {
  return JSON.stringify({
    fx: proj.data.fx,
    tracks: proj.data.tracks.map((t) => ({
      sequences: t.sequences, midiinchan: t.midiinchan, midioutchan: t.midioutchan, midiChanged: !!t.midiChanged, mix: t.mix, unloaded: !!t.unloaded,
      pads: padsChanged(t) ? t.padState : null,
      groups: groupsChanged(t) ? t.groupState : undefined,
    })),
  });
}

// Pad edits come from the builder's pad editor; slider moves are collected into one step
function schedulePadHistory() {
  clearTimeout(proj.padTimer);
  proj.padTimer = setTimeout(() => { historyPush(); renderProjectHead(); }, 350);
}

function historyReset() {
  proj.history = [projState()];
  proj.histPos = 0;
  proj.batch = false;
}

// Called after every change; a paint stroke counts as one step
function historyPush() {
  if (proj.batch || !proj.history) return;
  const state = projState();
  if (state === proj.history[proj.histPos]) return;
  proj.history.splice(proj.histPos + 1);
  proj.history.push(state);
  if (proj.history.length > HISTORY_MAX) proj.history.shift();
  proj.histPos = proj.history.length - 1;
}

function historyGo(delta) {
  if (!proj.history) return;
  const pos = proj.histPos + delta;
  if (pos < 0 || pos >= proj.history.length) return;
  proj.histPos = pos;
  const saved = JSON.parse(proj.history[pos]);
  proj.data.fx = saved.fx;
  const states = saved.tracks;
  proj.data.tracks.forEach((t, i) => {
    const { pads, groups, ...rest } = states[i];
    Object.assign(t, rest);
    if (pads) t.padState = pads;
    else if (t.padState) t.padState = Object.fromEntries(t.pads.map((p) => [p.slot, structuredClone(p)]));
    if (groups !== undefined) t.groupState = groups;
    else if (t.groupState !== undefined) t.groupState = structuredClone(t.groups);
  });
  if (proj.padsOpen) {
    state.pads = currentTrack().padState || state.pads;
    if (proj.padsOpen.kind === "loop") state.loopGroups = currentTrack().groupState;
    if (!state.pads[state.selectedPad]) state.selectedPad = PAD_SLOTS.find((x) => state.pads[x]) ?? 0;
    builderRenderPads();
  }
  Object.assign(proj, { selected: null, sel: new Set(), euclid: null, human: null });
  if (currentTrack() && currentTrack().unloaded) {
    const live = proj.data.tracks.findIndex((t) => !t.unloaded);
    if (live >= 0) { proj.track = live; proj.slot = playSlot(currentTrack()); }
  }
  proj.dirty = proj.history[pos] !== proj.initialState;
  renderProjectHead();
  renderTracks();
  if (proj.tab === "seq") renderSequencer();
  if (proj.tab === "fx") renderProjectBody();
  renderProjectTabs();
  toast(delta < 0 ? "Undo" : "Redo");
}

document.addEventListener("keydown", (ev) => {
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || !proj.data) return;
  const key = ev.key.toLowerCase();
  if (key !== "z" && key !== "y") return;
  if (!document.getElementById("view-projects").classList.contains("active")) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(ev.target.tagName) || document.querySelector("dialog[open]")) return;
  ev.preventDefault();
  historyGo(key === "y" || ev.shiftKey ? 1 : -1);
});

// ---------- pads of a one-shot or loop track, edited with the pad grid and pad editor of the builder ----------

const TRACK_KINDS = { samtrack: "oneshot", looptrack: "loop", granslicertrack: "shredder", multisamtrack: "multisample", slicertrack: "slicer" };

function trackKind(track) { return TRACK_KINDS[track.type] || "oneshot"; }

// An unloaded track has no patch any more: nothing to edit until the project is saved or the unload undone
function hasPads(track) { return !!track && !track.unloaded && track.type in TRACK_KINDS; }

function padKey(pads, kind) {
  const defaults = Object.fromEntries((state.padParamsByType[kind] || []).map((p) => [p.key, p.default]));
  return JSON.stringify(Object.entries(pads || {})
    .map(([slot, p]) => {
      // The pad editor fills in defaults for parameters a pad does not have; they are no change
      const params = { ...defaults, ...(p.params || {}) };
      const sorted = Object.fromEntries(Object.keys(params).sort().map((k) => [k, params[k]]));
      return [Number(slot), p.source, p.loop_mode || 0, sorted, p.start ?? null, p.length ?? null, p.slices ?? null, p.zones ? p.zones.map(zoneIn) : null];
    })
    .sort((a, b) => a[0] - b[0]));
}

function padsChanged(track) { return !!track.padState && padKey(track.padState, trackKind(track)) !== track.padOrig; }

// Loop groups count as changed once they differ from the project; null follows the top row of pads
function groupsChanged(track) { return track.groupState !== undefined && JSON.stringify(track.groupState) !== JSON.stringify(track.groups); }

function fxChanged() { return !!proj.data && JSON.stringify(proj.data.fx) !== proj.fxOrig; }

function mixChanged(track) { return JSON.stringify(track.mix) !== track.mixOrig; }

// Tempo range of the device
const TEMPO_MIN = 40;
const TEMPO_MAX = 250;

function tempoChanged() { return !!proj.data && proj.tempo !== proj.data.tempo; }

function isDirty() { return proj.dirty || (proj.data ? fxChanged() || tempoChanged() || proj.data.tracks.some((t) => padsChanged(t) || groupsChanged(t) || mixChanged(t)) : false); }

// Pads as the sequencer plays them: the edited ones while the Pads tab has changes
function trackPads(track) {
  if (!track.padState) return track.pads;
  return Object.entries(track.padState).map(([slot, p]) => ({
    slot: Number(slot),
    source: p.source,
    filename: p.filename || (p.source ? p.source.split("/").pop() : ""),
    start: p.start ?? 0,
    length: p.length ?? 0,
    params: p.params || {},
    slices: p.slices,
    zones: p.zones,
  }));
}

function openPads(container) {
  const track = currentTrack();
  const kind = trackKind(track);
  // A track of the other type needs the pad grid set up again
  if (proj.padsOpen && proj.padsOpen.kind !== kind) closePads();
  const browser = document.querySelector("aside.browser");
  const oneshot = document.getElementById("b-oneshot");
  const groupsBox = document.getElementById("b-loopgroups");
  if (!proj.padsOpen) {
    // The sample browser is shared with Build; each side keeps its own folder
    const buildBrowse = { root: state.browse.root, path: state.browse.path };
    if (proj.browse) openFolder(proj.browse.root, proj.browse.path).catch(() => {});
    proj.padsOpen = {
      buildBrowse,
      kind,
      pads: state.pads, selectedPad: state.selectedPad, oneshotHidden: oneshot.hidden, loopGroups: state.loopGroups,
      browserHome: [browser.parentNode, browser.nextSibling], oneshotHome: [oneshot.parentNode, oneshot.nextSibling],
      groupsHome: [groupsBox.parentNode, groupsBox.nextSibling], groupsHidden: groupsBox.hidden,
    };
  }
  if (!track.padState) {
    track.padState = Object.fromEntries(track.pads.map((p) => [p.slot, structuredClone(p)]));
    track.padOrig = padKey(track.padState, kind);
  }
  if (kind === "shredder" || kind === "slicer") state.selectedSlice = 0;
  if (kind === "multisample") state.selectedZone = 0;
  if (kind === "loop" && track.groupState === undefined) track.groupState = structuredClone(track.groups);
  state.pads = track.padState;
  if (kind === "loop") state.loopGroups = track.groupState;
  if (state.selectedPad == null || !state.pads[state.selectedPad]) state.selectedPad = PAD_SLOTS.find((s) => state.pads[s]) ?? 0;
  oneshot.hidden = false;
  const main = el("div", { class: "proj-pads-main" }, oneshot, kind === "loop" ? groupsBox : null);
  main.dataset.type = kind;
  main.style.setProperty("--track", TRACK_COLORS[track.position] || "var(--accent)");
  fill(container,
    el("div", { id: "proj-transport", class: "seq-transport", style: `--track:${TRACK_COLORS[track.position] || "var(--accent)"};--track-ink:${TRACK_INK[track.position] || "var(--accent-ink)"}` }),
    el("div", { class: "proj-pads" }, browser, main),
    el("p", { class: "muted hint-small" }, kind === "multisample"
      ? "This is the multisample of the track in this project: its zones with key and velocity ranges, window and loop points, and the sound settings. Drag WAVs from the browser onto the zone map to add zones. Save to card writes the changes into the project: samples on the card are used where they are, samples from the inbox or a library are copied into the project folder. The patch on the card is not changed."
      : kind === "slicer"
      ? "This is the Slicer of the track in this project: its WAV, the slices and the sound and setup settings. Drag a WAV from the browser onto the slice grid to replace the sample. Save to card writes the changes into the project: samples on the card are used where they are, samples from the inbox or a library are copied into the project folder. The patch on the card is not changed."
      : kind === "shredder"
      ? "This is the Shredder of the track in this project: its WAV, the slices and the sound and grain settings. Drag a WAV from the browser onto the slice grid to replace the sample. Save to card writes the changes into the project: samples on the card are used where they are, samples from the inbox or a library are copied into the project folder. The patch on the card is not changed."
      : kind === "loop"
      ? "These are the loops and loop groups of the track in this project. Drag WAVs from the browser onto a pad, change the sound and setup in the pad editor, put loops together in the groups below. Save to card writes them into the project: samples on the card are used where they are, samples from the inbox or a library are copied into the project folder. The patch on the card is not changed."
      : "These are the pads of the track in this project. Drag WAVs from the browser onto a pad, change the sound in the pad editor. Save to card writes them into the project: samples on the card are used where they are, samples from the inbox or a library are copied into the project folder. The patch on the card is not changed."));
  renderPads();
  renderTransport();
}

function closePads() {
  const home = proj.padsOpen;
  if (!home) return;
  shredderPlayer.stop();
  slicerPlayer.stop();
  const browser = document.querySelector("aside.browser");
  const oneshot = document.getElementById("b-oneshot");
  home.browserHome[0].insertBefore(browser, home.browserHome[1]);
  home.oneshotHome[0].insertBefore(oneshot, home.oneshotHome[1]);
  oneshot.hidden = home.oneshotHidden;
  const groupsBox = document.getElementById("b-loopgroups");
  home.groupsHome[0].insertBefore(groupsBox, home.groupsHome[1]);
  groupsBox.hidden = home.groupsHidden;
  state.loopGroups = home.loopGroups;
  proj.browse = { root: state.browse.root, path: state.browse.path };
  if (home.buildBrowse.root !== proj.browse.root || home.buildBrowse.path !== proj.browse.path) {
    openFolder(home.buildBrowse.root, home.buildBrowse.path).catch(() => {});
  }
  state.pads = home.pads;
  state.selectedPad = home.selectedPad;
  proj.padsOpen = null;
  renderPads();
}

// The builder redraws its pads after every change; the project head then shows unsaved changes
const builderRenderPads = renderPads;
renderPads = function renderPadsAndProject(...args) {
  builderRenderPads(...args);
  if (proj.padsOpen) { renderProjectHead(); schedulePadHistory(); markLoopBank(); }
};
const builderRenderLoopGroups = renderLoopGroups;
renderLoopGroups = function renderLoopGroupsAndProject(...args) {
  builderRenderLoopGroups(...args);
  if (proj.padsOpen && proj.padsOpen.kind === "loop") {
    currentTrack().groupState = state.loopGroups;
    renderProjectHead();
    schedulePadHistory();
  }
};
const builderRefreshPadGraphics = refreshPadGraphics;
refreshPadGraphics = function refreshPadGraphicsAndProject(...args) {
  builderRefreshPadGraphics(...args);
  if (proj.padsOpen) schedulePadHistory();
};

document.querySelectorAll("nav button").forEach((button) => button.addEventListener("click", () => {
  if (button.dataset.view !== "projects" && proj.padsOpen) closePads();
}));

// ---------- project detail ----------

const PROJECT_TABS = [
  { id: "seq", label: "Sequences" },
  { id: "pads", label: "Pads", padsOnly: true },
  { id: "samples", label: "Samples" },
  { id: "fx", label: "FX" },
];

function renderProjectTabs() {
  const wrap = document.getElementById("proj-tabs");
  const track = currentTrack();
  if (!wrap) return;
  const padded = hasPads(track);
  if (proj.tab === "pads" && !padded) proj.tab = "seq";
  wrap.style.setProperty("--track", track ? TRACK_COLORS[track.position] : "var(--accent)");
  const all = !!state.samplesAllTracks;
  const scope = (value) => () => { state.samplesAllTracks = value; renderProjectBody(); };
  fill(wrap, PROJECT_TABS.filter((t) => !t.padsOnly || padded).map((t) =>
    el("button", { class: proj.tab === t.id ? "active" : "", onclick: () => selectProjectTab(t.id) },
      t.id === "pads" && track.type === "looptrack" ? "Loops" : t.id === "pads" && track.type === "granslicertrack" ? "Shredder"
        : t.id === "pads" && track.type === "multisamtrack" ? "Multisample"
        : t.id === "pads" && track.type === "slicertrack" ? "Slicer" : t.label,
      t.id === "pads" && track && (padsChanged(track) || groupsChanged(track)) ? el("span", { class: "dot", title: "unsaved changes" }) : null,
      t.id === "fx" && (fxChanged() || proj.data.tracks.some(mixChanged)) ? el("span", { class: "dot", title: "unsaved changes" }) : null)),
    // Only on the Samples tab: the samples of the selected track or of all tracks
    proj.tab === "samples" && track
      ? [el("span", { class: "grow" }), el("div", { class: "seg samples-scope" },
        el("button", { class: "small" + (all ? "" : " active"), onclick: scope(false) }, `Track ${track.position + 1}`),
        el("button", { class: "small" + (all ? " active" : ""), onclick: scope(true) }, "All tracks"))]
      : null);
}

function selectProjectTab(id) {
  proj.tab = id;
  renderProjectBody();
}

function renderProjectBody() {
  const body = document.getElementById("proj-body");
  if (!body) return;
  if (proj.tab !== "pads" && proj.padsOpen) closePads();
  renderProjectTabs();
  if (proj.tab === "pads") {
    openPads(body);
  } else if (proj.tab === "fx") {
    const box = el("div", { id: "proj-fx" });
    fill(body, box);
    renderProjectFx(box);
  } else if (proj.tab === "samples") {
    const box = el("div", {});
    fill(body, box);
    renderProjectSamples(proj.name, box);
  } else {
    fill(body, el("div", { id: "proj-seq" }));
    renderSequencer();
  }
}

// ---------- master FX and mixer of the project ----------

function projectFxChanged(final) {
  // Sounding loops pick up delay, reverb and mixer at once
  fxRefreshVoices();
  if (final) { historyPush(); renderProjectHead(); renderProjectTabs(); }
}

function renderProjectFx(box) {
  const fx = proj.data.fx;
  const hasFx = fx && (fx.delay || fx.reverb);
  const loadFromBuild = () => {
    if (!hasFx) return;
    const source = builderFx();
    for (const name of ["delay", "reverb"]) if (fx[name]) fx[name] = { ...fx[name], ...source[name] };
    projectFxChanged(true);
    renderProjectFx(box);
    toast("Master FX of Build loaded; Save to card writes them into the project");
  };
  const mixRows = proj.data.tracks.filter((t) => !t.unloaded).map((t) => el("div", { class: "fx-mixrow", style: `--track:${TRACK_COLORS[t.position]}` },
    el("span", { class: "fx-trackname" }, `${t.position + 1} ${t.name || "Track"}`),
    el("div", { class: "pad-form" }, MIX_CONTROLS.map((def) => fxControl(def, t.mix, {}, (key, xml, final) => {
      t.mix[key] = xml;
      projectFxChanged(final);
    }, `mix:${proj.name}:${t.index}`)))));
  fill(box,
    el("div", { class: "panel fx-panel" },
      el("div", { class: "fx-head" },
        el("h3", {}, "Master FX"),
        el("span", { class: "grow" }),
        el("button", { class: "small", disabled: !hasFx, title: "Copy the settings of the Master FX section in Build into this project (one way). Save to card writes them.", onclick: loadFromBuild }, "Load from Build")),
      el("p", { class: "muted hint-small", title: FX_APPROX_NOTE }, "Delay and reverb of this project as saved on the card, as on the FX screens of the device. Changes are heard right away and saved with Save to card. Playback here is an approximation built from recordings of the device; hover for details."),
      hasFx ? fxPanel(fx, projectFxChanged, () => renderProjectFx(box), `fx:${proj.name}`)
        : el("p", { class: "warn" }, "This project file has no delay or reverb settings. Playback uses the settings of Build; nothing is written.")),
    el("div", { class: "panel fx-panel" },
      el("div", { class: "fx-head" }, el("h3", {}, "Mixer")),
      el("p", { class: "muted hint-small", title: FX_APPROX_NOTE }, "Level, pan and the delay and reverb sends of each track, as on the Mixer screen of the device. The pad sends are taken before the track level, the track sends after it. Mute and solo are not shown; playback here ignores mute."),
      mixRows));
}

function renderProjectDetail() {
  const detail = document.getElementById("proj-detail");
  fill(detail,
    el("div", { id: "proj-head" }),
    el("div", { id: "proj-tracks" }),
    el("div", { id: "proj-tabs", class: "proj-tabs" }),
    el("div", { id: "proj-body" }));
  renderProjectHead();
  renderTracks();
  renderProjectBody();
}

async function showProject(name) {
  if (isDirty() && proj.name !== name) {
    const ok = await confirmDialog("Discard changes?", `The changes to ${proj.name} are not saved yet.`, "Discard");
    if (!ok) return;
  }
  const keepEdits = isDirty() && proj.name === name && proj.data;
  if (!keepEdits) seqPlayer.stop();
  if (proj.padsOpen) closePads();
  state.selectedProject = name;
  document.querySelectorAll("#proj-list .pcard").forEach((row) => row.classList.toggle("selected", row.dataset.name === name));
  const detail = document.getElementById("proj-detail");
  if (!detail) return;
  if (keepEdits) { renderProjectDetail(); return; }
  detail.replaceChildren(el("p", { class: "muted" }, "Loading..."));
  let data;
  try {
    data = await api("GET", "/api/project/detail?name=" + encodeURIComponent(name));
  } catch (err) {
    detail.replaceChildren(el("p", { class: "err" }, err.message));
    return;
  }
  const sameProject = proj.name === name;
  const keepTrack = sameProject ? proj.track : null;
  Object.assign(proj, { name, data, dirty: false, selected: null, sel: new Set(), euclid: null, human: null, tempo: data.tempo, swing: data.swing });
  proj.fxOrig = JSON.stringify(data.fx);
  data.tracks.forEach((t) => { t.mixOrig = JSON.stringify(t.mix); });
  if (!sameProject || !proj.tab) proj.tab = "seq";
  const prefs = projectPrefs(name);
  proj.nudge = Number.isInteger(prefs.nudge) && NUDGE[prefs.nudge] ? prefs.nudge : 0;
  const firstOneShot = data.tracks.findIndex((t) => t.type === "samtrack");
  proj.track = keepTrack != null && keepTrack < data.tracks.length ? keepTrack : Math.max(0, firstOneShot);
  const firstSeq = currentTrack() && currentTrack().sequences[0];
  if (keepTrack == null) proj.slot = firstSeq ? firstSeq.slot : 0;
  historyReset();
  proj.initialState = proj.history[0];
  renderProjectDetail();
}

function renderProjectHead() {
  const head = document.getElementById("proj-head");
  if (!head || !proj.data) return;
  const dirty = isDirty();
  const summary = (state.projects || []).find((p) => p.name === proj.name);
  const stat = (label, value, cls, title, onclick) => el(onclick ? "button" : "span", { class: "proj-stat " + (cls || ""), title: title || "", onclick }, el("b", {}, String(value)), " ", label);
  fill(head,
    el("div", { class: "proj-title" },
      el("h2", {}, proj.name),
      proj.data.autosave ? el("span", { class: "badge", title: "The device keeps an autosave copy of this project. blackbook changes only the project you selected here." }, "has autosave") : null,
      el("span", { class: "grow" }),
      dirty ? el("span", { class: "warn" }, "unsaved changes") : null,
      el("button", { class: "iconbtn-text", disabled: !proj.history || proj.histPos <= 0, title: "Undo (Ctrl+Z)", onclick: () => historyGo(-1) }, "↶"),
      el("button", { class: "iconbtn-text", disabled: !proj.history || proj.histPos >= proj.history.length - 1, title: "Redo (Ctrl+Shift+Z)", onclick: () => historyGo(1) }, "↷"),
      el("button", { disabled: !dirty, onclick: () => showProjectReload() }, "Discard"),
      el("button", { class: "primary", disabled: !dirty, onclick: saveProject }, "Save to card"),
      el("button", { title: "Rename the project and its autosave copy; projects and patches pointing into it follow", onclick: (ev) => busyWhile(ev.currentTarget, renameProject) }, "Rename"),
      el("button", { class: "danger", title: "Delete this project from the card, with its autosave copy", onclick: (ev) => busyWhile(ev.currentTarget, deleteProject) }, "Delete")),
    summary ? el("div", { class: "proj-stats" },
      stat("WAVs in folder", summary.wav_files),
      stat("references", summary.references),
      stat("missing", summary.missing.length, summary.missing.length ? "err" : "muted",
        summary.missing.length ? `${summary.missing.map((m) => m.replaceAll("\\", "/")).join("\n")}\n\nClick to list them in the Samples tab` : "",
        summary.missing.length ? () => { state.samplesAllTracks = true; selectProjectTab("samples"); } : null),
      stat("unused in folder", summary.unused.length, summary.unused.length ? "warn" : "muted", summary.unused.join("\n")),
      summary.folder_pads ? stat("empty pads stop Pack", summary.folder_pads, "warn",
        "These empty pads are stored as the folder of the patch the device loaded. Pack on the device stops at them.\n\nClick to clean them up, with the autosave copy",
        (ev) => busyWhile(ev.currentTarget, () => clearFolderPads([proj.name]))) : null) : null);
  renderProjectTabs();
}

async function renameProject() {
  const name = proj.name;
  if (isDirty() && !(await confirmDialog("Unsaved changes", "The project has unsaved changes. Renaming reloads it from the card, the changes are lost.", "Continue"))) return;
  const newName = await askName("Rename project", "New name of the project folder. Its autosave copy, every project and patch pointing into it and the last loaded project of the device follow.", name);
  if (!newName || newName === name) return;
  let plan;
  try { plan = await api("POST", "/api/project/rename", { name, new_name: newName }); } catch (err) { toast(err.message, true); return; }
  const lines = plan.folders.map((f) => `${f.path} becomes ${f.new_path}`);
  if (plan.references.length) {
    lines.push("", `Updated in ${plan.references.length} file${plan.references.length > 1 ? "s" : ""}:`);
    plan.references.forEach((r) => lines.push(`  ${r.kind === "project" ? "Project" : "Patch"} ${r.xml} (${r.count})`));
  }
  if (plan.last_loaded) lines.push("", "The blackbox loaded this project last; bb2-stng.mml gets the new name.");
  lines.push("", "A snapshot is taken before and after, if the backup is set up.");
  if (!(await confirmDialog("Rename project?", lines.join("\n"), "Rename"))) return;
  try {
    await api("POST", "/api/project/rename", { name, new_name: newName, apply: true });
  } catch (err) { toast(err.message, true); return; }
  toast(`Renamed to ${newName}`);
  if (proj.padsOpen) closePads();
  Object.assign(proj, { name: null, data: null, dirty: false });
  await loadProjects();
  showProject(newName);
}

async function deleteProject() {
  const name = proj.name;
  let info;
  try { info = await api("POST", "/api/project/delete", { name }); } catch (err) { toast(err.message, true); return; }
  const lines = info.folders.map((f) => `${f.folder}: ${f.files} files, ${f.wavs} WAVs, ${fmtBytes(f.bytes)}`);
  lines.push("", "The recordings in the folder are deleted with it. A snapshot is taken before, if the backup is set up, and the files are copied to the local backup folder.");
  if (info.last_loaded) lines.push("", "The blackbox loaded this project last. It starts with an empty project next time.");
  lines.push(...localizeLines(info, "project"));
  if (isDirty()) lines.push("", "Unsaved changes are lost.");
  const choice = await showMessage(`Delete ${name}?`, lines.join("\n"), deleteButtons(info));
  if (!choice) return;
  try {
    await api("POST", "/api/project/delete", { name, apply: true, localize: choice === "localize" });
  } catch (err) { toast(err.message, true); return; }
  toast(`Deleted ${name}`);
  if (proj.padsOpen) closePads();
  Object.assign(proj, { name: null, data: null, dirty: false });
  state.selectedProject = null;
  const detail = document.getElementById("proj-detail");
  if (detail) detail.replaceChildren(el("p", { class: "muted" }, "Select a project."));
  await loadProjects();
}

// Empty pads stored as the patch folder: Pack on the device stops at them, an empty filename does not
async function clearFolderPads(names) {
  let plan;
  try { plan = await api("POST", "/api/projects/clear-folder-pads", { names }); } catch (err) { toast(err.message, true); return; }
  const patches = plan.patches || [];
  if (!plan.projects.length && !patches.length) { toast("No empty pads to clean up"); return; }
  const affected = plan.projects.some((p) => p.name === proj.name);
  const total = [...plan.projects, ...patches].reduce((sum, p) => sum + p.count, 0);
  const pads = (n) => `${n} pad${n > 1 ? "s" : ""}`;
  const lines = [
    "When the blackbox loads a patch into a project, it stores the empty pads of the patch as the patch folder. Pack on the device stops at the first of them (\"a file couldn't be copied\"). blackbook sets these pads in projects to empty; samples and settings stay as they are.",
  ];
  if (plan.projects.length) lines.push("", "Projects:", ...plan.projects.map((p) => `  ${p.name}: ${pads(p.count)}`));
  if (patches.length) {
    lines.push("", "User patches with empty pad cells, which cause this when loaded on the device. The device saves only pads with a sample; the empty cells are removed:",
      ...patches.map((p) => `  ${p.ref}: ${pads(p.count)}`));
  }
  if (affected && isDirty()) lines.push("", `${proj.name} has unsaved changes, they are lost.`);
  lines.push("", "A snapshot is taken before and after, if the backup is set up.");
  if (!(await confirmDialog(`Clean up ${total} empty pad${total > 1 ? "s" : ""}?`, lines.join("\n"), "Clean up"))) return;
  try {
    await api("POST", "/api/projects/clear-folder-pads", { names, apply: true });
  } catch (err) { toast(err.message, true); return; }
  const where = [[plan.projects.length, "project"], [patches.length, "patch"]].filter(([n]) => n)
    .map(([n, word]) => `${n} ${word}${n > 1 ? (word === "patch" ? "es" : "s") : ""}`).join(" and ");
  toast(`Cleaned up ${total} empty pad${total > 1 ? "s" : ""} in ${where}`);
  if (affected) {
    if (proj.padsOpen) closePads();
    Object.assign(proj, { name: null, data: null, dirty: false });
  }
  if (patches.length) await loadLibrary();
  await loadProjects();
}

async function showProjectReload() {
  proj.dirty = false;
  if (proj.padsOpen) closePads();
  if (proj.data) {
    proj.data.fx = JSON.parse(proj.fxOrig);
    proj.tempo = proj.data.tempo;
    proj.data.tracks.forEach((t) => { t.padState = null; t.groupState = undefined; t.mix = JSON.parse(t.mixOrig); });
  }
  await showProject(proj.name);
}

// Track colors of the device by position, from the Tracks screen in the manual
const TRACK_COLORS = ["#00c0f0", "#f06000", "#00705a", "#f000f0"];
const TRACK_INK = ["#001018", "#1a0a00", "#ffffff", "#1a001a"];

// Track type icons in the style of the device, drawn for blackbook
const TRACK_ICONS = {
  samtrack: '<svg viewBox="0 0 24 24"><g fill="currentColor"><rect x="3" y="7" width="4" height="4"/><rect x="8" y="7" width="4" height="4"/><rect x="13" y="7" width="4" height="4"/><rect x="18" y="7" width="4" height="4"/><rect x="3" y="12" width="4" height="4"/><rect x="8" y="12" width="4" height="4"/><rect x="13" y="12" width="4" height="4"/><rect x="18" y="12" width="4" height="4"/></g></svg>',
  looptrack: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 7h7a5 5 0 0 1 0 10H9a5 5 0 0 1-3.6-8.5"/><path d="M10 4L7.5 7 10 10"/></svg>',
  multisamtrack: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" fill="none" stroke="currentColor" stroke-width="1.6"/><g fill="currentColor"><rect x="6" y="4" width="2.4" height="9"/><rect x="10.8" y="4" width="2.4" height="9"/><rect x="15.6" y="4" width="2.4" height="9"/></g><g stroke="currentColor" stroke-width="1.2"><path d="M9.6 13v7M14.4 13v7"/></g></svg>',
  slicertrack: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.5 7.8L20 17M8.5 16.2L20 7"/></svg>',
  granslicertrack: '<svg viewBox="0 0 24 24"><g fill="currentColor"><rect x="3" y="9" width="3" height="3"/><rect x="7" y="9" width="3" height="3"/><rect x="11" y="9" width="3" height="3"/><rect x="5" y="13" width="3" height="3"/><rect x="9" y="13" width="3" height="3"/><rect x="3" y="17" width="2" height="2"/><rect x="7" y="17" width="2" height="2"/><rect x="11" y="17" width="2" height="2"/><rect x="16" y="3" width="2.4" height="10"/></g><path d="M17.2 13v4" stroke="currentColor" stroke-width="1.4"/></svg>',
  exttrack: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8"/><g fill="currentColor" stroke="none"><circle cx="8" cy="11" r="1.2"/><circle cx="16" cy="11" r="1.2"/><circle cx="12" cy="8" r="1.2"/><circle cx="9.5" cy="14.5" r="1.2"/><circle cx="14.5" cy="14.5" r="1.2"/></g></svg>',
};

function trackIcon(type) {
  const node = el("span", { class: "bb-icon", title: TRACK_LABELS[type] || type });
  node.innerHTML = TRACK_ICONS[type] || TRACK_ICONS.exttrack;
  return node;
}

// Patch folder on the card for each track type
const TYPE_DIRS = { samtrack: "OneShots", multisamtrack: "SampInst", looptrack: "Loops", slicertrack: "Slicer", granslicertrack: "Shredder" };

// Choose a patch for a track (index) or an empty slot (index null), then load it into the project
// Save a track as a user patch, as Save Patch on the device. Resolves true when the patch was written.
async function savePatch(index) {
  if (isDirty()) {
    await showMessage("Save first", "This project has unsaved changes. Save them to the card or discard them first: the patch is made from the project on the card.");
    return false;
  }
  const track = proj.data.tracks[index];
  const dialog = document.getElementById("message-dialog");
  const nameIn = el("input", { type: "text", value: track.name || `Track ${track.position + 1}`, maxlength: 32, class: "sp-name" });
  const info = el("p", { class: "muted" }, "");
  const saveBtn = el("button", { class: "primary", disabled: true }, "Save patch");
  let plan = null;
  let timer = 0;
  const check = async () => {
    const name = nameIn.value.trim();
    plan = null;
    saveBtn.disabled = true;
    if (!name) { info.textContent = "Enter a name."; return; }
    try {
      const result = await api("POST", "/api/project/save-patch", { name: proj.name, index: track.index, patch_name: name });
      if (nameIn.value.trim() !== name) return;
      plan = result;
    } catch (err) { info.className = "err"; info.textContent = err.message; return; }
    const lines = [`${plan.patch}: ${plan.samples} sample${plan.samples === 1 ? "" : "s"}, ${plan.copies} copied into the patch folder, sequences included, a preview is made.`];
    if (plan.missing.length) {
      lines.push("", `${plan.missing.length} sample${plan.missing.length === 1 ? " is" : "s are"} missing on the card, the patch cannot be saved:`, ...plan.missing);
    } else if (plan.exists) {
      lines.push("", `A user patch ${plan.name} exists: its patch.xml and preview are replaced, the files in its folder stay. Tags stay.`);
    }
    lines.push("", "The project is not changed. A snapshot is taken before and after, if the backup is set up.");
    info.className = plan.missing.length ? "err" : plan.exists ? "warn" : "muted";
    info.textContent = lines.join("\n");
    saveBtn.disabled = plan.missing.length > 0;
    saveBtn.textContent = plan.exists ? "Overwrite patch" : "Save patch";
  };
  nameIn.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(check, 250); });
  const ok = await new Promise((resolve) => {
    const done = (value) => { dialog.onclose = null; dialog.close(); resolve(value); };
    fill(document.getElementById("message-content"),
      el("h2", {}, `Save track ${track.position + 1} as a patch`),
      el("label", { class: "sp-label" }, "Name ", nameIn),
      info);
    saveBtn.onclick = () => done(true);
    fill(document.getElementById("message-actions"), el("button", { onclick: () => done(false) }, "Cancel"), saveBtn);
    dialog.onclose = () => { if (!dialog.open) resolve(false); };
    dialog.showModal();
    nameIn.select();
    check();
  });
  if (!ok || !plan) return false;
  try {
    await api("POST", "/api/project/save-patch", { name: proj.name, index: track.index, patch_name: plan.name, overwrite: plan.exists, apply: true });
    toast(`Saved ${plan.patch}`);
    loadLibrary().catch(() => {});
    loadProjects();
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

async function choosePatch(index, position) {
  if (isDirty()) {
    await showMessage("Save first", "This project has unsaved changes. Save them to the card or discard them before you load a patch.");
    return;
  }
  const track = index == null ? null : proj.data.tracks[index];
  const dialog = document.getElementById("message-dialog");
  const search = el("input", { type: "search", placeholder: "Search patch or tag", class: "cp-search" });
  const typeSel = el("select", {},
    el("option", { value: "" }, "All types"),
    Object.entries(TYPE_LABELS).map(([dir, label]) => el("option", { value: dir }, label)));
  typeSel.value = track ? TYPE_DIRS[track.type] || "" : "";
  const list = el("div", { class: "cp-list" });
  let chosen = null;
  const nextBtn = el("button", { class: "primary", disabled: true }, "Next");
  const render = () => {
    const q = search.value.trim().toLowerCase();
    const items = (state.patches || []).filter((p) =>
      (!typeSel.value || p.type === typeSel.value) &&
      (!q || p.name.toLowerCase().includes(q) || p.tags.some((t) => t.toLowerCase().includes(q))))
      .sort((a, b) => (b.is_user - a.is_user) || a.name.localeCompare(b.name));
    fill(list, items.slice(0, 300).map((p) => {
      const preview = p.has_preview ? "card:" + p.ref.replaceAll("\\", "/") + "/preview.wav" : null;
      return el("div", { class: "row" + (chosen === p ? " selected" : ""), onclick: () => { chosen = p; nextBtn.disabled = false; render(); } },
        el("button", { class: "small playbtn", disabled: !preview, "data-src": preview || "", onclick: (e) => { e.stopPropagation(); if (preview) play(preview); } }),
        p.is_user ? el("span", { class: "badge user" }, "user") : el("span", { class: "badge factory" }, "factory"),
        el("span", { class: "name" }, p.name),
        el("span", { class: "meta" }, typeLabel(p.type)));
    }));
    if (!items.length) list.append(el("p", { class: "muted", style: "padding:10px" }, "No patch matches."));
  };
  search.addEventListener("input", render);
  typeSel.addEventListener("change", render);
  const picked = await new Promise((resolve) => {
    const done = (value) => { dialog.onclose = null; dialog.close(); dialog.classList.remove("wide"); resolve(value); };
    dialog.classList.add("wide");
    fill(document.getElementById("message-content"),
      el("h2", {}, track ? `Change patch of track ${position + 1}${track.name ? ": " + track.name : ""}` : `Add a patch to track ${position + 1}`),
      el("div", { class: "cp-filter" }, search, typeSel),
      list);
    nextBtn.onclick = () => done(chosen);
    fill(document.getElementById("message-actions"), el("button", { onclick: () => done(null) }, "Cancel"), nextBtn);
    dialog.onclose = () => { if (!dialog.open) { dialog.classList.remove("wide"); resolve(null); } };
    dialog.showModal();
    render();
    search.focus();
  });
  stop();
  if (!picked) return;
  if (track) {
    const answer = await showMessage(`Save track ${position + 1} first?`,
      `The patch ${picked.name} replaces the sound and pads of track ${position + 1}${track.name ? ` (${track.name})` : ""}. Save the track as a user patch first to keep them.`,
      [{ label: "Cancel", value: null }, { label: "Don't save", value: "skip" }, { label: "Save patch ...", value: "save", primary: true }]);
    if (!answer) return;
    if (answer === "save" && !(await savePatch(index))) return;
  }
  const body = { name: proj.name, index, position, ref: picked.ref };
  let plan;
  try { plan = await api("POST", "/api/project/change-patch", body); } catch (err) { toast(err.message, true); return; }
  const lines = [
    track ? `Track ${position + 1} gets the patch ${picked.name} (${TRACK_LABELS[plan.new_type] || plan.new_type}).` : `Track ${position + 1} is added with the patch ${picked.name}.`,
    `${plan.samples} sample${plan.samples === 1 ? "" : "s"}, used from the patch folder on the card.`,
    "",
    track
      ? (plan.sequences_kept
        ? "The sequences of the track stay, as on the device."
        : `The track type changes from ${TRACK_LABELS[plan.old_type] || plan.old_type} to ${TRACK_LABELS[plan.new_type] || plan.new_type}: the sequences of the track are replaced by those of the patch.`)
      : "MIDI In is set to the track number, as for new tracks on the device.",
    "Position, MIDI channels, output and recording settings of the track stay.",
    "",
    "A snapshot is taken before and after, if the backup is set up. Load the project again on the blackbox afterwards.",
  ];
  if (!(await confirmDialog(track ? "Change patch?" : "Add patch?", lines.join("\n"), track ? "Change patch" : "Add patch"))) return;
  try {
    await api("POST", "/api/project/change-patch", { ...body, apply: true });
    toast(`${picked.name} loaded into track ${position + 1}`);
    proj.dirty = false;
    proj.data = null;
    await showProject(proj.name);
    const now = proj.data.tracks.findIndex((t) => t.position === position);
    if (now >= 0) selectTrack(now);
    loadProjects();
  } catch (err) { toast(err.message, true); }
}

async function clearTrackSequences(index) {
  const track = proj.data.tracks[index];
  const used = track.sequences.filter((s) => s.events.length);
  if (!used.length) return;
  if (!(await confirmDialog("Clear all sequences?", `Removes the notes of ${used.length} sequence${used.length > 1 ? "s" : ""} of track ${track.position + 1}${track.name ? " (" + track.name + ")" : ""}. Names, step length, step count and quant stay. Nothing is written before Save to card; undo works.`, "Clear sequences"))) return;
  if (seqPlayer.playing && !seqPlayer.project) seqPlayer.stop();
  for (const s of used) { s.events = []; s.changed = true; }
  if (proj.track === index) { selectOnly(null); Object.assign(proj, { euclid: null, human: null }); }
  markDirty();
  renderTracks();
  if (proj.tab === "seq") renderSequencer();
}

async function unloadTrack(index, position) {
  const track = proj.data.tracks[index];
  const answer = await showMessage(`Unload track ${position + 1}?`,
    `The patch ${track.name || ""} and all sequences of track ${position + 1} are removed from the project; the slot is empty afterwards and + Add patch fills it again. The patch in Patches and the samples on the card stay. Nothing is written until Save to card; undo (Ctrl+Z) brings the track back before that. Save the track as a user patch first to keep its sound and sequences.`,
    [{ label: "Cancel", value: null }, { label: "Save patch ...", value: "save" }, { label: "Unload", value: "unload", primary: true }]);
  if (!answer) return;
  if (answer === "save") {
    if (!(await savePatch(index))) return;
    if (!(await confirmDialog(`Unload track ${position + 1}?`, "The track was saved as a patch. Unload it from the project now?", "Unload"))) return;
  }
  seqPlayer.stop();
  if (proj.padsOpen) closePads();
  track.unloaded = true;
  if (proj.track === index) {
    const live = proj.data.tracks.findIndex((t) => !t.unloaded);
    proj.track = live >= 0 ? live : index;
    selectOnly(null);
    Object.assign(proj, { euclid: null, human: null });
    proj.slot = playSlot(currentTrack());
  }
  markDirty();
  renderTracks();
  renderProjectBody();
}

function renderTracks() {
  const wrap = document.getElementById("proj-tracks");
  if (!wrap) return;
  const tracks = proj.data.tracks;
  const byPos = new Map(tracks.map((t, i) => [t.position, i]));
  const cards = [0, 1, 2, 3].map((pos) => {
    const i = byPos.get(pos);
    if (i == null) {
      return el("div", { class: "bb-track empty", title: "Empty track: add a patch" },
        el("button", { class: "bb-add", onclick: () => choosePatch(null, pos) }, "+ Add patch"));
    }
    if (tracks[i].unloaded) {
      return el("div", { class: "bb-track empty", title: "Unloaded; Save to card writes it, undo (Ctrl+Z) brings the track back" },
        el("span", { class: "muted" }, "Unloaded, not saved yet"));
    }
    const t = tracks[i];
    const inSel = midiOptions(t.midiinchan);
    const outSel = midiOptions(t.midioutchan);
    for (const sel of [inSel, outSel]) sel.addEventListener("click", (ev) => ev.stopPropagation());
    inSel.addEventListener("change", () => { t.midiinchan = Number(inSel.value); t.midiChanged = true; markDirty(); });
    outSel.addEventListener("change", () => { t.midioutchan = Number(outSel.value); t.midiChanged = true; markDirty(); });
    const used = t.sequences.filter((s) => s.events.length).length;
    return el("div", {
      class: "bb-track" + (i === proj.track ? " selected" : ""),
      style: `--track:${TRACK_COLORS[pos]};--track-ink:${TRACK_INK[pos]}`,
      title: `Track ${pos + 1}: ${TRACK_LABELS[t.type] || t.type}`,
      onclick: () => selectTrack(i),
    },
      el("div", {
        class: "bb-head" + (t.deleted_patches && t.deleted_patches.length ? " gone" : ""),
        title: t.deleted_patches && t.deleted_patches.length
          ? `The patch ${t.deleted_patches.join(", ")} of this track is no longer on the card; its samples are missing. Details in the Samples tab.`
          : "",
      }, t.name || `Track ${pos + 1}`),
      trackIcon(t.type),
      el("div", { class: "bb-config" },
        el("div", { class: "bb-config-title" }, "Config"),
        el("label", { title: "MIDI channel the track listens on (MIDI In Chan)" }, "MIDI In", inSel),
        el("label", { title: "MIDI channel the track sends on (MIDI OutCh)" }, "MIDI Out", outSel)),
      el("div", { class: "bb-actions" },
        el("button", { class: "bb-change", title: "Load another patch into this track, as Change Patch on the device", onclick: (e) => { e.stopPropagation(); choosePatch(i, pos); } }, "Change patch"),
        el("button", { class: "bb-change", title: "Save this track as a user patch, as Save Patch on the device: sound, pads and sequences, the samples are copied into the patch folder", onclick: (e) => { e.stopPropagation(); savePatch(i); } }, "Save patch"),
        el("button", { class: "bb-change", disabled: !used, title: "Remove the notes of all eight sequences of this track; written with Save to card, undo works", onclick: (e) => { e.stopPropagation(); clearTrackSequences(i); } }, "Clear seqs"),
        el("button", { class: "bb-change", title: "Remove the patch and its sequences from this track; the slot is empty afterwards", onclick: (e) => { e.stopPropagation(); unloadTrack(i, pos); } }, "Unload")),
      el("div", { class: "bb-foot" }, `Samples: ${t.samples}`, el("span", {}, `Seq: ${used}/8`)));
  });
  fill(wrap,
    el("div", { class: "bb-screen" },
      el("div", { class: "bb-tracks" }, cards),
      el("div", { class: "bb-toolbar" },
        el("span", {}, proj.name),
        el("span", { class: "sep" }),
        metaIcon("metronome", `${proj.data.tempo} BPM`, "", "Tempo of the project"),
        el("span", { title: "Swing of the project, 50 is straight" }, `Swing ${proj.data.swing}%`),
        el("span", { class: "grow" }),
        el("span", { class: "muted" }, `${tracks.length} of 4 tracks`))));
}

function selectTrack(i) {
  if (proj.track === i) return;
  // Project play goes on while another track is looked at; a single track stops
  if (!seqPlayer.project) seqPlayer.stop();
  if (proj.padsOpen) closePads();
  proj.euclid = null;
  proj.track = i;
  selectOnly(null);
  proj.slot = playSlot(currentTrack());
  renderTracks();
  renderProjectBody();
}

function selectSlot(slot) {
  if (proj.euclid) closeEuclid(true);
  if (proj.human) closeHumanize(true);
  proj.slot = slot;
  currentTrack().playSlot = slot;
  selectOnly(null);
  // A single track starts the new sequence at once; in project play it takes over at the end of the
  // running pass, as a sequence launched on the device waits for its quant
  if (seqPlayer.playing && !seqPlayer.project) seqPlayer.restart();
  renderSequencer();
}

// Offset range in ticks: the Offset knob reaches +-47 (10 ticks each); notes recorded with Snap off sit up to half a step away
function offsetLimits(seq) {
  return seq && !seq.snap ? [-TICKS / 2, TICKS / 2 - OFFSET_UNIT] : [-47 * OFFSET_UNIT, 47 * OFFSET_UNIT];
}

function placeEvent(ev, absTicks, steps, seq) {
  const [low, high] = offsetLimits(seq);
  const abs = Math.max(0, Math.min(absTicks, (steps - 1) * TICKS + high));
  let step = Math.max(0, Math.min(steps - 1, Math.round(abs / TICKS)));
  let off = abs - step * TICKS;
  if (off > high) { step = Math.min(steps - 1, step + 1); off = abs - step * TICKS; }
  off = Math.max(step === 0 ? 0 : low, Math.min(high, off));
  ev.step = step;
  ev.strtks = step * TICKS + off;
  ev.offset = Math.round(off / OFFSET_UNIT);
}

const HUMANIZE_ICON = '<svg viewBox="0 0 14 14" width="14" height="14"><path d="M1.5 9.5c1.5-4 3-4 4.5 0s3 4 4.5 0 2-3 2-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

// Muting and solo only affect listening here, per track; nothing of it is written to the card
const EUCLID_ICON = '<svg viewBox="0 0 14 14" width="14" height="14"><circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" stroke-opacity=".45" stroke-width="1.2"/><circle cx="7" cy="2.4" r="1.7" fill="currentColor"/><circle cx="11" cy="9.3" r="1.7" fill="currentColor"/><circle cx="3" cy="9.3" r="1.7" fill="currentColor"/></svg>';

function muteState(track = currentTrack()) {
  if (!track.mute) track.mute = { muted: new Set(), solo: null };
  return track.mute;
}

function isAudible(chan, track = currentTrack()) {
  const m = muteState(track);
  return m.solo != null ? m.solo === chan : !m.muted.has(chan);
}

function toggleMute(chan, solo) {
  const m = muteState();
  if (solo) m.solo = m.solo === chan ? null : chan;
  else if (m.solo != null) m.solo = null;
  else if (m.muted.has(chan)) m.muted.delete(chan);
  else m.muted.add(chan);
  renderSequencer();
}

// Number of steps the grid shows
function gridSteps(seq) {
  if (seq.stepcount > 0) return seq.stepcount;
  const end = seq.events.reduce((m, e) => Math.max(m, e.step + Math.max(1, e.lencount)), 0);
  return Math.max(16, Math.ceil(end / 16) * 16);
}

function seqTabs(track) {
  return el("div", { class: "seq-tabs" }, [0, 1, 2, 3, 4, 5, 6, 7].map((slot) => {
    const s = track.sequences.find((x) => x.slot === slot);
    return el("button", {
      class: "small" + (slot === proj.slot ? " active" : "") + (s && s.events.length ? "" : " empty"),
      title: s ? `${s.name}: ${s.events.length} notes` : "Empty slot, add notes to create the sequence",
      onclick: () => selectSlot(slot),
    }, s && s.name ? s.name : `Seq ${slot + 1}`);
  }));
}

// ---------- loop bank: the loops of a loop track that play, as on the Loop Bank screen of the device ----------

// Quant Size of a loop pad in quarter notes: 8 bars to 1/16; None starts at once
const LOOP_QUANT_QUARTERS = [32, 16, 8, 4, 2, 1, 0.5, 0.25, 0];

// Loops switched on for a loop track; several play at once. Not saved, the device keeps it as a performance.
// It starts with the loop group selected on the device.
function loopBank(track) {
  if (!track.loopBank) {
    const group = trackLoopGroups(track)[playSlot(track)];
    track.loopBank = new Set(trackPads(track).filter((p) => p.source && group && (group.mask >> p.slot) & 1).map((p) => p.slot));
  }
  return track.loopBank;
}

function setLoopBank(track, slots) {
  track.loopBank = new Set(slots);
  renderSequencer();
}

function toggleLoop(track, slot) {
  const bank = loopBank(track);
  if (bank.has(slot)) bank.delete(slot); else bank.add(slot);
  renderSequencer();
}

// Loop groups as quick choices: a group switches on exactly its loops, as launching it on the Launch screen
function groupTabs(track) {
  const bank = loopBank(track);
  return el("div", { class: "loop-groups" }, el("div", { class: "label" }, "Loop groups"), el("div", { class: "loop-groups-row" }, trackLoopGroups(track).map((group, index) => {
    const slots = Array.from({ length: 16 }, (_, s) => s).filter((s) => ((group && group.mask) >> s) & 1);
    const same = slots.length && slots.length === bank.size && slots.every((s) => bank.has(s));
    return el("button", {
      class: "small" + (same ? " active" : "") + (slots.length ? "" : " empty"),
      disabled: !slots.length,
      title: slots.length ? `Loop group ${index + 1}${group.name ? ": " + group.name : ""}. Switches on the loops of the group: pads ${slots.map(padNumber).join(", ")}; all other loops switch off` : "Empty loop group",
      onclick: () => setLoopBank(track, slots.filter((s) => trackPads(track).some((p) => p.slot === s && p.source))),
    }, el("b", { class: "lg-num" }, String(index + 1)), el("span", { class: "lg-name" }, group && group.name ? shortLoopName(group.name) : (slots.length ? "" : "empty")));
  })));
}

// A loop or group name without the tempo and the "Loop" suffix the factory files carry
function shortLoopName(name) {
  return name.replace(/\.wav$/i, "").replace(/_+loop$/i, "").replace(/_?\d+(\.\d+)?\s*bpm.*$/i, "").replace(/_+$/, "");
}

function loopLabel(pad) {
  return shortLoopName((pad.filename || "").split("\\").pop());
}

// The 16 loops in two rows of eight, pad 1 top left. Click switches a loop on or off; while the project
// plays it starts or stops at the next boundary of its Quant Size.
function loopBankGrid(track) {
  const bank = loopBank(track);
  const lane = seqPlayer.lanes.find((l) => l.track === track);
  const running = lane && lane.running ? lane.running : new Map();
  const pads = new Map(trackPads(track).map((p) => [p.slot, p]));
  return el("div", { class: "loop-bank", id: "loop-bank" }, Array.from({ length: 16 }, (_, slot) => {
    const pad = pads.get(slot);
    if (!pad || !pad.source) return el("div", { class: "loop-cell empty", title: pad ? `Pad ${padNumber(slot)}: file missing` : `Pad ${padNumber(slot)}: no loop` });
    const on = bank.has(slot);
    const entry = running.get(slot);
    // Sounding: started and not yet at its stop; until then it waits for its quant boundary
    const now = audioOut.ctx ? audioOut.ctx.currentTime : 0;
    const playing = !!entry && entry.start <= now + 0.01 && (entry.stopAt == null || entry.stopAt > now);
    const state = !seqPlayer.playing ? (on ? " on" : "") : playing && on ? " on" : on ? " arming" : playing ? " stopping" : "";
    return el("button", {
      class: "loop-cell" + state,
      "data-slot": slot,
      title: `Pad ${padNumber(slot)}: ${pad.filename}\n${on ? "On: click to switch it off" : "Off: click to switch it on"}. While playing it ${(pad.params.quantsize ?? 3) === 8 ? "starts and stops at once (Quant Size None)" : `starts and stops at the next ${["8 bars", "4 bars", "2 bars", "1 bar", "1/2", "1/4", "1/8", "1/16"][pad.params.quantsize ?? 3]}`}.`,
      onclick: () => toggleLoop(track, slot),
    }, loopLabel(pad));
  }));
}

function loopBankBody(track) {
  return el("div", {},
    loopBankGrid(track),
    el("p", { class: "muted hint-small", title: FX_APPROX_NOTE }, "The Loop Bank of the device: click loops to switch them on, several play at once. While ▶ Play or ▶ Project runs, a loop starts or stops at the next boundary of its Quant Size (an outline shows it waiting). A loop group above switches on exactly its loops. Every loop is stretched to the project tempo without a change of pitch; Launch Trigger plays it once. Which loops are on is not saved, as on the device."));
}

// Shows which loops play and which wait, without redrawing the tab; only when something changed
function markLoopBank() {
  const track = currentTrack();
  if (!track || track.type !== "looptrack") return;
  const grid = document.getElementById("loop-bank");
  if (grid) {
    const fresh = loopBankGrid(track);
    if (fresh.innerHTML !== grid.innerHTML) grid.replaceWith(fresh);
  }
  const lane = seqPlayer.lanes.find((l) => l.track === track);
  const pads = proj.padsOpen ? document.getElementById("pads") : null;
  // In the Loops tab the pads of sounding loops light up, as the pads of one-shot tracks do while they play
  const now = audioOut.ctx ? audioOut.ctx.currentTime : 0;
  const sounding = (slot) => {
    const entry = lane && lane.running ? lane.running.get(slot) : null;
    return !!entry && entry.start <= now + 0.01 && (entry.stopAt == null || entry.stopAt > now);
  };
  if (pads && !pads.classList.contains("slices")) [...pads.children].forEach((node, slot) => node.classList.toggle("on", sounding(slot)));
}

function playButton(editable) {
  const single = seqPlayer.playing && !seqPlayer.project;
  return el("button", { class: "primary small seq-play" + (single ? " playing" : ""), disabled: !editable, onclick: () => seqPlayer.toggle(false),
    title: (fxEngine.enabled ? `Plays the sequence with the project's delay and reverb (FX button, top bar).\n\n${FX_APPROX_NOTE}` : "Plays the sequence dry; FX is off in the top bar") + "\n\nSpace plays and stops." },
  single ? "■ Stop" : "▶ Play");
}

function tempoInput() {
  const title = `Tempo of the project, ${TEMPO_MIN} to ${TEMPO_MAX} BPM. Playback here follows it at once; Save to card writes it into the project.`;
  const tempoIn = el("input", { type: "number", min: TEMPO_MIN, max: TEMPO_MAX, step: 1, value: proj.tempo, class: "num", title });
  Object.assign(tempoIn.dataset, { default: String(proj.data.tempo), resetKey: "seq:tempo" });
  tempoIn.addEventListener("change", () => {
    const value = Math.round(Number(tempoIn.value));
    proj.tempo = Number.isFinite(value) && value > 0 ? Math.max(TEMPO_MIN, Math.min(TEMPO_MAX, value)) : proj.data.tempo;
    tempoIn.value = String(proj.tempo);
    renderProjectHead();
  });
  return el("label", { title }, "BPM ", tempoIn);
}

// Transport above the pads: play a sequence of the track while the pads are edited
function renderTransport() {
  const wrap = document.getElementById("proj-transport");
  if (!wrap) return;
  const track = currentTrack();
  if (!seqPlayable(track)) { wrap.replaceChildren(); return; }
  const seq = currentSeq();
  const loops = track.type === "looptrack";
  fill(wrap,
    el("div", { class: "seq-transport-row" },
      playButton(true),
      projectPlayButton(),
      tempoInput(),
      metroButton(),
      loops ? groupTabs(track) : seqTabs(track),
      loops ? null : el("span", { class: "muted hint-small" }, seq && seq.events.length ? `${seq.events.length} notes` : "Empty sequence")));
}

function renderSequencer() {
  renderTransport();
  const wrap = document.getElementById("proj-seq");
  const track = currentTrack();
  if (!wrap || !track) { if (wrap) wrap.replaceChildren(); return; }
  const seq = currentSeq();
  const tabs = seqTabs(track);
  if (track.type === "looptrack") {
    wrap.style.setProperty("--track", TRACK_COLORS[track.position] || "var(--accent)");
    wrap.style.setProperty("--track-ink", TRACK_INK[track.position] || "var(--accent-ink)");
    fill(wrap,
      el("div", { class: "label" }, `Loop bank of track ${track.position + 1}${track.name ? ": " + track.name : ""}`),
      el("div", { class: "seq-settings" }, playButton(true), projectPlayButton(), tempoInput(), metroButton()),
      groupTabs(track),
      loopBankBody(track));
    return;
  }
  const editable = seqEditable(track);
  const settings = seqSettings(seq, editable);
  const body = editable ? stepGrid(track, seq) : el("p", { class: "muted" },
    track.unloaded ? "The track is unloaded. Its sequences go with Save to card; undo brings the track back."
      : seq ? `${seq.events.length} notes. Sequences of ${TRACK_LABELS[track.type] || track.type} tracks cannot be edited here.` : "Empty slot.");
  wrap.style.setProperty("--track", TRACK_COLORS[track.position] || "var(--accent)");
  wrap.style.setProperty("--track-ink", TRACK_INK[track.position] || "var(--accent-ink)");
  fill(wrap,
    el("div", { class: "label" }, `Sequences of track ${track.position + 1}${track.name ? ": " + track.name : ""}`),
    tabs,
    settings,
    body,
    editable ? euclidPanel() : null,
    editable ? humanizePanel() : null,
    editable && !proj.euclid && !proj.human ? eventInspector(track, seq) : null,
    seq && seq.automation ? el("p", { class: "muted hint-small" }, "This sequence has automation. blackbook keeps it as it is; it is not shown or played here.") : null);
}

function seqSettings(seq, editable) {
  const s = seq || { name: `Seq ${proj.slot + 1}`, steplen: 10, stepcount: 16, quant: 1, snap: true };
  const change = (fn) => () => { const target = currentSeq(true); fn(target); markDirty(target); renderSequencer(); };
  const lenSel = el("select", { disabled: !editable || !s.snap, title: s.snap ? "" : "With Snap off the device plays steps of 1/16; Step Len cannot be set, as on the device" }, proj.data.step_lengths.map((l, i) => el("option", { value: i }, l)));
  lenSel.value = String(stepLenOf(s));
  Object.assign(lenSel.dataset, { default: "10", resetKey: `seq:${proj.track}:${proj.slot}:steplen` });
  lenSel.addEventListener("change", change((t) => { t.steplen = Number(lenSel.value); }));
  const quantSel = el("select", { disabled: !editable }, proj.data.quant_sizes.map((l, i) => el("option", { value: i }, l)));
  quantSel.value = String(s.quant);
  Object.assign(quantSel.dataset, { default: "1", resetKey: `seq:${proj.track}:${proj.slot}:quant` });
  quantSel.addEventListener("change", change((t) => { t.quant = Number(quantSel.value); }));
  const open = s.stepcount === 0;
  const countIn = el("input", { type: "number", min: 1, max: 256, value: open ? 16 : s.stepcount, disabled: !editable || open, class: "num" });
  Object.assign(countIn.dataset, { default: "16", resetKey: `seq:${proj.track}:${proj.slot}:stepcount` });
  countIn.addEventListener("change", change((t) => { t.stepcount = Math.max(1, Math.min(256, Math.round(Number(countIn.value) || 16))); }));
  const openBox = el("input", { type: "checkbox", checked: open, disabled: !editable });
  openBox.addEventListener("change", change((t) => { t.stepcount = openBox.checked ? 0 : gridSteps(t); }));
  const snapBox = el("input", { type: "checkbox", checked: s.snap, disabled: !editable });
  snapBox.addEventListener("change", change((t) => setSnap(t, snapBox.checked)));
  const nameIn = el("input", { type: "text", value: s.name, maxlength: 16, disabled: !editable, class: "seq-name" });
  nameIn.addEventListener("change", change((t) => { t.name = nameIn.value.trim() || `Seq ${t.slot + 1}`; }));
  const playBtn = [playButton(editable), projectPlayButton()];
  const timing = seq ? loopTiming(seq) : null;
  let warn = null;
  if (timing && timing.waitQuarters > 1e-9) {
    const fit = QUANT_QUARTERS.findIndex((q) => Math.abs(q - timing.seqQuarters) < 1e-9);
    warn = el("p", { class: "seq-warn" },
      `Quant ${proj.data.quant_sizes[seq.quant]} is longer than the sequence (${fmtQuarters(timing.seqQuarters)}): the device waits ${fmtQuarters(timing.waitQuarters)} before it repeats, and Play here does the same.`,
      editable && fit >= 0 ? el("button", { class: "small", onclick: change((t) => { t.quant = fit; }) }, `Set Quant to ${proj.data.quant_sizes[fit]}`) : null);
  }
  const hidden = seq && seq.stepcount > 0 ? seq.events.filter((e) => e.step >= seq.stepcount).length : 0;
  const hiddenNote = hidden
    ? el("p", { class: "seq-warn muted-warn" },
      `${hidden} ${hidden > 1 ? "notes lie" : "note lies"} beyond step ${seq.stepcount} and do not play.`,
      editable ? el("button", { class: "small", onclick: () => removeHidden() }, "Remove them") : null)
    : null;
  return [el("div", { class: "seq-settings" },
    playBtn,
    tempoInput(),
    metroButton(),
    el("label", {}, "Name ", nameIn),
    el("label", {}, "Step Len ", lenSel),
    el("label", {}, "Steps ", countIn),
    el("label", { class: "check", title: "Open: the sequence grows while recording on the device" }, openBox, "Open"),
    el("label", {}, "Quant ", quantSel),
    el("label", { class: "check", title: "Snap events to the step grid" }, snapBox, "Snap")), warn, hiddenNote];
}

function removeHidden() {
  editEvents((seq) => { seq.events = seq.events.filter((e) => seq.stepcount === 0 || e.step < seq.stepcount); });
}

// ---------- rows of the grid: pads of a one-shot track, notes of a pitched track (piano roll) ----------

// Track types whose sequences address notes: an event's pitch is the MIDI note, chan stays 0. One-shot tracks
// address a pad with chan (pitch 0). Shredder note 36 (C2) plays slice 1; a multisample plays the zone of the note.
const PIANO_TRACKS = new Set(["granslicertrack", "multisamtrack", "slicertrack"]);
const SLICE_BASE_NOTE = 36;
const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);

function isPiano(track) { return !!track && PIANO_TRACKS.has(track.type); }
function seqEditable(track) { return !!track && !track.unloaded && (track.type === "samtrack" || isPiano(track)); }
// Tracks the player can play: sequences of one-shot and pitched tracks, loop groups of loop tracks
function seqPlayable(track) { return !!track && !track.unloaded && (seqEditable(track) || track.type === "looptrack"); }

// The eight loop groups of a loop track as they are now; null groups follow the top row as on the device
function trackLoopGroups(track) {
  const groups = track.groupState !== undefined ? track.groupState : track.groups;
  if (groups) return groups;
  return defaultLoopGroups(Object.fromEntries(trackPads(track).map((p) => [p.slot, p])));
}
function evKey(e) { return isPiano(currentTrack()) ? e.pitch : e.chan; }
function setEvKey(e, key) { if (isPiano(currentTrack())) e.pitch = key; else e.chan = key; }

// The Shredder of a track as it plays: the edited one while the Shredder tab has changes
// The Shredder or Slicer of a track as it plays: both are one WAV with slices
function shredderOfTrack(track) {
  if (!track || (track.type !== "granslicertrack" && track.type !== "slicertrack")) return null;
  return (track.padState && track.padState[0]) || track.pads[0] || null;
}

// The multisample of a track as it plays: the edited one while the Multisample tab has changes
function multisampleOfTrack(track) {
  if (!track || track.type !== "multisamtrack") return null;
  return (track.padState && track.padState[0]) || track.pads[0] || null;
}

// Rows of a multisample: whole octaves from the lowest to the highest root note and every note the sequence holds
function multisampleRows(track, seq) {
  const pad = multisampleOfTrack(track);
  const roots = pad ? pad.zones.map((z) => z.root) : [];
  const pitches = (seq ? seq.events : []).map((e) => e.pitch);
  const all = [...roots, ...pitches];
  let low = all.length ? Math.min(...all) : 48;
  let high = all.length ? Math.max(...all) : 59;
  low = Math.max(0, low - (low % 12));
  high = Math.min(127, high + 11 - (high % 12));
  const rows = [];
  for (let n = high; n >= low; n--) {
    const zones = pad ? pad.zones.filter((z) => z.key_low <= n && n <= z.key_high) : [];
    const sounding = zones.filter((z) => z.source);
    const root = zones.find((z) => z.root === n);
    rows.push({
      key: n, number: noteName(n), sounds: sounding.length > 0, filled: zones.length > 0, black: BLACK_KEYS.has(n % 12),
      name: root ? `root of ${(root.source ? baseName(root.source) : root.filename).replace(/\.wav$/i, "")}` : "",
      title: zones.length
        ? `Note ${n} (${noteName(n)}): ${zones.map((z) => `${z.source ? baseName(z.source) : z.filename + " (missing)"}, velocity ${z.vel_low}-${z.vel_high}`).join("; ")}`
        : `Note ${n} (${noteName(n)}): no zone, silent`,
    });
  }
  return rows;
}

function rowLabel(key) {
  const track = currentTrack();
  if (!isPiano(track)) return `Pad ${padNumber(key)}`;
  if (track.type === "multisamtrack") return noteName(key);
  const slice = key - SLICE_BASE_NOTE;
  const shredder = shredderOfTrack(track);
  const inside = shredder && slice >= 0 && slice < shredderSlices(shredder).length;
  return `${noteName(key)}${inside ? ` · Slice ${slice + 1}` : ""}`;
}

// Rows from top to bottom. Pitched tracks show their sounding notes plus every note the sequence holds,
// highest on top, at least one octave.
function seqRows(track, seq) {
  if (!isPiano(track)) {
    const padBySlot = new Map(trackPads(track).filter((p) => p.source || p.filename).map((p) => [p.slot, p]));
    return PAD_SLOTS.map((slot) => {
      const pad = padBySlot.get(slot);
      return {
        key: slot, number: String(padNumber(slot)), sounds: !!(pad && pad.source), filled: !!pad,
        name: pad ? (pad.filename || "").split("\\").pop().replace(/\.wav$/i, "") : "empty",
        title: pad ? pad.filename : "No sample on this pad",
      };
    });
  }
  if (track.type === "multisamtrack") return multisampleRows(track, seq);
  const shredder = shredderOfTrack(track);
  const count = shredder ? shredderSlices(shredder).length : 0;
  const pitches = (seq ? seq.events : []).map((e) => e.pitch);
  let low = Math.min(SLICE_BASE_NOTE, ...pitches);
  let high = Math.max(SLICE_BASE_NOTE + Math.max(1, count) - 1, ...pitches);
  if (high - low < 11) high = low + 11;
  high = Math.min(127, high);
  const rows = [];
  for (let n = high; n >= low; n--) {
    const slice = n - SLICE_BASE_NOTE;
    const inside = shredder && shredder.source && slice >= 0 && slice < count;
    rows.push({
      key: n, number: noteName(n), sounds: !!inside, filled: !!inside, black: BLACK_KEYS.has(n % 12),
      name: inside ? `Slice ${slice + 1}` : "",
      title: inside ? `Note ${n} (${noteName(n)}) plays slice ${slice + 1}` : `Note ${n} (${noteName(n)}): no slice, silent`,
    });
  }
  return rows;
}

// Plays the note or pad of a row once, for clicks on the row and new notes
function auditionRow(key, velocity) {
  const track = currentTrack();
  if (track.type === "multisamtrack") {
    const pad = multisampleOfTrack(track);
    const zone = zoneFor(pad, key, velocity ?? 100);
    if (!zone) return;
    multisamplePlayer.load(zone.source)
      .then(() => seqPlayer.note(track, key, velocity ?? 100, 0, 0.4))
      .catch((err) => toast(err.message, true));
    return;
  }
  if (isPiano(track)) {
    const shredder = shredderOfTrack(track);
    if (!shredder || !shredder.source) return;
    shredderPlayer.buffer(audioOut.context(), shredder.source)
      .then(() => seqPlayer.note(track, key, velocity, 0, 0.4))
      .catch((err) => toast(err.message, true));
    return;
  }
  const pad = trackPads(track).find((p) => p.slot === key);
  if (pad) seqPlayer.hit(pad, velocity);
}

function stepGrid(track, seq) {
  const steps = seq ? gridSteps(seq) : 16;
  const piano = isPiano(track);
  const rows = seqRows(track, seq);
  proj.rows = rows;
  const grid = el("div", { class: "seq-grid" + (piano ? " piano" : ""), style: `grid-template-columns: 270px repeat(${steps}, 26px)` });
  // Step numbers
  grid.append(el("div", { class: "seq-corner", style: "grid-row:1;grid-column:1" }));
  for (let s = 0; s < steps; s++) {
    grid.append(el("div", { class: "seq-num" + (s % 4 === 0 ? " beat" : ""), style: `grid-row:1;grid-column:${s + 2}` }, s % 4 === 0 ? String(s + 1) : ""));
  }
  const what = piano ? "note" : "pad";
  rows.forEach((info, r) => {
    const row = r + 2;
    const slot = info.key;
    const audible = isAudible(slot);
    const led = info.sounds
      ? el("button", {
        class: "seq-led" + (audible ? "" : " muted"),
        "data-chan": slot,
        title: audible ? `Lights up when the ${what} plays. Click to mute it while listening here, Ctrl+click to hear only this ${what}. Not saved to the card.` : "Muted while listening here. Click to hear it again.",
        onclick: (e) => { e.stopPropagation(); toggleMute(slot, e.ctrlKey || e.metaKey); },
      })
      : el("span", { class: "seq-led none", title: info.title });
    const euIcon = el("button", { class: "seq-eu", title: `Euclidean rhythm for this ${what}`, onclick: (e) => { e.stopPropagation(); openEuclid(slot); } });
    euIcon.innerHTML = EUCLID_ICON;
    const huIcon = el("button", { class: "seq-eu seq-hu", title: `Humanize this ${what}: vary velocity and timing`, onclick: (e) => { e.stopPropagation(); openHumanize(slot); } });
    huIcon.innerHTML = HUMANIZE_ICON;
    grid.append(el("div", { class: "seq-pad" + (info.filled ? "" : " empty") + (info.black ? " black" : "") + (audible ? "" : " muted") + (proj.euclid && proj.euclid.chan === slot ? " euclid" : "") + (proj.human && proj.human.chan === slot ? " human" : ""), style: `grid-row:${row};grid-column:1`, title: info.title,
      onclick: () => {
        proj.lane = slot;
        if (proj.selected && evKey(proj.selected) !== slot) selectOnly(null);
        if (info.sounds) auditionRow(slot, 100);
        renderSequencer();
      },
      oncontextmenu: (e) => { e.preventDefault(); rowMenu(e, slot); } },
      led,
      euIcon,
      huIcon,
      // Piano roll: the note name on a key, white or black as on a keyboard, the slice name after it
      piano ? el("span", { class: "seq-key" + (info.black ? " black" : "") }, info.number) : el("b", {}, info.number),
      piano ? null : " ",
      el("span", { class: "seq-pad-name" }, info.name),
      el("span", { class: "seq-nudge" },
        el("button", { title: `Move the notes of this ${what} 1 offset (10 ticks) earlier`, onclick: (e) => { e.stopPropagation(); shiftRowOffset(slot, -OFFSET_UNIT); } }, "<"),
        el("button", { title: `Move the notes of this ${what} 1 offset (10 ticks) later`, onclick: (e) => { e.stopPropagation(); shiftRowOffset(slot, OFFSET_UNIT); } }, ">"))));
    for (let s = 0; s < steps; s++) {
      grid.append(el("div", {
        class: "seq-cell" + (Math.floor(s / 4) % 2 ? " odd" : "") + (info.black ? " black" : ""),
        style: `grid-row:${row};grid-column:${s + 2}`,
        onpointerdown: (e) => paint(e, grid, steps),
      }));
    }
  });
  if (seq) {
    for (const ev of seq.events) {
      const r = rows.findIndex((row) => row.key === evKey(ev));
      if (r < 0 || ev.step >= steps) continue;
      const span = Math.max(1, Math.min(ev.lencount || 1, steps - ev.step));
      const vel = ev.velocity ?? 100;
      const offTicks = ev.strtks - ev.step * TICKS;
      const width = ev.lencount === 0 ? Math.max(6, (ev.lentks / TICKS) * CELL_PITCH - 2) : null;
      const node = el("div", {
        class: "seq-ev" + (proj.sel.has(ev) ? " selected" : "") + (ev.prob < 100 ? " prob" : ""),
        style: `grid-row:${r + 2};grid-column:${ev.step + 2} / span ${span};opacity:${0.35 + 0.65 * vel / 127};transform:translateX(${(offTicks / TICKS) * CELL_PITCH}px)` + (width ? `;width:${width}px` : ""),
        title: `${rowLabel(evKey(ev))}, step ${ev.step + 1}, velocity ${vel}, prob ${ev.prob < 100 ? ev.prob + "%" : "always"}, offset ${Math.round(offTicks / OFFSET_UNIT)}, length ${ev.lencount || ev.lentks + " ticks"}. Drag to move, drag the right edge to change the length.`,
      });
      node.addEventListener("pointerdown", (e) => {
        if (e.button === 2) { paint(e, grid, steps); return; }
        const box = node.getBoundingClientRect();
        if (ev.lencount > 0 && e.clientX > box.right - 7) resizeEvent(e, ev, node, steps, seq);
        else dragEvent(e, ev, node, steps, seq);
      });
      node.evRef = ev;
      grid.append(node);
    }
  }
  const head = el("div", { class: "seq-playhead", id: "seq-playhead", style: `grid-row:1 / span ${rows.length + 1};grid-column:2`, hidden: true });
  grid.append(head);
  grid.addEventListener("contextmenu", (e) => e.preventDefault());
  const nudgeSel = el("select", { title: "Grid for dragging notes sideways" }, NUDGE.map((n, i) => el("option", { value: i }, n.label)));
  nudgeSel.value = String(proj.nudge);
  Object.assign(nudgeSel.dataset, { default: "0", resetKey: "seq:nudge" });
  nudgeSel.addEventListener("change", () => {
    proj.nudge = Number(nudgeSel.value);
    saveProjectPrefs(proj.name, { nudge: proj.nudge });
  });
  const [low, high] = offsetLimits(seq);
  return el("div", {},
    el("div", { class: "seq-toolbar" },
      el("label", { title: "Grid for dragging notes sideways. It only affects dragging here, not the file or the Snap setting of the sequence" }, "Drag grid ", nudgeSel),
      el("button", { class: "small seq-more", title: "Sequence tools: copy, paste, clear, humanize, quantize", onclick: (e) => seqMenu(e) }, "⋯"),
      el("span", { class: "muted hint-small" }, `Offset ${low / OFFSET_UNIT} to +${high / OFFSET_UNIT} as on the device (10 ticks each, a step has ${TICKS}).` + (seq && seq.snap ? " Snap off allows -48, half a step, as with notes recorded on the device." : ""))),
    el("div", { class: "seq-grid-wrap" }, grid, velocityLane(seq, steps)),
    el("p", { class: "muted hint-small" }, piano && track.type === "multisamtrack"
      ? "Piano roll: one row per note, highest on top; each note plays the zone whose key and velocity ranges hold it, shifted from the zone's root note. Rows of notes without a zone are dimmed. Click or drag over empty cells to add notes, drag with the right mouse button to remove them. Click a note to select it, click it again to remove it, drag it to move it in time or to another note, drag its right edge to change its length. Ctrl+click or Shift+drag selects several notes: the fields below change all of them, dragging moves them together, the arrow keys move them by one offset (Shift: one step), Ctrl+C, Ctrl+X, Ctrl+V copy, cut and paste them, Delete removes them. < and > after a row name move the notes of that row by one offset. Right-click a note name for row tools, ⋯ for sequence tools. Space plays and stops. Launch Gate ends a note with its length, Trigger plays the zone to its end, Toggle plays until the same note comes again; Loop repeats the loop of the zone while the note is held; Poly sets how many notes sound at once. Changes in the Multisample tab are heard while it plays."
      : piano && track.type === "slicertrack"
      ? "Piano roll: one row per note, highest on top; C2 (note 36) plays slice 1, every note up the next slice. Click or drag over empty cells to add notes, drag with the right mouse button to remove them. Click a note to select it, click it again to remove it, drag it to move it in time or to another note, drag its right edge to change its length. Ctrl+click or Shift+drag selects several notes: the fields below change all of them, dragging moves them together, the arrow keys move them by one offset (Shift: one step), Ctrl+C, Ctrl+X, Ctrl+V copy, cut and paste them, Delete removes them. < and > after a row name move the notes of that row by one offset. Right-click a note name for row tools, ⋯ for sequence tools. Space plays and stops. Playback plays each slice with the Slicer's settings: Quant delays a note to the next point of its grid, Seq moves on to another slice with every note, Launch Gate ends a slice with the note, Trigger plays it to its end, Toggle until the next note, Loop repeats it, Sync stretches the WAV to the tempo. Changes in the Slicer tab are heard while it plays."
      : piano
      ? "Piano roll: one row per note, highest on top; C2 (note 36) plays slice 1, every note up the next slice. Click or drag over empty cells to add notes, drag with the right mouse button to remove them. Click a note to select it, click it again to remove it, drag it to move it in time or to another note, drag its right edge to change its length. Ctrl+click or Shift+drag selects several notes: the fields below change all of them, dragging moves them together, the arrow keys move them by one offset (Shift: one step), Ctrl+C, Ctrl+X, Ctrl+V copy, cut and paste them, Delete removes them. < and > after a row name move the notes of that row by one offset. Right-click a note name for row tools, ⋯ for sequence tools. Space plays and stops. Playback runs each slice through the grain engine with the Shredder's settings; Launch Gate ends a slice with the note, Trigger plays it to its end, Toggle plays until the next note switches it off, Poly Mono cuts the slice before. Changes in the Shredder tab are heard while it plays."
      : "Click or drag over empty cells to add notes, drag with the right mouse button to remove them. Click a note to select it, click it again to remove it, drag it to move it, drag its right edge to change its length. Ctrl+click or Shift+drag selects several notes: the fields below change all of them, dragging moves them together, the arrow keys move them by one offset (Shift: one step), Ctrl+C, Ctrl+X, Ctrl+V copy, cut and paste them, Delete removes them. < and > after a row name move the notes of that row by one offset. Right-click a pad name for row tools, ⋯ for sequence tools. Space plays and stops. Playback follows step length, velocity, probability, offset and the pad's level, pitch, pan, start and length; swing and choke groups are approximated; filter, drive, envelope, delay and reverb are an approximation of the device."));
}

// ---------- painting, velocity lane, tools ----------

// Cell under the pointer from the grid geometry, so painting works while the grid is redrawn
function cellAt(grid, x, y, steps) {
  const box = grid.getBoundingClientRect();
  const first = grid.querySelector(".seq-cell").getBoundingClientRect();
  const step = Math.floor((x - first.left) / CELL_PITCH);
  const row = Math.floor((y - first.top) / ROW_PITCH);
  const rows = proj.rows || [];
  if (x < box.left || step < 0 || step >= steps || row < 0 || row >= rows.length) return null;
  return { chan: rows[row].key, step };
}

// Left button paints notes into empty cells, right button removes notes
function paint(down, grid, steps) {
  if (down.button !== 0 && down.button !== 2) return;
  down.preventDefault();
  down.stopPropagation();
  if (down.button === 0 && down.shiftKey) { marquee(down, grid, steps); return; }
  const erase = down.button === 2;
  const seq = currentSeq(true);
  const done = new Set();
  let changed = false;
  proj.batch = true;
  const at = (e) => {
    const cell = cellAt(document.querySelector("#proj-seq .seq-grid") || grid, e.clientX, e.clientY, steps);
    if (!cell) return;
    const key = `${cell.chan}:${cell.step}`;
    if (done.has(key)) return;
    done.add(key);
    const here = seq.events.filter((ev) => evKey(ev) === cell.chan && ev.step === cell.step);
    if (erase) {
      if (!here.length) return;
      seq.events = seq.events.filter((ev) => !here.includes(ev));
      for (const ev of here) proj.sel.delete(ev);
      if (here.includes(proj.selected)) selectOnly(null);
      changed = true;
      renderSequencer();
    } else if (!here.length) {
      addEvent(cell.chan, cell.step, done.size > 1);
      changed = true;
    }
  };
  at(down);
  const up = () => {
    window.removeEventListener("pointermove", at);
    window.removeEventListener("pointerup", up);
    proj.batch = false;
    if (changed) markDirty(seq);
  };
  window.addEventListener("pointermove", at);
  window.addEventListener("pointerup", up);
}

function laneChan(seq) {
  if (proj.lane != null) return proj.lane;
  const first = seq && seq.events.find(() => true);
  if (first) return evKey(first);
  const track = currentTrack();
  if (track && track.type === "multisamtrack") {
    const pad = multisampleOfTrack(track);
    return pad && pad.zones.length ? pad.zones[0].root : 60;
  }
  // Pad 1 (top left) is celldisppos 0
  return isPiano(track) ? SLICE_BASE_NOTE : 0;
}

// Velocity of the notes of one pad as bars under the grid; drag to draw
function velocityLane(seq, steps) {
  const chan = laneChan(seq);
  const lane = el("div", { class: "seq-lane", style: `grid-template-columns: 270px repeat(${steps}, 26px)` },
    el("div", { class: "seq-lane-label", title: "Click a row name or a note to show its velocity here" }, el("span", {}, "Velocity"), el("b", {}, rowLabel(chan))));
  const bars = [];
  for (let s = 0; s < steps; s++) {
    const evs = seq ? seq.events.filter((e) => evKey(e) === chan && e.step === s) : [];
    const bar = el("i", { style: `height:${evs.length ? ((evs[0].velocity ?? 100) / 127) * 100 : 0}%` });
    bars.push({ bar, evs });
    lane.append(el("div", { class: "seq-lane-cell" + (evs.length ? " has" : ""), title: evs.length ? `Step ${s + 1}: velocity ${evs[0].velocity ?? 100}` : "" }, bar));
  }
  lane.addEventListener("pointerdown", (down) => {
    if (down.button !== 0 || !seq) return;
    down.preventDefault();
    let changed = false;
    const at = (e) => {
      const cells = lane.querySelectorAll(".seq-lane-cell");
      const box = cells[0].getBoundingClientRect();
      const s = Math.floor((e.clientX - box.left) / CELL_PITCH);
      if (s < 0 || s >= steps || !bars[s].evs.length) return;
      const cellBox = cells[s].getBoundingClientRect();
      const v = Math.max(1, Math.min(127, Math.round(((cellBox.bottom - e.clientY) / cellBox.height) * 127)));
      for (const ev of bars[s].evs) ev.velocity = v;
      bars[s].bar.style.height = `${(v / 127) * 100}%`;
      changed = true;
    };
    at(down);
    const up = () => {
      window.removeEventListener("pointermove", at);
      window.removeEventListener("pointerup", up);
      if (changed) { markDirty(seq); renderSequencer(); }
    };
    window.addEventListener("pointermove", at);
    window.addEventListener("pointerup", up);
  });
  return lane;
}

// Small popup menu at the pointer
function showMenu(ev, items) {
  document.querySelectorAll(".seq-menu").forEach((m) => m.remove());
  const menu = el("div", { class: "seq-menu" }, items.map((item) => item === "-"
    ? el("hr")
    : el("button", { disabled: item.disabled || false, onclick: () => { close(); item.run(); } }, item.label)));
  document.body.append(menu);
  const x = Math.min(ev.clientX, window.innerWidth - menu.offsetWidth - 8);
  const y = Math.min(ev.clientY, window.innerHeight - menu.offsetHeight - 8);
  Object.assign(menu.style, { left: `${x}px`, top: `${y}px` });
  const outside = (e) => { if (!menu.contains(e.target)) close(); };
  const key = (e) => { if (e.key === "Escape") close(); };
  function close() {
    menu.remove();
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", key, true);
  }
  setTimeout(() => {
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", key, true);
  });
}

function editEvents(fn) {
  const seq = currentSeq(true);
  fn(seq, gridSteps(seq));
  selectOnly(null);
  markDirty(seq);
  renderSequencer();
}

// amount 1 to 10: velocity varies by up to 2.4 per step of amount, the offset by up to one unit per step
function humanize(events, seq, steps, amount = seqPrefs().humanize ?? 5) {
  const [low, high] = offsetLimits(seq);
  for (const e of events) {
    e.velocity = Math.max(1, Math.min(127, (e.velocity ?? 100) + Math.round((Math.random() - 0.5) * 4.8 * amount)));
    const off = e.strtks - e.step * TICKS + Math.round((Math.random() - 0.5) * 2 * amount) * OFFSET_UNIT;
    placeEvent(e, e.step * TICKS + Math.max(low, Math.min(high, off)), steps, seq);
  }
}

function quantize(events) {
  for (const e of events) { e.strtks = e.step * TICKS; e.offset = 0; }
}

// Notes of a pad within the visible steps. Notes beyond a shortened step count stay untouched by the tools.
function inRow(e, chan, steps) { return evKey(e) === chan && e.step < steps; }
function visible(events, steps) { return events.filter((e) => e.step < steps); }

function shiftRow(chan, by) {
  editEvents((seq, steps) => {
    for (const e of seq.events.filter((x) => inRow(x, chan, steps))) {
      const off = e.strtks - e.step * TICKS;
      e.step = (e.step + by + steps) % steps;
      e.strtks = Math.max(0, e.step * TICKS + off);
    }
  });
}

function rowMenu(ev, chan) {
  const seq = currentSeq(true);
  const steps = gridSteps(seq);
  const row = () => seq.events.filter((e) => inRow(e, chan, steps));
  showMenu(ev, [
    { label: `${rowLabel(chan)}: shift left`, run: () => shiftRow(chan, -1) },
    { label: "Shift right", run: () => shiftRow(chan, 1) },
    "-",
    { label: "Copy row", run: () => { proj.rowClip = row().map((e) => ({ ...e, extra: { ...e.extra } })); toast("Row copied"); } },
    { label: "Paste row", disabled: !proj.rowClip, run: () => editEvents((s, n) => {
      s.events = s.events.filter((e) => !inRow(e, chan, n)).concat(proj.rowClip.filter((e) => e.step < n).map((e) => {
        const copy = { ...e, extra: { ...e.extra } };
        setEvKey(copy, chan);
        return copy;
      }));
    }) },
    { label: "Clear row", run: () => editEvents((s, n) => { s.events = s.events.filter((e) => !inRow(e, chan, n)); }) },
    "-",
    { label: "Humanize row ...", run: () => openHumanize(chan) },
    { label: "Quantize row", run: () => editEvents((s, n) => quantize(s.events.filter((e) => inRow(e, chan, n)))) },
  ]);
}

function seqMenu(ev) {
  showMenu(ev, [
    { label: "Copy sequence", run: () => {
      const seq = currentSeq(true);
      proj.seqClip = { steplen: seq.steplen, stepcount: seq.stepcount, quant: seq.quant, snap: seq.snap, events: seq.events.map((e) => ({ ...e, extra: { ...e.extra } })) };
      toast("Sequence copied");
    } },
    { label: "Paste sequence", disabled: !proj.seqClip, run: () => editEvents((s) => {
      Object.assign(s, { steplen: proj.seqClip.steplen, stepcount: proj.seqClip.stepcount, quant: proj.seqClip.quant, snap: proj.seqClip.snap });
      s.events = proj.seqClip.events.map((e) => ({ ...e, extra: { ...e.extra } }));
    }) },
    { label: "Clear sequence", run: () => editEvents((s) => { s.events = []; }) },
    { label: "Remove notes beyond the last step", run: () => removeHidden() },
    "-",
    { label: `Humanize all ${isPiano(currentTrack()) ? "notes" : "pads"} (intensity ${seqPrefs().humanize ?? 5})`, run: () => editEvents((s, steps) => humanize(visible(s.events, steps), s, steps)) },
    { label: "Quantize: offsets to 0", run: () => editEvents((s, steps) => quantize(visible(s.events, steps))) },
  ]);
}

// Metronome for listening here, remembered in this browser
function seqPrefs() {
  try { return JSON.parse(localStorage.getItem("blackbook-seq") || "{}"); } catch (_) { return {}; }
}

function setSeqPref(values) {
  try { localStorage.setItem("blackbook-seq", JSON.stringify({ ...seqPrefs(), ...values })); } catch (_) { /* per page only */ }
}

function metroButton() {
  const prefs = seqPrefs();
  const on = !!prefs.metronome;
  const btn = el("button", { class: "small seq-metro" + (on ? " active" : ""), title: on ? "Metronome on (listening here only)" : "Metronome off" });
  btn.innerHTML = META_ICONS.metronome;
  btn.addEventListener("click", () => { setSeqPref({ metronome: !on }); renderSequencer(); });
  const vol = el("input", { type: "range", min: 0, max: 100, step: 1, value: prefs.metroVolume ?? 70, class: "seq-metro-vol" + (on ? "" : " off"), title: "Metronome volume" });
  Object.assign(vol.dataset, { default: "70", resetKey: "seq:metrovol" });
  vol.addEventListener("input", () => setSeqPref({ metroVolume: Number(vol.value) }));
  return el("span", { class: "seq-metro-group" }, btn, vol);
}

// Space plays and stops the sequencer when the Sequences or the Pads tab is open
document.addEventListener("keydown", (ev) => {
  if (ev.key !== " " || ev.repeat || document.querySelector("dialog[open]")) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(ev.target.tagName)) return;
  if (!document.getElementById("view-projects").classList.contains("active") || !["seq", "pads"].includes(proj.tab) || !proj.data) return;
  if (!ev.shiftKey && !seqPlayable(currentTrack())) return;
  ev.preventDefault();
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  // Space plays the track shown, Shift+Space the whole project; either stops what plays
  if (seqPlayer.playing) { seqPlayer.stop(); renderSequencer(); return; }
  seqPlayer.toggle(ev.shiftKey);
});

// A new note on a row: a pad (chan) on one-shot tracks, a pitch on pitched tracks
function newEvent(key, step, velocity, lencount = 1) {
  const ev = { step, chan: 0, offset: 0, strtks: step * TICKS, pitch: 0, lencount, lentks: lencount * TICKS, velocity, prob: 100, type: "note", extra: {} };
  setEvKey(ev, key);
  return ev;
}

function addEvent(chan, step, quiet = false) {
  const seq = currentSeq(true);
  const last = proj.selected;
  // A pitched note takes the length of the note selected before, so a melody can be drawn in one length
  const length = isPiano(currentTrack()) && last && last.lencount > 0 ? last.lencount : 1;
  const ev = newEvent(chan, step, last ? (last.velocity ?? 100) : 100, length);
  seq.events.push(ev);
  selectOnly(ev);
  proj.lane = chan;
  markDirty(seq);
  if (!seqPlayer.playing && !quiet) auditionRow(chan, ev.velocity);
  renderSequencer();
}

// Drag on the right edge of a note: its length in steps
function resizeEvent(down, ev, node, steps, seq) {
  down.stopPropagation();
  down.preventDefault();
  const startLength = ev.lencount;
  let changed = false;
  const move = (e) => {
    const length = Math.max(1, Math.min(steps - ev.step, startLength + Math.round((e.clientX - down.clientX) / CELL_PITCH)));
    if (length === ev.lencount) return;
    ev.lencount = length;
    ev.lentks = length * TICKS;
    node.style.gridColumn = `${ev.step + 2} / span ${length}`;
    changed = true;
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    focusEvent(ev);
    if (changed) markDirty(seq);
    renderSequencer();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// Drag a note: in time and to another row. A selected note takes the other selected notes with it.
// A click without moving selects it; with Ctrl or Shift it joins or leaves the selection.
function dragEvent(down, ev, node, steps, seq) {
  if (down.button !== 0) return;
  down.stopPropagation();
  const rows = proj.rows || [];
  const rowOf = (e) => rows.findIndex((row) => row.key === evKey(e));
  const group = proj.sel.has(ev) && proj.sel.size > 1 ? selEvents(seq) : [ev];
  const start = group.map((e) => ({ e, ticks: e.strtks, row: rowOf(e) }));
  const maxAbs = (steps - 1) * TICKS + offsetLimits(seq)[1];
  const lowTicks = Math.min(...start.map((x) => x.ticks));
  const highTicks = Math.max(...start.map((x) => x.ticks));
  const lowRow = Math.min(...start.map((x) => x.row));
  const highRow = Math.max(...start.map((x) => x.row));
  const nodes = new Map([...document.querySelectorAll("#proj-seq .seq-ev")].map((n) => [n.evRef, n]));
  let moved = false;
  const move = (e) => {
    const dx = e.clientX - down.clientX;
    const dy = e.clientY - down.clientY;
    if (!moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
    moved = true;
    const grid = NUDGE[proj.nudge].ticks;
    const delta = Math.max(-lowTicks, Math.min(maxAbs - highTicks, Math.round(((dx / CELL_PITCH) * TICKS) / grid) * grid));
    const dRow = Math.max(-lowRow, Math.min(rows.length - 1 - highRow, Math.round(dy / ROW_PITCH)));
    for (const x of start) {
      placeEvent(x.e, x.ticks + delta, steps, seq);
      if (x.row >= 0) setEvKey(x.e, rows[x.row + dRow].key);
      const n = nodes.get(x.e) || (x.e === ev ? node : null);
      if (!n) continue;
      const span = Math.max(1, Math.min(x.e.lencount || 1, steps - x.e.step));
      n.style.gridRow = String(x.row + dRow + 2);
      n.style.gridColumn = `${x.e.step + 2} / span ${span}`;
      n.style.transform = `translateX(${((x.e.strtks - x.e.step * TICKS) / TICKS) * CELL_PITCH}px)`;
    }
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moved) { clickEvent(ev, down.ctrlKey || down.metaKey || down.shiftKey); return; }
    focusEvent(ev);
    markDirty(seq);
    renderSequencer();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// ---------- selection of several notes, moving, copy and paste ----------

function selectOnly(ev) {
  proj.sel = new Set(ev ? [ev] : []);
  proj.selected = ev || null;
}

// Makes ev the note of the velocity lane; a note outside the selection becomes the only one selected
function focusEvent(ev) {
  if (proj.sel.has(ev)) proj.selected = ev;
  else selectOnly(ev);
}

function selEvents(seq) { return seq ? seq.events.filter((e) => proj.sel.has(e)) : []; }

// Shift+drag over the grid: a rectangle that selects the notes whose start lies in it
function marquee(down, grid, steps) {
  const seq = currentSeq();
  const box = el("div", { class: "seq-marquee" });
  document.body.append(box);
  const base = new Set(down.ctrlKey || down.metaKey ? proj.sel : []);
  const startCell = cellAt(grid, down.clientX, down.clientY, steps);
  const rowIndex = (key) => (proj.rows || []).findIndex((r) => r.key === key);
  const at = (e) => {
    const x0 = Math.min(down.clientX, e.clientX);
    const y0 = Math.min(down.clientY, e.clientY);
    Object.assign(box.style, { left: `${x0}px`, top: `${y0}px`, width: `${Math.abs(e.clientX - down.clientX)}px`, height: `${Math.abs(e.clientY - down.clientY)}px` });
    const first = grid.querySelector(".seq-cell").getBoundingClientRect();
    const clampStep = (x) => Math.max(0, Math.min(steps - 1, Math.floor((x - first.left) / CELL_PITCH)));
    const clampRow = (y) => Math.max(0, Math.min((proj.rows || []).length - 1, Math.floor((y - first.top) / ROW_PITCH)));
    const s0 = clampStep(Math.min(down.clientX, e.clientX));
    const s1 = clampStep(Math.max(down.clientX, e.clientX));
    const r0 = clampRow(Math.min(down.clientY, e.clientY));
    const r1 = clampRow(Math.max(down.clientY, e.clientY));
    proj.sel = new Set(base);
    for (const ev of seq ? seq.events : []) {
      const r = rowIndex(evKey(ev));
      if (ev.step >= s0 && ev.step <= s1 && r >= r0 && r <= r1) proj.sel.add(ev);
    }
    grid.querySelectorAll(".seq-ev").forEach((n) => n.classList.toggle("selected", proj.sel.has(n.evRef)));
  };
  if (startCell) at(down);
  const up = () => {
    window.removeEventListener("pointermove", at);
    window.removeEventListener("pointerup", up);
    box.remove();
    const evs = selEvents(seq);
    proj.selected = evs.includes(proj.selected) ? proj.selected : evs[0] || null;
    if (proj.selected) proj.lane = evKey(proj.selected);
    renderSequencer();
  };
  window.addEventListener("pointermove", at);
  window.addEventListener("pointerup", up);
}

// Moves notes by ticks, all or none: a note cannot go before step 1 or past the last offset of the last step
function moveEvents(events, delta) {
  const seq = currentSeq();
  if (!seq || !events.length) return false;
  const steps = gridSteps(seq);
  const maxAbs = (steps - 1) * TICKS + offsetLimits(seq)[1];
  const blocked = events.find((e) => e.strtks + delta < 0 || e.strtks + delta > maxAbs);
  if (blocked) {
    toast(delta < 0
      ? `A note on step ${blocked.step + 1} cannot move earlier: step 1 has no negative offset.`
      : `A note on step ${blocked.step + 1} cannot move later: the offset of the last step ends at +${offsetLimits(seq)[1] / OFFSET_UNIT}.`, true);
    return false;
  }
  for (const e of events) placeEvent(e, e.strtks + delta, steps, seq);
  markDirty(seq);
  renderSequencer();
  return true;
}

function shiftRowOffset(key, delta) {
  const seq = currentSeq();
  if (!seq) return;
  const steps = gridSteps(seq);
  moveEvents(seq.events.filter((e) => inRow(e, key, steps)), delta);
}

function removeSelected() {
  const seq = currentSeq();
  const evs = selEvents(seq);
  if (!evs.length) return;
  seq.events = seq.events.filter((e) => !proj.sel.has(e));
  selectOnly(null);
  markDirty(seq);
  renderSequencer();
}

const BEAT_STEPS = 4;
function noteEnd(e) { return e.step + Math.max(1, e.lencount || 1); }

// The copied notes with all their values; they paste into any sequence of a track with the same kind of rows
function copySelected(cut) {
  const seq = currentSeq();
  const evs = selEvents(seq);
  if (!evs.length) return;
  proj.noteClip = { piano: isPiano(currentTrack()), events: evs.map((e) => ({ ...e, extra: { ...e.extra } })) };
  if (cut) removeSelected();
  toast(`${evs.length} ${evs.length > 1 ? "notes" : "note"} ${cut ? "cut" : "copied"}`);
}

// Paste: with notes selected right after them, on the next beat; without a selection at the copied
// positions. Notes on the same row and step are replaced, notes past the last step are left out.
function pasteNotes() {
  const clip = proj.noteClip;
  if (!clip) return;
  const track = currentTrack();
  if (clip.piano !== isPiano(track)) {
    toast(clip.piano ? "These notes come from a piano roll and do not fit the pads of this track." : "These notes come from pads and do not fit the piano roll of this track.", true);
    return;
  }
  const seq = currentSeq(true);
  const steps = gridSteps(seq);
  const sel = selEvents(seq);
  let shift = 0;
  if (sel.length) {
    const end = Math.max(...sel.map(noteEnd));
    const first = Math.min(...clip.events.map((e) => e.step));
    shift = Math.ceil(end / BEAT_STEPS) * BEAT_STEPS - Math.floor(first / BEAT_STEPS) * BEAT_STEPS;
  }
  const fresh = [];
  for (const e of clip.events) {
    const copy = { ...e, extra: { ...e.extra } };
    if (e.step + shift >= steps) continue;
    copy.step = e.step + shift;
    copy.strtks = e.strtks + shift * TICKS;
    fresh.push(copy);
  }
  const left = clip.events.length - fresh.length;
  if (!fresh.length) { toast("The notes would lie past the last step.", true); return; }
  const taken = new Set(fresh.map((e) => `${evKey(e)}:${e.step}`));
  seq.events = seq.events.filter((e) => !taken.has(`${evKey(e)}:${e.step}`)).concat(fresh);
  proj.sel = new Set(fresh);
  proj.selected = fresh[0];
  proj.lane = evKey(fresh[0]);
  markDirty(seq);
  renderSequencer();
  if (left) toast(`${left} ${left > 1 ? "notes lie" : "note lies"} past the last step and ${left > 1 ? "were" : "was"} left out.`);
}

// Keys of the note grid: arrows move the selection by one offset (Shift: one step), Ctrl+A selects all,
// Ctrl+C, Ctrl+X, Ctrl+V copy, cut and paste, Delete removes
document.addEventListener("keydown", (ev) => {
  if (!proj.data || proj.tab !== "seq" || ev.altKey || document.querySelector("dialog[open]")) return;
  if (!document.getElementById("view-projects").classList.contains("active")) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(ev.target.tagName) || ev.target.isContentEditable) return;
  const track = currentTrack();
  if (!seqEditable(track) || proj.euclid || proj.human) return;
  const seq = currentSeq();
  const ctrl = ev.ctrlKey || ev.metaKey;
  const key = ev.key.toLowerCase();
  if ((ev.key === "ArrowLeft" || ev.key === "ArrowRight") && !ctrl) {
    const evs = selEvents(seq);
    if (!evs.length) return;
    ev.preventDefault();
    const dir = ev.key === "ArrowLeft" ? -1 : 1;
    moveEvents(evs, dir * (ev.shiftKey ? TICKS : OFFSET_UNIT));
  } else if ((ev.key === "Delete" || ev.key === "Backspace") && !ctrl) {
    if (!selEvents(seq).length) return;
    ev.preventDefault();
    removeSelected();
  } else if (ctrl && key === "a") {
    if (!seq) return;
    ev.preventDefault();
    proj.sel = new Set(visible(seq.events, gridSteps(seq)));
    proj.selected = selEvents(seq)[0] || null;
    renderSequencer();
  } else if (ctrl && (key === "c" || key === "x")) {
    if (!selEvents(seq).length) return;
    ev.preventDefault();
    copySelected(key === "x");
  } else if (ctrl && key === "v") {
    if (!proj.noteClip) return;
    ev.preventDefault();
    pasteNotes();
  }
});

// Euclidean rhythm: hits spread as evenly as possible over length steps, shifted by rotate
function euclidPattern(hits, length, rotate) {
  const pattern = [];
  for (let i = 0; i < length; i++) {
    const j = (((i - rotate) % length) + length) % length;
    pattern.push(hits > 0 && (j * hits) % length < hits);
  }
  return pattern;
}

// Last Euclid settings per track, sequence and pad, so every pad keeps its own
const euclidMemory = new Map();

function openEuclid(chan) {
  if (proj.human) closeHumanize(true);
  // Another pad's open panel stays as it is; its notes only changed if a value was touched
  if (proj.euclid) {
    if (proj.euclid.chan === chan) { closeEuclid(true); return; }
    proj.euclid = null;
  }
  const seq = currentSeq(true);
  const steps = gridSteps(seq);
  const existing = seq.events.filter((e) => inRow(e, chan, steps));
  const key = `${proj.name}:${proj.track}:${proj.slot}:${chan}`;
  selectOnly(null);
  const remembered = euclidMemory.get(key);
  proj.euclid = {
    key,
    chan,
    hits: remembered ? remembered.hits : 4,
    length: remembered ? Math.min(remembered.length, steps) : Math.min(16, steps),
    rotate: remembered ? remembered.rotate : 0,
    velocity: remembered ? remembered.velocity : (existing[0] ? (existing[0].velocity ?? 100) : 100),
    touched: false,
    before: existing.map((e) => ({ ...e })),
    undo: undoMark(seq),
  };
  renderSequencer();
}

// Undo position, dirty flags of the project and the sequence before a panel that previews its changes
function undoMark(seq) {
  return { pos: proj.history ? proj.histPos : null, dirty: proj.dirty, changed: !!seq.changed };
}

// Cancel of such a panel: the steps it added leave the undo history, the flags are as before
function undoBack(seq, mark) {
  if (mark.pos != null && proj.history) {
    proj.history.splice(mark.pos + 1);
    proj.histPos = mark.pos;
  }
  proj.dirty = mark.dirty;
  seq.changed = mark.changed;
  renderProjectHead();
}

function applyEuclid() {
  const eu = proj.euclid;
  eu.touched = true;
  euclidMemory.set(eu.key, { hits: eu.hits, length: eu.length, rotate: eu.rotate, velocity: eu.velocity });
  const seq = currentSeq(true);
  const steps = gridSteps(seq);
  seq.events = seq.events.filter((e) => !inRow(e, eu.chan, steps));
  const pattern = euclidPattern(eu.hits, eu.length, eu.rotate);
  for (let s = 0; s < steps; s++) {
    if (!pattern[s % eu.length]) continue;
    seq.events.push(newEvent(eu.chan, s, eu.velocity));
  }
  selectOnly(null);
  markDirty(seq);
  renderSequencer();
}

function closeEuclid(keep) {
  const eu = proj.euclid;
  if (!keep && eu) {
    const seq = currentSeq(true);
    seq.events = seq.events.filter((e) => !inRow(e, eu.chan, gridSteps(seq))).concat(eu.before);
    undoBack(seq, eu.undo);
  }
  proj.euclid = null;
  renderSequencer();
}

// Common patterns as starting points: hits, length, rotation
const EUCLID_PRESETS = [
  { label: "4/4", hits: 4, length: 16, rotate: 0, title: "Four on the floor: every beat" },
  { label: "Offbeat", hits: 4, length: 16, rotate: 2, title: "Between the beats, like an open hi-hat" },
  { label: "Backbeat", hits: 2, length: 16, rotate: 4, title: "Beats 2 and 4, like a snare" },
  { label: "8ths", hits: 8, length: 16, rotate: 0, title: "Every eighth note" },
  { label: "16ths", hits: 16, length: 16, rotate: 0, title: "Every step" },
  { label: "Tresillo", hits: 3, length: 8, rotate: 0, title: "3 in 8: x..x..x." },
  { label: "Cinquillo", hits: 5, length: 8, rotate: 0, title: "5 in 8: x.x.xx.x" },
  { label: "Bossa", hits: 5, length: 16, rotate: 0, title: "5 in 16" },
  { label: "7 in 16", hits: 7, length: 16, rotate: 0, title: "7 in 16, a busy syncopated line" },
  { label: "Clear", hits: 0, length: 16, rotate: 0, title: "No notes in this row" },
];

function euclidPanel() {
  const eu = proj.euclid;
  if (!eu) return null;
  const seq = currentSeq(true);
  const steps = gridSteps(seq);
  const defaults = { hits: 4, length: Math.min(16, steps), rotate: 0, velocity: 100 };
  const field = (label, key, min, max, title) => {
    const input = el("input", { type: "number", min, max, value: eu[key], class: "num", title });
    Object.assign(input.dataset, { default: String(defaults[key]), resetKey: `euclid:${key}` });
    const apply = () => {
      const v = Math.max(min, Math.min(max, Math.round(Number(input.value))));
      if (Number.isFinite(v)) { eu[key] = v; if (eu.hits > eu.length) eu.hits = eu.length; applyEuclid(); }
    };
    input.addEventListener("change", apply);
    return el("label", { title }, label + " ", input);
  };
  const pattern = euclidPattern(eu.hits, eu.length, eu.rotate);
  const presets = el("div", { class: "eu-presets" }, EUCLID_PRESETS.map((p) => {
    const length = Math.min(p.length, steps);
    const active = eu.touched && eu.hits === Math.min(p.hits, length) && eu.length === length && eu.rotate === p.rotate % length;
    return el("button", {
      class: "small" + (active ? " active" : ""),
      title: p.title,
      onclick: () => { Object.assign(eu, { hits: Math.min(p.hits, length), length, rotate: p.rotate % length }); applyEuclid(); },
    }, p.label);
  }));
  return el("div", { class: "seq-euclid" },
    el("b", {}, `Euclid for ${rowLabel(eu.chan)}`),
    presets,
    field("Hits", "hits", 0, eu.length, "Number of notes in the pattern"),
    field("Length", "length", 1, Math.min(64, steps), "Steps of the pattern; it repeats over the whole sequence"),
    field("Rotate", "rotate", 0, eu.length - 1, "Shifts the pattern to the right"),
    field("Velocity", "velocity", 1, 127, "Velocity of the notes"),
    el("span", { class: "eu-preview" + (eu.touched ? "" : " pending"), title: eu.touched ? "Pattern" : "Preview, the pad's notes change as soon as you change a value" }, pattern.map((on) => el("i", { class: on ? "on" : "" }))),
    eu.touched ? null : el("button", { class: "small", onclick: applyEuclid, title: "Write this pattern into the pad's row" }, "Apply"),
    el("button", { class: "small", onclick: () => closeEuclid(false), title: "Restore the notes this pad had before" }, "Cancel"),
    el("button", { class: "small primary", onclick: () => closeEuclid(true) }, "Done"));
}

// Humanize one pad with an intensity from 1 to 10; every change starts again from the notes it had before
function openHumanize(chan) {
  if (proj.euclid) closeEuclid(true);
  if (proj.human && proj.human.chan === chan) { proj.human = null; renderSequencer(); return; }
  const seq = currentSeq(true);
  selectOnly(null);
  proj.human = { chan, before: seq.events.filter((e) => inRow(e, chan, gridSteps(seq))).map((e) => ({ ...e, extra: { ...e.extra } })), touched: false, undo: undoMark(seq) };
  renderSequencer();
}

function applyHumanize() {
  const h = proj.human;
  const seq = currentSeq(true);
  const fresh = h.before.map((e) => ({ ...e, extra: { ...e.extra } }));
  seq.events = seq.events.filter((e) => !inRow(e, h.chan, gridSteps(seq))).concat(fresh);
  humanize(fresh, seq, gridSteps(seq));
  h.touched = true;
  selectOnly(null);
  markDirty(seq);
  renderSequencer();
}

function closeHumanize(keep) {
  const h = proj.human;
  if (h && !keep && h.touched) {
    const seq = currentSeq(true);
    seq.events = seq.events.filter((e) => !inRow(e, h.chan, gridSteps(seq))).concat(h.before);
    undoBack(seq, h.undo);
    renderSequencer();
  }
  proj.human = null;
  renderSequencer();
}

function humanizePanel() {
  const h = proj.human;
  if (!h) return null;
  const amount = seqPrefs().humanize ?? 5;
  const slider = el("input", { type: "range", min: 1, max: 10, step: 1, value: amount, title: "Intensity" });
  const shown = el("b", { class: "hu-value" }, String(amount));
  Object.assign(slider.dataset, { default: "5", resetKey: "seq:humanize" });
  slider.addEventListener("input", () => { shown.textContent = slider.value; });
  slider.addEventListener("change", () => { setSeqPref({ humanize: Number(slider.value) }); applyHumanize(); });
  return el("div", { class: "seq-euclid seq-human" },
    el("b", {}, `Humanize ${rowLabel(h.chan)}`),
    el("label", { title: `Velocity varies by up to +-${Math.round(2.4 * amount)}, timing by up to +-${amount} offset units` }, "Intensity ", slider, shown),
    el("span", { class: "muted hint-small" }, h.before.length ? `${h.before.length} notes` : "This row has no notes"),
    el("button", { class: "small", disabled: !h.before.length, onclick: applyHumanize, title: "New random variation from the original notes" }, h.touched ? "Again" : "Apply"),
    el("button", { class: "small", onclick: () => closeHumanize(false), title: "Bring back the notes as they were" }, "Cancel"),
    el("button", { class: "small primary", onclick: () => closeHumanize(true) }, "Done"));
}

// Click on a note: select it; a click on the only selected note removes it. With toggle it joins or
// leaves the selection.
function clickEvent(ev, toggle = false) {
  const seq = currentSeq();
  if (toggle) {
    if (proj.sel.has(ev)) {
      proj.sel.delete(ev);
      if (proj.selected === ev) proj.selected = selEvents(seq)[0] || null;
    } else {
      proj.sel.add(ev);
      proj.selected = ev;
    }
  } else if (proj.selected === ev && proj.sel.size === 1) {
    seq.events.splice(seq.events.indexOf(ev), 1);
    selectOnly(null);
    markDirty(seq);
  } else {
    selectOnly(ev);
  }
  if (proj.selected) proj.lane = evKey(proj.selected);
  renderSequencer();
}

// Values of the selected notes; with several notes a field shows a value only when all share it,
// a change sets it on all of them
function eventInspector(track, seq) {
  const evs = seq ? selEvents(seq) : [];
  if (!evs.length) {
    return el("div", { class: "seq-inspector muted" }, "Select a note to change velocity, probability, offset and length. Ctrl+click or Shift+drag selects several.");
  }
  const ev = evs[0];
  const update = () => { markDirty(seq); renderSequencer(); };
  const common = (get) => { const v = get(evs[0]); return evs.every((e) => get(e) === v) ? v : null; };
  const num = (label, get, min, max, title, apply, fallback) => {
    const value = common(get);
    const input = el("input", { type: "number", min, max, value: value ?? "", placeholder: value == null ? "mixed" : "", class: "num", title });
    Object.assign(input.dataset, { default: String(fallback), resetKey: `note:${label}` });
    input.addEventListener("change", () => {
      if (input.value === "") return;
      const v = Math.max(min, Math.min(max, Math.round(Number(input.value))));
      if (Number.isFinite(v)) { for (const e of evs) apply(e, v); update(); }
    });
    return el("label", { title }, label + " ", input);
  };
  const [low, high] = offsetLimits(seq);
  const offsetOf = (e) => Math.round((e.strtks - e.step * TICKS) / OFFSET_UNIT);
  const anyFree = evs.some((e) => e.lencount === 0);
  return el("div", { class: "seq-inspector" },
    el("b", {}, evs.length > 1 ? `${evs.length} notes` : `${rowLabel(evKey(ev))}, step ${ev.step + 1}`),
    isPiano(track) ? num("Note", (e) => e.pitch, 0, 127, track.type === "multisamtrack" ? "MIDI note, 60 is C4" : "MIDI note, 36 (C2) is slice 1", (e, v) => { e.pitch = v; }, ev.pitch) : null,
    num("Velocity", (e) => e.velocity ?? 100, 1, 127, "How hard the note plays, 1 to 127", (e, v) => { e.velocity = v; }, 100),
    num("Prob %", (e) => e.prob, 1, 100, "Probability that the note plays each time, 100 is Always", (e, v) => { e.prob = v; }, 100),
    num("Offset", offsetOf, low / OFFSET_UNIT, high / OFFSET_UNIT, "Offset as the device shows it: -47 to +47, each unit is 10 ticks and a step has 960 ticks. With Snap off down to -48 (half a step).", (e, v) => {
      placeEvent(e, e.step * TICKS + v * OFFSET_UNIT, gridSteps(seq), seq);
    }, 0),
    evs.length === 1 && anyFree
      ? el("span", { class: "muted", title: "Recorded with Snap off" }, `Length ${ev.lentks} ticks`)
      : num("Length", (e) => e.lencount, 1, 256, "Length in steps" + (anyFree ? "; notes recorded with Snap off get a length in steps" : ""), (e, v) => { e.lencount = v; e.lentks = v * TICKS; }, 1),
    el("button", { class: "small", onclick: () => removeSelected() }, "Remove"));
}

async function saveProject() {
  const changes = proj.data.tracks.map((t) => {
    const sequences = t.sequences.filter((s) => s.changed && !(s.isNew && !s.events.length));
    const pads = padsChanged(t);
    const groups = groupsChanged(t);
    const mix = mixChanged(t);
    if (t.unloaded) return null;
    if (!sequences.length && !t.midiChanged && !pads && !groups && !mix) return null;
    const change = { index: t.index, sequences };
    if (mix) {
      const before = JSON.parse(t.mixOrig);
      change.mix = Object.fromEntries(MIX_CONTROLS.map((c) => c.key).filter((k) => t.mix[k] !== before[k]).map((k) => [k, t.mix[k]]));
    }
    if (t.midiChanged) Object.assign(change, { midiinchan: t.midiinchan, midioutchan: t.midioutchan });
    const kind = trackKind(t);
    if (pads && kind === "multisample") {
      const known = new Set((state.padParamsByType[kind] || []).map((p) => p.key));
      const pad = t.padState[0];
      change.pads = pad ? [{
        slot: 0, source: null,
        params: Object.fromEntries(Object.entries(pad.params || {}).filter(([k]) => known.has(k))),
        zones: pad.zones.map(zoneIn),
      }] : [];
    } else if (pads) {
      // Only parameters of this track type, a pad pasted from another type may carry more
      const known = new Set((state.padParamsByType[kind] || []).map((p) => p.key));
      change.pads = Object.entries(t.padState).map(([slot, pad]) => ({
        slot: Number(slot), source: pad.source, loop_mode: pad.loop_mode || 0,
        params: Object.fromEntries(Object.entries(pad.params || {}).filter(([k]) => known.has(k))),
        start: kind === "oneshot" ? pad.start ?? null : null, length: kind === "oneshot" ? pad.length ?? null : null,
        slices: (kind === "shredder" || kind === "slicer") && pad.source ? shredderSlices(pad) : null,
      }));
    }
    // Groups left at the device default follow the top row of the pads as they are now
    if (groups) change.groups = t.groupState || defaultLoopGroups(t.padState || Object.fromEntries(t.pads.map((p) => [p.slot, p])));
    return change;
  }).filter(Boolean);
  let fx = null;
  if (fxChanged()) {
    const before = JSON.parse(proj.fxOrig) || {};
    fx = {};
    for (const name of ["delay", "reverb"]) {
      const now = proj.data.fx[name];
      if (!now) continue;
      const diff = Object.fromEntries(Object.entries(now).filter(([k, v]) => !before[name] || before[name][k] !== v));
      if (Object.keys(diff).length) fx[name] = diff;
    }
  }
  const tempo = tempoChanged() ? proj.tempo : null;
  const unload = proj.data.tracks.filter((t) => t.unloaded).map((t) => t.index);
  if (!changes.length && !fx && tempo == null && !unload.length) { proj.dirty = false; renderProjectHead(); return; }
  const lines = [`blackbook writes the changes into Projects/${proj.name}/project.xml. Everything else in the project stays as it is.`];
  if (tempo != null) lines.push("", `Tempo: ${proj.data.tempo} to ${tempo} BPM.`);
  if (unload.length) lines.push("", `Unloaded: ${proj.data.tracks.filter((t) => t.unloaded).map((t) => `track ${t.position + 1}${t.name ? " (" + t.name + ")" : ""}`).join(", ")}. The patch and its sequences are removed from the project, the slot is empty afterwards.`);
  if (fx || changes.some((c) => c.mix)) lines.push("", "Master FX and mixer: only the changed values are written.");
  if (changes.some((c) => c.pads)) lines.push("", "Pads: samples on the card are used where they are, samples from the inbox or a library are copied into the project folder. The patches in Patches are not changed.");
  if (proj.data.autosave) lines.push("", `The autosave copy (${proj.name} - autosave) is not changed. If the device loads the autosave, the changes are not in it.`);
  lines.push("", "If the project is open on the blackbox, load it again there after the card is back in the device. A snapshot is taken before and after, if the backup is set up.");
  if (!(await confirmDialog("Save the project to the card?", lines.join("\n"), "Save"))) return;
  try {
    await api("PUT", "/api/project/sequences", { name: proj.name, tracks: changes, fx, tempo, unload });
    toast("Saved to the card");
    proj.dirty = false;
    if (proj.padsOpen) closePads();
    // The saved state is the new reference, so the project reloads from the card
    proj.fxOrig = JSON.stringify(proj.data.fx);
    proj.data.tempo = proj.tempo;
    proj.data.tracks.forEach((t) => { t.padState = null; t.groupState = undefined; t.mixOrig = JSON.stringify(t.mix); });
    await showProject(proj.name);
    loadProjects();
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------- playback ----------

// Sequence slot a track plays: the slot last opened here, else the one selected on the device, else the
// first with notes
function playSlot(track) {
  if (track.playSlot != null) return track.playSlot;
  if (track.type === "looptrack") {
    // The slots of a loop track are its loop groups, as on the Launch screen
    const groups = trackLoopGroups(track);
    if (groups[track.selected_seq] && groups[track.selected_seq].mask) return track.selected_seq;
    const first = groups.findIndex((g) => g && g.mask);
    return first < 0 ? 0 : first;
  }
  const device = track.sequences.find((s) => s.slot === track.selected_seq && s.events.length);
  const first = device || track.sequences.find((s) => s.events.length) || track.sequences[0];
  return first ? first.slot : 0;
}

function seqOfTrack(track) {
  const slot = track === currentTrack() ? proj.slot : playSlot(track);
  return track.sequences.find((s) => s.slot === slot) || null;
}

// Button that plays the sequences of all tracks together
function projectPlayButton() {
  const playing = seqPlayer.playing && seqPlayer.project;
  const tracks = proj.data ? proj.data.tracks.filter(seqPlayable) : [];
  const skipped = proj.data ? proj.data.tracks.filter((t) => !t.unloaded && !seqPlayable(t)) : [];
  const list = tracks.map((t) => {
    if (t.type === "looptrack") {
      const on = [...loopBank(t)].sort((a, b) => a - b).map(padNumber);
      return `Track ${t.position + 1}: ${on.length ? `loops on pads ${on.join(", ")}` : "no loop switched on"}`;
    }
    const seq = seqOfTrack(t);
    return `Track ${t.position + 1}: ${seq ? seq.name || `Seq ${seq.slot + 1}` : "empty slot"}`;
  }).join("\n");
  return el("button", {
    class: "small seq-play-project" + (playing ? " playing" : ""), disabled: !tracks.length,
    onclick: () => seqPlayer.toggle(true),
    title: `Plays the sequences of all tracks together, each in its own length and quant; loop tracks play the loops switched on in their loop bank, stretched to the project tempo. Each track plays the sequence last opened here, else the one selected on the device.\n\n${list}`
      + (skipped.length ? `\n\nNot played yet: ${skipped.map((t) => `track ${t.position + 1} (${TRACK_LABELS[t.type] || t.type})`).join(", ")}.` : "")
      + "\n\nShift+Space plays and stops.",
  }, playing ? "■ Stop project" : "▶ Project");
}

const seqPlayer = {
  playing: false,
  timer: 0,
  raf: 0,
  buffers: new Map(),
  // One lane per playing track: { track, loopStart, until, loopPushed, loops }; loops are the started
  // passes for the playhead: { start, steps, stepDur }
  lanes: [],
  project: false,
  voices: [],

  async buffer(pad) {
    const key = `${pad.source}|${pad.start}|${pad.length}|${pad.params.reverse ? 1 : 0}`;
    if (this.buffers.has(key)) return this.buffers.get(key);
    const audio = await loadPcm(pad.source);
    const ctx = audioOut.context();
    const frames = audio.channels[0].length;
    const start = Math.min(pad.start || 0, frames - 1);
    const length = Math.max(1, Math.min(pad.length > 0 ? pad.length : frames - start, frames - start));
    const buffer = ctx.createBuffer(audio.channels.length, length, audio.rate);
    audio.channels.forEach((data, c) => {
      const part = data.slice(start, start + length);
      if (pad.params.reverse) part.reverse();
      buffer.copyToChannel(part, c);
    });
    this.buffers.set(key, buffer);
    return buffer;
  },

  click(when, accent) {
    const ctx = audioOut.context();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const volume = (seqPrefs().metroVolume ?? 70) / 100;
    if (volume <= 0) return;
    // A short square click cuts through a kick better than a sine
    osc.type = "square";
    osc.frequency.value = accent ? 2000 : 1500;
    gain.gain.setValueAtTime(Math.min(1, volume * (accent ? 0.9 : 0.65)), when);
    gain.gain.exponentialRampToValueAtTime(0.001, when + 0.035);
    osc.connect(gain).connect(audioOut.master);
    osc.start(when);
    osc.stop(when + 0.05);
  },

  // The LED of the pad lights up when its note sounds
  // withGrid false lights only the LED, for players that light the grid themselves
  flash(chan, when, seconds = 0, withGrid = true) {
    const delay = Math.max(0, (when - audioOut.context().currentTime) * 1000);
    setTimeout(() => {
      const led = document.querySelector(`.seq-led[data-chan="${chan}"]`);
      // In the Pads tab the pad itself lights up, in the Shredder tab the slice of the note
      const grid = proj.padsOpen && withGrid ? document.getElementById("pads") : null;
      const pad = !grid ? null : isPiano(currentTrack())
        ? grid.querySelector(`.slice[data-index="${chan - SLICE_BASE_NOTE}"]`)
        : grid.children[chan];
      for (const [node, ms] of [[led, 90], [pad, Math.max(120, seconds * 1000)]]) {
        if (!node) continue;
        node.classList.add("on");
        clearTimeout(node.offTimer);
        node.offTimer = setTimeout(() => node.classList.remove("on"), ms);
      }
    }, delay);
  },

  voice(pad, buffer, velocity, when, track = currentTrack()) {
    if (track === currentTrack()) this.flash(pad.slot, when);
    const ctx = audioOut.context();
    const p = pad.params || {};
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.playbackRate.value = Math.pow(2, (p.pitch || 0) / 1000 / 12);
    // The pad as edited in the Pads tab right now, so an edit is heard on a note that already sounds
    const live = () => (track && track.padState && track.padState[pad.slot] ? track.padState[pad.slot].params : null);
    const fx = fxEngine.connectVoice(ctx, node, p, velocity / 127, projectFxContext(track), when, live);
    // A pad in a choke group cuts the other pads of its group
    const group = p.chokegrp || 0;
    if (group) {
      for (const v of this.voices) if (v.track === track && v.group === group && v.slot !== pad.slot) { try { v.node.stop(when); } catch (_) { /* ended */ } }
    }
    node.start(when);
    const entry = { node, group, slot: pad.slot, track };
    this.voices.push(entry);
    node.onended = () => { fx.dispose(); this.voices = this.voices.filter((v) => v !== entry); };
  },

  // A note of a pitched track. Shredder: note 36 plays slice 1; gate is how long the note is held in seconds
  note(track, pitch, velocity, when, gate) {
    if (track.type === "multisamtrack") {
      const ms = multisampleOfTrack(track);
      if (!ms) return;
      const ctx = audioOut.context();
      const at = Math.max(when, ctx.currentTime);
      const shown = track === currentTrack();
      const voice = multisamplePlayer.start(ms, pitch, velocity, at, {
        gate, fxInfo: projectFxContext(track), owner: track, track, light: shown,
        live: () => (multisampleOfTrack(track) || ms).params,
      });
      if (voice && shown) this.flash(pitch, at, gate || 0);
      return;
    }
    const pad = shredderOfTrack(track);
    if (!pad || !pad.source) return;
    const index = pitch - SLICE_BASE_NOTE;
    if (index < 0 || index >= shredderSlices(pad).length) return;
    if (track.type === "slicertrack") { this.slicerNote(track, pad, index, pitch, velocity, when, gate); return; }
    const ctx = audioOut.context();
    const buffer = shredderPlayer.cached(ctx, pad.source);
    if (!buffer) { shredderPlayer.buffer(ctx, pad.source).catch(() => {}); return; }
    const at = Math.max(when, ctx.currentTime);
    const voice = shredderPlayer.startVoice(pad, buffer, index, at, { velocity: velocity / 127, fxInfo: projectFxContext(track), gate });
    // A note that switches a Toggle slice off does not light up
    if (voice && track === currentTrack()) this.flash(pitch, at, gate || 0);
  },

  // A Slicer note: Quant delays it to the next point of its grid, counted from the start of playback; the
  // Slicer's Seq step picks the slice it plays
  slicerNote(track, pad, index, pitch, velocity, when, gate) {
    const ctx = audioOut.context();
    const tempo = proj.tempo;
    const entry = slicerPlayer.cached(ctx, pad, tempo);
    if (!entry) { slicerPlayer.load(pad, tempo).catch(() => {}); return; }
    let at = Math.max(when, ctx.currentTime);
    const quarters = SLICER_QUANT_QUARTERS[slicerParams(pad).slicerquantsize ?? 13] || 0;
    if (quarters && this.startedAt != null) {
      const span = (quarters * 60) / tempo;
      at = this.startedAt + Math.ceil((at - this.startedAt) / span - 1e-6) * span;
    }
    const shown = track === currentTrack();
    const voice = slicerPlayer.startVoice(pad, entry, index, at, {
      velocity: velocity / 127, fxInfo: projectFxContext(track), gate, owner: track, light: shown && !!proj.padsOpen,
    });
    if (voice && shown) this.flash(pitch, at, gate || 0, false);
  },

  async hit(pad, velocity) {
    if (!pad.source) return;
    try { this.voice(pad, await this.buffer(pad), velocity, 0); } catch (err) { toast(err.message, true); }
  },

  stepSeconds(seq) { return (60 / proj.tempo) * STEP_QUARTERS[stepLenOf(seq)]; },

  // project: all tracks with sequences together, otherwise the track shown
  async toggle(project = false) {
    if (this.playing) {
      const wasProject = this.project;
      this.stop();
      renderSequencer();
      if (wasProject === project) return;
    }
    const tracks = project ? proj.data.tracks.filter(seqPlayable) : [currentTrack()].filter(seqPlayable);
    if (!tracks.length) return;
    stopAll();
    try {
      const ctx = audioOut.context();
      await Promise.all(tracks.map((track) => {
        if (track.type === "multisamtrack") {
          const notes = track.sequences.flatMap((q) => q.events.map((e) => [e.pitch, e.velocity ?? 100]));
          return multisamplePlayer.preload(multisampleOfTrack(track), notes);
        }
        if (track.type === "slicertrack") {
          const slicer = shredderOfTrack(track);
          return slicer && slicer.source ? slicerPlayer.load(slicer, proj.tempo) : null;
        }
        if (isPiano(track)) {
          const shredder = shredderOfTrack(track);
          return shredder && shredder.source ? shredderPlayer.buffer(ctx, shredder.source) : null;
        }
        if (track.type === "looptrack") return Promise.all(trackPads(track).filter((p) => p.source && loopBank(track).has(p.slot)).map((p) => loopAudio(p, proj.tempo)));
        return Promise.all(trackPads(track).filter((p) => p.source).map((p) => this.buffer(p)));
      }));
    } catch (err) { toast(err.message, true); return; }
    this.project = project;
    this.lanes = tracks.map((track) => ({ track, loops: [] }));
    this.playing = true;
    this.restart();
    this.timer = setInterval(() => this.schedule(), 25);
    const draw = () => { this.drawHead(); if (this.playing) this.raf = requestAnimationFrame(draw); };
    this.raf = requestAnimationFrame(draw);
    renderSequencer();
  },

  // All lanes start together; loops of a loop lane start again with them
  restart() {
    const start = audioOut.context().currentTime + 0.08;
    this.startedAt = start;
    for (const lane of this.lanes) {
      if (lane.running) for (const entry of lane.running.values()) { try { entry.node.stop(); } catch (_) { /* ended */ } }
      Object.assign(lane, { loopStart: start, until: start, loops: [], loopPushed: false, running: null, preparing: null, started: false });
    }
  },

  // The lane of the track shown, for the playhead and the metronome
  shownLane() { return this.lanes.find((l) => l.track === currentTrack()) || null; },

  // Schedules only the next fraction of a second from the current notes, so an edit ahead of the
  // playhead is heard in the same pass
  schedule() {
    if (!this.playing) return;
    const ctx = audioOut.context();
    const horizon = ctx.currentTime + 0.12;
    const clicks = this.shownLane() || this.lanes[0];
    for (const lane of this.lanes) this.scheduleLane(lane, ctx, horizon, lane === clicks);
  },

  // A lane takes the sequence slot of its track at the start of each pass
  scheduleLane(lane, ctx, horizon, metronome) {
    const track = lane.track;
    if (track.type === "looptrack") { this.scheduleLoopLane(lane, ctx, horizon, metronome); return; }
    const piano = isPiano(track);
    const pads = new Map(trackPads(track).filter((p) => p.source).map((p) => [p.slot, p]));
    let steps = 16;
    let stepDur = this.stepSeconds({ steplen: 10 });
    while (lane.until < horizon) {
      if (!lane.loopPushed) lane.slot = track === currentTrack() ? proj.slot : playSlot(track);
      const seq = track.sequences.find((x) => x.slot === lane.slot) || null;
      stepDur = this.stepSeconds(seq || { steplen: 10 });
      steps = seq ? gridSteps(seq) : 16;
      const loopDur = seq ? (60 / proj.tempo) * loopTiming(seq).loopQuarters : steps * stepDur;
      const swingDelay = (proj.swing / 50 - 1) * stepDur;
      const events = (seq ? seq.events : []).filter((e) => e.step < steps);
      if (!lane.loopPushed) {
        lane.loops.push({ start: lane.loopStart, steps, stepDur });
        if (lane.loops.length > 4) lane.loops.shift();
        lane.loopPushed = true;
      }
      const loopEnd = lane.loopStart + loopDur;
      if (loopEnd > lane.until) {
        const windowEnd = Math.min(horizon, loopEnd);
        for (const e of events) {
          const t = lane.loopStart + (e.strtks / TICKS) * stepDur + (e.step % 2 ? swingDelay : 0);
          if (t < lane.until || t >= windowEnd) continue;
          if (piano) {
            if (!isAudible(e.pitch, track) || Math.random() * 100 >= e.prob) continue;
            this.note(track, e.pitch, e.velocity ?? 100, t, ((e.lencount > 0 ? e.lencount * TICKS : e.lentks) / TICKS) * stepDur);
            continue;
          }
          const pad = pads.get(e.chan);
          if (!pad || !isAudible(e.chan, track) || Math.random() * 100 >= e.prob) continue;
          const buffer = this.buffers.get(`${pad.source}|${pad.start}|${pad.length}|${pad.params.reverse ? 1 : 0}`);
          if (buffer) this.voice(pad, buffer, e.velocity ?? 100, Math.max(t, ctx.currentTime), track);
          else this.buffer(pad).catch(() => {}); // a pad changed while playing is loaded for the next pass
        }
        if (metronome && seqPrefs().metronome) {
          const beat = 60 / proj.tempo;
          for (let k = Math.ceil((lane.until - lane.loopStart) / beat - 1e-9); lane.loopStart + k * beat < windowEnd; k++) {
            if (k < 0) continue;
            this.click(lane.loopStart + k * beat, k % 4 === 0);
          }
        }
        lane.until = windowEnd;
      }
      if (lane.until >= loopEnd) {
        lane.loopStart = loopEnd;
        lane.loopPushed = false;
      }
    }
    // The current pass follows changes of step length and step count for the playhead
    const current = lane.loops[lane.loops.length - 1];
    if (current) Object.assign(current, { steps, stepDur });
  },

  // A loop track plays the loops switched on in its loop bank. At the start of playback they start together;
  // later a loop switched on or off, or a new tempo, takes effect at the next boundary of the pad's Quant Size.
  scheduleLoopLane(lane, ctx, horizon, metronome) {
    const track = lane.track;
    const tempo = proj.tempo;
    if (!lane.running) { lane.running = new Map(); lane.preparing = new Map(); }
    // Loops switched on before playback start with it; after the first moments they wait for their quant
    if (!lane.started && ctx.currentTime > lane.loopStart + 0.25) lane.started = true;
    const pads = new Map(trackPads(track).filter((p) => p.source).map((p) => [p.slot, p]));
    const bank = loopBank(track);
    const boundary = (pad) => {
      const quarters = LOOP_QUANT_QUARTERS[(pad.params || {}).quantsize ?? 3] ?? 4;
      const soonest = ctx.currentTime + 0.05;
      // At the start of playback a loop belongs to the start, also when its audio is ready a moment later
      if (!lane.started) return lane.loopStart;
      if (!quarters) return soonest;
      const span = (quarters * 60) / tempo;
      return lane.loopStart + Math.ceil((soonest - lane.loopStart) / span - 1e-9) * span;
    };
    let changed = false;
    // Stop loops switched off
    for (const [slot, entry] of lane.running) {
      const pad = pads.get(slot);
      if (bank.has(slot) && pad) continue;
      if (entry.stopAt == null) {
        entry.stopAt = pad ? boundary(pad) : ctx.currentTime;
        try { entry.node.stop(entry.stopAt); } catch (_) { /* ended */ }
      }
      if (ctx.currentTime >= entry.stopAt) { lane.running.delete(slot); changed = true; }
    }
    // Start loops switched on, and loops whose stretch changed with the tempo or their settings
    for (const slot of bank) {
      const pad = pads.get(slot);
      if (!pad) continue;
      const key = `${tempo}|${pad.params.beatcount ?? 0}|${pad.params.pitch ?? 0}|${pad.params.synctype}|${pad.params.quantsize}|${pad.source}`;
      const entry = lane.running.get(slot);
      if (entry && entry.key === key && entry.stopAt == null) continue;
      const job = lane.preparing.get(slot);
      if (!job || job.key !== key) {
        const fresh = { key, audio: null };
        lane.preparing.set(slot, fresh);
        loopAudio(pad, tempo).then((audio) => { fresh.audio = audio; }).catch((err) => { lane.preparing.delete(slot); toast(err.message, true); });
        continue;
      }
      if (!job.audio) continue;
      lane.preparing.delete(slot);
      const at = boundary(pad);
      if (entry && entry.stopAt == null) { try { entry.node.stop(at); } catch (_) { /* ended */ } }
      lane.running.set(slot, { key, node: this.startLoop(track, lane, pad, job.audio, at), start: at });
      changed = true;
    }
    if (metronome && seqPrefs().metronome) {
      const beat = 60 / tempo;
      for (let k = Math.ceil((lane.until - lane.loopStart) / beat - 1e-9); lane.loopStart + k * beat < horizon; k++) {
        if (k >= 0) this.click(lane.loopStart + k * beat, k % 4 === 0);
      }
    }
    lane.until = Math.max(lane.until, horizon);
    // The bank shows a loop as waiting until its boundary, then as playing
    const moments = [...lane.running.values()].flatMap((e) => [e.start, e.stopAt]).filter((t) => t != null && t > ctx.currentTime);
    if (changed) markLoopBank();
    for (const t of moments) {
      const key = Math.round(t * 1000);
      if (lane.marks && lane.marks.has(key)) continue;
      (lane.marks || (lane.marks = new Set())).add(key);
      setTimeout(markLoopBank, (t - ctx.currentTime) * 1000 + 10);
    }
  },

  startLoop(track, lane, pad, audio, at) {
    const ctx = audioOut.context();
    const p = pad.params || {};
    const buffer = ctx.createBuffer(audio.channels.length, audio.channels[0].length, audio.rate);
    audio.channels.forEach((data, c) => buffer.copyToChannel(data, c));
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    // Launch Trigger plays a loop once, even with Loop on; it then switches off
    node.loop = (p.loopmode ?? 1) === 1 && (p.samtrigtype ?? 2) !== 0;
    node.playbackRate.value = Math.pow(2, (p.pitch || 0) / 1000 / 12);
    const live = () => (track.padState && track.padState[pad.slot] ? track.padState[pad.slot].params : null);
    // Loops sound for long: they follow the master FX and the mixer as well as their pad
    const fx = fxEngine.connectVoice(ctx, node, p, 1, { ...projectFxContext(track), live: () => projectFxContext(track) }, at, live);
    node.onended = () => {
      fx.dispose();
      const entry = lane.running && lane.running.get(pad.slot);
      if (entry && entry.node === node) {
        lane.running.delete(pad.slot);
        if (!node.loop && this.playing) loopBank(track).delete(pad.slot);
        markLoopBank();
      }
    };
    // A loop that should have started already joins in phase: it starts now, that far into its audio
    const now = ctx.currentTime + 0.02;
    if (at < now) node.start(now, (now - at) % buffer.duration); else node.start(at);
    return node;
  },

  drawHead() {
    const head = document.getElementById("seq-playhead");
    if (!head) return;
    const now = audioOut.context().currentTime;
    const lane = this.shownLane();
    const loop = lane ? [...lane.loops].reverse().find((l) => l.start <= now) : null;
    if (!loop) { head.hidden = true; return; }
    const step = Math.floor((now - loop.start) / loop.stepDur);
    // While the sequence waits for the quant boundary there is no step to show
    head.hidden = step >= loop.steps;
    if (head.hidden) return;
    head.style.gridColumn = String(step + 2);
  },

  stop() {
    this.playing = false;
    this.project = false;
    for (const lane of this.lanes) {
      if (lane.running) for (const entry of lane.running.values()) { try { entry.node.stop(); } catch (_) { /* ended */ } }
    }
    this.lanes = [];
    setTimeout(markLoopBank);
    clearInterval(this.timer);
    cancelAnimationFrame(this.raf);
    for (const v of this.voices) { try { v.node.stop(); } catch (_) { /* ended */ } }
    this.voices = [];
    shredderPlayer.stopSequencer();
    slicerPlayer.stopSequencer();
    multisamplePlayer.stopSequencer();
    const head = document.getElementById("seq-playhead");
    if (head) head.hidden = true;
  },
};
