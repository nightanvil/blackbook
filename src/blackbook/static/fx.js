"use strict";

// Pad filter and overdrive, master delay and reverb of the blackbox 2 for playback in the browser,
// with pad level and pan, mixer, sends and master level. Values follow measurements of the device.
// Marked APPROX where nothing or only one point was measured.

// Tooltip text wherever the emulation is heard or switched
const FX_APPROX_NOTE = "Filter, resonance, overdrive, envelope, delay and reverb here are modelled on recordings of the device output. Filter, overdrive, levels, pan, sends, envelope and echoes follow measured curves closely; the reverb is an approximation. Values that were not measured are estimated. The device sounds different in detail.";

// Master FX as found in projects saved by the device; the builder has no project and uses these
const FX_DEFAULTS = {
  delay: { feedback: 400, filtenable: 0, cutoffFx: 1000, filtquality: 1000, delaypingpong: 1, dealybeatsync: 1, delay: 400, delaymustime: 7 },
  reverb: { decay: 600, predelay: 40, damping: 500 },
};
const FX_BUILDER_TEMPO = 120;
// The device runs at 48 kHz; band widths are converted at this rate
const FX_DEVICE_RATE = 48000;

// ---------- curves ----------

// Frequency scale of the pad filter, the delay filter and the EQ: 20 Hz to 20.48 kHz over 0 to 1000
function fxFrequency(value) {
  return 20 * Math.pow(2, (10 * value) / 1000);
}

// Pad filter: dualfilcutoff below 0 is a low-pass, above 0 a high-pass, 0 is bypassed.
// Quality from res: 0.1 at 0 to 18.1 at 1000.
function fxPadFilter(cutoff, res) {
  const c = Math.max(-1000, Math.min(1000, cutoff || 0));
  if (c === 0) return null;
  const r = Math.max(0, Math.min(1000, res || 0));
  return {
    type: c < 0 ? "lowpass" : "highpass",
    frequency: fxFrequency(c < 0 ? c + 1000 : c),
    q: 0.1 * Math.pow(2, (7.5 * r) / 1000),
  };
}

// Overdrive: out = OVERDRIVE_OUTPUT x shape(drive x in), drive = 2^(6 x value / 1000), 1 to 64.
// The shape was measured from a 50 Hz ramp of rising amplitude at several drive settings, as
// [input after the drive gain, output]. Above the last point the output stays at its value,
// below the first point it continues in a straight line with OVERDRIVE_NEGATIVE_SLOPE.
const OVERDRIVE_SHAPE_POINTS = [
  [-1, -1.0313], [-0.9, -1.0195], [-0.8, -1.0062], [-0.7, -0.9903], [-0.6, -0.9713], [-0.5, -0.9472],
  [-0.4, -0.914], [-0.35, -0.8912], [-0.3, -0.8606], [-0.25, -0.8164], [-0.225, -0.782], [-0.2, -0.7368],
  [-0.175, -0.667], [-0.15, -0.5763], [-0.125, -0.4826], [-0.1, -0.3848], [-0.075, -0.2867], [-0.05, -0.1869],
  [-0.025, -0.0859], [0, 0], [0.025, 0.0837], [0.05, 0.1686], [0.075, 0.2472], [0.1, 0.3193], [0.125, 0.3833],
  [0.15, 0.4412], [0.175, 0.4904], [0.2, 0.5319], [0.225, 0.567], [0.25, 0.5941], [0.275, 0.6139],
  [0.3, 0.6259], [0.325, 0.6302],
];
const OVERDRIVE_NEGATIVE_SLOPE = 0.1092;
const OVERDRIVE_OUTPUT = 0.25;
// Input range of the wave shaper curve after the drive gain: twice full scale at the highest drive
const OVERDRIVE_RANGE = 128;
const OVERDRIVE_CURVE_LENGTH = 65537;

// Slopes at the shape points for a monotone cubic interpolation (Fritsch-Carlson). Straight lines
// between the points would put corners into the curve, and corners add high harmonics the device
// does not produce. The end slopes continue into the straight line below and the flat part above.
let overdriveSlopes = null;
function fxOverdriveSlopes() {
  if (overdriveSlopes) return overdriveSlopes;
  const pts = OVERDRIVE_SHAPE_POINTS;
  const n = pts.length;
  const secant = [];
  for (let i = 0; i < n - 1; i++) secant.push((pts[i + 1][1] - pts[i][1]) / (pts[i + 1][0] - pts[i][0]));
  const m = new Array(n);
  m[0] = OVERDRIVE_NEGATIVE_SLOPE;
  m[n - 1] = 0;
  for (let i = 1; i < n - 1; i++) m[i] = secant[i - 1] * secant[i] <= 0 ? 0 : (secant[i - 1] + secant[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (secant[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / secant[i];
    const b = m[i + 1] / secant[i];
    const s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * secant[i]; m[i + 1] = t * b * secant[i]; }
  }
  overdriveSlopes = m;
  return m;
}

function fxOverdriveShape(u) {
  const pts = OVERDRIVE_SHAPE_POINTS;
  const [firstU, firstY] = pts[0];
  const [lastU, lastY] = pts[pts.length - 1];
  if (u <= firstU) return firstY + OVERDRIVE_NEGATIVE_SLOPE * (u - firstU);
  if (u >= lastU) return lastY;
  const m = fxOverdriveSlopes();
  let i = 1;
  while (pts[i][0] < u) i++;
  const [u0, y0] = pts[i - 1];
  const [u1, y1] = pts[i];
  const h = u1 - u0;
  const t = (u - u0) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * h * m[i - 1] + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * h * m[i];
}

function fxOverdriveDrive(value) {
  const v = Math.max(0, Math.min(1000, value || 0));
  return v > 0 ? Math.pow(2, (6 * v) / 1000) : 0;
}

let overdriveCurve = null;
function fxOverdriveCurve() {
  if (!overdriveCurve) {
    overdriveCurve = new Float32Array(OVERDRIVE_CURVE_LENGTH);
    const half = (OVERDRIVE_CURVE_LENGTH - 1) / 2;
    for (let i = 0; i < OVERDRIVE_CURVE_LENGTH; i++) overdriveCurve[i] = fxOverdriveShape(((i - half) / half) * OVERDRIVE_RANGE);
  }
  return overdriveCurve;
}

// Pad and track pan: the channel on the pan side keeps its level, the other one is scaled by 1 - |pan|
function fxPanGains(value) {
  const v = Math.max(-1, Math.min(1, (value || 0) / 1000));
  return { left: v > 0 ? 1 - v : 1, right: v < 0 ? 1 + v : 1 };
}

// Level in thousandths of dB; -96 dB and below is silence
function fxLevel(milliDb) {
  const db = (milliDb || 0) / 1000;
  return db <= -96 ? 0 : Math.pow(10, db / 20);
}

// Pad level: -60 dB and below is silence, the top value of +12 dB plays at +11.25 dB
function fxPadLevel(milliDb) {
  const value = milliDb || 0;
  if (value <= -60000) return 0;
  return Math.pow(10, (value >= 12000 ? 11.25 : value / 1000) / 20);
}

// ---------- envelope ----------

// Attack 9 s x value^3. Decay and release 38 s x value^3 plus 256 samples at 48 kHz.
function fxEnvelopeSeconds(key, value) {
  const x = Math.max(0, Math.min(1000, value ?? 0)) / 1000;
  if (key === "envattack") return 9 * x * x * x;
  return 38 * x * x * x + 256 / FX_DEVICE_RATE;
}

// Attack rises along 1 - e^(-1.46 p), scaled to reach 1 at the end of the set time
const ENV_ATTACK_BEND = 1.46;
function fxAttackLevel(p) {
  const t = Math.max(0, Math.min(1, p));
  return (1 - Math.exp(-ENV_ATTACK_BEND * t)) / (1 - Math.exp(-ENV_ATTACK_BEND));
}

// Decay and release fall along a fixed curve, in dB at sixteenths of the set time; the set time is the
// time to silence
const ENV_FALL_DB = [0, -2.7, -5.4, -8.1, -10.9, -13.7, -16.5, -19.3, -22.2, -25.2, -28.3, -31.6, -35.1, -39.2, -44.2, -51.7];
function fxFallLevel(p) {
  const t = Math.max(0, p) * 16;
  if (t >= 16) return 0;
  const i = Math.floor(t);
  // The last sixteenth ends in silence
  if (i === 15) return Math.pow(10, ENV_FALL_DB[15] / 20) * (16 - t);
  return Math.pow(10, (ENV_FALL_DB[i] + (ENV_FALL_DB[i + 1] - ENV_FALL_DB[i]) * (t - i)) / 20);
}

// Level of attack and decay at a time after the start; the decay runs from 1 to the sustain level.
// APPROX: the decay towards a sustain above 0 was not measured.
function fxEnvelopeLevel(params, seconds) {
  const p = params || {};
  const attack = fxEnvelopeSeconds("envattack", p.envattack);
  const decay = fxEnvelopeSeconds("envdecay", p.envdecay);
  const sustain = Math.max(0, Math.min(1000, p.envsus ?? 1000)) / 1000;
  if (seconds < attack) return fxAttackLevel(seconds / attack);
  return sustain + (1 - sustain) * fxFallLevel((seconds - attack) / decay);
}

// Schedules attack and decay on a gain parameter for a voice that starts at when, scaled by peak. from (at
// or after when) picks the envelope up at that moment, for a voice whose settings change while it sounds.
function fxScheduleEnvelope(param, params, when, peak, from = when) {
  const p = params || {};
  const attack = fxEnvelopeSeconds("envattack", p.envattack);
  const decay = fxEnvelopeSeconds("envdecay", p.envdecay);
  const sustain = Math.max(0, Math.min(1000, p.envsus ?? 1000)) / 1000;
  const start = Math.max(when, from);
  const skip = start - when;
  param.cancelScheduledValues(start);
  if (attack <= 0 && sustain >= 1) { param.setValueAtTime(peak, start); return; }
  const total = attack + decay;
  if (skip >= total) { param.setValueAtTime(peak * fxEnvelopeLevel(p, total), start); return; }
  const span = total - skip;
  const points = Math.max(2, Math.min(4096, Math.ceil(span * 400)));
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) curve[i] = peak * fxEnvelopeLevel(p, skip + (i / (points - 1)) * span);
  param.setValueCurveAtTime(curve, start, span);
}

// All sends, pad and track, delay and reverb: (percent - 100) x 0.4 dB, 0 is silence
function fxSendGain(value) {
  if (!value || value <= 0) return 0;
  return Math.pow(10, 2 * (Math.min(1000, value) / 1000 - 1));
}

// Note values of the delay time knob in quarter notes: 1/64 1/32 1/16 1/8T 1/16D 1/8 1/4T 1/8D 1/4 1/2T 1/2 1 bar
const DELAY_NOTE_QUARTERS = [1 / 16, 1 / 8, 1 / 4, 1 / 3, 3 / 8, 1 / 2, 2 / 3, 3 / 4, 1, 4 / 3, 2, 4];
// Free delay time: 4 ms per unit, independent of the tempo
const DELAY_SECONDS_PER_UNIT = 0.004;
// Feedback is the amplitude factor per echo (per round trip with Ping Pong), value / 1000. At 100 % the
// echoes repeat without loss until playback stops.
const DELAY_FEEDBACK_MAX = 1;

function fxDelaySeconds(delay, tempo) {
  if (delay.dealybeatsync) {
    const quarters = DELAY_NOTE_QUARTERS[Math.max(0, Math.min(DELAY_NOTE_QUARTERS.length - 1, delay.delaymustime ?? 8))];
    return (60 / (tempo || FX_BUILDER_TEMPO)) * quarters;
  }
  return Math.max(0.001, (delay.delay ?? 0) * DELAY_SECONDS_PER_UNIT);
}

// Delay filter: band pass with unity gain at cutoffFx, band width 0.5 x 2^(4 x Width / 1000) octaves.
// Returned as center frequency and the quality of a band pass of that width at the device rate.
function fxDelayBand(cutoffFx, width) {
  const frequency = fxFrequency(Math.max(0, Math.min(1000, cutoffFx ?? 1000)));
  const octaves = 0.5 * Math.pow(2, (4 * Math.max(0, Math.min(1000, width ?? 1000))) / 1000);
  const w0 = (2 * Math.PI * Math.min(frequency, FX_DEVICE_RATE * 0.49)) / FX_DEVICE_RATE;
  const q = 1 / (2 * Math.sinh((Math.LN2 / 2) * octaves * (w0 / Math.sin(w0))));
  return { frequency, octaves, q };
}

// Reverb decay time (-60 dB) in seconds at Decay 0, 25, 50, 75, 100 %
const REVERB_DECAY_POINTS = [[0, 0.6], [250, 1.6], [500, 2.5], [750, 5.1], [1000, 25]];
// Time of the wet maximum after the hit
const REVERB_PEAK_POINTS = [[0, 0.085], [500, 0.2], [750, 0.29], [1000, 0.29]];
// Pre-delay: 0.4 ms per unit
const REVERB_PREDELAY_PER_UNIT = 0.0004;
// APPROX: wet energy at reverb send 100 % relative to the dry sound
const REVERB_WET_ENERGY = Math.pow(10, 4.7 / 10);
// Decay of the high band (6 to 20 kHz) relative to the low band: Damping 0 equal, 50 % 1.5 s against 2.5 s,
// 100 % 116 dB against 90 dB within 0.9 s
const REVERB_DAMPING_POINTS = [[0, 1], [500, 0.6], [1000, 0.78]];
// Decay time of the low band at Damping 100 %, like Decay 0 %. From Damping 50 % on the low band moves
// towards it on a log scale. APPROX: measured at Damping 0, 50 and 100 % only
const REVERB_DAMPING_FULL = 0.6;
const REVERB_CROSSOVER_HZ = 6000;
const REVERB_MAX_SECONDS = 26;

// Linear interpolation over [x, y] points, extended linearly beyond the ends
function fxInterp(points, x) {
  let i = 1;
  while (i < points.length - 1 && x > points[i][0]) i++;
  const [x0, y0] = points[i - 1];
  const [x1, y1] = points[i];
  return y0 + ((x - x0) * (y1 - y0)) / (x1 - x0);
}

// Decay rises steeply above 75 %, so the time is interpolated on a log scale
function fxReverbDecaySeconds(decay) {
  const logPoints = REVERB_DECAY_POINTS.map(([x, y]) => [x, Math.log(y)]);
  return Math.exp(fxInterp(logPoints, Math.max(0, Math.min(1000, decay))));
}

// Decay times of the low and the high band for a Decay and Damping setting
function fxReverbBands(reverb) {
  const decay = fxReverbDecaySeconds(reverb.decay ?? 500);
  const damping = Math.max(0, Math.min(1000, reverb.damping ?? 500));
  const toFull = Math.max(0, (damping - 500) / 500);
  const low = Math.exp(Math.log(decay) * (1 - toFull) + Math.log(Math.min(decay, REVERB_DAMPING_FULL)) * toFull);
  return { low, high: Math.max(0.05, low * fxInterp(REVERB_DAMPING_POINTS, damping)) };
}

// Stereo impulse response with uncorrelated channels: noise in two bands with their own decay
function fxReverbImpulse(ctx, reverb) {
  const rate = ctx.sampleRate;
  const bands = fxReverbBands(reverb);
  const peak = fxInterp(REVERB_PEAK_POINTS, Math.max(0, Math.min(1000, reverb.decay ?? 500)));
  const length = Math.ceil(Math.min(REVERB_MAX_SECONDS, peak + bands.low) * rate);
  const buffer = ctx.createBuffer(2, length, rate);
  const a = Math.exp((-2 * Math.PI * REVERB_CROSSOVER_HZ) / rate);
  // -60 dB after the decay time, as factors per frame
  const lowStep = Math.exp(-6.9078 / (bands.low * rate));
  const highStep = Math.exp(-6.9078 / (bands.high * rate));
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

// ---------- nodes ----------

// Time constant of a value that follows an edit while a voice sounds
const FX_GLIDE_SECONDS = 0.005;
// Length of the crossfade when a sounding voice switches to a new chain
const FX_CROSSFADE_SECONDS = 0.012;

// Sets a parameter; with glide it moves there smoothly from its current value
function fxSet(ctx, param, value, glide) {
  if (glide) param.setTargetAtTime(value, ctx.currentTime, FX_GLIDE_SECONDS);
  else param.value = value;
}

// Gain node that carries two channels; a mono input is copied to both
function fxStereoGain(ctx, value = 1) {
  const node = ctx.createGain();
  node.gain.value = value;
  node.channelCount = 2;
  node.channelCountMode = "explicit";
  node.channelInterpretation = "speakers";
  return node;
}

// Pan with the device rule; returns { input, output, set }. A fixed pan at the center is a single node;
// an adjustable one changes with set(value, glide).
function fxPanner(ctx, value, adjustable = false) {
  const input = fxStereoGain(ctx);
  const gains = fxPanGains(value);
  if (!adjustable && gains.left === 1 && gains.right === 1) return { input, output: input, set: null };
  const split = ctx.createChannelSplitter(2);
  const merge = ctx.createChannelMerger(2);
  const left = ctx.createGain();
  const right = ctx.createGain();
  left.gain.value = gains.left;
  right.gain.value = gains.right;
  input.connect(split);
  split.connect(left, 0);
  split.connect(right, 1);
  left.connect(merge, 0, 0);
  right.connect(merge, 0, 1);
  const set = (v, glide) => {
    const g = fxPanGains(v);
    fxSet(ctx, left.gain, g.left, glide);
    fxSet(ctx, right.gain, g.right, glide);
  };
  return { input, output: merge, set };
}

// Filter type and whether the overdrive is in; a change of either needs a new chain
function fxPadChainShape(params) {
  const p = params || {};
  const filter = fxPadFilter(p.dualfilcutoff, p.res);
  return `${filter ? filter.type : "-"}|${fxOverdriveDrive(p.overdrive) ? 1 : 0}`;
}

// Filter and overdrive of a pad in this order; returns { input, output, set }, input and output the same
// node when bypassed. set(params, glide) changes cutoff, resonance and drive within the same shape.
function fxPadChain(ctx, params) {
  const p = params || {};
  const input = ctx.createGain();
  let last = input;
  let filterNode = null;
  let pre = null;
  const setFilter = (filter, glide) => {
    fxSet(ctx, filterNode.frequency, Math.min(filter.frequency, ctx.sampleRate / 2 - 1), glide);
    // Web Audio takes the quality of a low-pass or high-pass in dB
    fxSet(ctx, filterNode.Q, 20 * Math.log10(filter.q), glide);
  };
  const filter = fxPadFilter(p.dualfilcutoff, p.res);
  if (filter) {
    filterNode = ctx.createBiquadFilter();
    filterNode.type = filter.type;
    setFilter(filter, false);
    last.connect(filterNode);
    last = filterNode;
  }
  const drive = fxOverdriveDrive(p.overdrive);
  if (drive) {
    pre = ctx.createGain();
    pre.gain.value = drive / OVERDRIVE_RANGE;
    const shaper = ctx.createWaveShaper();
    shaper.curve = fxOverdriveCurve();
    shaper.oversample = "none";
    const post = ctx.createGain();
    post.gain.value = OVERDRIVE_OUTPUT;
    last.connect(pre).connect(shaper).connect(post);
    last = post;
  }
  const set = (q, glide) => {
    const f = fxPadFilter(q.dualfilcutoff, q.res);
    if (filterNode && f) setFilter(f, glide);
    const d = fxOverdriveDrive(q.overdrive);
    if (pre && d) fxSet(ctx, pre.gain, d / OVERDRIVE_RANGE, glide);
  };
  return { input, output: last, set };
}

const fxEngine = {
  enabled: true,
  bus: null,
  key: null,
  // Inputs of the sends that outlive a rebuild of the bus, so sounding voices keep their sends
  entry: null,
  impulses: new Map(),

  impulse(ctx, reverb) {
    const key = `${ctx.sampleRate}|${reverb.decay}|${reverb.damping}`;
    if (!this.impulses.has(key)) {
      this.impulses.set(key, fxReverbImpulse(ctx, reverb));
      while (this.impulses.size > 4) this.impulses.delete(this.impulses.keys().next().value);
    }
    return this.impulses.get(key);
  },

  entryFor(ctx) {
    if (!this.entry || this.entry.ctx !== ctx) this.entry = { ctx, delayIn: ctx.createGain(), reverbIn: ctx.createGain() };
    return this.entry;
  },

  // One bus per FX setting and master level; another setting rebuilds it and cuts the tails of the old
  // one. Voices send into the lasting inputs of entryFor, which move over to the new bus.
  busFor(ctx, fx, tempo, main) {
    const delay = { ...FX_DEFAULTS.delay, ...((fx && fx.delay) || {}) };
    const reverb = { ...FX_DEFAULTS.reverb, ...((fx && fx.reverb) || {}) };
    const seconds = fxDelaySeconds(delay, tempo);
    const key = JSON.stringify([delay, reverb, seconds, main || 0]);
    const entry = this.entryFor(ctx);
    if (this.bus && this.key === key) return this.bus;
    this.silence();
    const out = fxStereoGain(ctx, fxLevel(main));
    out.connect(audioOut.master);

    // Delay. With a send of 100 % and feedback 0 the echo has the level of the dry sound. The filter sits
    // in the loop, so every echo is filtered again.
    const delayIn = fxStereoGain(ctx);
    const sum = fxStereoGain(ctx);
    const feedback = fxStereoGain(ctx, Math.min(DELAY_FEEDBACK_MAX, Math.max(0, (delay.feedback ?? 0) / 1000)));
    let filterIn = fxStereoGain(ctx);
    let filterOut = filterIn;
    if (delay.filtenable) {
      const band = fxDelayBand(delay.cutoffFx, delay.filtquality);
      const node = ctx.createBiquadFilter();
      node.type = "bandpass";
      node.frequency.value = Math.min(band.frequency, ctx.sampleRate / 2 - 1);
      node.Q.value = band.q;
      node.channelCount = 2;
      node.channelCountMode = "explicit";
      filterIn = node;
      filterOut = node;
    }
    sum.connect(filterIn);
    filterOut.connect(out);
    if (delay.delaypingpong) {
      // Ping Pong: the left channel echoes after 1, 3, 5 delay times, the right one after 2, 4, 6; the
      // feedback applies once per round trip. A pad panned fully left echoes on the left only, a centered
      // pad alternates left and right, each echo at the level of the dry channel.
      const split = ctx.createChannelSplitter(2);
      const merge = ctx.createChannelMerger(2);
      const left = ctx.createDelay(seconds + 0.1);
      const right = ctx.createDelay(2 * seconds + 0.1);
      left.delayTime.value = seconds;
      right.delayTime.value = 2 * seconds;
      // A delay node without a fixed channel count mixes its content down once its input falls silent
      for (const node of [left, right]) { node.channelCount = 1; node.channelCountMode = "explicit"; }
      delayIn.connect(split);
      split.connect(left, 0).connect(merge, 0, 0);
      split.connect(right, 1).connect(merge, 0, 1);
      merge.connect(sum);
      const loop = ctx.createDelay(2 * seconds + 0.1);
      loop.delayTime.value = 2 * seconds;
      loop.channelCount = 2;
      loop.channelCountMode = "explicit";
      filterOut.connect(feedback).connect(loop).connect(sum);
    } else {
      // Every echo one delay time after the one before, the pan of the source stays
      const first = ctx.createDelay(seconds + 0.1);
      first.delayTime.value = seconds;
      first.channelCount = 2;
      first.channelCountMode = "explicit";
      delayIn.connect(first).connect(sum);
      filterOut.connect(feedback).connect(first);
    }

    // Reverb: centered, so the send is mixed to mono; the impulse response is wide
    const reverbIn = ctx.createGain();
    reverbIn.channelCount = 1;
    reverbIn.channelCountMode = "explicit";
    reverbIn.channelInterpretation = "speakers";
    const preDelay = ctx.createDelay(1);
    preDelay.delayTime.value = Math.max(0, (reverb.predelay ?? 0) * REVERB_PREDELAY_PER_UNIT);
    preDelay.channelCount = 1;
    preDelay.channelCountMode = "explicit";
    const convolver = ctx.createConvolver();
    convolver.normalize = false;
    convolver.buffer = this.impulse(ctx, reverb);
    reverbIn.connect(preDelay).connect(convolver).connect(out);

    entry.delayIn.connect(delayIn);
    entry.reverbIn.connect(reverbIn);
    this.bus = { out, delayIn: entry.delayIn, reverbIn: entry.reverbIn };
    this.key = key;
    return this.bus;
  },

  // Stops all echoes and reverb tails
  silence() {
    if (!this.bus) return;
    try { this.bus.out.disconnect(); } catch (_) { /* already disconnected */ }
    if (this.entry) {
      for (const node of [this.entry.delayIn, this.entry.reverbIn]) { try { node.disconnect(); } catch (_) { /* already apart */ } }
    }
    this.bus = null;
    this.key = null;
  },

  // Connects a voice: pad filter and overdrive, envelope, pad level, pad pan, track level, track pan
  // and master level to the output, and the sends. The pad level sits after the overdrive. The sends are
  // fed after filter and overdrive. The pad send is taken before the track level, the track send after
  // it; both add up. The pad pan applies to the delay, not to the reverb. ctxInfo: { fx, tempo, mix,
  // main } (mix of the project mixer or null, main the master level of the project in thousandths of
  // dB). when: start time of the voice, for the envelope.
  // APPROX: the envelope shares the pad level stage; its place relative to the overdrive was not measured.
  // Release is not applied, the preview has no note off.
  // Mute of the mixer is not applied, so a muted track can still be edited and heard here.
  // live: a function returning the current pad settings. The voice then follows edits while it sounds
  // (fxRefreshVoices); the caller ends it with dispose() of the returned handle. Cutoff, resonance,
  // drive, level, pan, sends and pitch glide to their new values on the running chain. A change of filter
  // type, overdrive on or off, or of the envelope builds a new chain and crossfades to it.
  connectVoice(ctx, node, params, velocityGain, ctxInfo, when, live) {
    const info = ctxInfo || {};
    // info.live: a function returning the current context; mixer, master level and FX then follow edits too
    let mix = info.mix || {};
    let main = info.main;
    const start = Math.max(ctx.currentTime, when || 0);
    const envelopeOf = (p) => JSON.stringify([p.envattack, p.envdecay, p.envsus]);
    const shapeOf = (p) => `${fxPadChainShape(p)}|${envelopeOf(p)}`;
    const build = (p, from, fadeIn) => {
      const chain = fxPadChain(ctx, p);
      const envGain = ctx.createGain();
      fxScheduleEnvelope(envGain.gain, p, start, velocityGain ?? 1, from);
      const padGain = ctx.createGain();
      padGain.gain.value = fxPadLevel(p.gaindb);
      const padPan = fxPanner(ctx, p.panpos, Boolean(live));
      const trackGain = ctx.createGain();
      trackGain.gain.value = fxLevel(mix.trkgain);
      const trackPan = fxPanner(ctx, mix.trkpan, Boolean(info.live));
      const mainGain = ctx.createGain();
      mainGain.gain.value = fxLevel(main);
      if (fadeIn) {
        chain.input.gain.setValueAtTime(0, from);
        chain.input.gain.linearRampToValueAtTime(1, from + FX_CROSSFADE_SECONDS);
      }
      node.connect(chain.input);
      chain.output.connect(envGain).connect(padGain).connect(padPan.input);
      padPan.output.connect(trackGain).connect(trackPan.input);
      trackPan.output.connect(mainGain).connect(audioOut.master);
      const outs = [mainGain];
      const padSends = {};
      const addSend = (from, value, to, glide) => {
        const send = ctx.createGain();
        send.gain.value = glide ? 0 : fxSendGain(value);
        if (glide) fxSet(ctx, send.gain, fxSendGain(value), true);
        from.connect(send).connect(this.busFor(ctx, info.fx, info.tempo, main)[to]);
        outs.push(send);
        return send;
      };
      const padSendSources = { fx1send: [padPan.output, "delayIn"], fx2send: [padGain, "reverbIn"] };
      if (this.enabled) {
        for (const [key, [from, to]] of Object.entries(padSendSources)) {
          if (p[key] > 0) padSends[key] = addSend(from, p[key], to, false);
        }
      }
      const trackSends = {};
      const trackSendTargets = { trkfx1send: "delayIn", trkfx2send: "reverbIn" };
      if (this.enabled) {
        for (const [key, to] of Object.entries(trackSendTargets)) {
          if (mix[key] > 0) trackSends[key] = addSend(trackGain, mix[key], to, false);
        }
      }
      // Mixer and master level of a sounding voice glide to new values
      const mixTo = (m, level) => {
        fxSet(ctx, trackGain.gain, fxLevel(m.trkgain), true);
        if (trackPan.set) trackPan.set(m.trkpan, true);
        fxSet(ctx, mainGain.gain, fxLevel(level), true);
        if (!this.enabled) return;
        for (const [key, to] of Object.entries(trackSendTargets)) {
          if (trackSends[key]) fxSet(ctx, trackSends[key].gain, fxSendGain(m[key]), true);
          else if (m[key] > 0) trackSends[key] = addSend(trackGain, m[key], to, true);
        }
      };
      const set = (q) => {
        chain.set(q, true);
        fxSet(ctx, padGain.gain, fxPadLevel(q.gaindb), true);
        if (padPan.set) padPan.set(q.panpos, true);
        if (!this.enabled) return;
        for (const [key, [from, to]] of Object.entries(padSendSources)) {
          if (padSends[key]) fxSet(ctx, padSends[key].gain, fxSendGain(q[key]), true);
          else if (q[key] > 0) padSends[key] = addSend(from, q[key], to, true);
        }
      };
      return { input: chain.input, outs, set, mixTo };
    };
    const first = params || {};
    let current = build(first, start, false);
    let key = JSON.stringify(first);
    let shape = shapeOf(first);
    const handle = {
      // Follows the current settings: glides on the running chain, or crossfades to a new one
      refresh() {
        const context = info.live && info.live();
        if (context) {
          const mixKey = JSON.stringify([context.mix || {}, context.main || 0]);
          if (mixKey !== JSON.stringify([mix, main || 0])) {
            mix = context.mix || {};
            main = context.main;
            current.mixTo(mix, main);
          }
          // A changed delay or reverb rebuilds the bus; the sends of this voice move along
          info.fx = context.fx;
          info.tempo = context.tempo;
          fxEngine.busFor(ctx, info.fx, info.tempo, main);
        }
        const p = live && live();
        if (!p) return;
        const next = JSON.stringify(p);
        if (next === key) return;
        key = next;
        if (node.playbackRate) fxSet(ctx, node.playbackRate, Math.pow(2, (p.pitch || 0) / 1000 / 12), true);
        const nextShape = shapeOf(p);
        if (nextShape === shape) { current.set(p); return; }
        shape = nextShape;
        const now = ctx.currentTime;
        const old = current;
        current = build(p, now, true);
        for (const out of old.outs) {
          out.gain.cancelScheduledValues(now);
          out.gain.setValueAtTime(out.gain.value, now);
          out.gain.linearRampToValueAtTime(0, now + FX_CROSSFADE_SECONDS);
        }
        setTimeout(() => {
          try { node.disconnect(old.input); } catch (_) { /* already apart */ }
          for (const out of old.outs) { try { out.disconnect(); } catch (_) { /* already apart */ } }
        }, FX_CROSSFADE_SECONDS * 1000 + 40);
      },
      dispose() { fxLiveVoices.delete(handle); },
    };
    if (live || info.live) fxLiveVoices.add(handle);
    return handle;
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
      info: (v) => { const hz = fxFrequency(v); return hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`; } },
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
  return ccTag(fxControlBase(def, values, defaults, onChange, resetPrefix), resetPrefix.startsWith("mix:") ? ccForMixer(def.key) : null);
}

function fxControlBase(def, values, defaults, onChange, resetPrefix) {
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
  return encoder({
    label: def.label, unit: def.unit, min: def.min, max: def.max, step: def.step,
    value: value / def.scale, fallback: fallback / def.scale, resetKey: `${resetPrefix}:${def.key}`,
    info: def.info ? (v) => def.info(Math.round(v * def.scale)) : null,
    onInput: (v) => onChange(def.key, Math.round(v * def.scale), false),
    onCommit: (v) => onChange(def.key, Math.round(v * def.scale), true),
  });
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
    const switches = controls.filter((c) => c.classList.contains("check"));
    const dials = controls.filter((c) => !c.classList.contains("check"));
    dials.forEach((c) => { if (c.tagName === "LABEL") c.classList.add("enc"); });
    return el("section", { class: "psection" }, el("h4", {}, title),
      el("div", { class: "psection-body" },
        el("div", { class: "pad-form fx-dials" }, dials),
        switches.length ? el("div", { class: "pad-form fx-switches" }, switches) : null));
  };
  return el("div", { class: "psections fx-groups", title: FX_APPROX_NOTE }, group("delay", "Delay"), group("reverb", "Reverb"));
}

// Voices that follow edits of their pad while they sound. Every change in a pad editor calls
// fxRefreshVoices; the voices pick it up together after 15 ms, so a knob turn does not rebuild them per pixel.
const fxLiveVoices = new Set();
let fxRefreshPending = false;

function fxRefreshVoices() {
  if (fxRefreshPending) return;
  fxRefreshPending = true;
  setTimeout(() => {
    fxRefreshPending = false;
    for (const voice of [...fxLiveVoices]) voice.refresh();
    if (typeof previewFollowEdits === "function") previewFollowEdits();
  }, 15);
}
