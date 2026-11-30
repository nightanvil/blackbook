"use strict";

// Master delay and reverb of the blackbox 2 for playback in the browser, with pad and track sends.
// Values follow the measurements in docs/card-format.md, section "Delay, reverb and sends".
// Marked APPROX where only one measuring point exists or where nothing was measured.

// Tooltip text wherever the emulation is heard or switched
const FX_APPROX_NOTE = "Delay and reverb here are an approximation. The effect engine of the blackbox 2 is not known; the emulation is modelled on recordings of the device output (delay times, feedback, reverb decay, pre-delay, damping, send levels). Values that were not measured are estimated. The device sounds different in detail.";

// Master FX as found in projects saved by the device; the builder has no project and uses these
const FX_DEFAULTS = {
  delay: { feedback: 400, filtenable: 0, cutoffFx: 1000, filtquality: 1000, delaypingpong: 1, dealybeatsync: 1, delay: 400, delaymustime: 7 },
  reverb: { decay: 600, predelay: 40, damping: 500 },
};
const FX_BUILDER_TEMPO = 120;

// Note values of the delay time knob in quarter notes: 1/64 1/32 1/16 1/8T 1/16D 1/8 1/4T 1/8D 1/4 1/2T 1/2 1 bar
const DELAY_NOTE_QUARTERS = [1 / 16, 1 / 8, 1 / 4, 1 / 3, 3 / 8, 1 / 2, 2 / 3, 3 / 4, 1, 4 / 3, 2, 4];
// Free delay time: 4 ms per unit, independent of the tempo
const DELAY_SECONDS_PER_UNIT = 0.004;
// First echo at delay send 100 %, feedback 30 %, filter off: 4.5 dB above the dry sound
const DELAY_ECHO_GAIN = Math.pow(10, 4.5 / 20);
// APPROX: feedback factor per echo = value / 1000, measured at 300 only; capped below 1 to stay stable
const DELAY_FEEDBACK_MAX = 0.98;

// Reverb decay time (-60 dB) in seconds at Decay 0, 25, 50, 75, 100 %
const REVERB_DECAY_POINTS = [[0, 0.6], [250, 1.6], [500, 2.5], [750, 5.1], [1000, 25]];
// Time of the wet maximum after the hit
const REVERB_PEAK_POINTS = [[0, 0.085], [500, 0.2], [750, 0.29], [1000, 0.29]];
// Pre-delay: 0.4 ms per unit
const REVERB_PREDELAY_PER_UNIT = 0.0004;
// Wet energy at reverb send 100 % relative to the dry sound
const REVERB_WET_ENERGY = Math.pow(10, 4.7 / 10);
// Decay of the high band (6 to 20 kHz) relative to the low band: Damping 0 equal, 50 % 1.5 s against 2.5 s.
// APPROX: the value at 100 % is extrapolated, the measurement at Damping 100 % is not confirmed.
const REVERB_DAMPING_POINTS = [[0, 1], [500, 0.6], [1000, 0.2]];
const REVERB_CROSSOVER_HZ = 6000;
const REVERB_MAX_SECONDS = 26;

// Wet level of the pad reverb send at 25, 50, 75, 100 % in dB relative to 100 %.
// APPROX: the delay send and the track sends use the same curve (measured for the pad reverb send only).
const SEND_DB_POINTS = [[250, -27.9], [500, -18.1], [750, -8.4], [1000, 0]];

// Linear interpolation over [x, y] points, extended linearly beyond the ends
function fxInterp(points, x) {
  let i = 1;
  while (i < points.length - 1 && x > points[i][0]) i++;
  const [x0, y0] = points[i - 1];
  const [x1, y1] = points[i];
  return y0 + ((x - x0) * (y1 - y0)) / (x1 - x0);
}

function fxSendGain(value) {
  if (!value || value <= 0) return 0;
  return Math.pow(10, fxInterp(SEND_DB_POINTS, Math.min(1000, value)) / 20);
}

// Decay rises steeply above 75 %, so the time is interpolated on a log scale
function fxReverbDecaySeconds(decay) {
  const logPoints = REVERB_DECAY_POINTS.map(([x, y]) => [x, Math.log(y)]);
  return Math.exp(fxInterp(logPoints, Math.max(0, Math.min(1000, decay))));
}

function fxDelaySeconds(delay, tempo) {
  if (delay.dealybeatsync) {
    const quarters = DELAY_NOTE_QUARTERS[Math.max(0, Math.min(DELAY_NOTE_QUARTERS.length - 1, delay.delaymustime ?? 8))];
    return (60 / (tempo || FX_BUILDER_TEMPO)) * quarters;
  }
  return Math.max(0.001, (delay.delay ?? 0) * DELAY_SECONDS_PER_UNIT);
}

// Delay filter: Cutoff 0 = 20 Hz to 1000 = 20.4 kHz, logarithmic. The Width knob acts like the band width:
// at 1000 and full cutoff the echo equals a switched-off filter, at 0 mainly frequencies above 4 kHz remain.
// APPROX: modelled as a band from cutoff / 2^octaves to cutoff, 2.3 octaves at Width 0, 10 octaves at 1000.
function fxDelayBand(cutoffFx, width) {
  const high = 20 * Math.pow(1020, (cutoffFx ?? 1000) / 1000);
  const octaves = 2.3 + 7.7 * ((width ?? 1000) / 1000);
  return { low: Math.max(10, high / Math.pow(2, octaves)), high };
}

// Stereo impulse response with uncorrelated channels: noise in two bands with their own decay
function fxReverbImpulse(ctx, reverb) {
  const rate = ctx.sampleRate;
  const decay = fxReverbDecaySeconds(reverb.decay ?? 500);
  const highDecay = decay * Math.max(0.05, fxInterp(REVERB_DAMPING_POINTS, Math.max(0, Math.min(1000, reverb.damping ?? 500))));
  const peak = fxInterp(REVERB_PEAK_POINTS, Math.max(0, Math.min(1000, reverb.decay ?? 500)));
  const length = Math.ceil(Math.min(REVERB_MAX_SECONDS, peak + decay) * rate);
  const buffer = ctx.createBuffer(2, length, rate);
  const a = Math.exp((-2 * Math.PI * REVERB_CROSSOVER_HZ) / rate);
  // -60 dB after the decay time, as factors per frame
  const lowStep = Math.exp(-6.9078 / (decay * rate));
  const highStep = Math.exp(-6.9078 / (highDecay * rate));
  const peakFrames = Math.max(1, Math.round(peak * rate));
  for (let c = 0; c < 2; c++) {
    const data = buffer.getChannelData(c);
    let lp = 0;
    let lowEnv = 1;
    let highEnv = 1;
    let energy = 0;
    for (let i = 0; i < length; i++) {
      const noise = Math.random() * 2 - 1;
      lp += (1 - a) * (noise - lp);
      const rise = i < peakFrames ? Math.sin((Math.PI / 2) * (i / peakFrames)) ** 2 : 1;
      if (i >= peakFrames) { lowEnv *= lowStep; highEnv *= highStep; }
      const v = rise * (lp * lowEnv + (noise - lp) * highEnv);
      data[i] = v;
      energy += v * v;
    }
    const scale = Math.sqrt(REVERB_WET_ENERGY / Math.max(energy, 1e-12));
    for (let i = 0; i < length; i++) data[i] *= scale;
  }
  return buffer;
}

const fxEngine = {
  enabled: true,
  bus: null,
  key: null,
  impulses: new Map(),

  impulse(ctx, reverb) {
    const key = `${ctx.sampleRate}|${reverb.decay}|${reverb.damping}`;
    if (!this.impulses.has(key)) {
      this.impulses.set(key, fxReverbImpulse(ctx, reverb));
      while (this.impulses.size > 4) this.impulses.delete(this.impulses.keys().next().value);
    }
    return this.impulses.get(key);
  },

  // One bus per FX setting; another setting rebuilds it and cuts the tails of the old one
  busFor(ctx, fx, tempo) {
    const delay = { ...FX_DEFAULTS.delay, ...((fx && fx.delay) || {}) };
    const reverb = { ...FX_DEFAULTS.reverb, ...((fx && fx.reverb) || {}) };
    const seconds = fxDelaySeconds(delay, tempo);
    const key = JSON.stringify([delay, reverb, seconds]);
    if (this.bus && this.key === key) return this.bus;
    this.silence();
    const out = ctx.createGain();
    out.connect(audioOut.master);

    // Delay: Ping Pong measured with a pad panned fully left gives echoes after 1, 3, 5, 7 delay times on
    // the same side, each one feedback factor below the one before. APPROX: a centered pad is not measured.
    const delayIn = ctx.createGain();
    const feedback = ctx.createGain();
    feedback.gain.value = Math.min(DELAY_FEEDBACK_MAX, (delay.feedback ?? 0) / 1000);
    const echo = ctx.createGain();
    echo.gain.value = DELAY_ECHO_GAIN;
    const sum = ctx.createGain();
    const first = ctx.createDelay(seconds + 0.1);
    first.delayTime.value = seconds;
    let filterIn = ctx.createGain();
    let filterOut = filterIn;
    if (delay.filtenable) {
      // APPROX: the filter sits in the feedback path, so every echo is filtered again
      const band = fxDelayBand(delay.cutoffFx, delay.filtquality);
      filterIn = ctx.createBiquadFilter();
      filterIn.type = "lowpass";
      filterIn.frequency.value = Math.min(band.high, ctx.sampleRate / 2 - 100);
      filterOut = ctx.createBiquadFilter();
      filterOut.type = "highpass";
      filterOut.frequency.value = band.low;
      filterIn.connect(filterOut);
    }
    filterOut.connect(echo);
    let repeatNode = null;
    if (delay.delaypingpong) {
      const repeat = ctx.createDelay(2 * seconds + 0.1);
      repeat.delayTime.value = 2 * seconds;
      repeatNode = repeat;
      delayIn.connect(first).connect(sum).connect(filterIn);
      filterOut.connect(feedback).connect(repeat).connect(sum);
    } else {
      delayIn.connect(sum).connect(first).connect(filterIn);
      filterOut.connect(feedback).connect(sum);
    }
    // A delay node in a feedback cycle may otherwise run in mono; the delay keeps the pad pan
    for (const node of [delayIn, sum, first, filterIn, filterOut, feedback, echo]) {
      node.channelCount = 2;
      node.channelCountMode = "explicit";
    }
    if (repeatNode) { repeatNode.channelCount = 2; repeatNode.channelCountMode = "explicit"; }
    echo.connect(out);

    // Reverb: centered, so the send is mixed to mono; the impulse response is wide
    const reverbIn = ctx.createGain();
    reverbIn.channelCount = 1;
    reverbIn.channelCountMode = "explicit";
    reverbIn.channelInterpretation = "speakers";
    const preDelay = ctx.createDelay(1);
    preDelay.delayTime.value = Math.max(0, (reverb.predelay ?? 0) * REVERB_PREDELAY_PER_UNIT);
    const convolver = ctx.createConvolver();
    convolver.normalize = false;
    convolver.buffer = this.impulse(ctx, reverb);
    reverbIn.connect(preDelay).connect(convolver).connect(out);

    this.bus = { out, delayIn, reverbIn };
    this.key = key;
    return this.bus;
  },

  // Stops all echoes and reverb tails
  silence() {
    if (!this.bus) return;
    try { this.bus.out.disconnect(); } catch (_) { /* already disconnected */ }
    this.bus = null;
    this.key = null;
  },

  // Connects a voice: pad level, pad pan, track level and track pan to the output, and the sends.
  // The pad send is taken before the track level, the track send after it; both add up. The pad pan
  // applies to the delay, not to the reverb. ctxInfo: { fx, tempo, mix } (mix of the project mixer or null).
  // Mute of the mixer is not applied, so a muted track can still be edited and heard here.
  connectVoice(ctx, node, params, velocityGain, ctxInfo) {
    const p = params || {};
    const info = ctxInfo || {};
    const mix = info.mix || {};
    const padGain = ctx.createGain();
    padGain.gain.value = Math.pow(10, (p.gaindb || 0) / 1000 / 20) * (velocityGain ?? 1);
    const padPan = ctx.createStereoPanner();
    padPan.pan.value = Math.max(-1, Math.min(1, (p.panpos || 0) / 1000));
    const trackGain = ctx.createGain();
    trackGain.gain.value = Math.pow(10, (mix.trkgain || 0) / 1000 / 20);
    const trackPan = ctx.createStereoPanner();
    trackPan.pan.value = Math.max(-1, Math.min(1, (mix.trkpan || 0) / 1000));
    node.connect(padGain).connect(padPan).connect(trackGain).connect(trackPan).connect(audioOut.master);
    if (!this.enabled) return;
    const sends = [
      [padPan, p.fx1send, "delayIn"],
      [padGain, p.fx2send, "reverbIn"],
      [trackGain, mix.trkfx1send, "delayIn"],
      [trackGain, mix.trkfx2send, "reverbIn"],
    ].filter(([, value]) => value > 0);
    if (!sends.length) return;
    const bus = this.busFor(ctx, info.fx, info.tempo);
    for (const [from, value, to] of sends) {
      const send = ctx.createGain();
      send.gain.value = fxSendGain(value);
      from.connect(send).connect(bus[to]);
    }
  },
};

// ---------- controls for the master FX and the mixer, shared by Build and the project FX tab ----------

const DELAY_NOTE_NAMES = ["1/64", "1/32", "1/16", "1/8T", "1/16D", "1/8", "1/4T", "1/8D", "1/4", "1/2T", "1/2", "1 bar"];

// Shown in percent as on the device; `info` gives the value behind it where it was measured
const FX_CONTROLS = {
  delay: [
    { key: "dealybeatsync", label: "Beat Sync", kind: "toggle" },
    { key: "delaymustime", label: "Delay", kind: "choice", options: DELAY_NOTE_NAMES, when: ["dealybeatsync", 1] },
    { key: "delay", label: "Delay", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%", when: ["dealybeatsync", 0],
      info: (v) => `${Math.round(v * DELAY_SECONDS_PER_UNIT * 1000)} ms` },
    { key: "feedback", label: "Feedback", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%" },
    { key: "delaypingpong", label: "Ping Pong", kind: "toggle" },
    { key: "filtenable", label: "Filter", kind: "toggle" },
    { key: "cutoffFx", label: "Cutoff", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%", when: ["filtenable", 1],
      info: (v) => { const hz = 20 * Math.pow(1020, v / 1000); return hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`; } },
    { key: "filtquality", label: "Width", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%", when: ["filtenable", 1] },
  ],
  reverb: [
    { key: "decay", label: "Decay", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%",
      info: (v) => `about ${fxReverbDecaySeconds(v).toFixed(1)} s` },
    { key: "predelay", label: "Pre-Delay", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%",
      info: (v) => `${Math.round(v * REVERB_PREDELAY_PER_UNIT * 1000)} ms` },
    { key: "damping", label: "Damping", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%" },
  ],
};

const MIX_CONTROLS = [
  { key: "trkgain", label: "Level", kind: "number", min: -96, max: 12, scale: 1000, step: 0.1, unit: "dB", default: 0 },
  { key: "trkpan", label: "Pan", kind: "number", min: -100, max: 100, scale: 10, step: 0.1, unit: "% L/R", default: 0 },
  { key: "trkfx1send", label: "Delay", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%", default: 0 },
  { key: "trkfx2send", label: "Reverb", kind: "number", min: 0, max: 100, scale: 10, step: 0.1, unit: "%", default: 0 },
];

// One control; values holds XML values, onChange(key, xml, final) is called while dragging and at the end
function fxControl(def, values, defaults, onChange, resetPrefix) {
  const value = values[def.key] ?? defaults[def.key] ?? 0;
  const fallback = defaults[def.key] ?? def.default ?? 0;
  if (def.kind === "toggle") {
    return el("label", { class: "check" },
      el("input", { type: "checkbox", checked: value !== 0, onchange: (ev) => onChange(def.key, ev.target.checked ? 1 : 0, true) }), def.label);
  }
  if (def.kind === "choice") {
    const select = el("select", { onchange: (ev) => onChange(def.key, Number(ev.target.value), true) },
      def.options.map((name, i) => el("option", { value: i, selected: i === value }, name)));
    Object.assign(select.dataset, { default: String(fallback), resetKey: `${resetPrefix}:${def.key}` });
    return el("label", {}, el("span", { class: "plabel" }, def.label), select);
  }
  const digits = String(def.step).split(".")[1]?.length || 0;
  const shown = value / def.scale;
  const info = def.info ? el("span", { class: "fx-info muted" }, def.info(value)) : null;
  const number = el("input", { type: "number", min: def.min, max: def.max, step: def.step, value: shown.toFixed(digits) });
  const slider = el("input", { type: "range", min: def.min, max: def.max, step: def.step, value: shown });
  const set = (v, from, final) => {
    const clamped = Math.min(def.max, Math.max(def.min, Number(v)));
    const xml = Math.round(clamped * def.scale);
    if (from !== number) number.value = clamped.toFixed(digits);
    if (from !== slider) slider.value = clamped;
    if (info) info.textContent = def.info(xml);
    onChange(def.key, xml, final);
  };
  slider.addEventListener("input", () => set(slider.value, slider, false));
  slider.addEventListener("change", () => set(slider.value, slider, true));
  number.addEventListener("change", () => set(number.value, number, true));
  for (const node of [number, slider]) Object.assign(node.dataset, { default: (fallback / def.scale).toFixed(digits), resetKey: `${resetPrefix}:${def.key}` });
  return el("label", { class: "pnum" },
    el("span", { class: "plabel" }, def.label, info, el("span", { class: "unit" }, def.unit)),
    el("span", { class: "prow" }, slider, number));
}

// Delay and reverb controls for fx = { delay, reverb }. An effect the project file does not hold is left out.
// onChange(final) is called after fx was changed in place; a toggle or choice redraws via redraw().
function fxPanel(fx, onChange, redraw, resetPrefix) {
  const group = (name, title) => {
    const values = fx[name];
    if (!values) return null;
    const controls = FX_CONTROLS[name]
      .filter((def) => !def.when || (values[def.when[0]] ?? FX_DEFAULTS[name][def.when[0]]) === def.when[1])
      .map((def) => fxControl(def, values, FX_DEFAULTS[name], (key, xml, final) => {
        values[key] = xml;
        onChange(final);
        if (def.kind !== "number") redraw();
      }, `${resetPrefix}:${name}`));
    return el("div", { class: "fx-group" }, el("h4", {}, title), el("div", { class: "pad-form" }, controls));
  };
  return el("div", { class: "fx-groups", title: FX_APPROX_NOTE }, group("delay", "Delay"), group("reverb", "Reverb"));
}
