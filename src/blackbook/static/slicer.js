"use strict";

// Slicer: one WAV with up to 128 slices, each played as a plain hit, without grains. In the builder and the
// project's Slicer tab the track is held as pad 0 of the pad grid with `slices`, like the Shredder, whose slice
// grid and WAV tab it shares (shredder.js).

const SLICER_TABS = ["Sound", "Setup", "Env/LFO", "WAV"];
// Quant list (2 bars to 1/64, None) in quarter notes; None is 0
const SLICER_QUANT_QUARTERS = [8, 4, 2, 4 / 3, 1, 2 / 3, 1 / 2, 1 / 3, 1 / 4, 1 / 6, 1 / 8, 1 / 12, 1 / 16, 0];

const SLICER_HINTS = {
  Sound: "Level, pitch, pan, filter and drive apply to every slice. Poly sets how many slices play at once. Beat # is the length of the WAV in beats for Sync (0 is Auto: the nearest power of two at the tempo). A Slicer has no Delay and Reverb of its own, as on the device: it reaches the master effects only through the track sends of the project mixer. ▶ plays the selected slice with these settings and the envelope (FX button, top bar; modelled on recordings of the device).",
  Setup: "Quant delays a slice the sequencer triggers to the next point of its grid. Seq changes which slice a trigger plays: the track keeps a position that is added to the slice of each trigger and moves on with every trigger (Forward up, Backwards down, Random anywhere, Stagger up and down); Seq restart on the WAV tab sets it back. Act Slice is the slice the device shows as active. Launch: Trigger plays the slice to its end, Gate while the note is held, Toggle until the next note. Loop repeats the slice. Sync stretches the WAV to the tempo without a change of pitch, by Beat #.",
  "Env/LFO": "Times and curve shapes of the envelope are measured on the device. ▶ plays attack, decay and sustain; release and LFO are heard on the device only.",
};

function slicerParams(pad) {
  const defaults = Object.fromEntries((state.padParamsByType.slicer || []).map((p) => [p.key, p.default]));
  return { ...defaults, ...((pad && pad.params) || {}) };
}

// Voices of the editor preview and the sequencer. A slice plays from its position to the next slice (with
// Play Thru to the end of the file), with Loop it repeats; with Sync the file is stretched to the tempo first.
const slicerPlayer = {
  voices: new Set(),
  preview: null,
  buffers: new Map(),
  // Seq position per owner (track or "preview")
  seq: new Map(),

  // The audio a pad plays at a tempo: the file, or with Sync stretched to Beat # at the tempo
  key(pad, tempo) {
    const p = slicerParams(pad);
    return p.slicersync ? `${pad.source}|${tempo}|${p.beatcount}|${p.pitch}` : `${pad.source}`;
  },

  cached(ctx, pad, tempo) {
    const entry = this.buffers.get(this.key(pad, tempo));
    return entry && entry.ctx === ctx && entry.buffer ? entry : null;
  },

  async load(pad, tempo) {
    const ctx = audioOut.context();
    const key = this.key(pad, tempo);
    const ready = this.buffers.get(key);
    if (ready && ready.ctx === ctx) return ready.job;
    const entry = { ctx, job: null, buffer: null };
    this.buffers.set(key, entry);
    entry.job = (async () => {
      const audio = await loadPcm(pad.source);
      const frames = audio.channels[0].length;
      const p = slicerParams(pad);
      let channels = audio.channels;
      if (p.slicersync) {
        const seconds = frames / audio.rate;
        const beats = p.beatcount > 0 ? p.beatcount : Math.pow(2, Math.max(0, Math.round(Math.log2(Math.max((seconds * tempo) / 60, 1)))));
        const rate = Math.pow(2, (p.pitch || 0) / 1000 / 12);
        const length = Math.round(((beats * 60) / tempo) * audio.rate * rate);
        if (Math.abs(length - frames) >= 2 && length / frames <= 8 && length / frames >= 1 / 8) {
          const response = await fetch(`/api/pcm/stretch?src=${encodeURIComponent(pad.source)}&length=${length}`);
          if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || response.statusText);
          channels = deinterleave(await response.arrayBuffer(), Number(response.headers.get("X-Channels")));
        }
      }
      const buffer = ctx.createBuffer(channels.length, channels[0].length, audio.rate);
      channels.forEach((data, c) => buffer.copyToChannel(data, c));
      // With Sync the playback rate adds the pitch, so the stretch includes it and the length stays
      return Object.assign(entry, { buffer, ratio: channels[0].length / frames, frames });
    })();
    entry.job.catch(() => this.buffers.delete(key));
    while (this.buffers.size > 6) this.buffers.delete(this.buffers.keys().next().value);
    return entry.job;
  },

  // The slice a trigger plays after the Seq step, and the step for the next trigger
  seqSlice(pad, owner, index) {
    const p = slicerParams(pad);
    const count = shredderSlices(pad).length;
    const mode = p.slicestepmode ?? 0;
    if (!mode || count < 2) return index;
    const x = this.seq.get(owner) || 0;
    const played = (((index + x) % count) + count) % count;
    let next = x;
    if (mode === 1) next = x + 1;
    else if (mode === 2) next = x - 1;
    else if (mode === 3) next = Math.floor(Math.random() * count);
    else next = x + [-2, -1, 1, 2][Math.floor(Math.random() * 4)];
    this.seq.set(owner, next);
    return played;
  },

  restartSeq(owner) { if (owner === undefined) this.seq.clear(); else this.seq.delete(owner); },

  // One slice from `when`. opts: velocity (0 to 1), fxInfo, gate (seconds held), owner, preview, light
  startVoice(pad, entry, index, when, opts = {}) {
    const ctx = audioOut.context();
    const params = slicerParams(pad);
    const owner = opts.owner ?? "preview";
    const launch = params.samtrigtype ?? 0;
    // Toggle: a note switches the Slicer on, the next note switches it off, whatever slice it plays
    if (launch === 2 && !opts.preview) {
      const on = [...this.voices].filter((v) => v.owner === owner && !v.ended);
      if (on.length) { on.forEach((v) => this.stopVoice(v, when)); return null; }
    }
    const slice = this.seqSlice(pad, owner, index);
    const frames = entry.frames;
    const [from, to] = shredderSliceRange(pad, slice, frames);
    const ratio = entry.ratio || 1;
    const rate = entry.buffer.sampleRate;
    const start = (from * ratio) / rate;
    const end = (to * ratio) / rate;
    const node = ctx.createBufferSource();
    node.buffer = entry.buffer;
    // With Sync the stretch holds the pitch already
    node.playbackRate.value = Math.pow(2, (params.pitch || 0) / 1000 / 12);
    const loop = !!params.loopmode;
    if (loop) { node.loop = true; node.loopStart = start; node.loopEnd = end; }
    const at = Math.max(when, ctx.currentTime);
    const fx = fxEngine.connectVoice(ctx, node, params, opts.velocity ?? 1, opts.fxInfo || padFxContext(), at, () => slicerParams(pad));
    // Mono: a new slice ends the one before; Poly 2 keeps one more
    const keep = (params.polymodeslice ?? 0) === 1 ? 1 : 0;
    const others = [...this.voices].filter((v) => v.owner === owner && !v.ended);
    others.slice(0, Math.max(0, others.length - keep)).forEach((v) => this.stopVoice(v, at));
    const voice = { node, fx, owner, pad, index: slice, ended: false, at, start, end, loop, speed: node.playbackRate.value, ratio, preview: !!opts.preview };
    this.voices.add(voice);
    if (loop) node.start(at, start); else node.start(at, start, end - start);
    // Gate ends with the note; a looping slice ends with the note too unless it is toggled
    if (opts.gate != null && (launch === 1 || (loop && launch === 0))) this.stopVoice(voice, at + opts.gate);
    if (opts.light) {
      const grid = () => document.querySelector(`#pads .slice[data-index="${slice}"]`);
      setTimeout(() => { if (!voice.ended) { const n = grid(); if (n) n.classList.add("on"); } }, Math.max(0, (at - ctx.currentTime) * 1000));
      voice.unlight = () => { const n = grid(); if (n) n.classList.remove("on"); };
    }
    node.onended = () => {
      voice.ended = true;
      fx.dispose();
      this.voices.delete(voice);
      if (voice.unlight) voice.unlight();
      if (this.preview === voice) { this.preview = null; markShredderPlaying(); markPlaying(); }
    };
    return voice;
  },

  stopVoice(voice, when) {
    if (!voice || voice.ended) return;
    try { voice.node.stop(Math.max(when ?? 0, audioOut.context().currentTime)); } catch (_) { /* ended */ }
  },

  playingSlice(pad) { return this.preview && !this.preview.ended && this.preview.pad === pad ? this.preview.index : null; },

  get playing() { return !!this.preview && !this.preview.ended; },

  // Read position of the previewed slice in frames of the file, for the playhead
  position() {
    const v = this.preview;
    if (!v || v.ended) return null;
    const ctx = audioOut.context();
    const played = Math.max(0, ctx.currentTime - v.at) * v.speed;
    let pos = v.start + played;
    if (v.loop && v.end > v.start) pos = v.start + (played % (v.end - v.start));
    const rate = v.node.buffer.sampleRate;
    return Math.min(v.end, pos) * rate / v.ratio;
  },

  async toggle(pad, index) {
    if (this.preview && !this.preview.ended && this.preview.pad === pad && this.preview.index === index) { this.stop(); return; }
    await this.start(pad, index);
  },

  // Editor preview: one slice until its end, a second click or another preview
  async start(pad, index) {
    if (!pad || !pad.source) return;
    this.stop();
    stop();
    wavePlayer.stop();
    padPreview.stop();
    const tempo = padFxContext().tempo;
    const token = {};
    this.pending = token;
    let entry;
    try { entry = await this.load(pad, tempo); } catch (err) { toast(err.message, true); return; }
    if (this.pending !== token) return;
    this.preview = this.startVoice(pad, entry, index, audioOut.context().currentTime + 0.02, { preview: true, owner: "preview" });
    markShredderPlaying();
    markPlaying();
  },

  stop() {
    this.pending = null;
    if (this.preview) { this.stopVoice(this.preview, 0); this.preview = null; }
    markShredderPlaying();
  },

  // Ends the voices of the sequencer, the editor preview plays on
  stopSequencer() { for (const v of [...this.voices]) if (!v.preview) this.stopVoice(v, 0); this.restartSeq(); },

  stopAll() { for (const v of [...this.voices]) this.stopVoice(v, 0); this.preview = null; this.restartSeq(); markShredderPlaying(); },
};

// The player of the slice grid: the Slicer's or the Shredder's grain engine
function slicePlayer() { return padKind() === "slicer" ? slicerPlayer : shredderPlayer; }
