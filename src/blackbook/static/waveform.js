"use strict";

// Waveform view with zoom, selection, a playback region and zero crossing snapping.
// Audio is held as one Float32Array per channel; positions are frames.

const WAVE_SNAP_RADIUS = 4000;

class WaveView {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    // select: free selection, region: drag start and end of the region, slices: numbered markers to drag
    this.mode = options.mode || "select";
    this.snap = options.snap || (() => true);
    this.onChange = options.onChange || (() => {});
    this.channels = [];
    this.rate = 48000;
    this.frames = 0;
    this.viewStart = 0;
    this.viewEnd = 0;
    this.selection = null;
    this.region = null;
    this.playhead = null;
    // Slice positions in frames, sorted; the view moves them in place
    this.markers = options.markers || null;
    // Loop points { start, end } in region mode, dragged at their handles at the bottom
    this.loop = options.loop || null;
    // Beats the whole file covers; draws a grid with a stronger line every fourth beat
    this.beats = options.beats || 0;
    this.selectedMarker = null;
    this.drag = null;
    // Window listeners exist only while dragging, so discarded views leave nothing behind
    this.onMove = (ev) => { this.lastMove = ev; this.mouseMove(ev); };
    this.onUp = () => {
      window.removeEventListener("mousemove", this.onMove);
      window.removeEventListener("mouseup", this.onUp);
      this.stopEdgeScroll();
      this.mouseUp();
    };
    // While a drag holds the mouse past the left or right edge, the view scrolls on its own
    this.edgeTimer = null;
    this.lastMove = null;
    // Scrollbar below the canvas, inserted on the first draw and shown while zoomed in
    this.bar = null;
    canvas.addEventListener("mousedown", (ev) => {
      if (ev.button === 1) { this.startPan(ev); return; }
      this.mouseDown(ev);
      if (this.drag) {
        window.addEventListener("mousemove", this.onMove);
        window.addEventListener("mouseup", this.onUp);
      }
    });
    canvas.addEventListener("wheel", (ev) => this.wheel(ev), { passive: false });
    canvas.addEventListener("dblclick", () => { this.selection = null; this.draw(); this.onChange("selection"); });
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  setAudio(channels, rate) {
    this.channels = channels;
    this.rate = rate;
    this.frames = channels.length ? channels[0].length : 0;
    this.viewStart = 0;
    this.viewEnd = this.frames;
    if (this.selection && this.selection.end > this.frames) this.selection = null;
    this.draw();
  }

  // ---- coordinates ----

  width() { return this.canvas.clientWidth || 1; }

  frameAt(x) {
    const f = this.viewStart + (x / this.width()) * (this.viewEnd - this.viewStart);
    return Math.max(0, Math.min(this.frames, Math.round(f)));
  }

  xOf(frame) { return ((frame - this.viewStart) / Math.max(1, this.viewEnd - this.viewStart)) * this.width(); }

  snapFrame(frame) {
    if (!this.snap() || !this.frames || frame <= 0 || frame >= this.frames) return frame;
    return nearestZeroCrossing(this.channels, frame, WAVE_SNAP_RADIUS);
  }

  // ---- view ----

  zoom(factor, center) {
    const span = this.viewEnd - this.viewStart;
    const pivot = center ?? (this.viewStart + span / 2);
    const minSpan = Math.min(this.frames, 64);
    const next = Math.max(minSpan, Math.min(this.frames, span * factor));
    const ratio = span ? (pivot - this.viewStart) / span : 0.5;
    this.viewStart = Math.round(pivot - next * ratio);
    this.viewEnd = Math.round(this.viewStart + next);
    this.clampView();
    this.draw();
  }

  zoomToSelection() {
    const s = this.selection;
    if (!s || s.end - s.start < 16) return;
    const pad = Math.round((s.end - s.start) * 0.05);
    this.viewStart = s.start - pad;
    this.viewEnd = s.end + pad;
    this.clampView();
    this.draw();
  }

  fit() { this.viewStart = 0; this.viewEnd = this.frames; this.draw(); }

  scroll(frames) {
    const span = this.viewEnd - this.viewStart;
    this.viewStart += frames;
    this.viewEnd = this.viewStart + span;
    this.clampView();
    this.draw();
  }

  clampView() {
    const span = this.viewEnd - this.viewStart;
    if (this.viewStart < 0) { this.viewStart = 0; this.viewEnd = span; }
    if (this.viewEnd > this.frames) { this.viewEnd = this.frames; this.viewStart = Math.max(0, this.frames - span); }
  }

  wheel(ev) {
    ev.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
      const delta = ev.shiftKey ? ev.deltaY : ev.deltaX;
      this.scroll(Math.round((delta / this.width()) * (this.viewEnd - this.viewStart)));
    } else {
      this.zoom(ev.deltaY > 0 ? 1.25 : 0.8, this.frameAt(ev.clientX - rect.left));
    }
  }

  // ---- scrolling while zoomed ----

  startPan(ev) {
    // Middle mouse button drags the view sideways
    ev.preventDefault();
    const startX = ev.clientX, startView = this.viewStart;
    const perPixel = (this.viewEnd - this.viewStart) / this.width();
    const move = (e) => this.scroll(Math.round(startView - (e.clientX - startX) * perPixel) - this.viewStart);
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  edgeScroll() {
    const ev = this.lastMove;
    if (!this.drag || !ev || this.drag.kind === "cursor") return this.stopEdgeScroll();
    const rect = this.canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const over = x < 0 ? x : x > rect.width ? x - rect.width : 0;
    if (!over || (this.viewEnd - this.viewStart) >= this.frames) return this.stopEdgeScroll();
    const span = this.viewEnd - this.viewStart;
    this.scroll(Math.round(Math.sign(over) * span * Math.min(0.08, 0.01 + Math.abs(over) / 2000)));
    this.mouseMove(ev);
  }

  stopEdgeScroll() {
    if (this.edgeTimer) clearInterval(this.edgeTimer);
    this.edgeTimer = null;
  }

  updateScrollbar() {
    const canvas = this.canvas;
    if (!this.bar && canvas.parentNode) {
      const stale = canvas.nextElementSibling;
      if (stale && stale.classList.contains("wave-scroll")) stale.remove();
      const thumb = document.createElement("div");
      thumb.className = "wave-thumb";
      const bar = document.createElement("div");
      bar.className = "wave-scroll";
      bar.title = "Drag to scroll the zoomed waveform, click to jump";
      bar.append(thumb);
      canvas.after(bar);
      this.bar = bar;
      bar.addEventListener("mousedown", (ev) => {
        if (ev.button !== 0 || !this.frames) return;
        ev.preventDefault();
        const rect = bar.getBoundingClientRect();
        const span = this.viewEnd - this.viewStart;
        const left = (this.viewStart / this.frames) * rect.width;
        const right = (this.viewEnd / this.frames) * rect.width;
        const x = ev.clientX - rect.left;
        // A click beside the thumb centers the view there; then the thumb follows the mouse
        if (x < left || x > right) this.scroll(Math.round((x / rect.width) * this.frames - span / 2) - this.viewStart);
        const startX = ev.clientX, startView = this.viewStart;
        const move = (e) => this.scroll(Math.round(startView + ((e.clientX - startX) / rect.width) * this.frames) - this.viewStart);
        const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      });
    }
    if (!this.bar) return;
    const zoomed = this.frames > 0 && this.viewEnd - this.viewStart < this.frames;
    this.bar.classList.toggle("zoomed", zoomed);
    const thumb = this.bar.firstChild;
    thumb.style.left = zoomed ? `${(this.viewStart / this.frames) * 100}%` : "0";
    thumb.style.width = zoomed ? `${Math.max(1, ((this.viewEnd - this.viewStart) / this.frames) * 100)}%` : "100%";
  }

  // ---- mouse ----

  mouseDown(ev) {
    if (!this.frames || ev.button !== 0) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const frame = this.frameAt(x);
    if (this.mode === "slices") {
      const near = (this.markers || []).findIndex((f) => Math.abs(this.xOf(f) - x) <= 6);
      if (near >= 0) {
        this.selectedMarker = near;
        this.drag = { kind: "marker", index: near };
        this.onChange("markers");
      } else {
        this.drag = { kind: "cursor", frame: this.snapFrame(frame) };
      }
      this.draw();
      return;
    }
    if (this.mode === "region" && this.region) {
      const near = (f) => Math.abs(this.xOf(f) - x) <= 7;
      // The lower half grabs the loop points, the upper half the edges of the region
      if (this.loop && ev.clientY - rect.top > rect.height / 2) {
        const toStart = Math.abs(frame - this.loop.start);
        const toEnd = Math.abs(frame - this.loop.end);
        this.drag = { kind: toStart <= toEnd ? "loopStart" : "loopEnd" };
        if (!near(this.loop.start) && !near(this.loop.end)) this.mouseMove(ev);
        return;
      }
      if (near(this.region.start)) this.drag = { kind: "start" };
      else if (near(this.region.end)) this.drag = { kind: "end" };
      else {
        // Click moves the nearer edge
        const toStart = Math.abs(frame - this.region.start);
        const toEnd = Math.abs(frame - this.region.end);
        this.drag = { kind: toStart <= toEnd ? "start" : "end" };
        this.mouseMove(ev);
      }
      return;
    }
    // Select mode with cue markers and a loop: the flags at the top move markers, the handles at the bottom the loop
    const y = ev.clientY - rect.top;
    if (this.markers && y <= 14) {
      const near = this.markers.findIndex((f) => Math.abs(this.xOf(f) - x) <= 6 || (x >= this.xOf(f) && x <= this.xOf(f) + 16));
      if (near >= 0) {
        this.selectedMarker = near;
        this.drag = { kind: "marker", index: near };
        this.onChange("markers");
        this.draw();
        return;
      }
    }
    if (this.loop && y >= rect.height - 14) {
      const ls = this.xOf(this.loop.start), le = this.xOf(this.loop.end);
      if (x >= ls - 4 && x <= ls + 14) { this.drag = { kind: "loopStart" }; return; }
      if (x >= le - 14 && x <= le + 4) { this.drag = { kind: "loopEnd" }; return; }
    }
    if (this.markers) this.selectedMarker = null;
    const anchor = this.snapFrame(frame);
    if (ev.shiftKey && this.selection) {
      const keep = Math.abs(frame - this.selection.start) > Math.abs(frame - this.selection.end) ? this.selection.start : this.selection.end;
      this.drag = { kind: "select", anchor: keep };
      this.mouseMove(ev);
      return;
    }
    this.drag = { kind: "select", anchor, moved: false };
    this.cursor = anchor;
  }

  mouseMove(ev) {
    if (!this.drag) return;
    const rect = this.canvas.getBoundingClientRect();
    const outside = ev.clientX < rect.left || ev.clientX > rect.right;
    if (outside && !this.edgeTimer && this.drag.kind !== "cursor") this.edgeTimer = setInterval(() => this.edgeScroll(), 30);
    const frame = this.snapFrame(this.frameAt(ev.clientX - rect.left));
    if (this.drag.kind === "cursor") return;
    if (this.drag.kind === "marker") {
      // A marker stays between its neighbours, so the order of the slices never changes while dragging
      const m = this.markers;
      const i = this.drag.index;
      const low = i > 0 ? m[i - 1] + 1 : 0;
      const high = i + 1 < m.length ? m[i + 1] - 1 : this.frames - 1;
      const moved = Math.max(low, Math.min(high, frame));
      if (moved !== m[i]) this.drag.moved = true;
      m[i] = moved;
      this.onChange("markers");
      this.draw();
      return;
    }
    if (this.drag.kind === "loopStart" || this.drag.kind === "loopEnd") {
      this.drag.moved = true;
      if (this.drag.kind === "loopStart") this.loop.start = Math.max(0, Math.min(frame, this.loop.end - 1));
      else this.loop.end = Math.min(this.frames, Math.max(frame, this.loop.start + 1));
      this.onChange("loop");
      this.draw();
      return;
    }
    if (this.drag.kind === "start") {
      this.region.start = Math.min(frame, this.region.end - 1);
      this.onChange("region");
    } else if (this.drag.kind === "end") {
      this.region.end = Math.max(frame, this.region.start + 1);
      this.onChange("region");
    } else {
      const a = this.drag.anchor;
      if (frame !== a) {
        this.drag.moved = true;
        this.selection = { start: Math.min(a, frame), end: Math.max(a, frame) };
        this.onChange("selection");
      }
    }
    this.draw();
  }

  mouseUp() {
    if (!this.drag) return;
    if (this.mode === "select" && ["marker", "loopStart", "loopEnd"].includes(this.drag.kind)) {
      // A click only selects the marker; only a real move becomes an undo step
      const moved = this.drag.moved;
      this.drag = null;
      this.draw();
      this.onChange(moved ? "edited" : "picked");
      return;
    }
    if (this.drag.kind === "cursor") {
      this.cursor = this.drag.frame;
      this.onChange("click", this.drag.frame);
    }
    if (this.drag.kind === "select" && !this.drag.moved) {
      // A plain click clears the selection and sets the playback cursor
      this.selection = null;
      this.cursor = this.drag.anchor;
      this.onChange("click", this.drag.anchor);
    }
    this.drag = null;
    this.draw();
  }

  // ---- drawing ----

  draw() {
    this.updateScrollbar();
    const canvas = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(canvas);
    const color = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
    ctx.fillStyle = color("--panel-2", "#1d1d1d");
    ctx.fillRect(0, 0, w, h);
    if (!this.frames) return;

    if (this.region) {
      ctx.fillStyle = "rgba(0,0,0,0.45)";
      const rs = this.xOf(this.region.start), re = this.xOf(this.region.end);
      if (rs > 0) ctx.fillRect(0, 0, Math.min(rs, w), h);
      if (re < w) ctx.fillRect(Math.max(re, 0), 0, w - Math.max(re, 0), h);
    }
    if (this.selection) {
      ctx.fillStyle = "rgba(232,163,61,0.22)";
      const x0 = this.xOf(this.selection.start), x1 = this.xOf(this.selection.end);
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
    }

    const n = this.channels.length;
    const laneH = h / n;
    const span = this.viewEnd - this.viewStart;
    const perPx = span / w;
    ctx.strokeStyle = color("--line", "#333");
    ctx.lineWidth = 1;
    for (let c = 0; c < n; c++) {
      const mid = laneH * c + laneH / 2;
      ctx.beginPath(); ctx.moveTo(0, mid + 0.5); ctx.lineTo(w, mid + 0.5); ctx.stroke();
    }
    ctx.fillStyle = color("--accent", "#e8a33d");
    ctx.strokeStyle = color("--accent", "#e8a33d");
    for (let c = 0; c < n; c++) {
      const data = this.channels[c];
      const mid = laneH * c + laneH / 2;
      const amp = laneH / 2 - 2;
      if (perPx <= 1.5) {
        // Close zoom: draw the samples as a line with points
        ctx.beginPath();
        const first = Math.max(0, Math.floor(this.viewStart)), last = Math.min(this.frames - 1, Math.ceil(this.viewEnd));
        for (let f = first; f <= last; f++) {
          const x = this.xOf(f), y = mid - data[f] * amp;
          if (f === first) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
        if (perPx < 0.25) {
          for (let f = first; f <= last; f++) ctx.fillRect(this.xOf(f) - 1.5, mid - data[f] * amp - 1.5, 3, 3);
        }
      } else {
        for (let x = 0; x < w; x++) {
          const a = Math.floor(this.viewStart + x * perPx), b = Math.min(this.frames, Math.floor(this.viewStart + (x + 1) * perPx));
          let lo = 1, hi = -1;
          for (let f = a; f < b; f++) { const v = data[f]; if (v < lo) lo = v; if (v > hi) hi = v; }
          if (hi < lo) continue;
          ctx.fillRect(x, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
        }
      }
    }

    if (this.beats > 0 && this.frames > 0) {
      // Grid in the text color of the theme
      ctx.font = "10px sans-serif";
      ctx.textBaseline = "top";
      ctx.fillStyle = color("--text", "#e6e6e3");
      for (let i = 0; i < this.beats; i++) {
        const x = Math.round(this.xOf((i * this.frames) / this.beats));
        if (x < -20 || x > w + 2) continue;
        const bar = i % 4 === 0;
        ctx.globalAlpha = bar ? 0.35 : 0.15;
        ctx.fillRect(x, 0, 1, h);
        if (bar) {
          ctx.globalAlpha = 0.6;
          ctx.fillText(String(i / 4 + 1), x + 3, 1);
        }
      }
      ctx.globalAlpha = 1;
    }
    if (this.region) {
      ctx.fillStyle = "#fff";
      for (const f of [this.region.start, this.region.end]) {
        const x = this.xOf(f);
        if (x < -2 || x > w + 2) continue;
        ctx.fillRect(Math.round(x) - 1, 0, 2, h);
        ctx.fillRect(Math.round(x) - 5, 0, 10, 6);
      }
    }
    if (this.loop) {
      const green = color("--ok", "#5fbf6f");
      const ls = this.xOf(this.loop.start), le = this.xOf(this.loop.end);
      ctx.fillStyle = "rgba(95,191,111,0.10)";
      ctx.fillRect(ls, 0, Math.max(1, le - ls), h);
      ctx.fillStyle = green;
      ctx.font = "10px sans-serif";
      ctx.textBaseline = "bottom";
      for (const [f, label] of [[this.loop.start, "L"], [this.loop.end, "E"]]) {
        const x = Math.round(this.xOf(f));
        if (x < -12 || x > w + 2) continue;
        ctx.fillRect(x - 1, h / 2, 2, h / 2);
        const left = label === "L" ? x : x - 12;
        ctx.fillRect(left, h - 12, 12, 12);
        ctx.fillStyle = "#111";
        ctx.fillText(label, left + 3, h - 1);
        ctx.fillStyle = green;
      }
    }
    if (this.markers) {
      ctx.font = "10px sans-serif";
      ctx.textBaseline = "top";
      this.markers.forEach((f, i) => {
        const x = Math.round(this.xOf(f));
        if (x < -20 || x > w + 2) return;
        const selected = i === this.selectedMarker;
        ctx.fillStyle = selected ? "#fff" : "rgba(255,255,255,0.5)";
        ctx.fillRect(x - (selected ? 1 : 0), 0, selected ? 2 : 1, h);
        const label = String(i + 1);
        const flag = ctx.measureText(label).width + 6;
        ctx.fillRect(x, 0, flag, 12);
        ctx.fillStyle = "#111";
        ctx.fillText(label, x + 3, 1);
      });
    }
    if ((this.mode === "select" || this.mode === "slices") && this.cursor != null && !this.selection) {
      ctx.fillStyle = color("--muted", "#999");
      ctx.fillRect(Math.round(this.xOf(this.cursor)), 0, 1, h);
    }
    if (this.playhead != null) {
      const x = this.xOf(this.playhead);
      ctx.fillStyle = "#fff";
      ctx.fillRect(Math.round(x), 0, 1, h);
    }
  }
}

function nearestZeroCrossing(channels, frame, radius) {
  const len = channels[0].length;
  const lo = Math.max(1, frame - radius), hi = Math.min(len - 1, frame + radius);
  const mono = (f) => { let s = 0; for (const ch of channels) s += ch[f]; return s; };
  for (let d = 0; d <= radius; d++) {
    for (const f of [frame - d, frame + d]) {
      if (f < lo || f > hi) continue;
      const a = mono(f - 1), b = mono(f);
      if (b === 0 || (a < 0) !== (b < 0)) return f;
    }
  }
  return frame;
}

function deinterleave(buffer, channelCount) {
  const all = new Float32Array(buffer);
  const frames = Math.floor(all.length / channelCount);
  const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
  for (let i = 0, f = 0; f < frames; f++) {
    for (let c = 0; c < channelCount; c++) channels[c][f] = all[i++];
  }
  return channels;
}

// Shared audio output: one context with a master gain, volume and loop apply to all Web Audio playback
const audioOut = {
  ctx: null,
  master: null,
  volume: 1,
  loop: false,
  context() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  },
  setVolume(value) {
    this.volume = value;
    if (this.master) this.master.gain.value = value;
  },
};

// Plays a frame range of the view's audio and moves its playhead
const wavePlayer = {
  ctx: null,
  node: null,
  view: null,
  raf: 0,

  play(view, start, end, onEnd) {
    this.stop();
    if (!view.frames) return;
    this.ctx = audioOut.context();
    const length = Math.max(1, end - start);
    const buffer = this.ctx.createBuffer(view.channels.length, length, view.rate);
    view.channels.forEach((data, c) => buffer.copyToChannel(data.subarray(start, end), c));
    const node = this.ctx.createBufferSource();
    node.buffer = buffer;
    node.loop = audioOut.loop;
    node.connect(audioOut.master);
    const t0 = this.ctx.currentTime;
    node.onended = () => {
      if (this.node !== node) return;
      this.node = null;
      cancelAnimationFrame(this.raf);
      view.playhead = null;
      view.draw();
      if (onEnd) onEnd();
      if (typeof markPlaying === "function") markPlaying();
    };
    node.start();
    this.node = node;
    this.view = view;
    const tick = () => {
      const played = (this.ctx.currentTime - t0) * view.rate;
      view.playhead = start + (node.loop ? played % length : Math.min(length, played));
      view.draw();
      this.raf = requestAnimationFrame(tick);
    };
    tick();
    if (typeof markPlaying === "function") markPlaying();
  },

  // Plays from start to the loop end, then repeats the loop: the jump back is heard as on a sampler
  playLoop(view, start, loop) {
    this.stop();
    if (!view.frames || !loop) return;
    this.ctx = audioOut.context();
    const length = Math.max(1, loop.end - start);
    const buffer = this.ctx.createBuffer(view.channels.length, length, view.rate);
    view.channels.forEach((data, c) => buffer.copyToChannel(data.subarray(start, loop.end), c));
    const node = this.ctx.createBufferSource();
    node.buffer = buffer;
    node.loop = true;
    node.loopStart = (loop.start - start) / view.rate;
    node.loopEnd = length / view.rate;
    node.connect(audioOut.master);
    const t0 = this.ctx.currentTime;
    node.start();
    this.node = node;
    this.view = view;
    const span = loop.end - loop.start;
    const tick = () => {
      const played = (this.ctx.currentTime - t0) * view.rate;
      view.playhead = played < length ? start + played : loop.start + ((played - length) % span);
      view.draw();
      this.raf = requestAnimationFrame(tick);
    };
    tick();
    if (typeof markPlaying === "function") markPlaying();
  },

  stop() {
    if (this.node) {
      const node = this.node;
      this.node = null;
      try { node.stop(); } catch (_) { /* already stopped */ }
    }
    cancelAnimationFrame(this.raf);
    if (this.view) { this.view.playhead = null; this.view.draw(); }
    if (typeof markPlaying === "function") markPlaying();
  },

  get playing() { return this.node !== null; },
};
