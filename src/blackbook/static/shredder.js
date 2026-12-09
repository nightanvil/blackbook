"use strict";

// Shredder: one WAV with up to 128 slices, each played through the grain engine. In the builder and the
// project's Shredder tab the track is held as pad 0 of the pad grid, with `slices` (positions in frames).
// The grain rules are measured on the device.

const SHREDDER_MAX_SLICES = 128;
const SHREDDER_MIDI_SLICES = 92;
const SHREDDER_TABS = ["Sound", "Grain", "Env/LFO", "WAV"];
const SHREDDER_MAX_GRAINS = 16;
// Sync Rate list (8 bars to 1/64) in quarter notes
const SHREDDER_SYNC_QUARTERS = [32, 16, 8, 4, 2, 4 / 3, 1, 2 / 3, 1 / 2, 1 / 3, 1 / 4, 1 / 6, 1 / 8, 1 / 12, 1 / 16];

function shredderGrainSeconds(size) { return 0.02 * Math.pow(2, 6.65 * (size ?? 500) / 1000); }

function shredderIntervalSeconds(params, tempo) {
  if (params.gransgrainbeatsync) return SHREDDER_SYNC_QUARTERS[params.granssyncrate ?? 0] * 60 / (tempo || 120);
  return 0.0066 * Math.pow(2, 8.23 * (1 - (params.gransgraindensity ?? 500) / 1000));
}

// Full span around the play position that grains are taken from
function shredderWindowSeconds(window) { const x = (window ?? 0) / 1000; return 38 * x * x * x; }

// Grain length after the limit of 16 grains at once: longer grains are cut to 15 intervals
function shredderGrainLength(params, interval) {
  const length = shredderGrainSeconds(params.gransgrainsize);
  return length / interval + 1 > SHREDDER_MAX_GRAINS ? (SHREDDER_MAX_GRAINS - 1) * interval : length;
}

function shredderSlices(pad) { return pad && pad.slices && pad.slices.length ? pad.slices : [0]; }

// Frames a slice plays: to the next slice, with Play Thru to the end of the file
function shredderSliceRange(pad, index, frames) {
  const slices = shredderSlices(pad);
  const start = Math.min(slices[index] ?? 0, Math.max(0, frames - 1));
  const end = (pad.params || {}).playthru ? frames : Math.min(slices[index + 1] ?? frames, frames);
  return [start, Math.max(start + 1, end)];
}

function shredderPad() { return state.pads[0] || null; }

function shredderSelectedSlice() {
  const count = shredderSlices(shredderPad()).length;
  const index = state.selectedSlice ?? 0;
  return Math.max(0, Math.min(count - 1, index));
}

// ---------- grain playback ----------

const HANN = Float32Array.from({ length: 256 }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 255));
const HANN_SECOND_HALF = HANN.slice(128);

// Settings of a Shredder pad with the defaults of a new one filled in
function shredderParams(pad) {
  const defaults = Object.fromEntries((state.padParamsByType.shredder || []).map((p) => [p.key, p.default]));
  return { ...defaults, ...((pad && pad.params) || {}) };
}

// Grain voices of the editor preview and of the sequencer. Every planning pass reads the settings and slices
// of the pad again, so edits are heard while a slice plays.
const shredderPlayer = {
  voices: new Set(),
  preview: null,
  timer: 0,
  buffers: new Map(),

  get playing() { return this.preview !== null; },

  playingSlice(pad) { return this.preview && this.preview.pad === pad ? this.preview.index : null; },

  cached(ctx, source) {
    const entry = this.buffers.get(source);
    return entry && entry.ctx === ctx ? entry.buffer : null;
  },

  async buffer(ctx, source) {
    const cached = this.cached(ctx, source);
    if (cached) return cached;
    const audio = await loadPcm(source);
    const buffer = ctx.createBuffer(audio.channels.length, audio.channels[0].length, audio.rate);
    audio.channels.forEach((data, c) => buffer.copyToChannel(data, c));
    this.buffers.set(source, { ctx, buffer });
    while (this.buffers.size > 3) this.buffers.delete(this.buffers.keys().next().value);
    return buffer;
  },

  // A second start of the same slice stops it, as Toggle does on the device
  async toggle(pad, index) {
    if (this.preview && this.preview.pad === pad && this.preview.index === index) { this.stop(); return; }
    await this.start(pad, index);
  },

  // Editor preview: one slice until its end, a second click or another preview
  async start(pad, index) {
    if (!pad || !pad.source) return;
    this.stop();
    stop();
    wavePlayer.stop();
    padPreview.stop();
    const ctx = audioOut.context();
    const token = {};
    this.preview = token;
    markShredderPlaying();
    let buffer;
    try { buffer = await this.buffer(ctx, pad.source); } catch (err) { if (this.preview === token) this.stop(); toast(err.message, true); return; }
    if (this.preview !== token) return;
    this.preview = this.startVoice(pad, buffer, index, ctx.currentTime + 0.03, { fxInfo: padFxContext(), preview: true });
    markShredderPlaying();
    markPlaying();
  },

  // One slice from `when`. opts: velocity (0 to 1), fxInfo, gate (seconds the note is held), preview
  startVoice(pad, buffer, index, when, opts = {}) {
    const ctx = audioOut.context();
    const params = shredderParams(pad);
    const launch = params.samtrigtype ?? 0;
    // Toggle: a note switches the Shredder on, the next note switches it off, whatever slice it plays
    if (launch === 2 && !opts.preview) {
      const on = [...this.voices].filter((o) => !o.preview && o.toggle && o.pad === pad && !o.done && o.when < when && o.until > when);
      if (on.length) {
        on.forEach((o) => { o.until = when; });
        return null;
      }
    }
    // Connected only for a note that plays, so a switching-off note leaves no effect chain behind
    const bus = ctx.createGain();
    const fx = fxEngine.connectVoice(ctx, bus, params, opts.velocity ?? 1, opts.fxInfo || padFxContext(), when, () => shredderParams(pad));
    const [start] = shredderSliceRange(pad, index, buffer.length);
    const v = {
      ctx, pad, index, buffer, bus, fx, when, next: when, first: true, live: new Set(),
      start, pos: start, preview: !!opts.preview, toggle: launch === 2,
      // Gate stops with the note, Trigger and Toggle play to the end of the slice (with Play Thru the file)
      until: launch === 1 && opts.gate ? when + opts.gate : Infinity,
    };
    if (!v.preview) {
      // Mono: a new slice ends the one before; Poly 2 keeps one more
      const others = [...this.voices].filter((o) => !o.preview && o.pad === pad && !o.done);
      const keep = (params.polymodeslice ?? 0) === 1 ? 1 : 0;
      others.slice(0, Math.max(0, others.length - keep)).forEach((o) => { o.until = Math.min(o.until, when); });
    }
    this.voices.add(v);
    this.schedule(v);
    if (!this.timer) this.timer = setInterval(() => { for (const voice of [...this.voices]) this.schedule(voice); }, 25);
    return v;
  },

  // Grains are planned a little ahead: one interval apart, shifted by Jitter, read from the play position
  // scattered by Window, detuned at random, each under a Hann window; the first grain is its second half.
  // The play position moves on by Speed for every interval.
  schedule(v) {
    if (v.done) return;
    const ctx = v.ctx;
    const rate = v.buffer.sampleRate;
    const horizon = ctx.currentTime + 0.15;
    const p = shredderParams(v.pad);
    const slices = shredderSlices(v.pad);
    if (v.index >= slices.length || !v.pad.source) { this.finish(v); return; }
    const [start, end] = shredderSliceRange(v.pad, v.index, v.buffer.length);
    // A slice moved while it plays: the play position keeps its place inside the slice
    if (start !== v.start) { v.pos += start - v.start; v.start = start; }
    const speed = (p.gransspeed ?? 1000) / 1000;
    const interval = shredderIntervalSeconds(p, (v.preview ? padFxContext() : seqFxContext()).tempo);
    const length = shredderGrainLength(p, interval);
    const pitch = Math.pow(2, (p.pitch || 0) / 1000 / 12);
    const jitter = (p.gransgrainjitter || 0) / 1000;
    const detune = (p.gransgraindetune || 0) / 1000;
    const window = shredderWindowSeconds(p.gransgrainwindow) * rate;
    v.speed = speed;
    v.end = end;
    while (v.next < horizon) {
      if ((speed > 0 && v.pos >= end) || v.next >= v.until) { v.done = true; break; }
      const shift = v.first ? 0 : (Math.random() * 2 - 1) * jitter * interval;
      const at = Math.max(ctx.currentTime, v.next + shift);
      const ratio = pitch * Math.pow(2, ((Math.random() * 2 - 1) * detune) / 12);
      const span = v.first ? length / 2 : length;
      const read = Math.min(Math.max(0, v.pos + (Math.random() - 0.5) * window), v.buffer.length - 1);
      const source = ctx.createBufferSource();
      source.buffer = v.buffer;
      source.playbackRate.value = ratio;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      gain.gain.setValueCurveAtTime(v.first ? HANN_SECOND_HALF : HANN, at, span);
      source.connect(gain).connect(v.bus);
      source.start(at, read / rate, span * ratio);
      source.stop(at + span + 0.01);
      v.live.add(source);
      source.onended = () => {
        v.live.delete(source);
        gain.disconnect();
        if (v.done && !v.live.size) this.finish(v);
      };
      v.posAt = v.next;
      v.posFrom = v.pos;
      v.next += interval;
      v.pos += speed * interval * rate;
      v.first = false;
    }
    if (v.done && !v.live.size) this.finish(v);
  },

  finish(v) {
    if (!this.voices.has(v)) return;
    this.voices.delete(v);
    v.done = true;
    for (const source of v.live) { try { source.stop(); } catch (_) { /* not started yet */ } }
    v.live.clear();
    v.fx.dispose();
    setTimeout(() => v.bus.disconnect(), 50);
    if (!this.voices.size) { clearInterval(this.timer); this.timer = 0; }
    if (this.preview === v) {
      this.preview = null;
      markShredderPlaying();
      if (typeof markPlaying === "function") markPlaying();
    }
  },

  // Read position of the previewed slice in frames, for the playhead
  position() {
    const v = this.preview;
    if (!v || !v.ctx || v.posAt == null) return null;
    const pos = v.posFrom + v.speed * (v.ctx.currentTime - v.posAt) * v.buffer.sampleRate;
    return Math.max(v.start, Math.min(v.end, pos));
  },

  // Ends the editor preview
  stop() {
    const v = this.preview;
    this.preview = null;
    if (v && v.ctx) this.finish(v);
    markShredderPlaying();
  },

  // Ends the voices of the sequencer, the editor preview plays on
  stopSequencer() {
    for (const v of [...this.voices]) if (!v.preview) this.finish(v);
  },

  // Ends every voice, also those of the sequencer
  stopAll() {
    for (const v of [...this.voices]) this.finish(v);
    this.preview = null;
    markShredderPlaying();
  },
};

// Tempo and mixer for slices played by the sequencer
function seqFxContext() {
  return typeof proj !== "undefined" && proj.data ? projectFxContext(currentTrack()) : padFxContext();
}

function markShredderPlaying() {
  const grid = document.getElementById("pads");
  if (!grid || !grid.classList.contains("slices")) return;
  const playing = slicePlayer().playingSlice(shredderPad());
  grid.querySelectorAll(".slice").forEach((node) => node.classList.toggle("playing", Number(node.dataset.index) === playing));
}

function playShredderSlice(index) {
  const pad = shredderPad();
  if (!pad || !pad.source) return;
  slicePlayer().toggle(pad, index ?? shredderSelectedSlice());
}

// ---------- slice grid ----------

function setShredderSample(source) {
  const old = shredderPad();
  shredderPlayer.stop();
  slicerPlayer.stop();
  // A new WAV keeps the sound and grain settings and starts as one slice, as Paste does on the device
  state.pads[0] = old
    ? { ...old, source, filename: null, frames: null, slices: [0] }
    : { source, params: defaultPadParams(), slices: [0], frames: null };
  state.selectedPad = 0;
  state.selectedSlice = 0;
  renderPads();
}

function renderShredderGrid(grid) {
  const pad = shredderPad();
  state.selectedPad = 0;
  grid.classList.add("slices");
  let area;
  if (!pad) {
    area = el("div", { class: "slice-area empty muted" }, padKind() === "slicer"
      ? "Drop one WAV here. A Slicer plays one file, cut into up to 128 slices."
      : "Drop one WAV here. A Shredder plays one file, cut into up to 128 slices.");
  } else {
    const slices = shredderSlices(pad);
    const selected = shredderSelectedSlice();
    const playing = slicePlayer().playingSlice(pad);
    const cells = slices.map((pos, index) => el("button", {
      class: "slice" + (index === selected ? " selected" : "") + (index === playing ? " playing" : "") + (index >= SHREDDER_MIDI_SLICES ? " beyond" : ""),
      "data-index": String(index),
      title: `Slice ${index + 1} at frame ${pos}` + (index >= SHREDDER_MIDI_SLICES ? ". MIDI notes do not reach it, only the grid." : `, MIDI note ${36 + index}`),
      onclick: () => {
        state.selectedSlice = index;
        if (state.autoPreview) playShredderSlice(index); else slicePlayer().stop();
        renderPads();
      },
    }, String(index + 1)));
    area = el("div", { class: "slice-area", title: padKind() === "slicer" ? "Drop a WAV here to replace the sample; the settings stay" : "Drop a WAV here to replace the sample; the sound and grain settings stay" },
      el("div", { class: "slice-file" + (pad.source ? "" : " err") },
        pad.source ? baseName(pad.source) : `${pad.filename} (missing)`,
        el("span", { class: "muted" }, ` · ${slices.length} slice${slices.length === 1 ? "" : "s"}`)),
      ...cells);
  }
  makeDropTarget(area, (sources) => { if (sources.length) setShredderSample(sources[0]); });
  grid.replaceChildren(area);
}

// ---------- WAV tab: slices on the waveform ----------

// Positions where the level jumps up. A higher threshold keeps only the strongest attacks.
function scanTransients(channels, rate, threshold) {
  const hop = 256;
  const frames = channels[0].length;
  const count = Math.floor(frames / hop);
  if (count < 3) return [0];
  const level = new Float32Array(count);
  for (let k = 0; k < count; k++) {
    let sum = 0;
    for (let f = k * hop; f < (k + 1) * hop; f++) {
      let v = 0;
      for (const ch of channels) v += ch[f];
      sum += v * v;
    }
    level[k] = 10 * Math.log10(sum / hop / channels.length + 1e-12);
  }
  let loudest = -Infinity;
  for (const v of level) if (v > loudest) loudest = v;
  // Rise in dB over the quietest of the last four hops
  // The file starts after silence, so a sound right at the start counts as an attack
  const rise = new Float32Array(count);
  for (let k = 0; k < count; k++) {
    let before = k ? Infinity : -120;
    for (let j = Math.max(0, k - 4); j < k; j++) before = Math.min(before, level[j]);
    rise[k] = level[k] > loudest - 50 ? Math.max(0, level[k] - before) : 0;
  }
  const minRise = 3 + 27 * threshold;
  const gap = Math.max(1, Math.round((0.05 * rate) / hop));
  const peaks = [];
  for (let k = 0; k < count; k++) {
    if (rise[k] < minRise) continue;
    if (peaks.length && k - peaks[peaks.length - 1].k < gap) {
      if (rise[k] > peaks[peaks.length - 1].rise) peaks[peaks.length - 1] = { k, rise: rise[k] };
      continue;
    }
    peaks.push({ k, rise: rise[k] });
  }
  const kept = peaks.length > SHREDDER_MAX_SLICES
    ? [...peaks].sort((a, b) => b.rise - a.rise).slice(0, SHREDDER_MAX_SLICES)
    : peaks;
  const positions = kept.map((p) => Math.max(0, (p.k - 1) * hop)).sort((a, b) => a - b);
  return positions.length ? positions : [0];
}

function gridSlices(frames, count) {
  return Array.from({ length: count }, (_, i) => Math.round((i * frames) / count));
}

function shredderWavTab(pad) {
  const canvas = el("canvas", { class: "pad-wave slice-wave" });
  const info = el("span", { class: "muted" }, "Reading the file ...");
  const posInput = el("input", { type: "number", min: 0, step: 1, class: "num", title: "Position of the selected slice in frames" });
  const selInput = el("input", { type: "number", min: 1, step: 1, class: "num", title: "Selected slice" });
  const countInput = el("input", { type: "number", min: 2, max: SHREDDER_MAX_SLICES, step: 1, value: state.shredderGridCount || 16, class: "num", title: "Number of equal slices" });
  const thresholdInput = el("input", { type: "number", min: 0, max: 100, step: 1, value: state.shredderThreshold ?? 50, class: "num", title: "Higher finds only the strongest attacks, lower finds more" });
  const warning = el("span", { class: "warn" });
  let cues = [];
  const cueButton = el("button", { class: "small", disabled: true, title: "Slices at the cue markers stored in the WAV (for example set in an audio editor)" }, "From WAV markers");
  pad.slices = [...shredderSlices(pad)];

  const view = new WaveView(canvas, {
    mode: "slices",
    snap: () => state.snapZero,
    onChange: (what, frame) => {
      if (what === "markers") {
        state.selectedSlice = view.selectedMarker;
        changed(false);
      } else if (what === "click") {
        const slices = pad.slices;
        let index = 0;
        while (index + 1 < slices.length && slices[index + 1] <= frame) index++;
        state.selectedSlice = index;
        view.selectedMarker = index;
        view.draw();
        sync();
        renderGridOnly();
      }
    },
  });
  view.markers = pad.slices;
  view.selectedMarker = shredderSelectedSlice();

  const renderGridOnly = () => {
    const grid = document.getElementById("pads");
    if (grid) renderShredderGrid(grid);
  };
  const sync = () => {
    const index = shredderSelectedSlice();
    selInput.max = pad.slices.length;
    selInput.value = index + 1;
    posInput.value = pad.slices[index];
    const n = pad.slices.length;
    info.textContent = view.frames ? `${n} slice${n === 1 ? "" : "s"} · ${view.frames} frames, ${fmtTime(view.frames, view.rate)}` : info.textContent;
    warning.textContent = n > SHREDDER_MIDI_SLICES ? `MIDI notes reach only the first ${SHREDDER_MIDI_SLICES} slices.` : "";
  };
  // Keeps the slices sorted and the selected one selected; the grid above follows
  const changed = (resort = true) => {
    const selectedPos = pad.slices[view.selectedMarker ?? 0];
    if (resort) {
      pad.slices = [...new Set(pad.slices)].sort((a, b) => a - b);
      view.markers = pad.slices;
      view.selectedMarker = Math.max(0, pad.slices.indexOf(selectedPos));
    }
    state.selectedSlice = view.selectedMarker ?? 0;
    view.draw();
    sync();
    renderGridOnly();
    if (typeof proj !== "undefined" && proj.padsOpen) { renderProjectHead(); schedulePadHistory(); }
  };
  const replaceAll = (positions, what) => {
    pad.slices = positions.slice(0, SHREDDER_MAX_SLICES);
    view.markers = pad.slices;
    view.selectedMarker = 0;
    changed();
    toast(`${pad.slices.length} slices ${what}`);
  };

  selInput.addEventListener("change", () => {
    view.selectedMarker = Math.max(0, Math.min(pad.slices.length - 1, Number(selInput.value) - 1));
    changed(false);
  });
  posInput.addEventListener("change", () => {
    const index = view.selectedMarker ?? 0;
    pad.slices[index] = Math.max(0, Math.min(view.frames - 1, view.snapFrame(Math.round(Number(posInput.value) || 0))));
    changed();
  });

  loadPcm(pad.source).then(({ rate, channels }) => {
    if (shredderPad() !== pad) return;
    view.setAudio(channels, rate);
    pad.frames = view.frames;
    sync();
  }).catch((err) => { info.textContent = err.message; info.className = "err"; });
  api("GET", "/api/wavinfo?src=" + encodeURIComponent(pad.source)).then((data) => {
    cues = [...new Set(data.cues || [])].filter((c) => c < data.frames).sort((a, b) => a - b);
    cueButton.disabled = !cues.length;
    cueButton.title = cues.length ? `${cues.length} cue markers in the WAV become the slices` : "This WAV has no cue markers";
  }).catch(() => {});
  cueButton.addEventListener("click", () => replaceAll(cues, "from the WAV markers"));

  // The playhead follows the read position while a slice of this pad plays
  const follow = () => {
    if (!canvas.isConnected) return;
    const player = slicePlayer();
    const pos = player.playingSlice(pad) != null ? player.position() : null;
    if (!wavePlayer.playing && view.playhead !== pos) {
      view.playhead = pos;
      if (pos != null && pad.params.slicescroll && (pos < view.viewStart || pos > view.viewEnd)) view.scroll(pos - view.viewStart);
      view.draw();
    }
    requestAnimationFrame(follow);
  };
  requestAnimationFrame(follow);

  const sliceParams = padParamsList().filter((p) => p.group === "WAV");
  return [
    el("div", { class: "wav-tools" },
      el("button", { class: "small", title: padKind() === "slicer" ? "Play the selected slice with the Slicer's settings" : "Play the selected slice through the grain engine", onclick: () => playShredderSlice(view.selectedMarker ?? 0) }, "▶ Slice"),
      el("button", { class: "small", title: "Play the file from the cursor without grains, as touching the WAV view of the device", onclick: () => {
        if (wavePlayer.playing) return wavePlayer.stop();
        slicePlayer().stop();
        wavePlayer.play(view, view.cursor ?? 0, view.frames);
      } }, "▶ From cursor"),
      snapToggle(),
      el("button", { class: "small", onclick: () => openAudioEditor(pad.source, { slot: 0 }) }, "Edit audio ..."),
      info),
    canvas,
    el("div", { class: "wav-tools" },
      el("button", { class: "small", title: "New slice at the cursor; click the waveform to set the cursor", onclick: () => {
        if (pad.slices.length >= SHREDDER_MAX_SLICES) { toast(`A ${padKind() === "slicer" ? "Slicer" : "Shredder"} holds at most ${SHREDDER_MAX_SLICES} slices`, true); return; }
        const at = view.snapFrame(view.cursor ?? 0);
        if (pad.slices.includes(at)) return;
        pad.slices.push(at);
        view.selectedMarker = pad.slices.length - 1;
        changed();
      } }, "Add"),
      el("button", { class: "small", title: "Delete the selected slice; it merges into the slice before it", onclick: () => {
        if (pad.slices.length <= 1) return;
        const index = view.selectedMarker ?? 0;
        pad.slices.splice(index, 1);
        view.selectedMarker = Math.max(0, index - 1);
        changed();
      } }, "Delete"),
      el("button", { class: "small", title: "Remove every slice; one slice covers the whole file", onclick: () => replaceAll([0], "left: one slice over the whole file") }, "Clear slices"),
      el("span", { class: "sep" }),
      el("label", { class: "inline" }, "Count ", countInput),
      el("button", { class: "small", title: "Divide the file into equal slices, replacing all slices", onclick: () => {
        const count = Math.max(2, Math.min(SHREDDER_MAX_SLICES, Math.round(Number(countInput.value) || 16)));
        state.shredderGridCount = count;
        if (!view.frames) return;
        replaceAll(gridSlices(view.frames, count).map((f, i) => (i ? view.snapFrame(f) : 0)), "on a grid");
      } }, "Grid"),
      el("label", { class: "inline" }, "Threshold (%) ", thresholdInput),
      el("button", { class: "small", title: "Find the attacks in the file and put a slice on each, replacing all slices", onclick: () => {
        const threshold = Math.max(0, Math.min(100, Number(thresholdInput.value) || 0));
        state.shredderThreshold = threshold;
        if (!view.frames) return;
        replaceAll(scanTransients(view.channels, view.rate, threshold / 100).map((f) => view.snapFrame(f)), "found");
      } }, "Scan"),
      cueButton,
      padKind() === "slicer" ? el("button", { class: "small", title: "The Seq position starts again at 0, so the next trigger plays its own slice; only with Seq other than None (Setup)", disabled: !(pad.params.slicestepmode > 0), onclick: () => slicerPlayer.restartSeq() }, "Seq restart") : null),
    el("div", { class: "pad-form" },
      el("label", {}, "Sel Slice", selInput),
      el("label", {}, "Slice Pos (frames)", posInput),
      sliceParams.map((p) => paramControl(pad, p)),
      warning),
    el("p", { class: "muted hint-small" }, "Each white line starts a slice, its number sits on the flag. Click the waveform to set the cursor and select the slice under it, drag a line to move it. Slice n plays from MIDI note 35 + n (C2 is slice 1). Play Thru lets a slice run on into the next ones; Scroll makes the waveform follow the playhead. The WAV itself is not changed."),
  ];
}

// ---------- Grain tab ----------

function drawGrains(svg, params) {
  const w = 300, h = 90, top = 8, bottom = h - 6;
  const tempo = padFxContext().tempo;
  const interval = shredderIntervalSeconds(params, tempo);
  const length = shredderGrainLength(params, interval);
  // One second, or three grains when they are further apart
  const span = Math.max(1, 3 * interval + length);
  const x = (s) => (s / span) * w;
  const shapes = [svgEl("line", { x1: 0, y1: bottom, x2: w, y2: bottom, class: "gaxis" })];
  const count = Math.min(200, Math.ceil(span / interval) + 1);
  for (let i = 0; i < count; i++) {
    const t0 = i * interval;
    if (t0 > span) break;
    const points = [];
    for (let j = 0; j <= 24; j++) {
      const u = j / 24;
      points.push(`${x(t0 + u * length)},${bottom - (0.5 - 0.5 * Math.cos(2 * Math.PI * u)) * (bottom - top)}`);
    }
    shapes.push(svgEl("polyline", { points: points.join(" "), class: "gline" }));
  }
  svg.replaceChildren(...shapes);
  const at = Math.min(SHREDDER_MAX_GRAINS, Math.ceil(length / interval));
  const windowSpan = shredderWindowSeconds(params.gransgrainwindow);
  return `Grains of ${fmtSec(length)} every ${fmtSec(interval)}${params.gransgrainbeatsync ? ` (${tempo} BPM)` : ""}, up to ${at} at once`
    + (windowSpan > 0 ? ` · taken from ±${fmtSec(windowSpan / 2)} around the play position` : "");
}
