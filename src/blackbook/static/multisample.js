"use strict";

// Multisample: one instrument (one saminst cell) with zones, each a WAV with root note, key range, velocity
// range, playback window and loop points. In the builder and the project's Multisample tab the track is held
// as pad 0 of the pad grid with `zones`, like the Shredder. The pad grid shows the zone map instead of pads.

const MULTISAMPLE_TABS = ["Sound", "Setup", "Env/LFO", "WAV"];
// Voices per Poly setting: Mono, Poly 2, Poly 4, Poly 6, Poly 8, Poly X
const MULTISAMPLE_POLY = [1, 2, 4, 6, 8, Infinity];
// Name of a recorded set: <set>-NNN-VVV.wav, note and velocity with three digits
const MULTISAMPLE_SET_RE = /^(.*)-(\d{3})-(\d{3})\.wav$/i;
// Buffer of each zone as it plays, by zone object; kept outside the zone so pads stay plain data
const MULTISAMPLE_PREPARED = new WeakMap();

function multisamplePad() { return state.pads[0] || null; }

function multisampleParams(pad) {
  const defaults = Object.fromEntries((state.padParamsByType.multisample || []).map((p) => [p.key, p.default]));
  return { ...defaults, ...((pad && pad.params) || {}) };
}

function newMultisamplePad() { return { slot: 0, source: null, filename: "", params: defaultPadParams(), zones: [] }; }

function selectedZone(pad = multisamplePad()) {
  if (!pad || !pad.zones.length) return null;
  const index = Math.max(0, Math.min(pad.zones.length - 1, state.selectedZone ?? 0));
  return pad.zones[index];
}

// The zone that plays a note: key and velocity inside its ranges; the first one in the list wins
function zoneFor(pad, note, velocity) {
  if (!pad) return null;
  return pad.zones.find((z) => z.source && z.key_low <= note && note <= z.key_high && z.vel_low <= velocity && velocity <= z.vel_high) || null;
}

// Window and loop points of a zone in frames of its file, with the defaults of a new zone filled in
function zoneWindow(zone, frames) {
  const total = frames || zone.frames || 0;
  const start = Math.max(0, Math.min(zone.start ?? 0, Math.max(0, total - 1)));
  const length = Math.max(1, Math.min(zone.length > 0 ? zone.length : total - start, total - start));
  const loopEnd = Math.max(1, Math.min(zone.loop_end > 0 ? zone.loop_end : total, total));
  const loopStart = Math.max(0, Math.min(zone.loop_start ?? 0, loopEnd - 1));
  return { start, length, loopStart, loopEnd, frames: total };
}

// ---------- zone map in the pad grid ----------

async function addMultisampleZones(sources) {
  const pad = multisamplePad() || (state.pads[0] = newMultisamplePad());
  const known = new Set(pad.zones.map((z) => z.source));
  const fresh = [...new Set(await withSets(sources))].filter((s) => !known.has(s));
  if (!fresh.length) return;
  const gap_rule = state.msGap || "split";
  try {
    const added = await api("POST", "/api/multisample/automap", { sources: fresh, gap_rule });
    const all = [...pad.zones, ...added.map((z) => ({ ...z, cell: null, start: null, length: null, loop_start: null, loop_end: null, frames: null }))];
    const remapped = await api("POST", "/api/multisample/remap", { zones: all.map(zoneIn), gap_rule });
    // The remap only changes key ranges; detection warnings and windows stay
    remapped.forEach((z, i) => { all[i].key_low = z.key_low; all[i].key_high = z.key_high; });
    // Zones in the order of the keyboard: root note, then velocity
    pad.zones = all.sort((a, b) => a.root - b.root || a.vel_low - b.vel_low);
  } catch (err) {
    toast(err.message, true);
    return;
  }
  state.selectedZone = Math.max(0, pad.zones.findIndex((z) => z.source === fresh[0]));
  renderPads();
}

// A dropped WAV named <set>-NNN-VVV.wav brings the other files of its set from the same folder
async function withSets(sources) {
  const result = [];
  for (const source of sources) {
    result.push(source);
    const [root, path] = [source.slice(0, source.indexOf(":")), source.slice(source.indexOf(":") + 1)];
    const name = path.split("/").pop();
    const match = MULTISAMPLE_SET_RE.exec(name);
    if (!match || sources.length > 1) continue;
    const folder = path.slice(0, path.length - name.length).replace(/\/$/, "");
    try {
      const listing = await api("GET", `/api/browse?root=${encodeURIComponent(root)}&path=${encodeURIComponent(folder)}`);
      const prefix = match[1].toLowerCase();
      for (const entry of listing.entries || []) {
        const other = MULTISAMPLE_SET_RE.exec(entry.path.split("/").pop());
        if (entry.kind === "wav" && other && other[1].toLowerCase() === prefix) result.push(`${root}:${entry.path}`);
      }
    } catch (_) { /* the dropped file alone */ }
  }
  return result;
}

function zoneIn(z) {
  return {
    source: z.source, root: z.root, key_low: z.key_low, key_high: z.key_high,
    vel_low: z.vel_low, vel_high: z.vel_high, vel_root: z.vel_root,
    start: z.start ?? null, length: z.length ?? null, loop_start: z.loop_start ?? null, loop_end: z.loop_end ?? null,
    cell: z.cell ?? null,
  };
}

async function remapMultisample() {
  const pad = multisamplePad();
  if (!pad || !pad.zones.length) return;
  try {
    const remapped = await api("POST", "/api/multisample/remap", { zones: pad.zones.map(zoneIn), gap_rule: state.msGap || "split" });
    remapped.forEach((z, i) => { pad.zones[i].key_low = z.key_low; pad.zones[i].key_high = z.key_high; });
  } catch (err) { toast(err.message, true); return; }
  renderPads();
}

function renderMultisampleMap(grid) {
  let pad = multisamplePad();
  if (!pad) pad = state.pads[0] = newMultisamplePad();
  state.selectedPad = 0;
  grid.classList.add("slices");
  const selected = selectedZone(pad);
  const gap = el("select", { title: "How the keys between two root notes are shared out", onchange: (ev) => { state.msGap = ev.target.value; } },
    [["split", "split between samples"], ["up", "extend upwards"], ["down", "extend downwards"]].map(([v, l]) => el("option", { value: v, selected: (state.msGap || "split") === v }, l)));
  const tools = el("div", { class: "ms-tools" },
    el("label", {}, "Gaps", gap),
    el("button", { class: "small", title: "Add every WAV of the folder shown in the sample browser as a zone", onclick: () => {
      const { root, entries } = state.browse;
      const sources = entries.filter((e) => e.kind === "wav").map((e) => `${root}:${e.path}`);
      if (!sources.length) { toast("No WAVs in the current folder", true); return; }
      addMultisampleZones(sources);
    } }, "Add folder"),
    el("button", { class: "small", title: "Share out the keys between the root notes again, with the rule under Gaps", onclick: () => remapMultisample() }, "Recalculate keys"),
    el("button", { class: "small", title: "Remove every zone", onclick: () => { pad.zones = []; state.selectedZone = 0; multisamplePlayer.stopAll(); renderPads(); } }, "Clear zones"));
  const map = keyboardMap(pad, selected);
  const rows = pad.zones.map((z, i) => el("tr", {
    class: (z === selected ? "selected" : "") + (z.source ? "" : " missing"),
    "data-zone": String(i),
    onclick: (ev) => {
      if (ev.target.closest("button")) return;
      state.selectedZone = i;
      if (state.autoPreview) multisamplePlayer.previewZone(pad, z); else multisamplePlayer.stopPreview();
      renderPads();
    },
  },
  el("td", {}, el("button", { class: "small", title: "Play the zone at its root note; a second click stops it", disabled: !z.source, onclick: () => multisamplePlayer.previewZone(pad, z) }, "▶")),
  el("td", { class: "ms-file" }, z.source ? baseName(z.source) : `${z.filename} (missing)`,
    z.warnings && z.warnings.length ? el("div", { class: "warn hint-small" }, z.warnings.join("; ")) : null),
  el("td", {}, `${noteName(z.root)} (${z.root})`),
  el("td", {}, `${noteName(z.key_low)} - ${noteName(z.key_high)}`),
  el("td", {}, `${z.vel_low} - ${z.vel_high}`),
  el("td", {}, el("button", { class: "small", title: "Remove this zone", onclick: () => {
    pad.zones.splice(i, 1);
    state.selectedZone = Math.min(i, pad.zones.length - 1);
    renderPads();
  } }, "✕"))));
  const table = pad.zones.length
    ? el("div", { class: "ms-list" }, el("table", { class: "ms-table" }, el("thead", {}, el("tr", {}, el("th"), el("th", {}, "File"), el("th", {}, "Root"), el("th", {}, "Keys"), el("th", {}, "Velocity"), el("th"))), el("tbody", {}, rows)))
    : el("p", { class: "muted" }, "Drop WAVs here. Note and velocity are read from the file names (Name_C3.wav, Name_60.wav, Name-060-100.wav, Name_60_0_127.wav). A file named <set>-NNN-VVV.wav brings the other files of its set from the same folder.");
  const area = el("div", { class: "ms-area", title: "Drop WAVs here to add zones" }, tools, map, table);
  makeDropTarget(area, (sources) => addMultisampleZones(sources));
  grid.replaceChildren(area);
}

// 128 keys; each zone is a box over its key and velocity range, the root a line. Click a key to hear it.
function keyboardMap(pad, selected) {
  const width = 100 / 128;
  const roots = [...new Set(pad.zones.map((z) => z.root))].sort((a, b) => a - b);
  const nodes = [];
  for (let octave = 0; octave < 11; octave++) {
    nodes.push(el("span", { class: "oct", style: `left:${octave * 12 * width}%` }, "C" + (octave - 1)));
  }
  pad.zones.forEach((z, i) => {
    const hue = (roots.indexOf(z.root) * 47) % 360;
    const top = 100 - (Math.min(127, z.vel_high) / 127) * 100;
    const height = ((z.vel_high - z.vel_low + 1) / 128) * 100;
    nodes.push(el("div", {
      class: "zone" + (z === selected ? " selected" : "") + (z.source ? "" : " missing"),
      "data-zone": String(i),
      title: `${z.source ? baseName(z.source) : z.filename}: ${noteName(z.key_low)}-${noteName(z.key_high)}, velocity ${z.vel_low}-${z.vel_high}`,
      style: `left:${z.key_low * width}%;width:${(z.key_high - z.key_low + 1) * width}%;top:${top}%;height:${height}%;background:hsl(${hue} 45% 40%)`,
    }));
    nodes.push(el("div", { class: "root", style: `left:${(z.root + 0.5) * width}%` }));
  });
  const keys = el("div", { class: "ms-keys" }, Array.from({ length: 128 }, (_, n) =>
    el("span", { class: "ms-key" + (BLACK_NOTES.has(n % 12) ? " black" : ""), "data-note": String(n), title: `${noteName(n)} (${n})` })));
  const kb = el("div", { class: "keyboard ms-map", title: "Click a zone to edit it, hold a key below to hear the note" }, ...nodes);
  kb.addEventListener("click", (ev) => {
    const box = ev.target.closest(".zone");
    if (!box) return;
    state.selectedZone = Number(box.dataset.zone);
    renderPads();
  });
  keys.addEventListener("pointerdown", (ev) => {
    const key = ev.target.closest(".ms-key");
    if (!key) return;
    const note = Number(key.dataset.note);
    const voice = multisamplePlayer.keyDown(pad, note, 100);
    const up = () => { window.removeEventListener("pointerup", up); if (voice) multisamplePlayer.release(voice); };
    window.addEventListener("pointerup", up);
  });
  return el("div", { class: "ms-board" }, kb, keys);
}

const BLACK_NOTES = new Set([1, 3, 6, 8, 10]);

// The key of a note and the zone that plays it light up while it sounds
function markMultisampleNote(note, zone, on) {
  const grid = document.getElementById("pads");
  if (!grid || !grid.querySelector(".ms-area")) return;
  const key = grid.querySelector(`.ms-key[data-note="${note}"]`);
  if (key) key.classList.toggle("on", on);
  const pad = multisamplePad();
  const index = pad && zone ? pad.zones.indexOf(zone) : -1;
  if (index >= 0) grid.querySelectorAll(`[data-zone="${index}"]`).forEach((n) => n.classList.toggle("on", on));
}

// ---------- pad editor: Sound, Setup, Env/LFO and the selected zone ----------

const MULTISAMPLE_HINTS = {
  Sound: "Level, pitch, pan, filter and drive apply to every zone. Poly sets how many notes sound at once. A multisample has no Delay and Reverb of its own, as on the device: it reaches the master effects only through the track sends of the project mixer. ▶ plays the selected zone at its root note with these settings and the envelope (FX button, top bar; modelled on recordings of the device).",
  Setup: "Loop repeats the part between the loop points of each zone while a note is held: Forward from loop start to loop end, Bidirect back and forth. Fade blends the end of the loop into its start. Launch: Gate plays while the note is held, Trigger plays the zone to its end, Toggle plays until the next note switches it off. Reverse plays every zone backwards. Interp is the resampling quality on the device; here it makes no difference.",
  "Env/LFO": "Times and curve shapes of the envelope are measured on the device. ▶ plays attack, decay and sustain; release and LFO are heard on the device only.",
};

function renderMultisampleEditor(panel) {
  const pad = multisamplePad();
  if (!pad || !pad.zones.length) {
    fill(panel, el("span", { class: "muted" }, "Drop WAVs onto the zone map above."));
    return;
  }
  pad.params = { ...defaultPadParams(), ...(pad.params || {}) };
  const tab = MULTISAMPLE_TABS.includes(state.padTab) ? state.padTab : "Sound";
  let content;
  if (tab === "WAV") {
    content = zoneTab(pad, selectedZone(pad));
  } else {
    const visible = padParamsList().filter((p) => p.group === tab && (!p.when || (pad.params[p.when[0]] ?? 0) === p.when[1]));
    content = [padControls(pad, visible), el("p", { class: "muted hint-small", title: FX_APPROX_NOTE }, MULTISAMPLE_HINTS[tab])];
  }
  const missing = pad.zones.filter((z) => !z.source).length;
  const zone = selectedZone(pad);
  fill(panel,
    el("div", { class: "pad-head" },
      el("span", { class: "pad-title" },
        el("strong", {}, `Multisample: ${pad.zones.length} zone${pad.zones.length === 1 ? "" : "s"}`),
        missing
          ? el("span", { class: "err" }, `${missing} sample${missing === 1 ? " is" : "s are"} missing on the card; those zones keep their file and window, only key and velocity ranges can change.`)
          : el("span", { class: "muted path" }, zone && zone.source ? sourcePath(zone.source) : "")),
      el("span", {},
        el("button", { class: "small", title: "Play the selected zone at its root note; a second click stops it", disabled: !zone || !zone.source, onclick: () => multisamplePlayer.previewZone(pad, zone) }, "▶"))),
    el("div", { class: "tabs" }, MULTISAMPLE_TABS.map((name) =>
      el("button", { class: name === tab ? "active" : "", onclick: () => { state.padTab = name; renderPadEditor(); } }, name))),
    ...content);
  if (tab === "Env/LFO") refreshPadGraphics(pad);
}

function zoneTab(pad, zone) {
  if (!zone) return [el("span", { class: "muted" }, "Select a zone.")];
  const changed = () => { multisamplePlayer.followEdits(); schedulePadChange(); };
  const num = (label, key, min, max, title, after) => {
    const input = el("input", { type: "number", min, max, value: zone[key], class: "num", title });
    input.addEventListener("change", () => {
      const v = Math.max(min, Math.min(max, Math.round(Number(input.value))));
      if (!Number.isFinite(v)) { input.value = zone[key]; return; }
      zone[key] = v;
      if (after) after();
      input.value = zone[key];
      renderPads();
    });
    return el("label", {}, label, input);
  };
  const order = () => {
    if (zone.key_low > zone.key_high) [zone.key_low, zone.key_high] = [zone.key_high, zone.key_low];
    if (zone.vel_low > zone.vel_high) [zone.vel_low, zone.vel_high] = [zone.vel_high, zone.vel_low];
  };
  const mapping = el("div", { class: "pad-form ms-mapping" },
    num("Root", "root", 0, 127, "The note at which the sample plays at its own pitch"),
    num("Low note", "key_low", 0, 127, "Lowest note that plays this zone", order),
    num("High note", "key_high", 0, 127, "Highest note that plays this zone", order),
    num("Low vel", "vel_low", 0, 127, "Lowest velocity that plays this zone", order),
    num("High vel", "vel_high", 0, 127, "Highest velocity that plays this zone", order),
    num("Vel root", "vel_root", 0, 127, "Velocity the sample was recorded with"),
    el("span", { class: "muted hint-small" }, `${noteName(zone.key_low)} to ${noteName(zone.key_high)}, root ${noteName(zone.root)}`));
  if (!zone.source) {
    return [mapping, el("p", { class: "err" }, `${zone.filename} is missing on the card. Window and loop points stay as they are.`)];
  }

  const canvas = el("canvas", { class: "pad-wave" });
  const fields = {
    start: el("input", { type: "number", min: 0, step: 1, class: "num" }),
    length: el("input", { type: "number", min: 1, step: 1, class: "num" }),
    loop_start: el("input", { type: "number", min: 0, step: 1, class: "num" }),
    loop_end: el("input", { type: "number", min: 1, step: 1, class: "num" }),
  };
  const info = el("span", { class: "muted" }, "Reading the file ...");
  const view = new WaveView(canvas, {
    mode: "region",
    snap: () => state.snapZero,
    loop: { start: 0, end: 1 },
    onChange: (what) => {
      if (what === "region") { zone.start = view.region.start; zone.length = view.region.end - view.region.start; }
      if (what === "loop") { zone.loop_start = view.loop.start; zone.loop_end = view.loop.end; }
      sync();
      changed();
    },
  });
  const sync = () => {
    if (!view.region) return;
    fields.start.value = view.region.start;
    fields.length.value = view.region.end - view.region.start;
    fields.loop_start.value = view.loop.start;
    fields.loop_end.value = view.loop.end;
    info.textContent = `${view.frames} frames, plays ${fmtTime(view.region.end - view.region.start, view.rate)}, loop ${fmtTime(view.loop.end - view.loop.start, view.rate)}`;
  };
  const apply = (values) => {
    Object.assign(zone, values);
    const w = zoneWindow(zone, view.frames);
    Object.assign(zone, { start: w.start, length: w.length, loop_start: w.loopStart, loop_end: w.loopEnd });
    view.region = { start: w.start, end: w.start + w.length };
    view.loop = { start: w.loopStart, end: w.loopEnd };
    view.draw();
    sync();
    changed();
  };
  fields.start.addEventListener("change", () => {
    const start = view.snapFrame(Number(fields.start.value));
    apply({ start, length: view.region.end - start });
  });
  fields.length.addEventListener("change", () => apply({ length: view.snapFrame(view.region.start + Number(fields.length.value)) - view.region.start }));
  fields.loop_start.addEventListener("change", () => apply({ loop_start: view.snapFrame(Number(fields.loop_start.value)) }));
  fields.loop_end.addEventListener("change", () => apply({ loop_end: view.snapFrame(Number(fields.loop_end.value)) }));

  loadPcm(zone.source).then(({ rate, channels }) => {
    if (selectedZone(pad) !== zone) return;
    view.setAudio(channels, rate);
    zone.frames = view.frames;
    const w = zoneWindow(zone, view.frames);
    view.region = { start: w.start, end: w.start + w.length };
    view.loop = { start: w.loopStart, end: w.loopEnd };
    view.draw();
    sync();
  }).catch((err) => { info.textContent = err.message; info.className = "err"; });

  const loopOn = (pad.params.loopmodes ?? 0) > 0;
  return [
    mapping,
    el("div", { class: "wav-tools" },
      el("button", { class: "small", title: "Play the window of the file as it is, without pitch and envelope", onclick: () => {
        if (wavePlayer.playing) return wavePlayer.stop();
        const r = view.region; if (r) wavePlayer.play(view, r.start, r.end);
      } }, "▶ Play region"),
      snapToggle(),
      el("button", { class: "small", title: "Play and loop the whole file", onclick: () => apply({ start: 0, length: view.frames, loop_start: 0, loop_end: view.frames }) }, "Whole file"),
      el("button", { class: "small", title: "Put the loop points on the start and end of the window", onclick: () => apply({ loop_start: view.region.start, loop_end: view.region.end }) }, "Loop = window"),
      el("button", { class: "small", title: "Cut, fade and normalize the sample; the result can replace this zone's file", onclick: () => openAudioEditor(zone.source, { zone }) }, "Edit audio ..."),
      info),
    canvas,
    el("div", { class: "pad-form" },
      el("label", {}, "Start (frames)", fields.start),
      el("label", {}, "Length (frames)", fields.length),
      el("label", {}, "Loop start", fields.loop_start),
      el("label", {}, "Loop end", fields.loop_end)),
    el("p", { class: "muted hint-small" },
      "Drag the white lines at the top to set where the zone starts and stops, the green L and E at the bottom for the loop. ",
      loopOn ? "Loop is on in Setup: a held note repeats between L and E." : "Loop is off in Setup: the loop points are kept but do not play."),
  ];
}

// The project marks the pads as changed after edits; outside a project this does nothing
function schedulePadChange() {
  if (typeof proj !== "undefined" && proj.padsOpen) { renderProjectHead(); schedulePadHistory(); }
}

// ---------- playback ----------

// Voices of the editor preview, the keys and the sequencer. A note picks its zone by key and velocity, plays
// it shifted from the root note, loops it with Loop on while held, and ends with the note with Launch Gate.
const multisamplePlayer = {
  buffers: new Map(),
  voices: new Set(),
  preview: null,

  cached(ctx, source) {
    const entry = this.buffers.get(source);
    return entry && entry.ctx === ctx ? entry.audio : null;
  },

  async load(source) {
    const ctx = audioOut.context();
    const cached = this.cached(ctx, source);
    if (cached) return cached;
    const audio = await loadPcm(source);
    this.buffers.set(source, { ctx, audio });
    while (this.buffers.size > 160) this.buffers.delete(this.buffers.keys().next().value);
    return audio;
  },

  // Loads the zones the notes of a sequence reach
  async preload(pad, notes) {
    if (!pad) return;
    const zones = new Set();
    for (const [note, velocity] of notes) { const z = zoneFor(pad, note, velocity); if (z) zones.add(z); }
    await Promise.all([...zones].map((z) => this.load(z.source)));
  },

  // The part of the file a zone plays, as one buffer: the window, reversed with Reverse; with Bidirect the
  // loop is followed by its reverse; Fade blends the end of the loop into the part before its start
  prepared(zone, params, audio) {
    const ctx = audioOut.context();
    const w = zoneWindow(zone, audio.channels[0].length);
    const mode = params.loopmodes ?? 0;
    const fade = mode === 1 ? (params.loopfadeamt ?? 0) / 1000 : 0;
    const key = [zone.source, w.start, w.length, w.loopStart, w.loopEnd, mode, fade, params.reverse ? 1 : 0].join("|");
    const cached = MULTISAMPLE_PREPARED.get(zone);
    if (cached && cached.ctx === ctx && cached.key === key) return cached.result;
    const parts = audio.channels.map((data) => {
      const part = data.slice(w.start, w.start + w.length);
      if (params.reverse) part.reverse();
      return part;
    });
    // Loop points inside the window, counted from where the zone starts
    let ls = Math.max(0, Math.min(w.length - 1, w.loopStart - w.start));
    let le = Math.max(ls + 1, Math.min(w.length, w.loopEnd - w.start));
    if (params.reverse) [ls, le] = [w.length - le, w.length - ls];
    let channels = parts;
    let loop = null;
    if (mode === 1) {
      const span = le - ls;
      const blend = Math.min(Math.round(span * fade), ls);
      if (blend > 1) {
        channels = parts.map((part) => {
          const out = part.slice();
          for (let i = 0; i < blend; i++) {
            const t = i / blend;
            out[le - blend + i] = part[le - blend + i] * Math.cos(t * Math.PI / 2) + part[ls - blend + i] * Math.sin(t * Math.PI / 2);
          }
          return out;
        });
      }
      loop = [ls, le];
    } else if (mode === 2) {
      channels = parts.map((part) => {
        const out = new Float32Array(le + (le - ls));
        out.set(part.subarray(0, le));
        for (let i = 0; i < le - ls; i++) out[le + i] = part[le - 1 - i];
        return out;
      });
      loop = [ls, le + (le - ls)];
    }
    const buffer = ctx.createBuffer(channels.length, channels[0].length, audio.rate);
    channels.forEach((data, c) => buffer.copyToChannel(data, c));
    const result = { buffer, loop };
    MULTISAMPLE_PREPARED.set(zone, { ctx, key, result });
    return result;
  },

  // Starts a note. opts: gate (seconds held, null while a key is held), fxInfo, owner (track or "preview"),
  // live (current pad params), track (for the LEDs of the sequencer). Returns the voice or null.
  start(pad, note, velocity, when, opts = {}) {
    const zone = zoneFor(pad, note, velocity);
    if (!zone) return null;
    const ctx = audioOut.context();
    const audio = this.cached(ctx, zone.source);
    if (!audio) { this.load(zone.source).catch(() => {}); return null; }
    const params = multisampleParams(pad);
    const launch = params.samtrigtype ?? 1;
    const owner = opts.owner ?? "preview";
    // Toggle: the same note again ends the one that sounds
    if (launch === 2 && opts.gate != null) {
      const on = [...this.voices].find((v) => v.owner === owner && v.note === note && !v.ended);
      if (on) { this.stopVoice(on, when); return null; }
    }
    const { buffer, loop } = this.prepared(zone, params, audio);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    const at = Math.max(when, ctx.currentTime);
    node.playbackRate.value = Math.pow(2, (note - zone.root) / 12 + (params.pitch || 0) / 1000 / 12);
    if (loop) { node.loop = true; node.loopStart = loop[0] / buffer.sampleRate; node.loopEnd = loop[1] / buffer.sampleRate; }
    const live = opts.live || (() => pad.params);
    const fx = fxEngine.connectVoice(ctx, node, params, velocity / 127, opts.fxInfo || padFxContext(), at, live);
    // Poly: the oldest voices of the same owner end when there are more than the setting allows
    const limit = MULTISAMPLE_POLY[params.polymode ?? 0] ?? 1;
    const others = [...this.voices].filter((v) => v.owner === owner && !v.ended);
    others.slice(0, Math.max(0, others.length - limit + 1)).forEach((v) => this.stopVoice(v, at));
    const voice = { node, fx, owner, note, zone, pad, ended: false, track: opts.track || null };
    this.voices.add(voice);
    node.start(at);
    // Gate ends the note with its length; Trigger and Toggle play the zone, a loop until the note ends
    if (opts.gate != null && (launch === 1 || loop)) this.stopVoice(voice, at + opts.gate);
    const light = opts.light !== false;
    if (light) setTimeout(() => { if (!voice.ended) markMultisampleNote(note, zone, true); }, Math.max(0, (at - ctx.currentTime) * 1000));
    node.onended = () => {
      voice.ended = true;
      fx.dispose();
      this.voices.delete(voice);
      if (light) markMultisampleNote(note, zone, false);
      if (this.preview === voice) { this.preview = null; markPlaying(); }
    };
    return voice;
  },

  stopVoice(voice, when) {
    if (!voice || voice.ended) return;
    try { voice.node.stop(Math.max(when ?? 0, audioOut.context().currentTime)); } catch (_) { /* ended */ }
  },

  release(voice) {
    const params = multisampleParams(voice.pad);
    // Gate and a looping zone end when the key is let go; Trigger without loop plays on
    if ((params.samtrigtype ?? 1) === 1 || (params.loopmodes ?? 0) > 0) this.stopVoice(voice, 0);
  },

  keyDown(pad, note, velocity) {
    const zone = zoneFor(pad, note, velocity);
    if (!zone) return null;
    stop();
    wavePlayer.stop();
    padPreview.stop();
    if (!this.cached(audioOut.context(), zone.source)) {
      this.load(zone.source).then(() => {}).catch((err) => toast(err.message, true));
      return null;
    }
    return this.start(pad, note, velocity, audioOut.context().currentTime, { owner: "keys" });
  },

  // ▶ in the editor: the zone at its root note and recorded velocity; a second click stops it
  async previewZone(pad, zone) {
    if (!zone || !zone.source) return;
    const same = this.preview && this.preview.zone === zone;
    this.stopPreview();
    if (same) return;
    stop();
    wavePlayer.stop();
    padPreview.stop();
    try { await this.load(zone.source); } catch (err) { toast(err.message, true); return; }
    const velocity = Math.max(zone.vel_low, Math.min(zone.vel_high, zone.vel_root || 100));
    // The zone itself, also when another zone would win the note
    const only = { ...pad, zones: [zone] };
    Object.defineProperty(only, "params", { get: () => pad.params });
    this.preview = this.start(only, zone.root, velocity, audioOut.context().currentTime + 0.02, { owner: "preview" });
    this.previewShape = this.shapeOf(pad, zone);
    markPlaying();
  },

  shapeOf(pad, zone) {
    const p = multisampleParams(pad);
    return JSON.stringify([zone.source, zone.root, zone.start, zone.length, zone.loop_start, zone.loop_end, p.loopmodes, p.loopfadeamt, p.reverse, p.pitch, p.samtrigtype]);
  },

  // A preview whose window, loop or pitch changed starts again with the new values
  followEdits() {
    const v = this.preview;
    if (!v || v.ended || this.previewShape === this.shapeOf(v.pad, v.zone)) return;
    const pad = multisamplePad();
    const zone = v.zone;
    this.stopPreview();
    if (pad) this.previewZone(pad, zone);
  },

  stopPreview() {
    if (this.preview) { this.stopVoice(this.preview, 0); this.preview = null; }
  },

  stopOwner(owner) { for (const v of [...this.voices]) if (owner === undefined || v.owner === owner) this.stopVoice(v, 0); },

  stopAll() { this.stopOwner(); this.preview = null; },

  // Notes of the sequencer: every voice that belongs to a track
  stopSequencer() { for (const v of [...this.voices]) if (typeof v.owner === "object") this.stopVoice(v, 0); },

  get playing() { return !!this.preview && !this.preview.ended; },
};
