"use strict";

const state = {
  patches: [],
  tags: [],
  libTags: new Set(),
  selectedRef: null,
  selectedProject: null,
  roots: [],
  browse: { root: "card", path: "Samples", entries: [] },
  // Folder tree of the sample browser: open folders and the subfolders loaded so far, per root
  brTree: { root: "card", open: new Set(["", "Samples"]), dirs: new Map() },
  brPeaks: new Map(), // source -> small waveform, null when unreadable
  brInfo: null, // source whose info is open in the browser
  buildType: "oneshot",
  padParamsByType: { oneshot: [], loop: [], shredder: [], multisample: [], slicer: [] },
  pads: {},
  // Loop groups of a loop patch; null follows the top row of pads as the device seeds them
  loopGroups: null,
  selectedPad: null,
  buildTags: new Set(),
  pendingBody: null,
  selectedCommit: null,
  mode: "new",
  baseRef: null,
  playing: null,
};

// ---------- helpers ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value != null) node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child == null) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

// Number fields: press and drag up or down to change the value; a vertical slider shows where it is.
// A plain click still places the cursor for typing. Shift while dragging changes in finer steps.
(function setupNumberScrub() {
  document.addEventListener("pointerdown", (down) => {
    const input = down.target;
    if (!(input instanceof HTMLInputElement) || input.type !== "number" || input.disabled || input.readOnly || down.button !== 0) return;
    const min = input.min !== "" ? Number(input.min) : null;
    const max = input.max !== "" ? Number(input.max) : null;
    const step = input.step && input.step !== "any" ? Number(input.step) : 1;
    const decimals = (String(step).split(".")[1] || "").length;
    const start = Number(input.value) || 0;
    const wasFocused = document.activeElement === input;
    const ranged = min != null && max != null && max > min;
    let dragging = false;
    let pop = null;
    let fill = null;
    let label = null;
    const show = () => {
      const box = input.getBoundingClientRect();
      fill = el("div", { class: "scrub-fill" });
      label = el("div", { class: "scrub-value" });
      pop = el("div", { class: "scrub-pop" + (ranged ? "" : " open-range") }, el("div", { class: "scrub-track" }, fill), label);
      document.body.append(pop);
      const height = 160;
      pop.style.left = `${Math.max(4, box.left - 46)}px`;
      pop.style.top = `${Math.min(window.innerHeight - height - 30, Math.max(4, box.top + box.height / 2 - height / 2))}px`;
    };
    const render = (value) => {
      label.textContent = value.toFixed(decimals);
      if (ranged) fill.style.height = `${((value - min) / (max - min)) * 100}%`;
    };
    const move = (ev) => {
      const dy = down.clientY - ev.clientY;
      if (!dragging) {
        if (Math.abs(dy) < 4) return;
        dragging = true;
        input.blur();
        document.body.classList.add("scrubbing");
        show();
      }
      // The whole range takes 16 pixels per value step, at least 120 and at most 400 pixels,
      // so a field with few values does not jump and one with many values stays reachable
      const count = ranged ? (max - min) / step : Infinity;
      const pxPerStep = Number.isFinite(count) ? Math.min(400, Math.max(120, count * 16)) / count : 6;
      const fine = ev.shiftKey ? 5 : 1;
      let value = start + Math.trunc(dy / (pxPerStep * fine)) * step;
      if (min != null) value = Math.max(min, value);
      if (max != null) value = Math.min(max, value);
      value = Number(value.toFixed(decimals));
      if (String(value) !== input.value) {
        input.value = String(value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      render(value);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      // A first click marks the whole number so typing replaces it; a second click places the cursor
      if (!dragging) {
        if (!wasFocused) requestAnimationFrame(() => { if (document.activeElement === input) input.select(); });
        return;
      }
      document.body.classList.remove("scrubbing");
      if (pop) pop.remove();
      if (Number(input.value) !== start) input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
})();

// Double click on a field with data-default sets the default; double click again brings back the value
// it had before. data-reset-key keeps that value across redraws of the field.
const resetMemory = new Map();
document.addEventListener("dblclick", (ev) => {
  // A double click on an encoder knob resets the number field below it
  const knob = ev.target instanceof Element ? ev.target.closest(".enc-knob") : null;
  const node = knob ? knob.closest(".enc").querySelector("input") : ev.target;
  if (!(node instanceof HTMLInputElement || node instanceof HTMLSelectElement) || node.disabled || node.dataset.default == null) return;
  ev.preventDefault();
  const key = node.dataset.resetKey || node;
  const current = node.value;
  const fallback = node.dataset.default;
  let next;
  if (Number(current) !== Number(fallback) || (Number.isNaN(Number(current)) && current !== fallback)) {
    resetMemory.set(key, current);
    next = fallback;
  } else if (resetMemory.has(key)) {
    next = resetMemory.get(key);
    resetMemory.delete(key);
  } else {
    return;
  }
  node.value = next;
  node.dispatchEvent(new Event("input", { bubbles: true }));
  node.dispatchEvent(new Event("change", { bubbles: true }));
  toast(next === fallback ? "Default value, double click again for the previous one" : "Previous value");
});

// Rotary encoder: label with unit above, knob, editable number below.
// Drag the knob up or down, turn the mouse wheel over it or use the arrow keys; Shift changes in finer steps.
// The whole range takes 16 pixels per value step, at least 160 and at most 400 pixels of drag.
// onInput(value) runs while the value moves, onCommit(value) once at the end of a move.
const ENC_SWEEP = 135;  // degrees either side of 12 o'clock

function encArc(from, to, r) {
  const point = (deg) => {
    const rad = (deg * Math.PI) / 180;
    return `${(24 + r * Math.sin(rad)).toFixed(2)} ${(24 - r * Math.cos(rad)).toFixed(2)}`;
  };
  const [a, b] = from <= to ? [from, to] : [to, from];
  if (b - a < 0.01) return "";
  return `M ${point(a)} A ${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${point(b)}`;
}

function encoder(opts) {
  const { label, unit, min, max, step, value, fallback, resetKey, param, info, title, onInput, onCommit } = opts;
  const digits = String(step).split(".")[1]?.length || 0;
  const count = (max - min) / step;
  const pxPerStep = Math.min(400, Math.max(160, count * 16)) / count;
  // Arrow keys and the wheel move by about a hundredth of the range, at least one step
  const coarse = Math.max(step, Math.round((max - min) / 100 / step) * step);
  // A range symmetric around 0 fills from the centre, any other from the left end
  const bipolar = min < 0 && min === -max;
  const clamp = (v) => Number(Math.min(max, Math.max(min, Math.round(v / step) * step)).toFixed(digits));

  const track = svgEl("path", { class: "enc-track", d: encArc(-ENC_SWEEP, ENC_SWEEP, 19) });
  const arc = svgEl("path", { class: "enc-arc" });
  const pointer = svgEl("line", { class: "enc-pointer", x1: 24, y1: 24, x2: 24, y2: 12 });
  const knob = svgEl("svg", { class: "enc-knob", viewBox: "0 0 48 48", tabindex: 0, role: "slider",
    "aria-label": label, "aria-valuemin": min, "aria-valuemax": max });
  knob.append(track, arc, svgEl("circle", { class: "enc-body", cx: 24, cy: 24, r: 14 }), pointer);
  const number = el("input", { type: "number", class: "enc-value", min, max, step, value: Number(value).toFixed(digits) });
  if (param) { number.dataset.param = param; knob.dataset.param = param; }
  if (fallback != null) Object.assign(number.dataset, { default: Number(fallback).toFixed(digits), resetKey });
  const infoNode = info ? el("span", { class: "enc-info muted" }, info(value)) : null;

  let current = clamp(value);
  const draw = () => {
    const angle = -ENC_SWEEP + ((current - min) / (max - min)) * 2 * ENC_SWEEP;
    const zero = bipolar ? -ENC_SWEEP + ((0 - min) / (max - min)) * 2 * ENC_SWEEP : -ENC_SWEEP;
    arc.setAttribute("d", encArc(zero, angle, 19));
    pointer.setAttribute("transform", `rotate(${angle.toFixed(2)} 24 24)`);
    knob.setAttribute("aria-valuenow", current);
    if (infoNode) infoNode.textContent = info(current);
  };
  const move = (v, fromNumber) => {
    const next = clamp(v);
    if (next === current) return false;
    current = next;
    if (!fromNumber) number.value = current.toFixed(digits);
    draw();
    onInput(current);
    return true;
  };
  const commit = () => { number.value = current.toFixed(digits); draw(); onCommit(current); };

  knob.addEventListener("pointerdown", (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    knob.focus({ preventScroll: true });
    knob.setPointerCapture(down.pointerId);
    let originY = down.clientY;
    let base = current;
    let fine = down.shiftKey;
    let changed = false;
    document.body.classList.add("scrubbing");
    const onMove = (ev) => {
      // Switching Shift during a drag continues from the current value instead of jumping
      if (ev.shiftKey !== fine) { fine = ev.shiftKey; originY = ev.clientY; base = current; }
      const steps = Math.trunc((originY - ev.clientY) / (pxPerStep * (fine ? 5 : 1)));
      if (move(base + steps * step)) changed = true;
    };
    const onUp = () => {
      knob.removeEventListener("pointermove", onMove);
      knob.removeEventListener("pointerup", onUp);
      knob.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("scrubbing");
      if (changed) commit();
    };
    knob.addEventListener("pointermove", onMove);
    knob.addEventListener("pointerup", onUp);
    knob.addEventListener("pointercancel", onUp);
  });

  let wheelTimer = null;
  knob.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    if (!ev.deltaY) return;
    if (move(current + Math.sign(-ev.deltaY) * (ev.shiftKey ? step : coarse))) {
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(commit, 400);
    }
  }, { passive: false });

  knob.addEventListener("keydown", (ev) => {
    const delta = ev.shiftKey ? step : coarse;
    const target = { ArrowUp: current + delta, ArrowRight: current + delta, ArrowDown: current - delta, ArrowLeft: current - delta,
      PageUp: current + coarse * 10, PageDown: current - coarse * 10, Home: min, End: max }[ev.key];
    if (target == null) return;
    ev.preventDefault();
    if (move(target)) commit();
  });

  // Dragging the number field and the double click reset send input events; typing waits for change
  number.addEventListener("input", () => { if (document.activeElement !== number && number.value !== "") move(Number(number.value), true); });
  number.addEventListener("change", () => {
    if (number.value === "" || Number.isNaN(Number(number.value))) { number.value = current.toFixed(digits); return; }
    move(Number(number.value), true);
    commit();
  });

  draw();
  // A div, not a label: a click on the knob must not move the focus into the number field
  return el("div", { class: "enc", title: title || "" },
    el("span", { class: "plabel" }, label, unit ? el("span", { class: "unit" }, ` (${unit})`) : null),
    knob, number, infoNode);
}

// replaceChildren that skips null children, as el() does
function fill(node, ...children) {
  node.replaceChildren(...children.flat().filter((c) => c != null));
}

async function api(method, url, body) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(url, options);
  if (!response.ok) {
    let detail = response.statusText;
    try { detail = (await response.json()).detail || detail; } catch (_) { /* ignore */ }
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return response.json();
}

function toast(message, isError = false) {
  const node = document.getElementById("toast");
  node.textContent = message;
  node.style.color = isError ? "var(--err)" : "";
  node.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove("show"), 3500);
}

// In-page message dialog. buttons: [{ label, value, primary }]; resolves with the value of the clicked
// button, or null when the dialog is closed with Esc
function showMessage(title, text, buttons = [{ label: "OK", value: true, primary: true }]) {
  const dialog = document.getElementById("message-dialog");
  return new Promise((resolve) => {
    const done = (value) => { dialog.onclose = null; dialog.close(); resolve(value); };
    fill(document.getElementById("message-content"), el("h2", {}, title), el("p", {}, text));
    fill(document.getElementById("message-actions"), buttons.map((b) =>
      el("button", { class: b.primary ? "primary" : "", onclick: () => done(b.value) }, b.label)));
    // The close event of a previous dialog arrives late; only a close while this one is shut counts
    dialog.onclose = () => { if (!dialog.open) resolve(null); };
    dialog.showModal();
    dialog.querySelector(".dialog-actions button.primary")?.focus();
  });
}

function confirmDialog(title, text, okLabel) {
  return showMessage(title, text, [{ label: "Cancel", value: false }, { label: okLabel, value: true, primary: true }]);
}

const player = document.getElementById("player");

function setPlaying(source) {
  state.playing = source;
  markPlaying();
}

// Elements with data-src show a stop state while their source plays
// Samples play from memory through Web Audio: the whole file is loaded first, so a slow card or
// network during playback cannot cause dropouts. The audio element stays as a fallback.
const samplePlayer = { node: null, source: null, cache: new Map(), token: 0 };

function samplePlaying() { return !!samplePlayer.node || !player.paused; }

function markPlaying() {
  const active = state.playing && samplePlaying() ? state.playing : null;
  document.querySelectorAll("[data-src]").forEach((node) => node.classList.toggle("playing", node.dataset.src === active));
}

function stopAll() {
  stop();
  wavePlayer.stop();
  padPreview.stop();
  shredderPlayer.stopAll();
  slicerPlayer.stopAll();
  multisamplePlayer.stopAll();
  if (groupPreview.index != null) { groupPreview.stop(); renderLoopGroups(); }
  if (seqPlayer.playing) { seqPlayer.stop(); renderSequencer(); }
  fxEngine.silence();
  markPlaying();
}

function loadPrefs() {
  try {
    const prefs = JSON.parse(localStorage.getItem("blackbook-audio") || "{}");
    return { volume: prefs.volume ?? 1, loop: !!prefs.loop, preview: prefs.preview ?? true, fx: prefs.fx ?? true };
  } catch (_) { return { volume: 1, loop: false, preview: true, fx: true }; }
}

function savePrefs() {
  try {
    localStorage.setItem("blackbook-audio", JSON.stringify({ volume: audioOut.volume, loop: audioOut.loop, preview: state.autoPreview, fx: fxEngine.enabled }));
  } catch (_) { /* storage unavailable */ }
}

function setupAudioControls() {
  const prefs = loadPrefs();
  const volume = document.getElementById("volume");
  const loop = document.getElementById("loop-btn");
  const preview = document.getElementById("preview-btn");
  const fxBtn = document.getElementById("fx-btn");
  const showFx = () => {
    fxBtn.classList.toggle("on", fxEngine.enabled);
    fxBtn.title = fxEngine.enabled
      ? `FX on: pads and sequences play with the delay and reverb sends. Click to switch off.\n\n${FX_APPROX_NOTE}`
      : `FX off: pads and sequences play without delay and reverb; filter and overdrive of the pads stay. Click to switch on.\n\n${FX_APPROX_NOTE}`;
  };
  fxEngine.enabled = prefs.fx;
  showFx();
  fxBtn.addEventListener("click", () => {
    fxEngine.enabled = !fxEngine.enabled;
    if (!fxEngine.enabled) fxEngine.silence();
    showFx();
    savePrefs();
  });
  const showPreview = () => {
    preview.classList.toggle("on", state.autoPreview);
    preview.title = state.autoPreview
      ? "Preview on: samples and pads play when you click them. Click to switch off."
      : "Preview off: a click only selects; the play buttons still play. Click to switch on.";
  };
  const applyVolume = (v) => { audioOut.setVolume(v); player.volume = v; volume.title = `Volume ${Math.round(v * 100)} %`; };
  volume.value = prefs.volume;
  applyVolume(prefs.volume);
  audioOut.loop = prefs.loop;
  player.loop = prefs.loop;
  loop.classList.toggle("on", prefs.loop);
  state.autoPreview = prefs.preview;
  showPreview();
  volume.addEventListener("input", () => { applyVolume(Number(volume.value)); savePrefs(); });
  volume.addEventListener("dblclick", () => { volume.value = 1; applyVolume(1); savePrefs(); });
  loop.addEventListener("click", () => {
    audioOut.loop = !audioOut.loop;
    player.loop = audioOut.loop;
    if (samplePlayer.node) samplePlayer.node.loop = audioOut.loop;
    loop.classList.toggle("on", audioOut.loop);
    // Running Web Audio playback follows the switch
    if (padPreview.node) padPreview.node.loop = audioOut.loop;
    if (wavePlayer.node) wavePlayer.node.loop = audioOut.loop;
    savePrefs();
  });
  preview.addEventListener("click", () => {
    state.autoPreview = !state.autoPreview;
    if (!state.autoPreview) stopAll();
    showPreview();
    savePrefs();
  });
}

function stop() {
  samplePlayer.token += 1;
  if (samplePlayer.node) { try { samplePlayer.node.stop(); } catch (_) { /* ended */ } samplePlayer.node = null; }
  player.pause();
  player.currentTime = 0;
  setPlaying(null);
}

async function sampleBuffer(source) {
  if (samplePlayer.cache.has(source)) return samplePlayer.cache.get(source);
  const response = await fetch("/api/audio?src=" + encodeURIComponent(source));
  if (!response.ok) throw new Error(response.statusText);
  const buffer = await audioOut.context().decodeAudioData(await response.arrayBuffer());
  samplePlayer.cache.set(source, buffer);
  // A few recent files stay decoded; long recordings take memory
  while (samplePlayer.cache.size > 8) samplePlayer.cache.delete(samplePlayer.cache.keys().next().value);
  return buffer;
}

// Clicking the same sample again stops it
async function play(source) {
  if (!source) return;
  if (state.playing === source && samplePlaying()) {
    stop();
    return;
  }
  stop();
  const token = samplePlayer.token;
  setPlaying(source);
  let buffer;
  try {
    buffer = await sampleBuffer(source);
  } catch (_) {
    // Fallback: formats the browser cannot decode in memory still play through the audio element
    if (token !== samplePlayer.token) return;
    player.src = "/api/audio?src=" + encodeURIComponent(source);
    player.play().catch((err) => { setPlaying(null); toast("Playback failed: " + err.message, true); });
    return;
  }
  if (token !== samplePlayer.token) return; // stopped or another sample started while loading
  const node = audioOut.context().createBufferSource();
  node.buffer = buffer;
  node.loop = audioOut.loop;
  node.connect(audioOut.master);
  node.onended = () => {
    if (samplePlayer.node !== node) return;
    samplePlayer.node = null;
    setPlaying(null);
  };
  samplePlayer.node = node;
  samplePlayer.source = source;
  node.start();
  markPlaying();
}

// A file that changed on the card is decoded again the next time it plays
function forgetSample(source) { samplePlayer.cache.delete(source); }

player.addEventListener("ended", () => setPlaying(null));
player.addEventListener("pause", markPlaying);
player.addEventListener("play", markPlaying);
document.addEventListener("keydown", (ev) => {
  if (ev.key === "F1") { ev.preventDefault(); openHelp(); return; }
  if (ev.key === "Escape" && !document.getElementById("help").hidden) { closeHelp(); return; }
  if (ev.key === "Escape") stopAll();
});

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
function noteName(n) { return NOTE_NAMES[n % 12] + (Math.floor(n / 12) - 1); }
// Pad numbers as the device shows them: pad 1 is top left (celldisppos 0), pad 16 bottom right (celldisppos 15)
function padNumber(slot) { return slot + 1; }
const PAD_SLOTS_BY_NUMBER = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
function baseName(source) { return source.split("/").pop(); }
// Readable location of a source id: card files as card paths, inbox and libraries with their root name
function sourcePath(source) {
  const [root, rel] = [source.slice(0, source.indexOf(":")), source.slice(source.indexOf(":") + 1)];
  const known = (state.roots || []).find((r) => r.id === root);
  const base = known ? known.path.replace(/[\\/]+$/, "") : root;
  return `${base}/${rel}`;
}
function fmtSeconds(s) { return s ? s.toFixed(2) + " s" : ""; }

function tagChips(container, selected, onChange) {
  container.replaceChildren(
    ...state.tags.map((tag) =>
      el("span", {
        class: "chip" + (selected.has(tag) ? " on" : ""),
        onclick: () => {
          selected.has(tag) ? selected.delete(tag) : selected.add(tag);
          tagChips(container, selected, onChange);
          onChange && onChange();
        },
      }, tag)
    )
  );
}

// ---------- theme ----------

// 'auto' follows the OS, 'dark' and 'light' are stored and set as data-theme on <html>
function applyTheme(theme) {
  if (theme !== "auto" && theme !== "light") theme = "dark";
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll("#theme-switch button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeSet === theme)));
  return theme;
}

function storedTheme() {
  try { return localStorage.getItem("blackbook.theme") || "dark"; } catch (_) { return "dark"; }
}

applyTheme(storedTheme());
function applyCc(on) {
  document.body.classList.toggle("cc-on", on);
  document.getElementById("cc-btn").setAttribute("aria-pressed", String(on));
}

try { applyCc(localStorage.getItem("blackbook.cc") === "1"); } catch (_) { applyCc(false); }
document.getElementById("cc-btn").addEventListener("click", () => {
  const on = !document.body.classList.contains("cc-on");
  applyCc(on);
  try { localStorage.setItem("blackbook.cc", on ? "1" : "0"); } catch (_) { /* storage unavailable */ }
});

document.getElementById("theme-switch").addEventListener("click", (ev) => {
  const button = ev.target.closest("button[data-theme-set]");
  if (!button) return;
  const theme = applyTheme(button.dataset.themeSet);
  try {
    localStorage.setItem("blackbook.theme", theme);
  } catch (_) { /* storage unavailable */ }
});

// ---------- help ----------

function openHelp(sectionId) {
  const sections = window.BlackbookHelp.sections;
  const nav = document.getElementById("help-nav");
  const body = document.getElementById("help-body");
  if (!body.childElementCount) {
    sections.forEach((sec) => {
      nav.append(el("a", { href: "#help-" + sec.id, "data-id": sec.id, onclick: (ev) => {
        ev.preventDefault();
        document.getElementById("help-" + sec.id).scrollIntoView({ behavior: "smooth" });
      } }, sec.title));
      const node = el("section", { class: "helpsec", id: "help-" + sec.id }, el("h2", {}, sec.title));
      node.insertAdjacentHTML("beforeend", sec.html);
      body.append(node);
    });
    body.addEventListener("scroll", () => {
      let current = sections[0].id;
      for (const sec of sections) {
        if (document.getElementById("help-" + sec.id).offsetTop - body.offsetTop <= body.scrollTop + 40) current = sec.id;
      }
      nav.querySelectorAll("a").forEach((a) => a.classList.toggle("active", a.dataset.id === current));
    });
  }
  document.getElementById("help").hidden = false;
  if (sectionId) document.getElementById("help-" + sectionId)?.scrollIntoView();
  body.dispatchEvent(new Event("scroll"));
}

function closeHelp() {
  document.getElementById("help").hidden = true;
}

document.getElementById("help-btn").addEventListener("click", () => openHelp());

async function showLog() {
  const dialog = document.getElementById("message-dialog");
  const pre = el("pre", { class: "log-view" }, "Loading ...");
  const path = el("p", { class: "muted hint-small" });
  const load = async () => {
    try {
      const data = await api("GET", "/api/log?lines=500");
      pre.textContent = data.lines.length ? data.lines.join("\n") : "The log is empty.";
      path.textContent = `File: ${data.path}. Attach it to a bug report if something went wrong.`;
      pre.scrollTop = pre.scrollHeight;
    } catch (err) { pre.textContent = err.message; }
  };
  fill(document.getElementById("message-content"), el("h2", {}, "Log"), path, pre);
  fill(document.getElementById("message-actions"),
    el("button", { onclick: () => navigator.clipboard.writeText(pre.textContent).then(() => toast("Log copied")).catch(() => toast("Copy failed", true)) }, "Copy"),
    el("button", { onclick: load }, "Refresh"),
    el("button", { class: "primary", onclick: () => dialog.close() }, "Close"));
  dialog.classList.add("wide");
  dialog.onclose = () => { dialog.classList.remove("wide"); dialog.onclose = null; };
  dialog.showModal();
  await load();
}
document.getElementById("log-btn").addEventListener("click", showLog);

// Important notices (problems of earlier versions and their repair); the bell lights up while one is unread
const GITHUB_REPO = "https://github.com/nightanvil/blackbook";

async function loadNotices() {
  let data;
  try { data = await api("GET", "/api/notices"); } catch (_) { return null; }
  const bell = document.getElementById("notice-btn");
  bell.classList.toggle("lit", data.unread > 0);
  bell.title = data.unread
    ? `${data.unread} unread notice${data.unread > 1 ? "s" : ""}: important notes about earlier versions. Click to read.`
    : "Notices: important notes about earlier versions";
  return data;
}

// Repair offered under a notice, with what the card shows right now
function noticeAction(notice, dialog) {
  if (notice.action !== "fix_pack") return null;
  const projects = (state.projects || []).filter((p) => p.folder_pads).length;
  const patches = (state.patches || []).filter((p) => p.empty_pads).length;
  if (!projects && !patches) {
    return el("p", { class: "notice-state ok" }, "Your card shows no such pads. Nothing to repair.");
  }
  const parts = [projects ? `${projects} project${projects > 1 ? "s" : ""}` : "", patches ? `${patches} user patch${patches > 1 ? "es" : ""}` : ""].filter(Boolean);
  return el("div", { class: "notice-state warn" },
    el("span", {}, `On your card: ${parts.join(" and ")} with such pads.`),
    el("button", { class: "primary small", onclick: () => { dialog.close(); clearFolderPads(null); } }, "Fix Pack"));
}

async function showNotices() {
  const data = await loadNotices();
  if (!data) { toast("Notices could not be loaded", true); return; }
  const dialog = document.getElementById("message-dialog");
  const list = data.notices.length
    ? data.notices.map((n) => el("section", { class: "notice" + (n.read ? "" : " unread") },
      el("div", { class: "notice-head" }, el("strong", {}, n.title), el("span", { class: "muted" }, n.date), n.read ? null : el("span", { class: "badge" }, "new")),
      ...notesBlocks(n.body),
      noticeAction(n, dialog)))
    : [el("p", { class: "muted" }, "No notices.")];
  fill(document.getElementById("message-content"), el("h2", {}, "Notices"),
    el("p", { class: "muted hint-small" }, "Important notes about problems of earlier versions and how to repair them. They stay here to read again."),
    ...list);
  fill(document.getElementById("message-actions"), el("button", { class: "primary", onclick: () => dialog.close() }, "Close"));
  dialog.classList.add("wide");
  dialog.onclose = () => { dialog.classList.remove("wide"); dialog.onclose = null; };
  dialog.showModal();
  const unread = data.notices.filter((n) => !n.read).map((n) => n.id);
  if (unread.length) {
    try { await api("POST", "/api/notices/read", { ids: unread }); } catch (_) { /* stays lit, opens again next time */ }
    loadNotices();
  }
}

// GitHub issue forms, prefilled with version and system; nothing about the card is sent
async function openIssueForm(template) {
  let info = {};
  try { info = await api("GET", "/api/info"); } catch (_) { /* fields stay empty */ }
  const params = new URLSearchParams({ template });
  const version = info.version ? `${info.version}${info.commit ? ` (${info.commit})` : ""}` : "";
  if (version) params.set("version", version);
  if (template === "bug.yml") {
    if (info.system) params.set("system", info.system);
    params.set("browser", navigator.userAgent);
  }
  window.open(`${GITHUB_REPO}/issues/new?${params}`, "_blank", "noopener");
}

document.getElementById("notice-btn").addEventListener("click", showNotices);
document.getElementById("issue-btn").addEventListener("click", () => openIssueForm("bug.yml"));
document.getElementById("idea-btn").addEventListener("click", () => openIssueForm("idea.yml"));
document.getElementById("help-close").addEventListener("click", closeHelp);
document.getElementById("help").addEventListener("click", (ev) => { if (ev.target.id === "help") closeHelp(); });

// ---------- navigation ----------

function showView(view) {
  document.querySelector(`.topbar nav button[data-view="${view}"]`).click();
}

document.querySelectorAll("nav button").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b === button));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + button.dataset.view));
    if (button.dataset.view === "projects") loadProjects();
    if (button.dataset.view === "backup") loadBackup();
  });
});

// ---------- library ----------

async function loadLibrary() {
  [state.patches, state.tags] = await Promise.all([api("GET", "/api/patches"), api("GET", "/api/tags")]);
  tagChips(document.getElementById("lib-tags"), state.libTags, renderLibrary);
  renderLibrary();
}

// Patch folder names on the card and their names in the UI
const TYPE_LABELS = { OneShots: "One-shot", SampInst: "Multisample", Loops: "Loop", Slicer: "Slicer", Shredder: "Shredder" };
const TRACK_LABELS = { samtrack: "One-shot", multisamtrack: "Multisample", looptrack: "Loop", slicertrack: "Slicer", granslicertrack: "Shredder" };

function typeLabel(type) { return TYPE_LABELS[type] || type; }

function renderLibrary() {
  const search = document.getElementById("lib-search").value.toLowerCase();
  const source = document.getElementById("lib-source").value;
  const type = document.getElementById("lib-type").value;
  const list = document.getElementById("lib-list");

  const items = state.patches.filter((p) =>
    (!search || p.name.toLowerCase().includes(search) || p.tags.some((t) => t.toLowerCase().includes(search))) &&
    (!source || p.root === source) &&
    (!type || p.type === type) &&
    [...state.libTags].every((t) => p.tags.includes(t))
  ).sort((a, b) => (b.is_user - a.is_user) || a.name.localeCompare(b.name) || typeLabel(a.type).localeCompare(typeLabel(b.type)));

  list.replaceChildren(
    ...items.map((p) =>
      el("div", {
        class: "row" + (p.ref === state.selectedRef ? " selected" : ""),
        onclick: () => showPatch(p.ref),
      },
      p.is_user ? el("span", { class: "badge user" }, "user") : el("span", { class: "badge factory" }, "factory"),
      el("span", { class: "name", title: p.tags.length ? "Tags: " + p.tags.join(", ") : "untagged" }, p.name),
      el("span", { class: "meta" }, typeLabel(p.type)))
    )
  );
  if (!items.length) list.append(el("p", { class: "muted", style: "padding:12px" }, "No patches match."));
}

["lib-search", "lib-source", "lib-type"].forEach((id) =>
  document.getElementById(id).addEventListener("input", renderLibrary)
);

// Lock a button with a spinner while its action runs, so a second click does nothing
async function busyWhile(button, action) {
  if (button.disabled) return;
  button.disabled = true;
  button.classList.add("busy");
  try { await action(); } finally { button.disabled = false; button.classList.remove("busy"); }
}

// Projects that use samples from a folder about to be deleted, and what copying them over does
function localizeLines(info, what) {
  if (!info.projects || !info.projects.length) return [];
  const lines = ["", `Used by ${info.projects.length} project${info.projects.length > 1 ? "s" : ""}, because the device points a project to the samples of a ${what} instead of copying them:`];
  info.projects.forEach((p) => lines.push(`  ${p.project}: ${p.copies} file${p.copies === 1 ? "" : "s"} to copy${p.renamed.length ? `, ${p.renamed.join(", ")}` : ""}${p.cleared ? `, ${p.cleared} empty pad${p.cleared > 1 ? "s" : ""} cleaned up` : ""}`));
  lines.push("", "Copy to projects, then delete: each project gets its own copy in its folder, as Pack does, and keeps working. Delete only: these projects lose the samples, the device shows them as missing.");
  return lines;
}

function deleteButtons(info) {
  const buttons = [{ label: "Cancel", value: null }];
  if (info.projects && info.projects.length) {
    buttons.push({ label: "Delete only", value: "delete" }, { label: "Copy to projects, then delete", value: "localize", primary: true });
  } else {
    buttons.push({ label: "Delete", value: "delete", primary: true });
  }
  return buttons;
}

async function renamePatch(ref) {
  const current = ref.split("\\").pop();
  const name = await askName("Rename patch", "New name of the patch folder. Every project and patch that points into it, its tags and its sample info follow.", current);
  if (!name || name === current) return null;
  let plan;
  try { plan = await api("POST", "/api/patch/rename", { ref, name }); } catch (err) { toast(err.message, true); return null; }
  const lines = [`${plan.path}`, `becomes ${plan.new_path}`, ""];
  if (plan.references.length) {
    lines.push(`Updated in ${plan.references.length} file${plan.references.length > 1 ? "s" : ""}:`);
    plan.references.forEach((r) => lines.push(`  ${r.kind === "project" ? "Project" : "Patch"} ${r.xml} (${r.count})`));
  } else {
    lines.push("No project or other patch points into it.");
  }
  lines.push("", "A snapshot is taken before and after, if the backup is set up.");
  if (!(await confirmDialog("Rename patch?", lines.join("\n"), "Rename"))) return null;
  try {
    const result = await api("POST", "/api/patch/rename", { ref, name, apply: true });
    toast(`Renamed to ${name}`);
    if (state.baseRef === ref) state.baseRef = result.ref;
    await loadLibrary();
    showPatch(result.ref);
    return result;
  } catch (err) { toast(err.message, true); return null; }
}

async function deletePatch(ref) {
  let info;
  try { info = await api("POST", "/api/patch/delete", { ref }); } catch (err) { toast(err.message, true); return; }
  const lines = [`${info.folder}: ${info.wavs} samples, ${info.files} files, ${fmtBytes(info.bytes)}.`];
  if (info.tags.length) lines.push("", "Its tags are removed from the patch browser.");
  lines.push(...localizeLines(info, "patch"));
  if (info.patches.length) lines.push("", "Other patches pointing into it lose those samples: " + info.patches.join(", ") + ".");
  if (state.baseRef === ref) lines.push("", "The patch is open in Build; Build is emptied.");
  lines.push("", "A snapshot is taken before and after, if the backup is set up, and the files are copied to the local backup folder.");
  const choice = await showMessage(`Delete ${ref.split("\\").pop()}?`, lines.join("\n"), deleteButtons(info));
  if (!choice) return;
  try {
    await api("POST", "/api/patch/delete", { ref, apply: true, localize: choice === "localize" });
  } catch (err) { toast(err.message, true); return; }
  toast(`Deleted ${ref.replaceAll("\\", "/")}`);
  if (state.baseRef === ref) resetBuilder();
  state.selectedRef = null;
  document.getElementById("lib-detail").replaceChildren(el("p", { class: "muted" }, "Select a patch."));
  await loadLibrary();
}

async function showPatch(ref) {
  state.selectedRef = ref;
  renderLibrary();
  const detail = document.getElementById("lib-detail");
  detail.replaceChildren(el("p", { class: "muted" }, "Loading..."));
  let data;
  try {
    data = await api("GET", "/api/patch?ref=" + encodeURIComponent(ref));
  } catch (err) {
    detail.replaceChildren(el("p", { class: "err" }, err.message));
    return;
  }
  const summary = state.patches.find((p) => p.ref === ref);
  const isUser = summary && summary.is_user;
  const tags = new Set(data.tags);
  const tagBox = el("div", { class: "chips" });

  const saveButton = el("button", {
    class: "primary small",
    disabled: true,
    onclick: async () => {
      try {
        const result = await api("PUT", "/api/patch/tags", { ref, tags: [...tags] });
        summary.tags = result.tags;
        saveButton.disabled = true;
        renderLibrary();
        toast("Tags saved");
      } catch (err) {
        toast(err.message, true);
      }
    },
  }, "Save tags");

  if (isUser) {
    tagChips(tagBox, tags, () => { saveButton.disabled = false; });
  } else {
    tagBox.replaceChildren(...data.tags.map((t) => el("span", { class: "chip static on" }, t)));
    if (!data.tags.length) tagBox.append(el("span", { class: "muted" }, "untagged"));
  }

  const isMulti = data.track_type === "multisamtrack";
  const rows = data.samples.filter((s) => s.filename).map((s) =>
    el("tr", {},
      el("td", {}, el("button", { class: "small playbtn", disabled: !s.source, "data-src": s.source || "", onclick: () => play(s.source) })),
      el("td", {}, s.filename, s.source ? null : el("span", { class: "err" }, " (missing)")),
      el("td", { class: "muted" }, isMulti
        ? `${s.root_name}  keys ${noteName(s.key_low)}-${noteName(s.key_high)}  vel ${s.vel_low}-${s.vel_high}`
        : s.slot != null ? "pad " + padNumber(s.slot) : ""),
      el("td", { class: "sample-actions" }, s.source && s.source.startsWith("card:")
        ? [
          el("button", { class: "small", title: isUser ? "Edit the sample, save as new file or overwrite the original" : "Edit the sample and save it as a new file, factory samples stay unchanged",
            onclick: () => openAudioEditor(s.source, { card: true, onWritten: () => showPatch(ref) }) }, "Edit wave"),
          isUser ? el("button", { class: "small", title: "Rename the file on the card and in every patch and project that uses it",
            onclick: async () => { if (await renameSample(s.source)) showPatch(ref); } }, "Rename") : null,
        ]
        : null)
    )
  );

  const editable = summary && ["OneShots", "SampInst", "Loops", "Shredder", "Slicer"].includes(summary.type);
  const deleteButton = isUser
    ? el("button", { class: "danger", title: "Delete this patch from the card", onclick: (ev) => busyWhile(ev.currentTarget, () => deletePatch(ref)) }, "Delete")
    : null;
  const editButtons = editable
    ? el("div", { style: "margin-top:10px;display:flex;gap:8px" },
        isUser ? el("button", { class: "primary", onclick: (ev) => openInBuilder(ev, ref, "edit") }, "Edit in builder") : null,
        isUser ? el("button", { title: "Rename the patch folder; projects and patches pointing into it follow", onclick: (ev) => busyWhile(ev.currentTarget, () => renamePatch(ref)) }, "Rename") : null,
        el("button", { onclick: (ev) => openInBuilder(ev, ref, "copy") }, "Use as template"),
        deleteButton)
    : el("div", { style: "margin-top:10px;display:flex;gap:8px;align-items:center" },
        el("span", { class: "muted" }, "Editing of this patch type is not supported yet."), deleteButton);

  fill(detail,
    el("h2", {}, summary ? summary.name : ref),
    el("div", { class: "muted" }, ref.replaceAll("\\", " / "), "  ·  ", TRACK_LABELS[data.track_type] || data.track_type),
    editButtons,
    el("div", { class: "label" }, "Preview"),
    data.preview
      ? el("button", { class: "playbtn wide", "data-src": data.preview, onclick: () => play(data.preview) }, "Preview")
      : el("span", { class: "muted" }, "no preview.wav"),
    el("div", { class: "label" }, `Used in projects (${(data.projects || []).length})`),
    (data.projects || []).length
      ? el("div", { class: "chips" }, data.projects.map((p) => el("button", {
        class: "chip", title: "Open the project",
        onclick: () => { document.querySelector('nav button[data-view="projects"]').click(); showProject(p); },
      }, p)))
      : el("span", { class: "muted" }, "No project uses samples from this patch folder."),
    el("div", { class: "label" }, "Tags" + (isUser ? "" : " (factory, read only)")),
    tagBox,
    isUser ? el("div", { style: "margin-top:8px" }, saveButton) : null,
    el("div", { class: "label" }, `Samples (${rows.length})`),
    el("table", { class: "samples-table" }, el("tbody", {}, rows))
  );
  markPlaying();
}

// ---------- browser ----------

async function loadBrowser() {
  const select = document.getElementById("br-root");
  const label = (r) => (r.id === "card" ? "Card" : r.id === "inbox" ? "Inbox" : r.path);
  select.replaceChildren(...state.roots.map((r) => el("option", { value: r.id }, label(r))));
  setupBrowserDrop();
  select.value = state.browse.root;
  select.addEventListener("change", () => {
    state.brTree = { root: select.value, open: new Set([""]), dirs: new Map() };
    openFolder(select.value, "");
  });
  try {
    await openFolder("card", "Samples");
  } catch (_) {
    await openFolder("card", "");
  }
}

async function openFolder(root, path) {
  const data = await api("GET", `/api/browse?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`);
  state.browse = { root, path: data.path, entries: data.entries };
  // Waveforms come again from the server cache, which knows when a file changed
  state.brPeaks.clear();
  document.getElementById("br-root").value = root;
  document.getElementById("br-filter").value = "";
  if (state.brTree.root !== root) state.brTree = { root, open: new Set([""]), dirs: new Map() };
  // The folder and every folder above it are open in the tree, the folder knows its subfolders
  const parts = data.path ? data.path.split("/") : [];
  parts.forEach((_, i) => state.brTree.open.add(parts.slice(0, i).join("/")));
  state.brTree.dirs.set(data.path, data.entries.filter((e) => e.kind === "dir").map((e) => e.name));
  renderBrowser();
  renderBrowserTree();
}

// Small folder tree above the file list; subfolders are loaded when a folder is opened
async function renderBrowserTree() {
  const tree = document.getElementById("br-tree");
  const t = state.brTree;
  const root = state.browse.root;
  const missing = [...t.open].filter((p) => !t.dirs.has(p));
  for (const path of missing) {
    try {
      const data = await api("GET", `/api/browse?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}&dirs=true`);
      t.dirs.set(path, data.entries.map((e) => e.name));
    } catch (_) {
      t.dirs.set(path, []);
      t.open.delete(path);
    }
  }
  const rootName = root === "card" ? "Card" : root === "inbox" ? "Inbox" : (state.roots.find((r) => r.id === root) || {}).path || root;
  const row = (path, name, depth) => {
    const kids = t.dirs.get(path);
    const isOpen = t.open.has(path);
    const canOpen = !kids || kids.length > 0;
    // Name and arrow both show the folder and open it; the arrow of the shown, open folder closes it
    const show = () => { t.open.add(path); openFolder(root, path); };
    const item = el("div", {
      class: "tree-row" + (state.browse.path === path ? " selected" : ""),
      style: `padding-left:${4 + depth * 12}px`,
      title: path || rootName,
      onclick: show,
    },
      el("span", { class: "tree-toggle", onclick: (ev) => {
        ev.stopPropagation();
        if (isOpen && state.browse.path === path && path) { t.open.delete(path); renderBrowserTree(); return; }
        show();
      } }, canOpen ? (isOpen ? "▾" : "▸") : ""),
      el("span", { class: "tree-name" }, name));
    const children = isOpen && kids ? kids.map((k) => row(path ? `${path}/${k}` : k, k, depth + 1)).flat() : [];
    return [item, ...children];
  };
  fill(tree, row("", rootName, 0));
  tree.querySelector(".tree-row.selected")?.scrollIntoView({ block: "nearest" });
}

function browserPills(e) {
  const m = e.meta || {};
  const pills = [];
  if (m.type) pills.push(el("span", { class: "meta-pill type" }, m.type));
  if (m.device) pills.push(el("span", { class: "meta-pill device" }, m.device));
  (m.tags || []).forEach((tag) => pills.push(el("span", { class: "meta-pill" }, tag)));
  if (m.bpm) pills.push(el("span", { class: "meta-pill" }, `${+Number(m.bpm).toFixed(1)} BPM`));
  if (m.key) pills.push(el("span", { class: "meta-pill" }, m.key));
  return pills;
}

function browserInfo(e, source) {
  const m = e.meta || {};
  const tempo = el("span", { class: "muted" }, "analyzing ...");
  api("GET", "/api/bpm?src=" + encodeURIComponent(source))
    .then((r) => { tempo.textContent = r.uncertain || !r.bpm ? "no clear pulse" : `${r.bpm.toFixed(1)} BPM${r.beats ? `, ${r.beats} beats` : ""}`; })
    .catch(() => { tempo.textContent = "not readable"; });
  const line = (label, value) => (value ? el("div", {}, el("span", { class: "muted" }, label + " "), value) : null);
  const folder = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "";
  return el("div", { class: "br-info", onclick: (ev) => ev.stopPropagation() },
    line("Format", e.info),
    line("Tempo", tempo),
    line("Notes", m.notes ? el("span", { class: "nd-notes-text" }, m.notes) : null),
    state.browse.root === "card"
      ? el("button", { class: "small", onclick: async () => {
        const done = await namingDialog({ source, path: e.path, name: e.name, folder, meta: m, uses: [] }, "info");
        if (done) openFolder(state.browse.root, state.browse.path);
      } }, "Edit info")
      : null);
}

async function loadBrowserWaves(sources) {
  const missing = sources.filter((src) => !state.brPeaks.has(src));
  const paint = (src) => document.querySelectorAll(`#br-list canvas.br-mini[data-src="${CSS.escape(src)}"]`).forEach((c) => drawMini(c, state.brPeaks.get(src)));
  sources.filter((src) => state.brPeaks.has(src)).forEach(paint);
  for (let i = 0; i < missing.length; i += 40) {
    const chunk = missing.slice(i, i + 40);
    let found;
    try { found = await api("GET", "/api/samples/peaks?" + chunk.map((src) => "src=" + encodeURIComponent(src)).join("&")); } catch (_) { return; }
    chunk.forEach((src) => state.brPeaks.set(src, found[src] ?? null));
    chunk.forEach(paint);
  }
}

function renderBrowser() {
  const { root, path, entries } = state.browse;
  const filter = document.getElementById("br-filter").value.toLowerCase();

  const list = document.getElementById("br-list");
  const text = (e) => [e.name, ...Object.values(e.meta || {}).flat()].join(" ").toLowerCase();
  const visible = entries.filter((e) => e.kind !== "dir" && (!filter || filter.split(/\s+/).every((w) => text(e).includes(w))));
  const sources = [];
  fill(list,
    ...visible.map((e) => {
      const source = `${root}:${e.path}`;
      sources.push(source);
      const pills = browserPills(e);
      return el("div", {
        class: "row br-file",
        draggable: "true",
        title: e.info,
        "data-src": source,
        onclick: () => { if (state.autoPreview) play(source); },
        ondragstart: (ev) => {
          ev.dataTransfer.setData("application/x-blackbook", JSON.stringify([source]));
          ev.dataTransfer.effectAllowed = "copy";
        },
      },
      el("div", { class: "br-line" },
        el("span", { class: "name" }, e.name), el("span", { class: "meta" }, fmtSeconds(e.duration)),
        el("button", { class: "small br-infobtn" + (state.brInfo === source ? " on" : ""), title: "Format, tempo, notes", onclick: (ev) => { ev.stopPropagation(); state.brInfo = state.brInfo === source ? null : source; renderBrowser(); } }, "i"),
        el("button", { class: "small playbtn", title: "Play or stop", onclick: (ev) => { ev.stopPropagation(); play(source); } })),
      el("div", { class: "br-line br-sub" }, el("canvas", { class: "br-mini", "data-src": source }), pills),
      state.brInfo === source ? browserInfo(e, source) : null);
    }),
    visible.length ? null : el("p", { class: "muted", style: "padding:10px" }, entries.some((e) => e.kind !== "dir") ? "No file matches the filter." : "No WAVs in this folder; choose a folder above.")
  );
  markPlaying();
  loadBrowserWaves(sources);
}

document.getElementById("br-filter").addEventListener("input", renderBrowser);

function droppedSources(ev) {
  const raw = ev.dataTransfer.getData("application/x-blackbook");
  return raw ? JSON.parse(raw) : [];
}

// ---------- files dropped from outside the browser ----------

function readEntries(reader) {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function filesFromEntry(entry) {
  if (entry.isFile) {
    return new Promise((resolve) => entry.file((f) => resolve([f]), () => resolve([])));
  }
  if (!entry.isDirectory) return [];
  const reader = entry.createReader();
  const files = [];
  // readEntries returns the directory content in batches
  for (let batch = await readEntries(reader); batch.length; batch = await readEntries(reader)) {
    for (const child of batch) files.push(...(await filesFromEntry(child)));
  }
  return files;
}

// Entries must be taken synchronously inside the drop event, reading happens afterwards
function externalEntries(ev) {
  const items = [...(ev.dataTransfer.items || [])].filter((i) => i.kind === "file");
  const entries = items.map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null)).filter(Boolean);
  return { entries, files: [...ev.dataTransfer.files] };
}

async function externalWavs({ entries, files }) {
  const all = entries.length ? (await Promise.all(entries.map(filesFromEntry))).flat() : files;
  return all.filter((f) => f.name.toLowerCase().endsWith(".wav")).sort((a, b) => a.name.localeCompare(b.name));
}

async function uploadFiles(files, root, path) {
  if (!files.length) {
    toast("No WAV files in the drop", true);
    return [];
  }
  await api("POST", "/api/import/prepare", { root, path });
  const sources = [];
  for (const [i, file] of files.entries()) {
    toast(`Importing ${i + 1} / ${files.length}: ${file.name}`);
    const url = `/api/import?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}&name=${encodeURIComponent(file.name)}`;
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
    if (!response.ok) {
      let detail = response.statusText;
      try { detail = (await response.json()).detail || detail; } catch (_) { /* ignore */ }
      toast(detail, true);
      continue;
    }
    sources.push((await response.json()).source);
  }
  try { await api("POST", "/api/import/done", { root, path }); } catch (err) { toast(err.message, true); }
  toast(`Imported ${sources.length} of ${files.length} files`);
  return sources;
}

function makeDropTarget(node, onDrop) {
  node.addEventListener("dragover", (ev) => { ev.preventDefault(); node.classList.add("over"); });
  node.addEventListener("dragleave", () => node.classList.remove("over"));
  node.addEventListener("drop", async (ev) => {
    ev.preventDefault();
    node.classList.remove("over");
    const sources = droppedSources(ev);
    if (sources.length) {
      onDrop(sources);
      return;
    }
    // Files from the file manager go to the local inbox first and are copied into the patch on save
    const external = externalEntries(ev);
    if (!external.files.length) return;
    try {
      const uploaded = await uploadFiles(await externalWavs(external), "inbox", "");
      if (uploaded.length) onDrop(uploaded);
    } catch (err) {
      toast(err.message, true);
    }
  });
}

// Dropping files onto the sample browser imports them into the folder shown there
function setupBrowserDrop() {
  const list = document.getElementById("br-list");
  list.addEventListener("dragover", (ev) => {
    if (ev.dataTransfer.types.includes("Files")) { ev.preventDefault(); list.classList.add("over"); }
  });
  list.addEventListener("dragleave", () => list.classList.remove("over"));
  list.addEventListener("drop", async (ev) => {
    if (!ev.dataTransfer.types.includes("Files")) return;
    ev.preventDefault();
    list.classList.remove("over");
    const external = externalEntries(ev);
    const { root, path } = state.browse;
    try {
      await uploadFiles(await externalWavs(external), root, path);
      await openFolder(root, path);
    } catch (err) {
      toast(err.message, true);
    }
  });
}

// ---------- builder: common ----------

document.querySelectorAll(".builder-head .seg button").forEach((button) => {
  button.addEventListener("click", () => selectBuildType(button.dataset.type));
});

function buildBody() {
  const body = {
    type: state.buildType,
    name: document.getElementById("b-name").value,
    tags: [...state.buildTags],
    base_ref: state.baseRef,
    mode: state.mode,
  };
  if (state.buildType === "shredder" || state.buildType === "slicer") {
    const known = new Set(padParamsList().map((p) => p.key));
    const pad = state.pads[0];
    body.pads = pad ? [{
      slot: 0, source: pad.source, slices: pad.source ? shredderSlices(pad) : null,
      params: Object.fromEntries(Object.entries(pad.params || {}).filter(([k]) => known.has(k))),
    }] : [];
  } else if (state.buildType === "oneshot" || state.buildType === "loop") {
    // Only parameters of this patch type, a pad pasted from the other type may carry more
    const known = new Set(padParamsList().map((p) => p.key));
    const isLoop = state.buildType === "loop";
    body.pads = Object.entries(state.pads).map(([slot, pad]) => ({
      slot: Number(slot), source: pad.source, loop_mode: pad.loop_mode || 0,
      params: Object.fromEntries(Object.entries(pad.params || {}).filter(([k]) => known.has(k))),
      start: isLoop ? null : pad.start ?? null, length: isLoop ? null : pad.length ?? null,
    }));
    if (isLoop) body.groups = state.loopGroups;
  } else if (state.buildType === "multisample") {
    const known = new Set(padParamsList().map((p) => p.key));
    const pad = state.pads[0];
    body.params = Object.fromEntries(Object.entries((pad && pad.params) || {}).filter(([k]) => known.has(k)));
    body.zones = pad ? pad.zones.map(zoneIn) : [];
  }
  return body;
}

// Review and save can take a while with long samples on a slow card; the buttons stay locked meanwhile
function setSaving(saving, label) {
  state.saving = saving;
  const planBtn = document.getElementById("b-plan");
  planBtn.disabled = saving || state.cardPresent === false;
  planBtn.classList.toggle("busy", saving);
  planBtn.textContent = saving ? label : "Review & save";
}

document.getElementById("b-plan").addEventListener("click", async () => {
  if (state.saving) return;
  const body = buildBody();
  let plan;
  setSaving(true, "Checking ...");
  try {
    plan = await api("POST", "/api/build/plan", body);
  } catch (err) {
    toast(err.message, true);
    return;
  } finally {
    setSaving(false);
  }
  state.pendingBody = body;
  const content = document.getElementById("plan-content");
  fill(content,
    el("p", {}, "Target: ", el("strong", {}, plan.target || "(invalid)")),
    plan.errors.length ? el("div", {}, el("div", { class: "label err" }, "Errors"), el("ul", { class: "msgs err" }, plan.errors.map((e) => el("li", {}, e)))) : null,
    plan.warnings.length ? el("div", {}, el("div", { class: "label warn" }, "Warnings"), el("ul", { class: "msgs warn" }, plan.warnings.map((w) => el("li", {}, w)))) : null,
    plan.changes
      ? el("div", {}, el("div", { class: "label" }, `Changes compared with ${state.mode === "edit" ? "the patch on the card" : "the template"} (${plan.changes.length})`),
        plan.changes.length
          ? el("ul", { class: "msgs changes" }, plan.changes.map((c) => el("li", {}, c)))
          : el("p", { class: "muted" }, "Nothing changes in patch.xml."))
      : null,
    el("div", { class: "label" }, `Files (${plan.files.length} samples, patch.xml, preview.wav ${plan.preview_seconds} s)`),
    el("table", {}, el("tbody", {}, plan.files.map((f) => el("tr", {}, el("td", {}, f.name), el("td", { class: "muted" }, f.info), el("td", { class: "muted" }, f.source))))),
    el("div", { class: "label" }, "Tags"),
    el("div", {}, plan.tags.length ? plan.tags.join(", ") : el("span", { class: "muted" }, "none, the patch gets no index entry")),
    el("details", {}, el("summary", { class: "label" }, "patch.xml"), el("pre", {}, plan.xml)),
    el("div", { id: "plan-progress", class: "save-progress", hidden: true })
  );
  document.getElementById("plan-apply").disabled = !plan.ok;
  document.getElementById("plan-cancel").disabled = false;
  document.getElementById("plan-dialog").showModal();
});

document.getElementById("plan-cancel").addEventListener("click", () => document.getElementById("plan-dialog").close());
// Esc must not close the dialog while the card is being written
document.getElementById("plan-dialog").addEventListener("cancel", (ev) => { if (state.saving) ev.preventDefault(); });

function showSaveProgress(box, info) {
  const share = info.total ? info.done / info.total : 0;
  fill(box,
    el("div", { class: "save-step" }, el("span", { class: "spinner" }), info.step || "Writing to the card ...",
      info.total ? el("span", { class: "muted" }, ` (${Math.min(info.done + 1, info.total)} of ${info.total})`) : null),
    el("div", { class: "save-bar" }, el("span", { style: `width:${Math.round(share * 100)}%` })),
    el("p", { class: "muted hint-small" }, "Long samples take a while on the card. Keep the card connected and this window open."));
}

document.getElementById("plan-apply").addEventListener("click", async () => {
  if (state.saving) return;
  const apply = document.getElementById("plan-apply");
  const cancel = document.getElementById("plan-cancel");
  const box = document.getElementById("plan-progress");
  apply.disabled = true;
  cancel.disabled = true;
  apply.textContent = "Writing ...";
  setSaving(true, "Saving ...");
  box.hidden = false;
  showSaveProgress(box, { step: "Starting", done: 0, total: 0 });
  const timer = setInterval(async () => {
    try {
      const info = await api("GET", "/api/progress");
      if (info.active && state.saving) showSaveProgress(box, info);
    } catch (_) { /* next poll */ }
  }, 400);
  let result;
  try {
    result = await api("POST", "/api/build/apply", state.pendingBody);
  } catch (err) {
    clearInterval(timer);
    setSaving(false);
    apply.textContent = "Write to card";
    apply.disabled = false;
    cancel.disabled = false;
    box.hidden = true;
    toast(err.message, true);
    return;
  }
  clearInterval(timer);
  setSaving(false);
  apply.textContent = "Write to card";
  cancel.disabled = false;
  document.getElementById("plan-dialog").close();
  toast(`Written ${result.ref.replaceAll("\\", "/")} (${result.written.length} files). Use Eject before you unplug the card.`);
  await loadLibrary();
  // Continue with the saved patch in edit mode without asking again
  await loadIntoBuilder(result.ref, "edit", false, true);
});

// ---------- builder: one-shot ----------

function renderPads() {
  const grid = document.getElementById("pads");
  if (["shredder", "slicer", "multisample"].includes(padKind())) {
    if (padKind() === "multisample") renderMultisampleMap(grid); else renderShredderGrid(grid);
    renderPadEditor();
    renderLoopGroups();
    return;
  }
  grid.classList.remove("slices");
  grid.replaceChildren(
    ...Array.from({ length: 16 }, (_, slot) => {
      const pad = state.pads[slot];
      const node = el("div", {
        class: "pad" + (pad ? " filled" : "") + (pad && !pad.source ? " missing" : "") + (state.selectedPad === slot ? " selected" : "")
          + (state.padSelection.has(slot) || (state.selectedPad === slot && state.padSelection.size) ? " multi" : ""),
        onclick: (ev) => clickPad(ev, slot),
        tabindex: "-1",
      }, el("span", { class: "num" }, padNumber(slot)), el("span", { class: "sample" }, pad ? (pad.source ? baseName(pad.source) : pad.filename + " (missing)") : ""));
      if (pad) {
        node.draggable = true;
        node.title = "Drag onto another pad to move it there, a filled pad swaps places; with Ctrl the pad is copied. Ctrl+click or Shift+click selects several pads.";
        node.addEventListener("dragstart", (ev) => {
          ev.dataTransfer.setData("application/x-blackbook-pad", String(slot));
          ev.dataTransfer.effectAllowed = "copyMove";
          padDrag.copy = ev.ctrlKey || ev.metaKey || keysHeld.ctrl;
        });
      }
      node.addEventListener("drop", (ev) => {
        const from = ev.dataTransfer.getData("application/x-blackbook-pad");
        if (from === "") return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        node.classList.remove("over");
        const source = Number(from);
        if (source === slot) return;
        const moving = state.pads[source];
        // Browsers report Ctrl during a drag differently: the drop effect, the key state or Ctrl at the start
        const copy = ev.ctrlKey || ev.metaKey || keysHeld.ctrl || padDrag.copy || ev.dataTransfer.dropEffect === "copy";
        padDrag.copy = false;
        document.querySelectorAll("#pads .pad.over").forEach((n) => n.classList.remove("over"));
        if (copy) {
          // Ctrl copies the pad with all its settings; a filled target is replaced
          state.pads[slot] = structuredClone(moving);
          toast(`Pad ${padNumber(source)} copied to pad ${padNumber(slot)}`);
        } else {
          const target = state.pads[slot];
          if (target) state.pads[source] = target; else delete state.pads[source];
          state.pads[slot] = moving;
        }
        state.selectedPad = slot;
        state.padSelection.clear();
        renderPads();
      });
      makeDropTarget(node, (sources) => {
        // Several dropped files fill the following pads in pad number order
        const start = PAD_SLOTS_BY_NUMBER.indexOf(slot);
        sources.forEach((source, i) => {
          const target = PAD_SLOTS_BY_NUMBER[start + i];
          if (target === undefined) return;
          const old = state.pads[target];
          // Replacing the sample keeps the pad settings, the playback window starts over
          state.pads[target] = old
            ? { ...old, source, filename: null, start: null, length: null, frames: null }
            : { source, loop_mode: 0, params: defaultPadParams(), start: null, length: null, frames: null };
        });
        state.selectedPad = slot;
        renderPads();
      });
      return node;
    })
  );
  renderPadEditor();
  renderLoopGroups();
  markPadsPlaying();
}

// Green play sign behind the pad number while the pad or a loop group with it sounds
function markPadsPlaying() {
  const grid = document.getElementById("pads");
  if (!grid || grid.classList.contains("slices")) return;
  [...grid.children].forEach((node, slot) => {
    const pad = state.pads[slot];
    const playing = !!pad && (padPreview.pad === pad || groupPreview.slots.has(slot));
    node.classList.toggle("playing", playing);
  });
}

const padDrag = { copy: false };
const keysHeld = { ctrl: false };
window.addEventListener("keydown", (ev) => { if (ev.key === "Control" || ev.key === "Meta") keysHeld.ctrl = true; });
window.addEventListener("keyup", (ev) => { if (ev.key === "Control" || ev.key === "Meta") keysHeld.ctrl = false; });
window.addEventListener("blur", () => { keysHeld.ctrl = false; });
window.addEventListener("pointerdown", (ev) => { keysHeld.ctrl = ev.ctrlKey || ev.metaKey; }, true);
document.addEventListener("dragover", (ev) => { if (ev.ctrlKey || ev.metaKey) keysHeld.ctrl = true; });

// Ctrl+click adds or removes a pad from the selection, Shift+click selects the range in pad number order.
// Changes in the pad editor then apply to every selected pad.
function clickPad(ev, slot) {
  const pad = state.pads[slot];
  if ((ev.ctrlKey || ev.metaKey || ev.shiftKey) && pad && state.selectedPad != null) padPreview.stop();
  if ((ev.ctrlKey || ev.metaKey) && pad && state.selectedPad != null) {
    if (slot === state.selectedPad) {
      const next = [...state.padSelection][0];
      if (next === undefined) return;
      state.padSelection.delete(next);
      state.selectedPad = next;
    } else if (state.padSelection.has(slot)) {
      state.padSelection.delete(slot);
    } else {
      state.padSelection.add(slot);
    }
    renderPads();
    document.getElementById("pads").children[slot].focus({ preventScroll: true });
    return;
  }
  if (ev.shiftKey && pad && state.selectedPad != null) {
    const a = PAD_SLOTS_BY_NUMBER.indexOf(state.selectedPad);
    const b = PAD_SLOTS_BY_NUMBER.indexOf(slot);
    state.padSelection.clear();
    PAD_SLOTS_BY_NUMBER.slice(Math.min(a, b), Math.max(a, b) + 1)
      .filter((s) => s !== state.selectedPad && state.pads[s] && state.pads[s].source)
      .forEach((s) => state.padSelection.add(s));
    renderPads();
    return;
  }
  state.selectedPad = slot;
  state.padSelection.clear();
  if (pad && state.autoPreview) previewPad(pad);
  else padPreview.stop();
  renderPads();
  // Focus on the pad, so Tab goes on to the next pad
  document.getElementById("pads").children[slot].focus({ preventScroll: true });
}

// The selected pad first, then the other selected pads that have a sample
function selectedPads() {
  const primary = state.pads[state.selectedPad];
  const others = [...state.padSelection].filter((s) => s !== state.selectedPad).map((s) => state.pads[s]).filter((p) => p && p.source);
  return primary ? [primary, ...others] : others;
}

// A value set in the pad editor goes to every selected pad
function setPadParam(pad, key, value) {
  pad.params[key] = value;
  if (pad === state.pads[state.selectedPad]) {
    for (const other of selectedPads().slice(1)) other.params = { ...defaultPadParams(), ...(other.params || {}), [key]: value };
  }
  // Every edit is heard right away on whatever sounds: pad preview, loop groups, sequencer, Shredder slices
  fxRefreshVoices();
}

// What only a new start of the pad preview can follow: the part of the file it plays and how
function previewShape(pad) {
  const p = pad.params || {};
  // A loop is stretched with its beats and pitch, so these need a new start too
  const loop = padKind() === "loop" ? [p.beatcount ?? 0, p.pitch ?? 0, p.synctype ?? null, p.quantsize ?? null, padFxContext().tempo] : [];
  return JSON.stringify([pad.source, pad.start ?? null, pad.length ?? null, p.reverse || 0, p.loopmode ?? null, ...loop]);
}

// Called after edits: a pad preview whose file window changed starts again with the new one
function previewFollowEdits() {
  multisamplePlayer.followEdits();
  const pad = padPreview.pad;
  if (!pad || !padPreview.node || padPreview.shape === previewShape(pad)) return;
  padPreview.stop();
  previewPad(pad);
}

// Pad type of the pad grid: the project's Pads tab edits the type of its track, the builder its own type
function padKind() {
  if (typeof proj !== "undefined" && proj.padsOpen) return proj.padsOpen.kind;
  return ["loop", "shredder", "multisample", "slicer"].includes(state.buildType) ? state.buildType : "oneshot";
}

function padParamsList() { return state.padParamsByType[padKind()] || []; }

function defaultPadParams() {
  return Object.fromEntries(padParamsList().map((p) => [p.key, p.default]));
}

const PAD_TABS = ["Sound", "Setup", "Env/LFO", "WAV"];

function padSlot(pad) {
  const found = Object.keys(state.pads).find((slot) => state.pads[slot] === pad);
  return found == null ? -1 : Number(found);
}

function paramControl(pad, param) {
  return ccTag(paramControlBase(pad, param), ccFor(padKind(), param.key, ["oneshot", "loop"].includes(padKind()) ? padSlot(pad) : -1));
}

function paramControlBase(pad, param) {
  const params = pad.params;
  const value = params[param.key] ?? param.default;
  const label = el("span", { class: "plabel" }, param.label);
  const rerender = () => renderPadEditor();
  // The hints below the loop Setup tab depend on these values
  const setupHints = param.group === "Setup" && padKind() === "loop";
  const group = pad === state.pads[state.selectedPad] ? selectedPads() : [pad];
  const mixed = group.length > 1 && new Set(group.map((p) => (p.params || {})[param.key] ?? param.default)).size > 1;
  const mix = mixed ? " mixed" : "";
  if (param.kind === "toggle") {
    return el("label", { class: "check" + mix, title: mixed ? "The selected pads have different values" : "" },
      el("input", { type: "checkbox", checked: value !== 0, "data-param": param.key, onchange: (ev) => { setPadParam(pad, param.key, ev.target.checked ? 1 : 0); rerender(); } }), label);
  }
  if (param.kind === "choice") {
    return el("label", { class: mix.trim(), title: mixed ? "The selected pads have different values" : "" }, label,
      el("select", { "data-param": param.key, onchange: (ev) => { setPadParam(pad, param.key, Number(ev.target.value)); refreshPadGraphics(pad); if (setupHints || selectedPads().length > 1) rerender(); } },
        param.options.map((name, i) => el("option", { value: i, selected: i === value }, name))));
  }
  const set = (v) => {
    setPadParam(pad, param.key, Math.round(v * param.scale));
    refreshPadGraphics(pad);
  };
  const fxSend = param.key === "fx1send" || param.key === "fx2send";
  const title = [mixed ? "The selected pads have different values" : "", param.hint || "", fxSend ? `Send to the master ${param.key === "fx1send" ? "delay" : "reverb"}. ${FX_APPROX_NOTE}` : ""].filter(Boolean).join("\n\n");
  // Double click resets to the default of a new pad, a second one brings the value back
  const control = encoder({
    label: param.label, unit: param.unit, min: param.min, max: param.max, step: param.step,
    value: value / param.scale, fallback: param.default / param.scale, resetKey: `pad:${pad.source || ""}:${param.key}`,
    param: param.key, title,
    onInput: set,
    onCommit: (v) => { set(v); if (setupHints || selectedPads().length > 1) rerender(); },
  });
  if (mixed) control.classList.add("mixed");
  return control;
}

// ---------- waveform and audio editor ----------

state.snapZero = true;
const pcmCache = new Map();

async function loadPcm(source) {
  if (pcmCache.has(source)) return pcmCache.get(source);
  const response = await fetch("/api/pcm?src=" + encodeURIComponent(source));
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || response.statusText);
  const rate = Number(response.headers.get("X-Sample-Rate"));
  const channels = deinterleave(await response.arrayBuffer(), Number(response.headers.get("X-Channels")));
  const entry = { rate, channels };
  pcmCache.set(source, entry);
  // Keep the cache small, samples can be long
  while (pcmCache.size > 6) pcmCache.delete(pcmCache.keys().next().value);
  return entry;
}

function snapToggle(onchange) {
  return el("label", { class: "check", title: "Every edge lands on the nearest zero crossing, so the sample starts and ends without a click" },
    el("input", { type: "checkbox", checked: state.snapZero, onchange: (ev) => { state.snapZero = ev.target.checked; if (onchange) onchange(); } }), "Snap to zero");
}

function fmtTime(frames, rate) {
  return `${(frames / rate).toFixed(3)} s`;
}

function wavTab(pad, slot) {
  const canvas = el("canvas", { class: "pad-wave" });
  const startInput = el("input", { type: "number", min: 0, step: 1 });
  const lengthInput = el("input", { type: "number", min: 0, step: 1 });
  const info = el("span", { class: "muted" }, "Reading the file ...");
  const view = new WaveView(canvas, {
    mode: "region",
    snap: () => state.snapZero,
    onChange: () => {
      pad.start = view.region.start;
      pad.length = view.region.end - view.region.start;
      syncInputs();
      fxRefreshVoices();
    },
  });
  const syncInputs = () => {
    const r = view.region;
    if (!r) return;
    startInput.value = r.start;
    lengthInput.value = r.end - r.start;
    info.textContent = `${view.frames} frames, plays ${fmtTime(r.end - r.start, view.rate)}`;
  };
  const setWindow = (start, length) => {
    const frames = pad.frames;
    pad.start = Math.min(Math.max(0, Math.round(start)), frames - 1);
    pad.length = Math.min(Math.max(1, Math.round(length)), frames - pad.start);
    view.region = { start: pad.start, end: pad.start + pad.length };
    view.draw();
    syncInputs();
    fxRefreshVoices();
  };
  startInput.addEventListener("change", () => {
    const start = view.snapFrame(Number(startInput.value));
    setWindow(start, view.region.end - start);
  });
  lengthInput.addEventListener("change", () => {
    const start = view.region.start;
    setWindow(start, view.snapFrame(start + Number(lengthInput.value)) - start);
  });

  loadPcm(pad.source).then(({ rate, channels }) => {
    if (state.pads[slot] !== pad) return;
    view.setAudio(channels, rate);
    pad.frames = view.frames;
    const start = Math.min(pad.start ?? 0, view.frames - 1);
    const length = pad.length == null || pad.length <= 0 ? view.frames - start : Math.min(pad.length, view.frames - start);
    view.region = { start, end: start + length };
    if (pad.start != null || pad.length != null) { pad.start = start; pad.length = length; }
    view.draw();
    syncInputs();
  }).catch((err) => { info.textContent = err.message; info.className = "err"; });

  return [
    el("div", { class: "wav-tools" },
      el("button", { class: "small", onclick: () => {
        if (wavePlayer.playing) return wavePlayer.stop();
        const r = view.region; if (r) wavePlayer.play(view, r.start, r.end);
      } }, "▶ Play region"),
      snapToggle(),
      el("button", { class: "small", onclick: () => setWindow(0, pad.frames) }, "Whole file"),
      el("button", { class: "small", onclick: () => openAudioEditor(pad.source, { slot }) }, "Edit audio ..."),
      info),
    canvas,
    el("div", { class: "pad-form" },
      el("label", {}, "Start (frames)", startInput),
      el("label", {}, "Length (frames)", lengthInput)),
    el("p", { class: "muted hint-small" }, "Drag the white lines to set where the pad starts and stops. The file itself is not changed; Edit audio cuts, fades and normalizes the sample."),
  ];
}

// ---------- renaming a sample on the card ----------

function askName(title, text, value) {
  const dialog = document.getElementById("message-dialog");
  return new Promise((resolve) => {
    const input = el("input", { type: "text", value, class: "rename-input", spellcheck: "false" });
    const done = (result) => { dialog.onclose = null; dialog.close(); resolve(result); };
    fill(document.getElementById("message-content"), el("h2", {}, title), el("p", {}, text), input);
    fill(document.getElementById("message-actions"),
      el("button", { onclick: () => done(null) }, "Cancel"),
      el("button", { class: "primary", onclick: () => done(input.value.trim()) }, "Next"));
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); done(input.value.trim()); } });
    dialog.onclose = () => { if (!dialog.open) resolve(null); };
    dialog.showModal();
    const dot = value.toLowerCase().lastIndexOf(".wav");
    input.focus();
    input.setSelectionRange(0, dot > 0 ? dot : value.length);
  });
}

// Every place in the open page that still points to the old file follows the new name
function replaceSource(oldSource, newSource, newName) {
  const fix = (pad) => {
    if (pad && pad.zones) pad.zones.forEach(fix);
    if (!pad || pad.source !== oldSource) return;
    pad.source = newSource;
    if (pad.filename) pad.filename = pad.filename.replace(/[^\\/]*$/, newName);
  };
  Object.values(state.pads || {}).forEach(fix);
  if (typeof proj !== "undefined" && proj.data) {
    for (const t of proj.data.tracks) {
      t.pads.forEach(fix);
      Object.values(t.padState || {}).forEach(fix);
    }
  }
  if (typeof proj !== "undefined" && proj.padsOpen) Object.values(proj.padsOpen.pads || {}).forEach(fix);
  if (pcmCache.has(oldSource)) { pcmCache.set(newSource, pcmCache.get(oldSource)); pcmCache.delete(oldSource); }
  forgetSample(oldSource);
}

// After "Save as new file": offer to use the new file wherever the original is used
async function offerRelink(oldSource, newSource) {
  let plan;
  try {
    plan = await api("POST", "/api/sample/relink", { source: oldSource, target: newSource });
  } catch (err) { toast(err.message, true); return; }
  if (!plan.references.length) return;
  const lines = [`Use ${plan.new_path}`, `instead of ${plan.path} in:`, ""];
  plan.references.forEach((r) => lines.push(`  ${r.kind === "project" ? "Project" : "Patch"} ${r.xml}`));
  if (plan.skipped.length) lines.push("", `Not changed: ${plan.skipped.join(", ")} (factory patches, or patches whose samples live in their own folder).`);
  lines.push("", "The original file stays on the card. A snapshot is taken before and after, if the backup is set up.");
  if (!(await confirmDialog("Use the edited sample?", lines.join("\n"), "Use it"))) return;
  try {
    await api("POST", "/api/sample/relink", { source: oldSource, target: newSource, apply: true });
    replaceSource(oldSource, newSource, newSource.split("/").pop());
    toast(`Now used in ${plan.references.length} file(s)`);
  } catch (err) { toast(err.message, true); }
}

// Asks for the new name, shows every patch and project that changes, then renames. Returns the result or null.
async function renameSample(source, given = null) {
  const current = source.split("/").pop();
  const name = given || await askName("Rename sample", "New file name on the card. Every patch and project that uses the file is updated.", current);
  if (!name) return null;
  let plan;
  try {
    plan = await api("POST", "/api/sample/rename", { source, name });
  } catch (err) { toast(err.message, true); return null; }
  const lines = [`${plan.path}`, `becomes ${plan.new_path}`, ""];
  if (plan.references.length) {
    lines.push(`Updated in ${plan.references.length} file${plan.references.length > 1 ? "s" : ""}:`);
    plan.references.forEach((r) => lines.push(`  ${r.kind === "project" ? "Project" : "Patch"} ${r.xml}`));
  } else {
    lines.push("No patch or project uses this file.");
  }
  if (plan.cache) lines.push("", "The cache file (.wav.pk) is deleted, the blackbox rebuilds it.");
  plan.warnings.forEach((w) => lines.push("", "Note: " + w));
  lines.push("", "A snapshot is taken before and after, if the backup is set up.");
  if (!(await confirmDialog("Rename sample?", lines.join("\n"), "Rename"))) return null;
  try {
    const result = await api("POST", "/api/sample/rename", { source, name, apply: true });
    replaceSource(source, result.source, result.name);
    toast(`Renamed to ${result.name}${result.references.length ? `, ${result.references.length} file(s) updated` : ""}`);
    return result;
  } catch (err) { toast(err.message, true); return null; }
}

// target.slot: the result goes onto that pad of the builder (inbox copy, original untouched).
// target.zone: the result goes onto that zone of a multisample, the same way.
// target.card: the result is written to the card, as a new file or over the original; target.onWritten runs after
async function openAudioEditor(source, target) {
  if (!source) return;
  const onCard = !!target.card;
  const dialog = document.getElementById("audio-editor");
  const canvas = document.getElementById("ae-wave");
  let session;
  try {
    session = await api("POST", "/api/audio-edit/open", { source });
  } catch (err) {
    toast(err.message, true);
    return;
  }
  // A fresh canvas per session drops the handlers of the previous editor view
  const fresh = canvas.cloneNode(false);
  canvas.replaceWith(fresh);
  const v = new WaveView(fresh, {
    mode: "select",
    snap: () => state.snapZero,
    onChange: (what) => { if (what === "edited") commitMarks(v.markers, v.loop); else status(); },
  });
  // Cue markers and loop of the session; the view moves copies, the server keeps them per undo step
  const showMarks = () => {
    v.markers = [...session.markers];
    v.loop = session.loop ? { start: session.loop[0], end: session.loop[1] } : null;
    if (v.selectedMarker != null && v.selectedMarker >= v.markers.length) v.selectedMarker = null;
    v.draw();
    status();
  };
  const commitMarks = async (markers, loop) => {
    try {
      session = await api("POST", `/api/audio-edit/${session.id}/markers`, { markers, loop: loop ? [loop.start, loop.end] : null });
    } catch (err) { toast(err.message, true); }
    showMarks();
  };

  const reload = async () => {
    const response = await fetch(`/api/audio-edit/${session.id}/pcm`);
    v.setAudio(deinterleave(await response.arrayBuffer(), session.channels), session.sample_rate);
    showMarks();
    analyzeTempo();
  };
  // Tempo of the audio as it is in the editor; the grid follows the chosen candidate
  const tempoBox = document.getElementById("ae-tempo");
  const tempoView = { result: null, chosen: null, grid: false, version: -1 };
  const showGrid = () => {
    const c = tempoView.grid && tempoView.chosen;
    v.beats = c ? (c.beats || (v.frames / session.sample_rate) * c.bpm / 60) : 0;
    v.draw();
  };
  const renderTempo = () => {
    const r = tempoView.result;
    if (!r) return;
    if (r.uncertain || !r.bpm) {
      fill(tempoBox, el("span", { class: "muted" }, "Tempo: unsure, no clear pulse. Pads, drones, single hits and files under 2 s often have none."));
      tempoView.chosen = null;
      showGrid();
      return;
    }
    const pick = (c) => { tempoView.chosen = c; renderTempo(); showGrid(); };
    const label = (c) => `${c.bpm.toFixed(1)} BPM` + (c.beats ? ` · ${c.beats} beats` : "");
    const options = [{ bpm: r.bpm, beats: r.beats }, ...r.alternatives.filter((a) => a.bpm !== r.bpm)].slice(0, 4);
    fill(tempoBox,
      el("span", {}, "Tempo "),
      ...options.map((c) => el("button", {
        class: "small chip" + (tempoView.chosen && tempoView.chosen.bpm === c.bpm ? " on" : ""),
        title: c === options[0] ? `Best fit, confidence ${Math.round(r.confidence * 100)} %` : "Also fits; half and double tempo often score alike",
        onclick: () => pick(c),
      }, label(c))),
      el("label", { class: "check", title: "Show the beats of the chosen tempo over the wave, a number marks every bar" },
        el("input", { type: "checkbox", checked: tempoView.grid, onchange: (ev) => { tempoView.grid = ev.target.checked; showGrid(); } }), "Beat grid"));
  };
  const analyzeTempo = async () => {
    if (tempoView.version === session.version && tempoView.result) return;
    const version = session.version;
    try {
      const r = await api("GET", `/api/audio-edit/${session.id}/bpm`);
      if (version !== session.version) return;
      const keep = tempoView.chosen && [r, ...r.alternatives].find((c) => c.bpm && Math.abs(c.bpm - tempoView.chosen.bpm) < 0.5);
      Object.assign(tempoView, { result: r, version, chosen: keep ? { bpm: keep.bpm, beats: keep.beats } : (r.bpm ? { bpm: r.bpm, beats: r.beats } : null) });
      renderTempo();
      showGrid();
    } catch (err) { fill(tempoBox, el("span", { class: "err" }, err.message)); }
  };
  const sel = () => v.selection || { start: 0, end: v.frames };
  const status = () => {
    const s = v.selection;
    const rate = session.sample_rate;
    document.getElementById("ae-status").textContent = s
      ? `Selection ${s.start} to ${s.end} (${s.end - s.start} frames, ${fmtTime(s.end - s.start, rate)})  ·  file ${v.frames} frames, ${fmtTime(v.frames, rate)}`
      : `No selection, operations apply to the whole sample  ·  file ${v.frames} frames, ${fmtTime(v.frames, rate)}`;
    document.getElementById("ae-status").textContent += session.peak_db == null ? "  ·  silent" : `  ·  peak ${session.peak_db.toFixed(1)} dBFS`;
    const marks = v.markers || [];
    document.getElementById("ae-status").textContent += `  ·  ${marks.length} marker${marks.length === 1 ? "" : "s"}`
      + (v.loop ? `  ·  loop ${v.loop.start} to ${v.loop.end}` : "");
    loopButtons.forEach((b) => { b.disabled = !v.loop; });
    undoBtn.disabled = !session.can_undo;
    redoBtn.disabled = !session.can_redo;
  };
  const run = async (op, value = 0, needsSelection = false) => {
    if (needsSelection && !v.selection) { toast("Select a part of the sample first", true); return; }
    const { start, end } = sel();
    try {
      session = await api("POST", `/api/audio-edit/${session.id}/op`, { op, start, end, value });
    } catch (err) { toast(err.message, true); return; }
    // The audio got shorter: the selection and a cursor behind the new end no longer fit
    if (op === "crop" || op === "delete") { v.selection = null; v.cursor = null; }
    await reload();
  };
  const auto = async (kind, value) => {
    try {
      session = await api("POST", `/api/audio-edit/${session.id}/auto`, { kind, value });
    } catch (err) { toast(err.message, true); return; }
    if (kind === "trim") { v.selection = null; v.cursor = null; }
    await reload();
  };
  const addMarker = () => {
    const at = v.selection ? v.selection.start : v.cursor;
    if (at == null) { toast("Click in the wave to set the cursor first", true); return; }
    if (v.markers.includes(at)) return;
    if (v.markers.length >= 128) { toast("At most 128 markers, as many as a Slicer has slices", true); return; }
    commitMarks([...v.markers, at], v.loop);
  };
  const deleteMarkers = () => {
    const s = v.selection;
    let keep;
    if (v.selectedMarker != null) keep = v.markers.filter((_, i) => i !== v.selectedMarker);
    else if (s) keep = v.markers.filter((f) => f < s.start || f >= s.end);
    else { toast("Click a marker flag or select a range with markers first", true); return; }
    v.selectedMarker = null;
    commitMarks(keep, v.loop);
  };
  const setLoop = () => {
    if (!v.selection) { toast("Select the part to loop first", true); return; }
    commitMarks(v.markers, { ...v.selection });
  };
  const playLoop = () => {
    if (wavePlayer.playing) return wavePlayer.stop();
    if (!v.loop) return;
    // About a second before the loop end, so the jump back comes soon
    wavePlayer.playLoop(v, Math.max(v.loop.start, v.loop.end - session.sample_rate), v.loop);
  };
  const history = async (which) => {
    try {
      session = await api("POST", `/api/audio-edit/${session.id}/${which}`);
    } catch (err) { toast(err.message, true); return; }
    v.selection = null;
    v.cursor = null;
    await reload();
  };
  const playToggle = () => {
    if (wavePlayer.playing) return wavePlayer.stop();
    const s = v.selection;
    const from = s ? s.start : Math.min(v.cursor ?? 0, Math.max(0, v.frames - 1));
    wavePlayer.play(v, from, s ? s.end : v.frames);
  };

  const gainInput = el("input", { type: "number", value: 3, step: 0.5, title: "dB" });
  const normInput = el("input", { type: "number", value: -0.3, step: 0.1, max: 0, title: "Peak level in dBFS for Normalize and Auto gain" });
  const trimInput = el("input", { type: "number", value: -60, step: 1, max: -20, min: -96, title: "Level in dBFS below which the start and the end count as silence" });
  const fadeInput = el("input", { type: "number", value: 10, step: 1, min: 1, max: 2000, title: "Length of the loop crossfade in ms" });
  const loopButtons = [
    el("button", { class: "small", title: "Play from shortly before the loop end, then repeat the loop, to hear the jump back", onclick: playLoop }, "▶ Loop"),
    el("button", { class: "small", title: "Blend the end of the loop into the audio before the loop start, so the jump back does not click. Changes the audio before the loop end", onclick: () => run("loop_crossfade", Number(fadeInput.value)) }, "Crossfade"),
    el("button", { class: "small", title: "Remove the loop from the file", onclick: () => commitMarks(v.markers, null) }, "Clear loop"),
  ];
  const undoBtn = el("button", { class: "small", title: "Undo (Ctrl+Z)", onclick: () => history("undo") }, "Undo");
  const redoBtn = el("button", { class: "small", title: "Redo (Ctrl+Shift+Z)", onclick: () => history("redo") }, "Redo");
  const btn = (label, title, fn) => el("button", { class: "small", title, onclick: fn }, label);
  fill(document.getElementById("ae-toolbar"),
    el("div", { class: "grp" }, btn("▶ / ■", "Play or stop (Space)", playToggle)),
    el("div", { class: "grp" }, btn("+", "Zoom in", () => v.zoom(0.5)), btn("-", "Zoom out", () => v.zoom(2)),
      btn("Fit", "Show the whole sample", () => v.fit()), btn("Zoom to selection", "", () => v.zoomToSelection())),
    el("div", { class: "grp" }, snapToggle()),
    el("div", { class: "grp" },
      btn("Trim to selection", "Keep only the selection", () => run("crop", 0, true)),
      btn("Delete", "Remove the selection (Del)", () => run("delete", 0, true)),
      btn("Silence", "Replace the selection with silence", () => run("silence", 0, true))),
    el("div", { class: "grp" },
      btn("Fade in", "Fade in over the selection", () => run("fade_in", 0, true)),
      btn("Fade out", "Fade out over the selection", () => run("fade_out", 0, true)),
      btn("Reverse", "Reverse the selection or the whole sample", () => run("reverse"))),
    el("div", { class: "grp" },
      btn("Gain", "Change the level by the given dB", () => run("gain", Number(gainInput.value))), gainInput, el("span", { class: "muted" }, "dB")),
    el("div", { class: "grp" },
      btn("Auto trim", "Cut the silence at the start and the end; the attack stays whole, the cut end gets a 5 ms fade", () => auto("trim", Number(trimInput.value))), trimInput, el("span", { class: "muted" }, "dB")),
    el("div", { class: "grp" },
      btn("Normalize", "Raise the loudest peak of the selection to the given level", () => run("normalize", Number(normInput.value))),
      btn("Auto gain", "Whole sample, ignores the selection: the loudest peak goes to the given level, as loud as it gets without clipping", () => auto("gain", Number(normInput.value))),
      normInput, el("span", { class: "muted" }, "dBFS")),
    el("div", { class: "grp" },
      btn("Add marker", "Cue marker at the cursor or at the start of the selection (M). A Slicer or Shredder takes them with From WAV markers", addMarker),
      btn("Delete marker", "Delete the marker whose flag was clicked, or every marker in the selection", deleteMarkers),
      btn("Clear markers", "Remove all cue markers", () => commitMarks([], v.loop))),
    el("div", { class: "grp" },
      btn("Loop = selection", "The selection becomes the loop of the file (smpl chunk)", setLoop),
      ...loopButtons, fadeInput, el("span", { class: "muted" }, "ms")),
    el("div", { class: "grp" }, undoBtn, redoBtn));

  const title = document.getElementById("ae-title");
  const renamable = session.source.startsWith("card:") && !session.source.startsWith("card:Patches/");
  fill(title, `Edit audio: ${session.name}`,
    renamable ? el("button", { class: "small ae-rename", title: "Rename the file on the card and in every patch and project that uses it", onclick: async () => {
      const result = await renameSample(session.source);
      if (!result) return;
      session.source = result.source;
      session.name = result.name;
      title.firstChild.textContent = `Edit audio: ${result.name}`;
      document.getElementById("ae-path").textContent = sourcePath(result.source);
      if (target.slot != null || target.zone) renderPads();
      if (target.onWritten) target.onWritten(result);
    } }, "Rename") : null);
  document.getElementById("ae-path").textContent = sourcePath(session.source);
  document.getElementById("ae-format").textContent = `${session.bits} bit, ${session.sample_rate / 1000} kHz, ${session.channels === 1 ? "mono" : "stereo"}`;

  const keys = (ev) => {
    if (ev.target.tagName === "INPUT") return;
    if (ev.key === " ") { ev.preventDefault(); playToggle(); }
    else if ((ev.key === "Delete" || ev.key === "Backspace") && !v.selection && v.selectedMarker != null) { ev.preventDefault(); deleteMarkers(); }
    else if (ev.key === "Delete" || ev.key === "Backspace") { ev.preventDefault(); run("delete", 0, true); }
    else if (ev.key.toLowerCase() === "m" && !ev.ctrlKey && !ev.metaKey) { ev.preventDefault(); addMarker(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") { ev.preventDefault(); history(ev.shiftKey ? "redo" : "undo"); }
    else if (ev.key === "+") v.zoom(0.5);
    else if (ev.key === "-") v.zoom(2);
  };
  const close = () => {
    wavePlayer.stop();
    dialog.removeEventListener("keydown", keys);
    dialog.onclose = null;
    dialog.close();
  };
  const discard = () => {
    api("DELETE", `/api/audio-edit/${session.id}`).catch(() => {});
    close();
    if (!onCard) renderPads();
  };
  const useOnPad = async () => {
    if (session.changed) {
      try {
        const saved = await api("POST", `/api/audio-edit/${session.id}/save`);
        const current = target.zone || state.pads[target.slot];
        if (current && target.zone) {
          // A zone keeps its key and velocity ranges; the window starts over, the loop comes from the editor
          const loop = session.loop;
          Object.assign(current, { source: saved.source, start: null, length: null, loop_start: loop ? loop[0] : null, loop_end: loop ? loop[1] : null, frames: saved.frames });
        } else if (current) {
          Object.assign(current, { source: saved.source, filename: null, start: null, length: null, frames: saved.frames });
        }
        toast(`Edited sample stored as ${saved.name}. It is copied into the patch when you save the patch.`);
      } catch (err) { toast(err.message, true); }
      close();
      renderPads();
    } else {
      discard();
    }
  };
  const writeToCard = async (mode) => {
    if (!session.changed) { toast("Nothing changed yet", true); return; }
    let impact;
    try {
      impact = await api("GET", `/api/audio-edit/${session.id}/impact`);
    } catch (err) { toast(err.message, true); return; }
    if (mode === "overwrite") {
      if (!impact.can_overwrite) { await showMessage("Cannot overwrite", impact.reason); return; }
      const lines = [
        `${impact.path} is replaced by the edited version (${impact.frames_before} frames before, ${impact.frames_after} after).`,
        "Markers and loop points inside the file move with the edit.",
        "",
      ];
      if (impact.references.length) {
        lines.push(`blackbook adjusts start, length, loop and slice positions in ${impact.references.length} file${impact.references.length > 1 ? "s" : ""}:`);
        impact.references.forEach((r) => lines.push(`  ${r.kind === "project" ? "Project" : "Patch"} ${r.xml}: ${r.changes.join("; ")}`));
      } else {
        lines.push("No patch or project uses this file.");
      }
      if (impact.cache) lines.push("", "The cache file next to it (.wav.pk) is deleted, the blackbox rebuilds it.");
      lines.push("", "A snapshot of the card is taken before and after, if the backup is set up.");
      if (!(await confirmDialog("Overwrite the original?", lines.join("\n"), "Overwrite"))) return;
    }
    try {
      const original = session.source;
      const result = await api("POST", `/api/audio-edit/${session.id}/write`, { mode });
      close();
      toast(mode === "new"
        ? `Saved as ${result.path}`
        : `${result.name} overwritten${result.adjusted.length ? `, ${result.adjusted.length} file(s) adjusted` : ""}`);
      // The browser must not play the old audio of a file that was just overwritten
      if (mode === "overwrite") { pcmCache.delete(original); forgetSample(original); }
      if (mode === "new") await offerRelink(original, result.source);
      if (target.onWritten) target.onWritten(result);
    } catch (err) { toast(err.message, true); }
  };
  const applyBtn = document.getElementById("ae-apply");
  const newBtn = document.getElementById("ae-new");
  const overwriteBtn = document.getElementById("ae-overwrite");
  applyBtn.hidden = onCard;
  newBtn.hidden = !onCard;
  overwriteBtn.hidden = !onCard;
  document.getElementById("ae-cancel").onclick = discard;
  applyBtn.onclick = useOnPad;
  newBtn.onclick = () => writeToCard("new");
  overwriteBtn.onclick = () => writeToCard("overwrite");
  dialog.onclose = discard;
  dialog.addEventListener("keydown", keys);
  dialog.showModal();
  await reload();
}

// ---------- pad preview and graphics ----------

// Preview of what can be reproduced close to the device: level, pitch, pan, reverse, start and length,
// filter, resonance, overdrive, attack, decay and sustain, and the delay and reverb sends through fxEngine.
// Release and LFO are left out.
// token: every new request wins, a slow load of an earlier pad is dropped when it arrives
const padPreview = {
  ctx: null,
  node: null,
  pad: null,
  token: 0,
  stop() {
    this.token += 1;
    if (this.node) { try { this.node.stop(); } catch (_) { /* already stopped */ } this.node = null; }
    this.pad = null;
    markPadsPlaying();
  },
};

// Master FX, tempo and mixer values for pad playback: the open project's track in the Pads or Loops tab,
// otherwise the builder, which has no project and plays with the default master FX
function padFxContext() {
  if (typeof proj !== "undefined" && proj.padsOpen && proj.data) return projectFxContext(currentTrack());
  const fx = builderFx();
  return { fx, tempo: fx.tempo, mix: null };
}

// ---------- builder: master FX for listening, kept in this browser, never saved with a patch ----------

function builderFx() {
  if (!state.builderFx) {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem("blackbook-build-fx") || "null"); } catch (_) { /* storage unavailable */ }
    state.builderFx = {
      delay: { ...FX_DEFAULTS.delay, ...((stored && stored.delay) || {}) },
      reverb: { ...FX_DEFAULTS.reverb, ...((stored && stored.reverb) || {}) },
      tempo: (stored && stored.tempo) || FX_BUILDER_TEMPO,
    };
  }
  return state.builderFx;
}

function saveBuilderFx() {
  try { localStorage.setItem("blackbook-build-fx", JSON.stringify(state.builderFx)); } catch (_) { /* storage unavailable */ }
}

async function loadBuilderFxFrom(name) {
  let data;
  try { data = await api("GET", "/api/project/detail?name=" + encodeURIComponent(name)); } catch (err) { toast(err.message, true); return; }
  const fx = builderFx();
  if (!data.fx || (!data.fx.delay && !data.fx.reverb)) { toast(`${name} has no delay or reverb settings`, true); return; }
  if (data.fx.delay) fx.delay = { ...FX_DEFAULTS.delay, ...data.fx.delay };
  if (data.fx.reverb) fx.reverb = { ...FX_DEFAULTS.reverb, ...data.fx.reverb };
  fx.tempo = data.tempo || fx.tempo;
  saveBuilderFx();
  renderBuilderFx();
  toast(`Master FX and tempo of ${name} loaded for listening`);
}

function renderBuilderFx() {
  const box = document.getElementById("b-masterfx");
  if (!box) return;
  box.hidden = !["oneshot", "loop", "shredder", "multisample", "slicer"].includes(state.buildType);
  if (box.hidden) return;
  const fx = builderFx();
  if (!state.projects) api("GET", "/api/projects").then((list) => { state.projects = list; renderBuilderFx(); }).catch(() => {});
  const projects = el("select", { title: "Project whose master FX and tempo are loaded" },
    el("option", { value: "" }, "Project..."), (state.projects || []).map((p) => el("option", { value: p.name }, p.name)));
  const tempo = el("input", { type: "number", min: 20, max: 300, value: fx.tempo, class: "num", title: "Tempo for delay times with Beat Sync" });
  Object.assign(tempo.dataset, { default: String(FX_BUILDER_TEMPO), resetKey: "buildfx:tempo" });
  tempo.addEventListener("change", () => { fx.tempo = Math.max(20, Math.min(300, Number(tempo.value) || FX_BUILDER_TEMPO)); saveBuilderFx(); });
  fill(box,
    el("div", { class: "fx-head" },
      el("h3", {}, "Master FX"), el("span", { class: "badge", title: FX_APPROX_NOTE }, "preview only"),
      el("span", { class: "grow" }),
      el("label", { class: "inline" }, "BPM ", tempo),
      projects,
      el("button", { class: "small", title: "Take the delay, reverb and tempo of the chosen project (one way); the project is not changed",
        onclick: () => { if (projects.value) loadBuilderFxFrom(projects.value); } }, "Load from project"),
      el("button", { class: "small", title: "Back to the settings found in projects saved by the device, 120 BPM",
        onclick: () => { state.builderFx = { delay: { ...FX_DEFAULTS.delay }, reverb: { ...FX_DEFAULTS.reverb }, tempo: FX_BUILDER_TEMPO }; saveBuilderFx(); renderBuilderFx(); } }, "Reset")),
    el("p", { class: "muted hint-small", title: FX_APPROX_NOTE }, "Delay and reverb belong to a project, not to a patch. These settings are only for listening here and are not saved with the patch. In a project the project's master FX and mixer apply, so the patch can sound different there. The pads' Delay and Reverb sends feed them. Playback is an approximation built from recordings of the device; hover for details."),
    fxPanel(fx, () => saveBuilderFx(), () => renderBuilderFx(), "buildfx"));
}

// ---------- loops at the project tempo ----------

// Beats a loop covers: Beat #, else the length the device measured (cliplength), else as the device detects
// Auto: the power of two nearest to the length at the tempo
function loopBeats(pad, seconds, tempo) {
  const p = pad.params || {};
  if (p.beatcount > 0) return p.beatcount;
  if (pad.cliplength > 0) return pad.cliplength / 960;
  const exact = (seconds * tempo) / 60;
  return Math.pow(2, Math.max(0, Math.round(Math.log2(Math.max(exact, 1)))));
}

// Whether the loop follows the project tempo: Sync None or Quant Size None play it at its own tempo
function loopFollowsTempo(pad) {
  const p = pad.params || {};
  return p.synctype !== 6 && p.quantsize !== 8;
}

const loopAudioCache = new Map();

// Audio of a loop pad stretched to its beats at the tempo, without a change of pitch. The pad's pitch is
// added on playback (playbackRate), so the stretch includes it and the loop keeps its length in time.
async function loopAudio(pad, tempo) {
  const audio = await loadPcm(pad.source);
  const frames = audio.channels[0].length;
  const seconds = frames / audio.rate;
  if (!loopFollowsTempo(pad)) return { channels: audio.channels, rate: audio.rate, seconds, stretched: false };
  const beats = loopBeats(pad, seconds, tempo);
  const target = (beats * 60) / tempo;
  const rate = Math.pow(2, ((pad.params || {}).pitch || 0) / 1000 / 12);
  const length = Math.round(target * audio.rate * rate);
  if (Math.abs(length - frames) < 2 || length / frames > 8 || length / frames < 1 / 8) {
    return { channels: audio.channels, rate: audio.rate, seconds, stretched: false };
  }
  const key = `${pad.source}|${length}`;
  if (!loopAudioCache.has(key)) {
    const job = fetch(`/api/pcm/stretch?src=${encodeURIComponent(pad.source)}&length=${length}`).then(async (response) => {
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || response.statusText);
      return deinterleave(await response.arrayBuffer(), Number(response.headers.get("X-Channels")));
    });
    loopAudioCache.set(key, job);
    job.catch(() => loopAudioCache.delete(key));
    while (loopAudioCache.size > 24) loopAudioCache.delete(loopAudioCache.keys().next().value);
  }
  return { channels: await loopAudioCache.get(key), rate: audio.rate, seconds: target, stretched: true, beats };
}

async function previewPad(pad) {
  if (!pad || !pad.source) return;
  if (padKind() === "shredder" || padKind() === "slicer") { playShredderSlice(); return; }
  if (padKind() === "multisample") { multisamplePlayer.previewZone(pad, selectedZone(pad)); return; }
  // A second click on the same pad stops it, another pad takes over
  const same = padPreview.pad === pad;
  padPreview.stop();
  if (same) return;
  stop();
  const token = padPreview.token;
  padPreview.pad = pad;
  markPadsPlaying();
  const isLoop = padKind() === "loop";
  let audio;
  try {
    audio = isLoop ? await loopAudio(pad, padFxContext().tempo) : await loadPcm(pad.source);
  } catch (err) { if (token === padPreview.token) padPreview.stop(); toast(err.message, true); return; }
  if (token !== padPreview.token) return;
  const p = pad.params || {};
  const frames = audio.channels[0].length;
  // A loop pad plays the whole file, stretched to the tempo
  const start = isLoop ? 0 : Math.min(pad.start ?? 0, frames - 1);
  const length = isLoop ? frames : Math.max(1, Math.min(pad.length && pad.length > 0 ? pad.length : frames - start, frames - start));
  const ctx = audioOut.context();
  const buffer = ctx.createBuffer(audio.channels.length, length, audio.rate);
  audio.channels.forEach((data, c) => {
    const part = data.slice(start, start + length);
    if (p.reverse) part.reverse();
    buffer.copyToChannel(part, c);
  });
  const node = ctx.createBufferSource();
  node.buffer = buffer;
  node.playbackRate.value = Math.pow(2, (p.pitch || 0) / 1000 / 12);
  // A loop pad with Loop on repeats like on the device
  node.loop = audioOut.loop || (padKind() === "loop" && p.loopmode === 1);
  const when = ctx.currentTime;
  const voice = fxEngine.connectVoice(ctx, node, p, 1, padFxContext(), when, () => pad.params);
  padPreview.shape = previewShape(pad);
  node.onended = () => { voice.dispose(); if (padPreview.node === node) { padPreview.node = null; padPreview.pad = null; } markPlaying(); markPadsPlaying(); };
  padPreview.node = node;
  padPreview.pad = pad;
  node.start(when);
  markPlaying();
  markPadsPlaying();
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function envSeconds(params, key) { return fxEnvelopeSeconds(key, params[key]); }

function fmtSec(s) { return s < 1 ? `${Math.round(s * 1000)} ms` : `${s.toFixed(s < 10 ? 2 : 1)} s`; }

function drawEnvelope(svg, params) {
  const w = 300, h = 90, top = 6, bottom = h - 6;
  const a = envSeconds(params, "envattack"), d = envSeconds(params, "envdecay"), r = envSeconds(params, "envrel");
  const sus = (params.envsus ?? 1000) / 1000;
  // Square root scale keeps short and long times readable side by side
  const part = (s) => Math.sqrt(s / 38);
  const hold = 0.35;
  const total = part(a) + part(d) + hold + part(r) || 1;
  const x = (u) => (u / total) * w;
  const y = (level) => bottom - level * (bottom - top);
  const xa = x(part(a)), xd = xa + x(part(d)), xs = xd + x(hold), xr = xs + x(part(r));
  // Curve shapes of the device: attack bends towards full level, decay and release fall along fixed curves
  const n = 48;
  const points = [`0,${y(0)}`];
  for (let i = 1; i <= n; i++) points.push(`${(xa * i) / n},${y(a > 0 ? fxAttackLevel(i / n) : 1)}`);
  for (let i = 1; i <= n; i++) points.push(`${xa + ((xd - xa) * i) / n},${y(sus + (1 - sus) * fxFallLevel(i / n))}`);
  points.push(`${xs},${y(sus)}`);
  for (let i = 1; i <= n; i++) points.push(`${xs + ((xr - xs) * i) / n},${y(sus * fxFallLevel(i / n))}`);
  svg.replaceChildren(
    svgEl("line", { x1: 0, y1: bottom, x2: w, y2: bottom, class: "gaxis" }),
    svgEl("polyline", { points: points.join(" "), class: "gline" }));
  return `Attack ${fmtSec(a)} · Decay ${fmtSec(d)} · Sustain ${Math.round(sus * 100)} % · Release ${fmtSec(r)}`;
}

function lfoValue(shape, phase, step) {
  const t = phase % 1;
  switch (shape) {
    case 0: return 1 - 2 * t; // Rev Saw
    case 1: return 2 * t - 1; // Saw
    case 2: return t < 0.5 ? 4 * t - 1 : 3 - 4 * t; // Triangle
    case 3: return t < 0.5 ? 2 * t : 2 - 2 * t; // Pos Tri
    case 4: return Math.sin(2 * Math.PI * t); // Sine
    case 5: return 0.5 + 0.5 * Math.sin(2 * Math.PI * t); // Pos Sine
    case 6: return t < 0.5 ? 1 : -1; // Square
    case 7: return t < 0.5 ? 1 : 0; // Pos Square
    default: { const v = Math.sin(step * 12.9898) * 43758.5453; return 2 * (v - Math.floor(v)) - 1; } // Random steps
  }
}

function drawLfo(svg, params) {
  const w = 300, h = 90, mid = h / 2, amp = (h / 2 - 6) * ((params.lfoamount ?? 1000) / 1000);
  const shape = params.lfowave ?? 0;
  const points = [];
  const cycles = 2, n = 240;
  for (let i = 0; i <= n; i++) {
    const phase = (i / n) * cycles;
    const step = Math.floor(phase * 8);
    points.push(`${(i / n) * w},${mid - lfoValue(shape, phase, step) * amp}`);
  }
  svg.replaceChildren(
    svgEl("line", { x1: 0, y1: mid, x2: w, y2: mid, class: "gaxis" }),
    svgEl("polyline", { points: points.join(" "), class: "gline" }));
}

function refreshPadGraphics(pad) {
  const env = document.getElementById("env-graph");
  const lfo = document.getElementById("lfo-graph");
  const grains = document.getElementById("grain-graph");
  if (env) document.getElementById("env-caption").textContent = drawEnvelope(env, pad.params);
  if (lfo) drawLfo(lfo, pad.params);
  if (grains) document.getElementById("grain-caption").textContent = drawGrains(grains, pad.params);
}

// Graph at the top of a section of the Env/LFO tab
function sectionGraphic(section) {
  const graph = (id) => svgEl("svg", { id, viewBox: "0 0 300 90", preserveAspectRatio: "none", class: "pgraph" });
  if (section === "Envelope") return el("figure", {}, graph("env-graph"), el("figcaption", { id: "env-caption", class: "muted" }));
  if (section === "LFO") return el("figure", {}, graph("lfo-graph"), el("figcaption", { class: "muted" }, "Shape and depth"));
  if (section === "Main" && padKind() === "shredder") return el("figure", {}, graph("grain-graph"), el("figcaption", { id: "grain-caption", class: "muted" }));
  return null;
}

// Controls of a tab; parameters with a section go into one box per section, in the order of the table
function padControls(pad, visible) {
  const sections = [...new Set(visible.map((p) => p.section || ""))];
  if (sections.length === 1 && !sections[0]) return el("div", { class: "pad-form" }, visible.map((p) => paramControl(pad, p)));
  return el("div", { class: "psections" }, sections.map((name) => el("section", { class: "psection" + (sectionGraphic(name) ? " wide" : "") },
    name ? el("h4", {}, name) : null,
    el("div", { class: "psection-body" },
      sectionGraphic(name),
      el("div", { class: "pad-form" }, visible.filter((p) => (p.section || "") === name).map((p) => paramControl(pad, p)))))));
}

// Pad clipboard as on the device: Clear and Copy keep the pad, Paste puts it on the selected pad
function copyPad(slot) {
  const pad = state.pads[slot];
  if (!pad) return;
  state.padClipboard = structuredClone(pad);
  toast(`Pad ${padNumber(slot)} copied`);
  renderPadEditor();
}

function clearPad(slot) {
  const pad = state.pads[slot];
  if (!pad) return;
  delete state.pads[slot];
  if (padKind() === "shredder" || padKind() === "slicer") {
    toast(`Sample removed from the ${padKind() === "slicer" ? "Slicer" : "Shredder"}`);
  } else {
    state.padClipboard = structuredClone(pad);
    toast(`Pad ${padNumber(slot)} cleared. Paste brings it back.`);
  }
  renderPads();
}

function pastePad(slot) {
  if (slot == null || !state.padClipboard) return;
  state.pads[slot] = structuredClone(state.padClipboard);
  state.selectedPad = slot;
  renderPads();
}

function clipboardLabel() {
  const c = state.padClipboard;
  return c ? (c.source ? baseName(c.source) : c.filename) : "";
}

document.addEventListener("keydown", (ev) => {
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
  const inBuild = document.getElementById("view-build").classList.contains("active") && ["oneshot", "loop"].includes(state.buildType);
  const inProject = typeof proj !== "undefined" && proj.padsOpen && document.getElementById("view-projects").classList.contains("active");
  if (!inBuild && !inProject) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(ev.target.tagName) || document.querySelector("dialog[open]")) return;
  const key = ev.key.toLowerCase();
  const slot = state.selectedPad;
  if (slot == null) return;
  if (key === "c") { ev.preventDefault(); copyPad(slot); }
  else if (key === "x") { ev.preventDefault(); clearPad(slot); }
  else if (key === "v") { ev.preventDefault(); pastePad(slot); }
});

// Tab and Shift+Tab inside the pad grid or pad editor go to the next or previous pad with a sample, the same
// control stays focused
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Tab" || ev.ctrlKey || ev.altKey || ev.metaKey || ["shredder", "slicer", "multisample"].includes(padKind())) return;
  const box = document.getElementById("b-oneshot");
  if (!box || box.hidden || !box.contains(document.activeElement) || document.querySelector("dialog[open]")) return;
  const filled = PAD_SLOTS_BY_NUMBER.filter((s) => state.pads[s]);
  if (!filled.length) return;
  ev.preventDefault();
  const at = filled.indexOf(state.selectedPad);
  const next = filled[(at + (ev.shiftKey ? filled.length - 1 : 1)) % filled.length];
  const focusKey = document.activeElement.dataset ? document.activeElement.dataset.param : null;
  const focusTag = document.activeElement.tagName;
  state.selectedPad = next;
  state.padSelection.clear();
  renderPads();
  const target = focusKey && document.querySelector(`#pad-editor ${focusTag.toLowerCase()}[data-param="${focusKey}"]`);
  if (target) { target.focus(); if (target.select) target.select(); }
  else { const node = document.getElementById("pads").children[next]; node.tabIndex = -1; node.focus(); }
});

function renderPadEditor() {
  const panel = document.getElementById("pad-editor");
  if (padKind() === "multisample") { renderMultisampleEditor(panel); return; }
  // Shredder and Slicer share the slice grid and the WAV tab with the slices
  const slicer = padKind() === "slicer";
  const shredder = padKind() === "shredder" || slicer;
  const typeName = slicer ? "Slicer" : "Shredder";
  if (shredder) state.selectedPad = 0;
  const slot = state.selectedPad;
  const pad = slot != null ? state.pads[slot] : null;
  if (!pad && shredder) {
    fill(panel, el("span", { class: "muted" }, "Drop a WAV onto the slice grid above."));
    return;
  }
  if (!pad) {
    fill(panel,
      el("span", { class: "muted" }, slot == null ? "Select a pad." : `Pad ${padNumber(slot)} is empty. Drop a WAV onto it.`),
      slot != null && state.padClipboard
        ? el("button", { class: "small", style: "margin-left:10px", title: "Ctrl+V", onclick: () => pastePad(slot) }, `Paste ${clipboardLabel()}`)
        : null);
    return;
  }

  if (!pad.source) {
    panel.replaceChildren(
      el("strong", {}, shredder ? `${typeName}: ${pad.filename}` : `Pad ${padNumber(slot)}: ${pad.filename}`),
      el("p", { class: "err" }, shredder
        ? `The sample of this ${typeName} is missing on the card. It stays unchanged unless you drop a new WAV onto the slice grid or clear it.`
        : "The file of this pad is missing on the card. The pad stays unchanged unless you drop a new sample onto it or clear it."),
      el("button", { class: "small", onclick: () => clearPad(slot) }, "Clear"));
    return;
  }

  pad.params = { ...defaultPadParams(), ...(pad.params || {}) };
  const tabs = slicer ? SLICER_TABS : shredder ? SHREDDER_TABS : PAD_TABS;
  const tab = tabs.includes(state.padTab) ? state.padTab : "Sound";
  const isLoop = padKind() === "loop";
  let content;
  if (tab === "WAV") {
    content = shredder ? shredderWavTab(pad) : isLoop ? loopWavTab(pad, slot) : wavTab(pad, slot);
  } else if (shredder) {
    const visible = padParamsList().filter((p) => p.group === tab && (!p.when || (pad.params[p.when[0]] ?? 0) === p.when[1]));
    content = [padControls(pad, visible), el("p", { class: "muted hint-small", title: FX_APPROX_NOTE }, (slicer ? SLICER_HINTS : SHREDDER_HINTS)[tab])];
  } else {
    const visible = padParamsList().filter((p) => p.group === tab && (!p.when || (pad.params[p.when[0]] ?? 0) === p.when[1]));
    content = [padControls(pad, visible)];
    if (tab === "Setup" && isLoop) content.push(beatHelper(pad, slot));
    if (tab === "Sound" && isLoop) {
      content.push(el("p", { class: "muted hint-small", title: FX_APPROX_NOTE }, "▶ plays the loop stretched to the tempo without a change of pitch, as the device does (the BPM of Master FX in Build, the project tempo in a project), with level, pitch, pan, filter, resonance, overdrive, envelope, delay and reverb (FX button, top bar for delay and reverb; all modelled on recordings of the device). The length in beats is Beat #, with Auto the length the device measured or the nearest power of two. Sync None or Quant Size None play the loop at its own tempo."));
    } else if (tab !== "Setup") {
      content.push(el("p", { class: "muted hint-small", title: FX_APPROX_NOTE }, tab === "Env/LFO"
        ? "Times and curve shapes of the envelope are measured on the device: attack up to 9 s, decay and release up to 38 s, all rising with the cube of the value. ▶ plays attack, decay and sustain; release and LFO are heard on the device only."
        : "▶ plays the pad with level, pitch, pan, reverse, start and length, filter, resonance, overdrive, attack, decay and sustain, delay and reverb (FX button, top bar for delay and reverb; all modelled on recordings of the device). Release and LFO are heard on the device only."));
    }
  }

  const clipboard = shredder ? null : state.padClipboard;
  fill(panel,
    el("div", { class: "pad-head" },
      el("span", { class: "pad-title" },
        el("strong", {}, shredder ? `${typeName}: ${baseName(pad.source)}` : `Pad ${padNumber(slot)}: ${baseName(pad.source)}`),
        selectedPads().length > 1
          ? el("span", { class: "warn" }, `${selectedPads().length} pads selected (${selectedPads().map((p) => padNumber(Number(Object.keys(state.pads).find((k) => state.pads[k] === p)))).join(", ")}): changes apply to all of them. Click a pad without Ctrl to select one again.`)
          : el("span", { class: "muted path" }, sourcePath(pad.source))),
      el("span", {},
        el("button", { class: "small", title: shredder ? `Play slice ${shredderSelectedSlice() + 1}${slicer ? "" : " through the grain engine"}; a second click stops it` : isLoop ? "Preview the loop with level, pitch, pan, delay and reverb" : "Preview with level, pitch, pan, reverse, start, length, delay and reverb", onclick: () => previewPad(pad) }, "▶"), " ",
        shredder ? null : el("button", { class: "small", title: "Copy pad with all settings (Ctrl+C)", onclick: () => copyPad(slot) }, "Copy"), shredder ? null : " ",
        clipboard ? el("button", { class: "small", title: `Replace this pad with ${clipboardLabel()} (Ctrl+V)`, onclick: () => pastePad(slot) }, "Paste") : null,
        clipboard ? " " : null,
        el("button", { class: "small", title: shredder ? `Remove the sample from the ${typeName}` : "Remove the sample from this pad; Paste brings it back (Ctrl+X)", onclick: () => { if (shredder) slicePlayer().stop(); clearPad(slot); } }, "Clear"))),
    el("div", { class: "tabs" }, tabs.map((name) =>
      el("button", { class: name === tab ? "active" : "", onclick: () => { state.padTab = name; renderPadEditor(); } }, name))),
    ...content,
  );
  if (tab === "Env/LFO" || tab === "Grain") refreshPadGraphics(pad);
}

const SHREDDER_HINTS = {
  Sound: "Level, pitch, pan, filter and drive apply to every slice. Poly sets how many slices play at once. A Shredder has no Delay and Reverb of its own, as on the device: it reaches the master effects only through the track sends of the project mixer. ▶ plays the selected slice through the grain engine with these settings and the envelope; in a project also with the track's level and sends (FX button, top bar; modelled on recordings of the device).",
  Grain: "Grain Size, Density, Jitter, Detune and Window follow measurements of the device: grains last 20 ms to 2 s, start 2 s to 6.6 ms apart, each under a smooth window, at most 16 at once. Window reaches up to ±19 s at 100 %, much further than the manual says. Speed moves the play position through the slice, 0 % stands still. Beat Sync and Sync Rate are not on the screens of the device, it plays them: the grains then start on the tempo instead of Density.",
  "Env/LFO": "Times and curve shapes of the envelope are measured on the device. ▶ plays attack, decay and sustain; release and LFO are heard on the device only.",
};

// ---------- builder: loop pads and loop groups ----------

// Tempo in the file name, as in "Drums_120BPM_Loop.wav" or "Pad 92 bpm.wav"
function bpmFromName(name) {
  const m = /(\d{2,3}(?:\.\d+)?)\s*[-_ ]?bpm/i.exec(name || "");
  const bpm = m ? Number(m[1]) : 0;
  return bpm >= 40 && bpm <= 300 ? bpm : 0;
}

async function padDuration(pad) {
  if (pad.duration == null) {
    try { pad.duration = (await api("GET", "/api/wavinfo?src=" + encodeURIComponent(pad.source))).duration; } catch (_) { pad.duration = 0; }
  }
  return pad.duration;
}

// Tempo found by listening to the file; says so when the file has no clear pulse
function bpmAnalysis(pad, beats) {
  const box = el("div", { class: "muted" }, "Analyzing the tempo ...");
  api("GET", "/api/bpm?src=" + encodeURIComponent(pad.source)).then((r) => {
    if (r.uncertain || !r.bpm) { box.textContent = "Tempo analysis: unsure, the file has no clear pulse (pads, drones and ambience often have none)."; return; }
    const alt = r.alternatives.filter((a) => a.beats && a.beats !== r.beats && a.score >= 0.6 * r.alternatives[0].score)
      .map((a) => `${a.bpm.toFixed(1)} BPM (${a.beats} beats)`).join(", ");
    const quality = r.confidence >= 0.6 ? "" : " (low confidence)";
    const length = r.beats ? `${r.beats} beats` : "the file is not a whole number of beats long";
    box.replaceChildren(`Tempo analysis: ${r.bpm.toFixed(1)} BPM, ${length}${quality}.${alt ? " Also fits: " + alt + "." : ""} `,
      r.beats && beats !== r.beats ? el("button", { class: "small", title: "Beat # from the analysis of the file",
        onclick: () => { pad.params.beatcount = Math.min(512, r.beats); renderPadEditor(); } }, `Set Beat # to ${r.beats}`) : null);
  }).catch(() => { box.textContent = ""; });
  return box;
}

function beatHelper(pad, slot) {
  const box = el("div", { class: "beat-help" }, el("span", { class: "muted" }, "Reading the file ..."));
  padDuration(pad).then((seconds) => {
    if (state.pads[slot] !== pad || !seconds) { box.replaceChildren(); return; }
    const beats = pad.params.beatcount || 0;
    const bpm = bpmFromName(baseName(pad.source));
    const line = [`The file is ${seconds.toFixed(2)} s long.`];
    if (bpm) {
      const exact = (seconds * bpm) / 60;
      const suggestion = Math.min(512, Math.max(1, Math.round(exact)));
      const close = Math.abs(exact - suggestion) < 0.05;
      line.push(` The name says ${bpm} BPM, that is ${close ? suggestion : "about " + exact.toFixed(2)} beats. `);
      if (beats !== suggestion) {
        line.push(el("button", { class: "small", title: "Set Beat # so the device does not have to guess the length",
          onclick: () => { pad.params.beatcount = suggestion; renderPadEditor(); } }, `Set Beat # to ${suggestion}`));
      }
    }
    const parts = [el("div", {}, ...line)];
    const inProject = typeof proj !== "undefined" && proj.padsOpen && proj.tempo;
    if (!bpm && inProject) {
      const exact = (seconds * proj.tempo) / 60;
      const suggestion = Math.min(512, Math.max(1, Math.round(exact)));
      parts.push(el("div", { class: "muted" }, `At the project tempo of ${proj.tempo} BPM the file would be ${exact.toFixed(2)} beats; only a guess, the file may not be at the project tempo. `,
        beats !== suggestion && Math.abs(exact - suggestion) < 0.05 ? el("button", { class: "small", onclick: () => { pad.params.beatcount = suggestion; renderPadEditor(); } }, `Set Beat # to ${suggestion}`) : null));
    }
    parts.push(bpmAnalysis(pad, beats));
    const group = selectedPads();
    if (group.length > 1 && pad === group[0]) {
      parts.push(el("div", {}, el("button", { class: "small", title: "Beat # from the tempo in each file name and the length of each file; pads without a tempo in the name stay as they are",
        onclick: async () => {
          let set = 0;
          for (const p of group) {
            const bpm = bpmFromName(baseName(p.source));
            const secs = await padDuration(p);
            if (!bpm || !secs) continue;
            p.params = { ...defaultPadParams(), ...(p.params || {}), beatcount: Math.min(512, Math.max(1, Math.round((secs * bpm) / 60))) };
            set += 1;
          }
          toast(`Beat # set on ${set} of ${group.length} pads`);
          renderPads();
        } }, `Set Beat # from the file names of all ${group.length} selected pads`)));
    }
    if (beats > 0) parts.push(el("div", { class: "muted" }, `With ${beats} beats the loop's own tempo is ${((beats * 60) / seconds).toFixed(1)} BPM; the device stretches it to the project tempo.`));
    else parts.push(el("div", { class: "muted" }, "Beat # 0 is Auto: the device detects the length itself."));
    const p = pad.params;
    if (p.quantsize === 8 || p.synctype === 6) {
      parts.push(el("div", { class: "warn" }, "Quant Size or Sync is None: the loop plays at its own tempo, not synced to the project."));
    }
    if (p.synctype === 0) parts.push(el("div", { class: "warn" }, "Sync Slice needs slice markers in the WAV file."));
    if (p.samtrigtype === 0 && p.loopmode === 1) parts.push(el("div", { class: "muted" }, "Launch Trigger plays the loop once, even with Loop on."));
    box.replaceChildren(...parts);
  });
  return box;
}

function loopWavTab(pad, slot) {
  const canvas = el("canvas", { class: "pad-wave" });
  const info = el("span", { class: "muted" }, "Reading the file ...");
  const view = new WaveView(canvas, { mode: "select", snap: () => false, beats: pad.params.beatcount || 0 });
  loadPcm(pad.source).then(({ rate, channels }) => {
    if (state.pads[slot] !== pad) return;
    view.setAudio(channels, rate);
    view.draw();
    const beats = pad.params.beatcount || 0;
    info.textContent = `${view.frames} frames, ${fmtTime(view.frames, rate)}` + (beats ? `, ${beats} beats (${((beats * 60) / (view.frames / rate)).toFixed(1)} BPM)` : "");
  }).catch((err) => { info.textContent = err.message; info.className = "err"; });
  const loop = el("input", { type: "checkbox", checked: (pad.params.loopmode ?? 1) === 1,
    onchange: (ev) => { pad.params.loopmode = ev.target.checked ? 1 : 0; fxRefreshVoices(); } });
  return [
    el("div", { class: "wav-tools" },
      el("button", { class: "small", onclick: () => {
        if (wavePlayer.playing) return wavePlayer.stop();
        const s = view.selection;
        wavePlayer.play(view, s ? s.start : 0, s ? s.end : view.frames);
      } }, "▶ Play"),
      el("label", { class: "check", title: "Whether the loop repeats when it reaches the end, same as Loop in Setup" }, loop, "Loop"),
      el("button", { class: "small", onclick: () => openAudioEditor(pad.source, { slot }) }, "Edit audio ..."),
      info),
    canvas,
    el("p", { class: "muted hint-small" }, "A loop pad always plays the whole file, as on the device. Edit audio trims, fades and normalizes the WAV; Beat # in Setup tells the device how many beats the file covers; the lines show these beats, a number marks every bar."),
  ];
}

const GROUP_QUANT_SIZES = ["2 bars", "1 bar", "1/2", "1/2T", "1/4", "1/4T", "1/8", "1/8T", "1/16", "1/16T", "1/32", "1/32T", "1/64"];
const LOOP_GROUP_COUNT = 8;

function padStem(pad) {
  const name = pad.source ? baseName(pad.source) : (pad.filename || "").split("\\").pop();
  return name.replace(/\.wav$/i, "");
}

// The device seeds group n with the loop on the top-row pad with celldisppos n
function defaultLoopGroups(pads = state.pads) {
  return Array.from({ length: LOOP_GROUP_COUNT }, (_, i) => {
    const pad = pads[i];
    return pad ? { name: padStem(pad), mask: 1 << i, quant: 1 } : { name: "", mask: 0, quant: 1 };
  });
}

function editLoopGroups(change) {
  if (!state.loopGroups) state.loopGroups = defaultLoopGroups();
  change(state.loopGroups);
  renderLoopGroups();
}

const groupPreview = {
  nodes: [],
  index: null,
  slots: new Set(),
  stop() {
    this.nodes.forEach((n) => { try { n.stop(); } catch (_) { /* already stopped */ } });
    this.nodes = [];
    this.index = null;
    this.slots = new Set();
    markPadsPlaying();
  },
};

async function previewLoopGroup(index, group) {
  const same = groupPreview.index === index;
  stopAll();
  if (same) { renderLoopGroups(); return; }
  const slots = Array.from({ length: 16 }, (_, s) => s).filter((s) => (group.mask >> s) & 1 && state.pads[s] && state.pads[s].source);
  const pads = slots.map((s) => state.pads[s]);
  if (!pads.length) return;
  let audios;
  const tempo = padFxContext().tempo;
  try { audios = await Promise.all(pads.map((p) => loopAudio(p, tempo))); } catch (err) { toast(err.message, true); return; }
  const ctx = audioOut.context();
  const when = ctx.currentTime + 0.05;
  groupPreview.index = index;
  groupPreview.slots = new Set(slots);
  const fxInfo = padFxContext();
  pads.forEach((pad, i) => {
    const audio = audios[i];
    const p = pad.params || {};
    const buffer = ctx.createBuffer(audio.channels.length, audio.channels[0].length, audio.rate);
    audio.channels.forEach((data, c) => buffer.copyToChannel(data, c));
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    // Launch Trigger plays a loop once, even with Loop on
    node.loop = (p.loopmode ?? 1) === 1 && (p.samtrigtype ?? 2) !== 0;
    node.playbackRate.value = Math.pow(2, (p.pitch || 0) / 1000 / 12);
    const voice = fxEngine.connectVoice(ctx, node, p, 1, fxInfo, when, () => pad.params);
    node.onended = () => voice.dispose();
    node.start(when);
    groupPreview.nodes.push(node);
  });
  renderLoopGroups();
  markPadsPlaying();
}

function renderLoopGroups() {
  const box = document.getElementById("b-loopgroups");
  if (!box) return;
  if (padKind() !== "loop") { box.hidden = true; return; }
  box.hidden = false;
  const auto = !state.loopGroups;
  const groups = state.loopGroups || defaultLoopGroups();
  const rows = groups.map((group, index) => {
    const cell = (slot) => {
      const pad = state.pads[slot];
      const on = (group.mask >> slot) & 1;
      return el("button", {
        class: "lg-cell" + (on ? " on" : "") + (pad ? "" : " empty"),
        title: `Pad ${padNumber(slot)}${pad ? ": " + padStem(pad) : " (empty)"}`,
        onclick: () => editLoopGroups((g) => { g[index].mask ^= 1 << slot; }),
      });
    };
    const count = Array.from({ length: 16 }, (_, s) => (group.mask >> s) & 1).reduce((a, b) => a + b, 0);
    return el("tr", {},
      el("td", { class: "muted" }, String(index + 1)),
      el("td", {}, el("input", { type: "text", class: "lg-name", value: group.name, maxlength: 64, placeholder: count ? "" : "empty group",
        onchange: (ev) => editLoopGroups((g) => { g[index].name = ev.target.value.trim(); }) })),
      el("td", {}, el("div", { class: "lg-grid" }, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(cell))),
      el("td", {}, el("select", { title: "Launch quantization of the group",
        onchange: (ev) => editLoopGroups((g) => { g[index].quant = Number(ev.target.value); }) },
        GROUP_QUANT_SIZES.map((name, i) => el("option", { value: i, selected: i === group.quant }, name)))),
      el("td", { class: "lg-actions" },
        el("button", { class: "small" + (groupPreview.index === index ? " playing" : ""), disabled: !count,
          title: "Play the loops of this group together, stretched to the tempo", onclick: () => previewLoopGroup(index, group) }, groupPreview.index === index ? "■" : "▶"),
        el("button", { class: "small", disabled: !count && !group.name, title: "Remove all loops from this group",
          onclick: () => editLoopGroups((g) => { g[index] = { name: "", mask: 0, quant: g[index].quant }; }) }, "Clear")));
  });
  fill(box,
    el("div", { class: "pad-head" },
      el("div", { class: "label", style: "margin:0" }, "Loop groups"),
      el("span", {},
        auto ? el("span", { class: "muted" }, "following the top row ") : null,
        el("button", { class: "small", disabled: auto, title: "Group n plays the loop on pad n of the top row, as the device seeds new groups; groups then follow the top row again",
          onclick: () => { state.loopGroups = null; renderLoopGroups(); } }, "Reset to device default"))),
    el("table", { class: "lg-table" },
      el("thead", {}, el("tr", {}, el("th", {}, "#"), el("th", {}, "Name"), el("th", {}, "Loops (pads 1-8 top, 9-16 bottom)"), el("th", {}, "Quant"), el("th", {}))),
      el("tbody", {}, rows)),
    el("p", { class: "muted hint-small" }, "A loop group is a set of loops that launch together from the Launch screen, like a sequence on other tracks. The longest loop sets the length of the group. Click the small pads to add or remove a loop. Until you change a group, group 1 to 8 play the loops on pads 9 to 16, as on the device."));
}

// ---------- builder: edit and template mode ----------

function selectBuildType(type) {
  const before = padKind();
  state.buildType = type;
  document.getElementById("view-build").dataset.type = type;
  document.querySelectorAll(".builder-head .seg button").forEach((b) => b.classList.toggle("active", b.dataset.type === type));
  const padded = true;
  // While the project's Pads tab holds the pad grid, Build gets it back on closing
  if (!(typeof proj !== "undefined" && proj.padsOpen)) document.getElementById("b-oneshot").hidden = !padded;
  document.getElementById("b-loopgroups").hidden = type !== "loop";
  renderBuilderFx();
  if (padded && padKind() !== before) {
    shredderPlayer.stop();
    slicerPlayer.stop();
    padPreview.stop();
    multisamplePlayer.stopAll();
    if (before === "multisample") {
      // The zones become pads 1 to 16 in their order, as far as they go
      const zones = (state.pads[0] && state.pads[0].zones) || [];
      state.pads = {};
      zones.filter((z) => z.source).slice(0, 16).forEach((z, i) => {
        state.pads[PAD_SLOTS_BY_NUMBER[i]] = { source: z.source, loop_mode: 0, params: {}, start: null, length: null, frames: null };
      });
      state.selectedPad = state.pads[0] ? 0 : null;
    }
    if (padKind() === "multisample") {
      // The samples of the pads become zones; their notes come from the file names
      const sources = PAD_SLOTS_BY_NUMBER.map((s) => state.pads[s]).filter((p) => p && p.source).map((p) => p.source);
      state.pads = { 0: newMultisamplePad() };
      state.selectedPad = 0;
      state.selectedZone = 0;
      if (sources.length) addMultisampleZones(sources);
    } else if ((before === "shredder" || before === "slicer") && (padKind() === "shredder" || padKind() === "slicer")) {
      // Shredder and Slicer: the WAV and its slices stay
      state.selectedPad = 0;
    } else if (padKind() === "shredder" || padKind() === "slicer") {
      // A Shredder or Slicer plays one WAV: the selected pad, or the first one with a sample, becomes its sample
      const keep = state.pads[state.selectedPad] || PAD_SLOTS_BY_NUMBER.map((s) => state.pads[s]).find(Boolean);
      state.pads = keep ? { 0: { ...keep, slices: [0], start: null, length: null } } : {};
      state.selectedPad = 0;
      state.selectedSlice = 0;
    }
    // The samples stay on their pads; only the sound settings carry over, launch and loop settings start fresh
    const sound = new Set(padParamsList().filter((p) => p.group === "Sound").map((p) => p.key));
    Object.values(state.pads).forEach((pad) => {
      const kept = Object.fromEntries(Object.entries(pad.params || {}).filter(([k]) => sound.has(k)));
      pad.params = { ...defaultPadParams(), ...kept };
    });
    renderPads();
  }
}

function renderMode() {
  const banner = document.getElementById("b-mode");
  const chip = document.getElementById("b-chip");
  const name = document.getElementById("b-name");
  name.readOnly = state.mode === "edit";
  document.querySelectorAll(".builder-head .seg button").forEach((b) => { b.disabled = state.mode !== "new" || b.classList.contains("soon"); });
  const base = state.baseRef ? state.baseRef.split("\\").pop() : "";
  // Template and acknowledged edit mode show a small chip next to Review & save; the edit notice comes once
  chip.hidden = state.mode === "new" || (state.mode === "edit" && !state.editAcknowledged);
  if (state.mode === "copy") {
    chip.textContent = `Template: ${base}`;
    chip.title = "Saving creates a new user patch with the name on the left. The template stays unchanged.";
  } else if (state.mode === "edit") {
    chip.textContent = `Editing: ${base}`;
    chip.title = "Saving overwrites this patch on the card. A backup snapshot is made right before.";
  }
  banner.hidden = !(state.mode === "edit" && !state.editAcknowledged);
  if (banner.hidden) return;
  fill(banner,
    el("span", { class: "grow" }, el("strong", {}, `You are editing "${base}".`), " Saving overwrites this patch on the card. A backup snapshot is made right before."),
    el("button", { class: "small primary", title: "Edit this patch; saving overwrites it", onclick: () => { state.editAcknowledged = true; renderMode(); } }, "Keep editing"),
    el("button", { class: "small", title: "Keep the original and save the changes under a new name", onclick: () => { state.mode = "copy"; document.getElementById("b-name").value += " copy"; renderMode(); } }, "Save as new patch instead"));
}

document.getElementById("b-new").addEventListener("click", async () => {
  if (state.saving) return;
  const used = Object.keys(state.pads).length || state.mode !== "new";
  if (used && !(await confirmDialog("Start a new patch?", "The builder is emptied. Changes that are not saved to the card are lost.", "Start new"))) return;
  resetBuilder();
});

function resetBuilder() {
  state.mode = "new";
  state.baseRef = null;
  state.pads = padKind() === "multisample" ? { 0: newMultisamplePad() } : {};
  state.loopGroups = null;
  state.selectedPad = null;
  state.selectedSlice = 0;
  state.selectedZone = 0;
  shredderPlayer.stop();
  multisamplePlayer.stopAll();
  state.buildTags.clear();
  document.getElementById("b-name").value = "";
  tagChips(document.getElementById("b-tags"), state.buildTags);
  renderPads();
  renderMode();
  // A new build starts with the sample browser at the top of the card
  openFolder("card", "").catch(() => {});
}

// Loading a patch with many samples takes a moment; the buttons stay locked so a second click does nothing
async function openInBuilder(ev, ref, mode) {
  const buttons = [...ev.currentTarget.parentNode.querySelectorAll("button")];
  if (buttons.some((b) => b.disabled)) return;
  const clicked = ev.currentTarget;
  buttons.forEach((b) => { b.disabled = true; });
  clicked.classList.add("busy");
  try {
    await loadIntoBuilder(ref, mode);
  } finally {
    clicked.classList.remove("busy");
    buttons.forEach((b) => { b.disabled = false; });
  }
}

async function loadIntoBuilder(ref, mode, switchView = true, acknowledged = false) {
  let data;
  try {
    data = await api("GET", "/api/patch/load?ref=" + encodeURIComponent(ref));
  } catch (err) {
    toast(err.message, true);
    return;
  }
  state.mode = mode;
  state.baseRef = ref;
  state.editAcknowledged = acknowledged;
  state.buildTags = new Set(data.tags);
  tagChips(document.getElementById("b-tags"), state.buildTags);
  document.getElementById("b-name").value = mode === "edit" ? data.name : data.name + " copy";
  selectBuildType(data.type);
  state.selectedSlice = 0;
  state.selectedZone = 0;
  state.pads = {};
  data.pads.forEach((p) => { state.pads[p.slot] = p; });
  state.loopGroups = data.type === "loop" ? data.groups : null;
  state.selectedPad = data.pads.length ? PAD_SLOTS_BY_NUMBER.find((s) => state.pads[s]) : null;
  renderPads();
  renderMode();
  if (data.missing && data.missing.length) toast(`${data.missing.length} referenced files are missing on the card`, true);
  else if (data.adjusted && data.adjusted.length) {
    showMessage("Sample shorter than the patch",
      `The file on the card is shorter than the patch expects (${data.adjusted.join(", ")}), for example after restoring a WAV from the backup. Start and length were shortened to the file. Saving the patch writes the shortened values.`);
  }
  if (switchView) document.querySelector('nav button[data-view="build"]').click();
}

// ---------- projects ----------

async function loadProjects() {
  const wrap = document.getElementById("proj-list");
  if (!state.projects) wrap.replaceChildren(el("p", { class: "muted", style: "padding:12px" }, "Loading..."));
  try {
    state.projects = await api("GET", "/api/projects");
  } catch (err) {
    wrap.replaceChildren(el("p", { class: "err", style: "padding:12px" }, err.message));
    return;
  }
  renderProjectList();
  if (state.selectedProject && state.projects.some((p) => p.name === state.selectedProject)) showProject(state.selectedProject);
}

function fmtAgo(seconds) {
  const diff = Date.now() / 1000 - seconds;
  if (diff < 90) return "just now";
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
  if (diff < 86400 * 14) return `${Math.round(diff / 86400)} days ago`;
  return new Date(seconds * 1000).toLocaleDateString();
}

const META_ICONS = {
  metronome: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"><path d="M5.5 2h5l2.5 12H3z"/><path d="M8 11l3.5-7"/><path d="M5 11h6"/></svg>',
  wave: '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="1" y="6.5" width="1.6" height="3" rx=".8"/><rect x="4" y="4" width="1.6" height="8" rx=".8"/><rect x="7" y="1.5" width="1.6" height="13" rx=".8"/><rect x="10" y="4.5" width="1.6" height="7" rx=".8"/><rect x="13" y="6" width="1.6" height="4" rx=".8"/></svg>',
};

function metaIcon(name, text, cls, title) {
  const icon = el("span", { class: "mi" });
  icon.innerHTML = META_ICONS[name];
  return el("span", { class: "pc-mi " + cls, title }, icon, text);
}

function renderProjectList() {
  const wrap = document.getElementById("proj-list");
  const search = document.getElementById("proj-search").value.trim().toLowerCase();
  const sort = document.getElementById("proj-sort").value;
  const type = document.getElementById("proj-type").value;
  const autosave = document.getElementById("proj-autosave").checked;
  const missingOnly = document.getElementById("proj-missing").checked;
  const projects = (state.projects || []).filter((p) =>
    (autosave || !p.is_autosave) &&
    (!missingOnly || p.missing.length) &&
    (!type || p.tracks.some((t) => t.type === type)) &&
    (!search || p.name.toLowerCase().includes(search) || p.tracks.some((t) => t.name.toLowerCase().includes(search))));
  const order = {
    name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
    modified: (a, b) => b.modified - a.modified,
    tempo: (a, b) => a.tempo - b.tempo || a.name.localeCompare(b.name),
  }[sort];
  projects.sort(order);
  wrap.replaceChildren(...projects.map((p) => {
    const strip = el("div", { class: "pc-strip" }, [0, 1, 2, 3].map((pos) => {
      const t = p.tracks.find((x) => x.position === pos);
      if (!t) return el("span", { class: "pc-slot empty" });
      const icon = trackIcon(t.type);
      icon.title = `${pos + 1}: ${t.name || TRACK_LABELS[t.type] || t.type} (${TRACK_LABELS[t.type] || t.type})`;
      return el("span", { class: "pc-slot", style: `--track:${TRACK_COLORS[pos]}` }, icon);
    }));
    return el("div", {
      class: "pcard" + (p.name === state.selectedProject ? " selected" : ""),
      "data-name": p.name,
      title: "Show tracks, sequences and samples of this project",
      onclick: () => showProject(p.name),
    },
      el("div", { class: "pc-top" },
        el("span", { class: "pc-name" }, p.name.replace(/ - autosave$/, "")),
        p.is_autosave ? el("span", { class: "badge" }, "autosave") : null),
      strip,
      el("div", { class: "pc-meta" },
        metaIcon("metronome", p.tempo ? String(p.tempo) : "-", "", "Tempo in BPM"),
        metaIcon("wave", String(p.references), "", "Sample references"),
        p.missing.length
          ? metaIcon("wave", String(p.missing.length), "err", "Missing samples:\n" + p.missing.join("\n"))
          : el("span"),
        p.folder_pads
          ? el("span", { class: "pc-mi warn", title: `${p.folder_pads} empty pad${p.folder_pads > 1 ? "s are" : " is"} stored as a patch folder. Pack on the device stops there. Fix Pack above the list cleans them up.` }, "Pack")
          : el("span"),
        el("span", { class: "pc-ago", title: "Last changed " + new Date(p.modified * 1000).toLocaleString() }, fmtAgo(p.modified))));
  }));
  if (!projects.length) {
    wrap.append(el("p", { class: "muted", style: "padding:12px" }, (state.projects || []).length ? "No project matches." : "No projects on the card."));
  }
  const blocked = (state.projects || []).filter((p) => p.folder_pads).length;
  const patches = (state.patches || []).filter((p) => p.empty_pads).length;
  const fix = document.getElementById("proj-fixpack");
  fix.hidden = !blocked && !patches;
  fix.title = [
    blocked ? `${blocked} project${blocked === 1 ? " has" : "s have"} empty pads stored as a patch folder. Pack on the device stops at them.` : "",
    patches ? `${patches} user patch${patches === 1 ? " has" : "es have"} empty pad cells; loaded on the device they become such pads.` : "",
    "Click to clean them all up.",
  ].filter(Boolean).join(" ");
}

document.getElementById("proj-fixpack").addEventListener("click", (ev) => busyWhile(ev.currentTarget, () => clearFolderPads(null)));

["proj-search", "proj-sort", "proj-type", "proj-autosave", "proj-missing"].forEach((id) =>
  document.getElementById(id).addEventListener("input", renderProjectList));

async function renderProjectSamples(name, detail) {
  if (!detail) return;
  let samples;
  try {
    samples = await api("GET", "/api/project/samples?name=" + encodeURIComponent(name));
  } catch (err) {
    detail.replaceChildren(el("p", { class: "err" }, err.message));
    return;
  }
  const hasProject = typeof proj !== "undefined" && proj.data && proj.name === name;
  const track = hasProject ? currentTrack() : null;
  const all = !track || !!state.samplesAllTracks;
  // Missing samples come first so they are seen
  const shown = (all ? samples : samples.filter((s) => (s.tracks || []).includes(track.position)))
    .sort((a, b) => Number(!!a.source) - Number(!!b.source));
  const elsewhere = all ? [] : samples.filter((s) => !s.source && !(s.tracks || []).includes(track.position));
  const missingElsewhere = elsewhere.length;
  const goneElsewhere = [...new Set(elsewhere.filter((s) => s.missing_patch).map((s) => s.missing_patch))];
  const trackOf = (pos) => (hasProject ? proj.data.tracks.find((t) => t.position === pos) : null);
  // Patch folders that are gone from the card, with the shown samples that pointed into them
  const gonePatches = new Map();
  for (const s of shown) {
    if (!s.missing_patch) continue;
    const entry = gonePatches.get(s.patch_folder) || { name: s.missing_patch, folder: s.patch_folder, count: 0, tracks: new Set() };
    entry.count += 1;
    (s.tracks || []).forEach((t) => entry.tracks.add(t));
    gonePatches.set(s.patch_folder, entry);
  }
  const trackNames = (set) => [...set].sort().map((pos) => { const t = trackOf(pos); return t && t.name ? `${pos + 1} (${t.name})` : String(pos + 1); }).join(", ");
  const missingTag = (s) => s.missing_patch
    ? el("span", { class: "missing-tag", title: `The patch folder ${s.patch_folder} is no longer on the card` }, "patch deleted")
    : s.missing_folder
      ? el("span", { class: "missing-tag", title: `The folder ${s.missing_folder} is no longer on the card` }, "folder gone")
      : el("span", { class: "missing-tag", title: "The folder is there, the file is not" }, "missing");
  const bubble = (pos) => {
    const t = trackOf(pos);
    return el("span", {
      class: "track-bubble",
      style: `--track:${TRACK_COLORS[pos] || "var(--accent)"};--track-ink:${TRACK_INK[pos] || "var(--accent-ink)"}`,
      title: `Track ${pos + 1}${t && t.name ? ": " + t.name : ""}`,
    }, t && t.name ? t.name : `Track ${pos + 1}`);
  };
  fill(detail,
    el("div", { class: "label" }, all ? `Samples of ${name} (${shown.length})` : `Samples of track ${track.position + 1}${track.name ? ": " + track.name : ""} (${shown.length})`),
    shown.length ? null : el("p", { class: "muted" }, "This track uses no samples."),
    missingElsewhere
      ? el("p", { class: "seq-warn" },
        `${missingElsewhere} missing sample${missingElsewhere > 1 ? "s are" : " is"} used by other tracks of this project.`
          + (goneElsewhere.length ? ` Deleted patch${goneElsewhere.length > 1 ? "es" : ""}: ${goneElsewhere.join(", ")}.` : ""),
        el("button", { class: "small", onclick: () => { state.samplesAllTracks = true; renderProjectBody(); } }, "Show all tracks"))
      : null,
    [...gonePatches.values()].map((g) => el("p", { class: "seq-warn gone-patch" },
      el("span", {}, "Patch ", el("b", {}, g.name), ` is no longer on the card (${g.folder}). ${g.count} sample${g.count > 1 ? "s" : ""} of track ${trackNames(g.tracks)} pointed into it. Restore it from a snapshot in Backup, or load another patch into the track with Change patch.`))),
    el("table", { class: "samples-table" }, el("tbody", {}, shown.map((s) =>
      el("tr", { class: s.source ? "" : "missing", title: s.source ? "" : `Not on the card: ${s.filename.replaceAll("\\", "/")}` },
        el("td", {}, el("button", { class: "small playbtn", disabled: !s.source, "data-src": s.source || "", onclick: () => play(s.source) })),
        el("td", { class: "track-bubbles" }, (s.tracks || []).map(bubble)),
        el("td", {}, s.path || s.filename.replaceAll("\\", "/"), s.source ? null : missingTag(s)),
        el("td", { class: "muted" }, s.uses > 1 ? `${s.uses} uses` : ""),
        el("td", { class: "sample-actions" }, s.source
          ? [
            el("button", { class: "small", title: "Edit the sample, save as new file or overwrite the original", onclick: () => openAudioEditor(s.source, { card: true, onWritten: () => showProject(name) }) }, "Edit wave"),
            s.path && !s.path.startsWith("Patches/")
              ? el("button", { class: "small", title: "Rename the file on the card and in every patch and project that uses it",
                onclick: async () => { if (await renameSample(s.source)) renderProjectSamples(name, detail); } }, "Rename")
              : null,
          ]
          : el("button", { class: "small", title: "Point this missing sample to a file of the same name on the card", onclick: async () => { if (await relinkMissing(name, s)) showProject(name); } }, "Relink ...")))))));
  markPlaying();
}

// A missing sample of a project: choose a file of the same name on the card and use it instead
async function relinkMissing(project, missing) {
  let found;
  try { found = await api("GET", "/api/sample/candidates?name=" + encodeURIComponent(missing.filename)); } catch (err) { toast(err.message, true); return false; }
  const wanted = missing.filename.split("\\").pop();
  if (!found.length) {
    await showMessage("No file found", `There is no file named ${wanted} on the card. Restore it from a snapshot in Backup, or load another patch into the track.`);
    return false;
  }
  let chosen = found.length === 1 ? found[0] : null;
  const body = $("smp-dialog-body");
  const actions = $("smp-dialog-actions");
  return smpDialog((done) => {
    const render = () => {
      fill(body,
        el("h2", {}, "Relink missing sample"),
        el("p", {}, el("span", { class: "muted" }, "Missing: "), missing.filename.replaceAll("\\", "/")),
        el("p", { class: "muted" }, `Files named ${wanted} on the card. The project then uses the chosen file where it lies; every other patch or project with the same missing file is updated too.`),
        el("div", { class: "mg-group" }, found.map((f) => el("label", { class: "mg-row" + (chosen === f ? " keep" : "") },
          el("input", { type: "radio", name: "relink", checked: chosen === f, onchange: () => { chosen = f; render(); } }),
          el("div", { class: "mg-body" },
            el("div", { class: "mg-path" }, f.path),
            el("div", { class: "mg-line" },
              el("span", { class: "muted" }, fmtDuration(f.duration)),
              el("span", { class: "mg-uses" }, useSummary(f)),
              ...(typeof metaPills === "function" ? [metaPills(f)] : []))),
          el("button", { class: "small playbtn", "data-src": f.source, onclick: (ev) => { ev.preventDefault(); play(f.source); } })))),
        /^Projects\//.test(chosen?.path || "") ? el("div", { class: "mg-warn" }, "This file lies in another project folder. Deleting that project or Clean there can break the link again; a file in Samples/ is safer.") : null);
      fill(actions,
        el("button", { onclick: () => done(false) }, "Cancel"),
        el("button", { class: "primary", disabled: !chosen, onclick: (ev) => busyWhile(ev.currentTarget, async () => {
          try {
            const result = await api("POST", "/api/project/relink-missing", { project, filename: missing.filename, target: chosen.source, apply: true });
            toast(`Now using ${result.new_path}${result.references.length > 1 ? `, ${result.references.length} files updated` : ""}`);
            done(true);
          } catch (err) { toast(err.message, true); }
        }) }, "Use this file"));
      markPlaying();
    };
    render();
  });
}

// ---------- backup ----------

function fmtBytes(n) {
  if (n > 1e9) return (n / 1e9).toFixed(2) + " GB";
  if (n > 1e6) return (n / 1e6).toFixed(1) + " MB";
  return Math.round(n / 1e3) + " kB";
}

function fmtDate(iso) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function groupKey(path) {
  const parts = path.split("/");
  if (parts[0] === "Projects" && parts.length > 2) return parts.slice(0, 2).join("/");
  if ((parts[0] === "UserPatches" || parts[0] === "Patches") && parts.length > 3) return parts.slice(0, 3).join("/");
  if (parts[0] === "Samples" && parts.length > 2) return parts.slice(0, 2).join("/");
  return path;
}

function eventsBox(events) {
  const filter = el("input", { type: "search", placeholder: "Filter events", value: state.eventsFilter || "" });
  const body = el("tbody");
  const renderRows = () => {
    const q = (state.eventsFilter || "").toLowerCase();
    const shown = events.filter((e) => !q || e.text.toLowerCase().includes(q) || e.time.includes(q));
    fill(body, shown.length
      ? shown.map((e) => el("tr", {}, el("td", { class: "muted" }, e.time), el("td", {}, e.text)))
      : el("tr", {}, el("td", { class: "muted" }, "No matching events.")));
  };
  filter.addEventListener("input", () => { state.eventsFilter = filter.value; renderRows(); });
  renderRows();
  const box = el("details", { class: "events", open: !!state.eventsOpen },
    el("summary", { class: "label" }, `Events since start (${events.length})`),
    filter,
    el("div", { class: "events-scroll" }, el("table", { class: "facts" }, body)));
  box.addEventListener("toggle", () => { state.eventsOpen = box.open; });
  return box;
}

async function loadBackup() {
  const status = await api("GET", "/api/backup/status");
  const target = document.getElementById("bk-target");
  if (status.target && document.activeElement !== target) target.value = status.target;
  if (!status.target && !target.value && state.suggestedBackup) target.value = state.suggestedBackup;

  const facts = [];
  if (!status.target) facts.push(["Backup", "no folder set"]);
  else if (!status.initialized) facts.push(["Backup", "folder not initialized yet"]);
  else {
    facts.push(["Snapshots", `${status.commits}` + (status.last ? `, last ${fmtDate(status.last.date)}` : "")]);
    facts.push(["Size", `${fmtBytes(status.size_bytes)} in total (card copy ${fmtBytes(status.mirror_bytes)}, history ${fmtBytes(status.history_bytes)})`]);
  }
  facts.push(["Card", status.card_present ? "connected" : "not connected"]);
  if (status.git_missing) facts.unshift(["Problem", el("span", { class: "err" }, status.git_missing)]);
  if (status.in_use_by) facts.unshift(["Problem", el("span", { class: "err" }, status.in_use_by.charAt(0).toUpperCase() + status.in_use_by.slice(1))]);
  if (status.inside_program) facts.unshift(["Problem", el("span", { class: "err" }, "The backup folder is inside the blackbook folder. An update or a new installation could delete it. Choose a folder outside with Browse, then move or delete the old one.")]);
  const events = status.events || [];
  state.backupStamp = `${status.commits}|${events.length ? events[0].time + events[0].text : ""}`;
  fill(document.getElementById("bk-status"),
    el("table", { class: "facts" }, el("tbody", {}, facts.map(([k, v]) => el("tr", {}, el("td", { class: "muted" }, k), el("td", {}, v))))),
    events.length ? eventsBox(events) : null);
  state.backupInitialized = status.initialized;
  setBackupBusy(!!state.backupBusy, document.getElementById("bk-snapshot").textContent);

  if (!status.initialized) {
    document.getElementById("bk-log").replaceChildren();
    return;
  }
  const [log, config] = await Promise.all([api("GET", "/api/backup/log"), api("GET", "/api/backup/config")]);
  const configBox = document.getElementById("bk-config");
  if (document.activeElement !== configBox) configBox.value = config.text;

  document.getElementById("bk-log").replaceChildren(
    ...log.map((c) =>
      el("div", {
        class: "row" + (c.id === state.selectedCommit ? " selected" : ""),
        onclick: () => showCommit(c.id, log),
      }, el("span", { class: "name" }, c.subject), el("span", { class: "meta" }, fmtDate(c.date) + "  ·  " + c.id.slice(0, 10)))
    )
  );
  if (!log.length) document.getElementById("bk-log").append(el("p", { class: "muted", style: "padding:10px" }, "No snapshots yet."));
}

// Explanation for restoring a single WAV: only the file comes back, patches and projects stay as they are
async function wavRestoreNote(commit, path) {
  let check;
  try {
    check = await api("GET", `/api/backup/restore-check?commit=${encodeURIComponent(commit)}&path=${encodeURIComponent(path)}`);
  } catch (_) { return ""; }
  if (!check.is_wav) return "";
  const lines = ["", "", "Only this WAV file is restored. Patches and projects that use it are not changed."];
  if (!check.in_snapshot) lines.push("The file does not exist in this snapshot, so it is deleted from the card.");
  const refs = check.references || [];
  if (refs.length) {
    lines.push("", `Used in ${refs.length} place${refs.length === 1 ? "" : "s"}:`);
    const shown = refs.slice(0, 12).map((r) => `  ${r.kind === "project" ? "Project" : "Patch"}: ${r.xml.split("/").slice(0, -1).join("/")}  (length ${r.samlen} frames)`);
    lines.push(...shown);
    if (refs.length > 12) lines.push(`  and ${refs.length - 12} more`);
  } else {
    lines.push("", "No patch or project on the card uses this file.");
  }
  const mismatch = check.frames_snapshot != null && refs.some((r) => r.samlen && r.samlen > check.frames_snapshot);
  if (check.frames_snapshot != null && check.frames_now != null && check.frames_snapshot !== check.frames_now) {
    lines.push("", `The length changes from ${check.frames_now} to ${check.frames_snapshot} frames.`);
  }
  if (mismatch) {
    lines.push("Some of the places above play more frames than the restored file has. Restore the whole patch or project folder instead to keep everything consistent.");
  }
  return lines.join("\n");
}

async function restore(commit, path, label) {
  const scope = path ? `"${path}"` : "ALL backed up folders";
  const wavNote = path ? await wavRestoreNote(commit, path) : "";
  const ok = await confirmDialog(
    "Restore from backup",
    `Restore ${scope} from snapshot ${commit.slice(0, 10)}?\n\nThe current card state is saved as a snapshot first. Within the restored scope, files that do not exist in the snapshot are deleted from the card.${wavNote}`,
    "Restore");
  if (!ok) return;
  try {
    const result = await api("POST", "/api/backup/restore", { commit, path });
    toast(`${label}: ${result.restored.length} files restored, ${result.removed.length} removed`);
    await loadBackup();
    await loadLibrary();
  } catch (err) {
    toast(err.message, true);
  }
}

async function showCommit(id, log) {
  state.selectedCommit = id;
  const commit = log.find((c) => c.id === id);
  document.querySelectorAll("#bk-log .row").forEach((row, i) => row.classList.toggle("selected", log[i].id === id));
  const detail = document.getElementById("bk-detail");
  detail.replaceChildren(el("p", { class: "muted" }, "Loading..."));
  const changes = await api("GET", "/api/backup/commit?id=" + encodeURIComponent(id));
  const parent = id + "~1";
  const isFirst = log[log.length - 1].id === id;

  const groups = new Map();
  changes.forEach((c) => {
    const key = groupKey(c.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  });

  const diffBox = el("div");
  const rows = [];
  for (const [key, files] of groups) {
    const allDeleted = files.every((f) => f.status === "D");
    rows.push(el("tr", { class: "group-head" },
      el("td", { colspan: "2" }, key),
      el("td", { class: "actions" },
        el("button", { class: "small", title: "Restore this folder as it was in this snapshot", onclick: () => restore(allDeleted ? parent : id, key, key) }, allDeleted ? "Restore deleted" : "Restore state"),
        " ",
        isFirst ? null : el("button", { class: "small", title: "Undo the changes of this snapshot for this folder", onclick: () => restore(parent, key, key) }, "Restore before"))));
    files.forEach((f) => {
      const isText = /\.(xml|mml|toml)$/i.test(f.path);
      rows.push(el("tr", { class: "file-row" },
        el("td", { class: "status-" + f.status }, f.status),
        el("td", {}, f.path),
        el("td", { class: "actions" },
          isText && f.status !== "A" ? el("button", { class: "small", onclick: async () => {
            if (diffBox.dataset.path === f.path) {
              delete diffBox.dataset.path;
              diffBox.replaceChildren();
              return;
            }
            diffBox.dataset.path = f.path;
            const result = await api("GET", `/api/backup/diff?id=${encodeURIComponent(id)}&path=${encodeURIComponent(f.path)}`);
            diffBox.replaceChildren(el("div", { class: "label" }, "Diff " + f.path), el("pre", {}, result.diff || "(no textual difference)"));
            diffBox.scrollIntoView({ behavior: "smooth" });
          } }, "Diff") : null,
          " ",
          el("button", { class: "small", onclick: () => restore(f.status === "D" ? parent : id, f.path, f.path) }, f.status === "D" ? "Restore deleted" : "Restore"))));
    });
  }

  detail.replaceChildren(
    el("h2", {}, commit.subject),
    el("div", { class: "muted" }, fmtDate(commit.date), "  ·  ", id),
    el("div", { style: "margin:12px 0;display:flex;gap:8px;flex-wrap:wrap" },
      el("button", { onclick: () => restore(id, "", "Snapshot") }, "Restore everything to this snapshot"),
      isFirst ? null : el("button", { class: "danger", title: "Keep this snapshot and the newer ones, delete the older ones for good", onclick: (ev) => busyWhile(ev.currentTarget, () => pruneHistory(id)) }, "Delete older snapshots ...")),
    el("div", { class: "label" }, `Changes (${changes.length} files)`),
    changes.length ? el("table", {}, el("tbody", {}, rows)) : el("p", { class: "muted" }, "Configuration only."),
    diffBox
  );
}

// Delete snapshots for good: everything older than keepFrom, or all but the newest
async function pruneHistory(keepFrom = null) {
  let plan;
  try { plan = await api("POST", "/api/backup/prune", { keep_from: keepFrom }); } catch (err) { toast(err.message, true); return; }
  if (!plan.removed) { toast("There are no older snapshots"); return; }
  const lines = [
    keepFrom
      ? `${plan.removed} of ${plan.total} snapshots older than ${fmtDate(plan.oldest_kept)} are deleted. ${plan.kept} stay, the oldest of them becomes the first.`
      : `${plan.removed} of ${plan.total} snapshots are deleted. Only the newest state of the card stays, as the first snapshot.`,
    "",
    "Restoring to a deleted snapshot is no longer possible afterwards. This cannot be undone.",
    "The card and the newest state in the backup stay as they are.",
    "",
    `The history takes ${fmtBytes(plan.history_bytes)} now. Cleaning up can take a while with a large backup.`,
  ];
  if (!(await confirmDialog("Delete older snapshots?", lines.join("\n"), "Delete for good"))) return;
  try {
    const result = await api("POST", "/api/backup/prune", { keep_from: keepFrom, apply: true });
    toast(`Deleted ${result.removed} snapshots, history ${fmtBytes(result.history_bytes)} → ${fmtBytes(result.history_bytes_after)}`);
  } catch (err) { toast(err.message, true); return; }
  state.selectedCommit = null;
  document.getElementById("bk-detail").replaceChildren(el("p", { class: "muted" }, "Select a snapshot."));
  loadBackup();
}

document.getElementById("bk-prune").addEventListener("click", (ev) => busyWhile(ev.currentTarget, () => pruneHistory(null)));

document.getElementById("bk-target-save").addEventListener("click", () => setBackupFolder(document.getElementById("bk-target").value.trim()));
document.getElementById("bk-target-browse").addEventListener("click", chooseBackupFolder);

document.getElementById("bk-snapshot").addEventListener("click", async () => {
  if (state.backupBusy) return;
  setBackupBusy(true);
  try {
    const result = await api("POST", "/api/backup/snapshot", { message: document.getElementById("bk-message").value });
    toast(result.commit ? result.commit.subject : "No changes since the last snapshot");
    document.getElementById("bk-message").value = "";
    await loadBackup();
  } catch (err) {
    toast(err.message, true);
  } finally {
    setBackupBusy(false);
    await loadBackup();
  }
});

document.getElementById("bk-config-save").addEventListener("click", async () => {
  try {
    await api("PUT", "/api/backup/config", { text: document.getElementById("bk-config").value });
    toast("Configuration saved, it is part of the next snapshot");
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- card connection ----------

async function pollCard() {
  let status = { present: false, available: false, source: "card", sync: null };
  try {
    status = await api("GET", "/api/card/status");
  } catch (_) { /* server unreachable */ }
  const present = status.present;
  // available: the source the views work on (card or local clone) can be read and written
  const available = status.available;
  if (present) state.cardEjected = false;
  const indicator = document.getElementById("card-state");
  const onClone = status.source === "clone";
  const text = (present
    ? "Card connected"
    : state.cardEjected
      ? "Card ejected, safe to remove. blackbook finds it again when you connect it."
      : "Card not connected: switch the blackbox to microSD mode")
    + (onClone ? ". The views work on the local clone." : present && state.cardPath ? `: ${state.cardPath}` : "");
  indicator.title = text;
  indicator.setAttribute("aria-label", text);
  indicator.className = "iconbtn cardicon " + (present ? "ok" : state.cardEjected ? "off" : "err");
  document.getElementById("eject-btn").disabled = !present;
  document.getElementById("b-plan").disabled = !available || !!state.saving;
  // A new source or a finished sync changes what the views show
  const dataKey = `${status.source}|${status.sync ? status.sync.last_sync : ""}`;
  const again = available && state.cardPresent === false;
  const reload = again || (state.dataKey !== undefined && state.dataKey !== dataKey);
  state.dataKey = dataKey;
  state.physPresent = present;
  state.cardPresent = available;
  if (status.sync) applySyncState(status.sync);
  if (reload) {
    toast(again ? "Card connected again, patches and projects reloaded" : "Patches and projects reloaded");
    await loadLibrary();
    loadProjects();
  }
  await refreshBackupIfVisible();
  await showCodeCommit();
}

document.getElementById("eject-btn").addEventListener("click", async (ev) => {
  const button = ev.currentTarget;
  button.disabled = true;
  try {
    await api("POST", "/api/card/eject");
    state.cardEjected = true;
    await pollCard();
    await showMessage("Card ejected", "You can now unplug the blackbox or leave microSD mode.\n\nWhen you connect the card again, blackbook finds it by itself.");
  } catch (err) {
    await showMessage("The card could not be ejected", err.message);
  } finally {
    button.disabled = !state.physPresent;
  }
});

// ---------- local clone of the card ----------

function formatTime(seconds) {
  if (!seconds) return "never";
  const d = new Date(seconds * 1000);
  return d.toLocaleString([], { dateStyle: "short", timeStyle: "short" });
}

function applySyncState(sync) {
  state.syncState = sync;
  const btn = document.getElementById("sync-btn");
  const onClone = sync.source === "clone";
  btn.classList.toggle("on", !!sync.enabled && !onClone && !sync.notice);
  btn.classList.toggle("clone", onClone);
  btn.classList.toggle("wait", !!sync.notice && !onClone);
  btn.title = onClone
    ? "Sync: the views work on the local clone of the card"
    : sync.notice ? `Sync: ${sync.notice}`
      : sync.enabled ? `Sync on, last sync ${formatTime(sync.last_sync)}` : "Sync: local clone of the card (off)";
  if (!document.getElementById("sync-menu").hidden) renderSyncMenu();
}

function renderSyncMenu() {
  const menu = document.getElementById("sync-menu");
  const sync = state.syncState || { available: false };
  const toggle = el("input", { type: "checkbox" });
  toggle.checked = !!sync.enabled;
  toggle.disabled = !sync.available || !!state.syncBusy;
  toggle.addEventListener("change", () => setSyncEnabled(toggle.checked));
  const srcButton = (name, label, enabled) => {
    const b = el("button", { type: "button", "aria-pressed": String(sync.source === name), onclick: () => switchSource(name) }, label);
    b.disabled = !enabled || !!state.syncBusy;
    return b;
  };
  const canClone = sync.enabled && sync.exists;
  const now = el("button", { class: "small primary", onclick: () => { closeSyncMenu(); openSyncDialog(); } }, "Sync now");
  now.disabled = !sync.enabled || !state.physPresent || !!state.syncBusy;
  now.title = !state.physPresent ? "Connect the card to sync" : "Compare card and clone and copy the changes both ways";
  fill(menu,
    el("h3", {}, "Local clone of the card"),
    el("label", { class: "check", title: sync.available ? "" : "Set up the backup first: the clone is stored in the backup folder" },
      toggle, "Sync with the local clone"),
    sync.available ? null : el("p", { class: "muted hint-small" }, "Set up the backup first, the clone is stored in the backup folder."),
    el("div", { class: "row" }, el("span", {}, "Work on"),
      el("div", { class: "srcsw", role: "group", "aria-label": "Source" },
        srcButton("card", "Card", true),
        Object.assign(srcButton("clone", "Clone", canClone), { title: canClone ? "Work on the local clone" : "Sync once with the card connected to create the clone" }))),
    sync.notice ? el("p", { class: "notice" }, sync.notice) : null,
    sync.enabled ? el("div", { class: "row" }, el("span", { class: "muted" }, `Last sync: ${formatTime(sync.last_sync)}`), now) : null,
    sync.enabled && sync.last_result ? el("p", { class: "muted hint-small" }, `Last result: ${sync.last_result}`) : null,
    sync.path ? el("p", { class: "muted hint-small path" }, sync.path) : null);
}

function closeSyncMenu() {
  document.getElementById("sync-menu").hidden = true;
  document.getElementById("sync-btn").setAttribute("aria-expanded", "false");
}

document.getElementById("sync-btn").addEventListener("click", async (ev) => {
  ev.stopPropagation();
  const menu = document.getElementById("sync-menu");
  if (!menu.hidden) { closeSyncMenu(); return; }
  try { applySyncState(await api("GET", "/api/sync/status")); } catch (_) { /* keep the last state */ }
  menu.hidden = false;
  document.getElementById("sync-btn").setAttribute("aria-expanded", "true");
  renderSyncMenu();
});

document.addEventListener("click", (ev) => {
  const menu = document.getElementById("sync-menu");
  if (!menu.hidden && !ev.target.closest(".syncwrap")) closeSyncMenu();
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") closeSyncMenu();
});

async function setSyncEnabled(enabled) {
  try {
    applySyncState(await api("PUT", "/api/sync/enabled", { enabled }));
  } catch (err) {
    toast(err.message, true);
    renderSyncMenu();
    return;
  }
  await pollCard();
  if (enabled && !state.syncState.exists) {
    closeSyncMenu();
    if (!state.physPresent) {
      await showMessage("Sync is on", "Connect the card: the first sync creates the clone. After that you can work on the clone without the card.");
      return;
    }
    await openSyncDialog();
  }
}

// Ask to sync before the views move to the other side, so they show the current state
async function switchSource(name) {
  const sync = state.syncState;
  if (!sync || sync.source === name) return;
  closeSyncMenu();
  if (state.physPresent && sync.enabled && sync.exists) {
    let plan = null;
    try { plan = await api("GET", "/api/sync/plan"); } catch (_) { /* switch without asking */ }
    if (plan && plan.changes) {
      const choice = await showMessage("Sync first?",
        `Card and clone differ in ${plan.changes} files. Sync them before you switch to the ${name}?`,
        [{ label: "Cancel", value: null }, { label: "Switch without sync", value: "switch" }, { label: "Sync first", value: "sync", primary: true }]);
      if (!choice) return;
      if (choice === "sync" && !(await openSyncDialog(plan))) return;
    }
  }
  try {
    applySyncState(await api("PUT", "/api/sync/source", { source: name }));
    toast(name === "clone" ? "Working on the local clone" : "Working on the card");
  } catch (err) {
    toast(err.message, true);
  }
  await pollCard();
}

function syncList(title, paths, count) {
  if (!count) return null;
  const more = count > paths.length ? el("li", { class: "muted" }, `and ${count - paths.length} more`) : null;
  return el("details", { class: "sync-list" }, el("summary", {}, `${title}: ${count}`),
    el("ul", {}, paths.map((p) => el("li", {}, p)), more));
}

// Shows what a sync does and runs it. Resolves true when the sync ran.
async function openSyncDialog(knownPlan = null) {
  let plan = knownPlan;
  if (!plan) {
    try {
      plan = await api("GET", "/api/sync/plan");
    } catch (err) {
      toast(err.message, true);
      return false;
    }
  }
  const dialog = document.getElementById("sync-dialog");
  const content = document.getElementById("sync-content");
  const box = document.getElementById("sync-progress");
  const apply = document.getElementById("sync-apply");
  const cancel = document.getElementById("sync-cancel");
  const resolutions = {};
  const massBox = el("input", { type: "checkbox" });
  const conflictRows = plan.conflicts.map((c) => {
    const pick = el("select", {}, el("option", { value: "card" }, "Keep card version"), el("option", { value: "clone" }, "Keep clone version"));
    pick.value = c.default;
    resolutions[c.path] = c.default;
    pick.addEventListener("change", () => { resolutions[c.path] = pick.value; });
    const side = (s) => (s ? new Date(s.mtime * 1000).toLocaleString([], { dateStyle: "short", timeStyle: "medium" }) : "deleted");
    return el("tr", {}, el("td", {}, c.path), el("td", { class: "muted" }, `card ${side(c.card)}, clone ${side(c.clone)}`), el("td", {}, pick));
  });
  fill(content,
    plan.first ? el("p", {}, "First sync: blackbook copies the whole card into the clone, factory patches included (several GB). This takes a while, keep the card connected.") : null,
    plan.changes ? null : el("p", {}, "Card and clone are the same."),
    syncList("Copy to the clone", plan.to_clone, plan.to_clone_count),
    syncList("Copy to the card", plan.to_card, plan.to_card_count),
    syncList("Delete in the clone", plan.delete_clone, plan.delete_clone_count),
    syncList("Delete on the card", plan.delete_card, plan.delete_card_count),
    plan.conflicts.length ? el("h3", {}, `Changed on both sides: ${plan.conflicts.length}`) : null,
    plan.conflicts.length ? el("p", { class: "muted hint-small" }, "Preselected is the newer version, or the changed one against a deletion.") : null,
    plan.conflicts.length ? el("table", { class: "sync-conflicts" }, conflictRows) : null,
    plan.mass_delete ? el("label", { class: "check warn" }, massBox, " Many files would be deleted. Check that the right card is connected, then tick to allow it.") : null,
    el("p", { class: "muted hint-small" }, "A snapshot of the card is taken before and after the sync."));
  box.hidden = true;
  apply.disabled = false;
  cancel.disabled = false;
  apply.textContent = plan.changes ? "Sync" : "OK";
  dialog.showModal();
  return new Promise((resolve) => {
    const finish = (value) => { apply.onclick = null; cancel.onclick = null; dialog.onclose = null; if (dialog.open) dialog.close(); resolve(value); };
    cancel.onclick = () => finish(false);
    dialog.onclose = () => finish(false);
    // Esc must not close the dialog while the sync runs on the server
    dialog.oncancel = (ev) => { if (state.syncBusy) ev.preventDefault(); };
    apply.onclick = async () => {
      if (!plan.changes) { finish(true); return; }
      if (plan.mass_delete && !massBox.checked) { toast("Tick the box to allow the deletion", true); return; }
      apply.disabled = true;
      cancel.disabled = true;
      apply.textContent = "Syncing ...";
      state.syncBusy = true;
      box.hidden = false;
      showSaveProgress(box, { step: "Comparing", done: 0, total: 0 });
      const timer = setInterval(async () => {
        try {
          const info = await api("GET", "/api/progress");
          if (info.active) showSaveProgress(box, info);
        } catch (_) { /* next poll */ }
      }, 400);
      try {
        const result = await api("POST", "/api/sync/run", { resolutions, allow_mass_delete: massBox.checked });
        applySyncState(result.state);
        toast(`Synchronized: ${result.state.last_result}`);
        if (result.failed.length) await showMessage("Some files were not synchronized", result.failed.join("\n"));
        finish(true);
      } catch (err) {
        toast(err.message, true);
        apply.disabled = false;
        cancel.disabled = false;
        apply.textContent = "Sync";
        box.hidden = true;
      } finally {
        clearInterval(timer);
        state.syncBusy = false;
        await pollCard();
      }
    };
  });
}

// At the start blackbook always works on the card; without a card it offers the clone
async function offerCloneAtStart() {
  const sync = state.syncState;
  if (state.physPresent || !sync || !sync.enabled || !sync.exists || sync.source === "clone") return;
  const ok = await confirmDialog("Card not connected",
    `Work on the local clone of the card instead? Last sync: ${formatTime(sync.last_sync)}.\n\nChanges stay in the clone until you sync with the card connected.`,
    "Work on the clone");
  if (ok) await switchSource("clone");
}

// Show the running code version and warn when the checkout moved on since the start
async function showCodeCommit() {
  let info;
  try {
    info = await api("GET", "/api/info");
  } catch (_) { return; }
  const box = document.getElementById("code-commit");
  const stale = info.current_commit && info.commit !== info.current_commit;
  // Installations from a ZIP have no git commit, they show the version instead
  const label = info.commit || (info.version ? `v${info.version}` : "");
  box.textContent = stale ? `${label} restart needed` : label;
  box.title = stale ? `blackbook was updated to ${info.current_commit}. Click to restart blackbook.` : "";
  box.className = stale ? "err clickable" : "muted";
  box.onclick = stale ? restartServer : null;
  const pid = document.getElementById("server-pid");
  pid.textContent = info.pid ? `PID ${info.pid}` : "";
  pid.title = info.pid ? "Process id of the blackbook server" : "";
  document.title = label ? `blackbook ${label}` : "blackbook";
  state.suggestedBackup = info.suggested_backup;
  renderBackupBanner(info);
}

// Ask once per session to set up the backup while the card is connected and nothing is backed up
function renderBackupBanner(info) {
  const banner = document.getElementById("backup-banner");
  const show = state.physPresent && !info.backup_ready && !info.first_start && !state.backupBannerDismissed && !state.backupBusy;
  banner.hidden = !show;
  const key = show ? `${info.git_available}|${info.suggested_backup}|${info.backup_unreachable}` : "";
  if (!show || banner.dataset.key === key) return;
  banner.dataset.key = key;
  const later = el("button", { class: "small", onclick: () => { state.backupBannerDismissed = true; banner.hidden = true; } }, "Later");
  if (info.backup_unreachable) {
    // A backup folder is set, but its drive is gone: blackbook does not write to the card without it
    fill(banner,
      el("span", { class: "grow" }, el("strong", {}, "The backup folder cannot be reached. "), el("code", {}, info.backup_unreachable),
        " Connect its drive. Until then blackbook does not change the card, because nothing could be undone."),
      el("button", { class: "small", onclick: chooseBackupFolder }, "Other folder"),
      later);
  } else if (info.git_available) {
    fill(banner,
      el("span", { class: "grow" }, el("strong", {}, "Your card is not backed up yet. "), "blackbook can keep snapshots of the card in ", el("code", {}, info.suggested_backup), "."),
      el("button", { class: "primary small", onclick: () => setBackupFolder(info.suggested_backup) }, "Set up backup"),
      el("button", { class: "small", onclick: chooseBackupFolder }, "Other folder"),
      later);
  } else {
    fill(banner,
      el("span", { class: "grow" }, el("strong", {}, "Backups are off: git is not installed. "), "Everything else works."),
      el("button", { class: "small", onclick: () => openHelp("git") }, "How to install git"),
      later);
  }
}

// ---------- backup setup ----------

const FIRST_SNAPSHOT_HINT = "The first snapshot copies the whole card into the backup folder. With a full card this can take several minutes. Keep blackbook open until it is done.";

// Disable every backup action while a snapshot runs, also across view changes
function setBackupBusy(busy, label = "Running ...") {
  state.backupBusy = busy;
  const snap = document.getElementById("bk-snapshot");
  snap.disabled = busy || !state.backupInitialized || !state.physPresent;
  snap.textContent = busy ? label : "Snapshot now";
  ["bk-target-save", "bk-target-browse"].forEach((id) => { document.getElementById(id).disabled = busy; });
  document.querySelectorAll("#backup-banner button").forEach((b) => { b.disabled = busy; });
  document.getElementById("bk-busy").hidden = !busy;
}

async function setBackupFolder(path) {
  if (state.backupBusy) return;
  setBackupBusy(true, "First snapshot ...");
  toast(FIRST_SNAPSHOT_HINT);
  try {
    const status = await api("PUT", "/api/backup/target", { path });
    toast(status.commits ? `Backup set up in ${status.target}, first snapshot taken` : `Backup folder set: ${status.target}`);
    document.getElementById("backup-banner").hidden = true;
  } catch (err) {
    toast(err.message, true);
  } finally {
    setBackupBusy(false);
    await loadBackup();
  }
}

async function chooseBackupFolder() {
  const current = document.getElementById("bk-target").value.trim();
  const path = await pickFolder(current || state.suggestedBackup);
  if (path) await setBackupFolder(path);
}

// ---------- folder picker ----------

function pickFolder(start) {
  const dialog = document.getElementById("folder-dialog");
  let current = null;

  async function open(path) {
    let data;
    try {
      data = await api("GET", "/api/fs/dirs?path=" + encodeURIComponent(path || ""));
    } catch (_) {
      // A suggested folder that does not exist yet: start at its parent
      if (path) return open(path.replace(/[\\/][^\\/]*[\\/]?$/, "") || "");
      throw _;
    }
    current = data.path;
    document.getElementById("folder-path").textContent = data.path;
    document.getElementById("folder-warn").textContent = data.is_card
      ? "This folder is on the blackbox card. Choose a folder on your computer."
      : data.is_program ? "This folder is inside the blackbook folder. An update or a new installation could delete it. Choose a folder outside." : "";
    document.getElementById("folder-choose").disabled = data.is_card || data.is_program;
    fill(document.getElementById("folder-roots"), data.roots.map((r, i) => el("button", { class: "small", title: r, onclick: () => open(r) }, i === 0 ? "Home" : r)));
    const rows = [];
    if (data.parent) rows.push(el("div", { class: "row dir", onclick: () => open(data.parent) }, el("span", { class: "name" }, "..")));
    data.dirs.forEach((d) => rows.push(el("div", { class: "row dir", onclick: () => open(data.path.replace(/[\\/]$/, "") + (data.path.includes("\\") ? "\\" : "/") + d) }, el("span", { class: "name" }, d))));
    if (!data.dirs.length) rows.push(el("p", { class: "muted", style: "padding:10px" }, "No subfolders."));
    fill(document.getElementById("folder-list"), rows);
  }

  return new Promise((resolve) => {
    const done = (value) => {
      dialog.close();
      ["folder-choose", "folder-cancel", "folder-create"].forEach((id) => { document.getElementById(id).onclick = null; });
      resolve(value);
    };
    document.getElementById("folder-choose").onclick = () => done(current);
    document.getElementById("folder-cancel").onclick = () => done(null);
    dialog.oncancel = () => done(null);
    document.getElementById("folder-create").onclick = async () => {
      const input = document.getElementById("folder-new");
      try {
        const created = await api("POST", "/api/fs/mkdir", { path: current, name: input.value });
        input.value = "";
        await open(created.path);
      } catch (err) {
        toast(err.message, true);
      }
    };
    document.getElementById("folder-new").onkeydown = (ev) => { if (ev.key === "Enter") document.getElementById("folder-create").click(); };
    open(start).then(() => dialog.showModal(), (err) => { toast(err.message, true); resolve(null); });
  });
}

// ---------- first start ----------

function showWelcome(info) {
  const dialog = document.getElementById("welcome-dialog");
  const finish = async () => {
    dialog.close();
    try { await api("POST", "/api/welcome/done"); } catch (_) { /* shown again next time */ }
  };
  const content = [
    el("h2", {}, "Welcome to blackbook"),
    el("p", {}, el("strong", {}, "This is a very early version. "), "Please try it and tell me what you need: ",
      el("a", { href: "https://github.com/nightanvil/blackbook/issues", target: "_blank", rel: "noopener noreferrer" }, "ideas and feedback"), "."),
    el("p", {}, "Card: ", state.physPresent ? el("span", { class: "ok" }, "connected") : "not connected yet, switch the blackbox to microSD mode."),
  ];
  const actions = [];
  if (info.backup_ready) {
    content.push(el("p", {}, "The backup is already set up."));
    actions.push(el("button", { class: "primary", onclick: finish }, "Start"));
  } else if (info.git_available) {
    content.push(
      el("h3", {}, "Your card is not backed up yet"),
      el("p", {}, "blackbook can keep snapshots of the card in ", el("code", {}, info.suggested_backup),
        ". With snapshots you can go back to any earlier state of the card, for a single file or everything."),
      el("p", { class: "hint" }, FIRST_SNAPSHOT_HINT));
    actions.push(
      el("button", { onclick: finish }, "Later"),
      el("button", { onclick: async () => { await finish(); await chooseBackupFolder(); } }, "Choose folder"),
      el("button", { class: "primary", onclick: async () => { await finish(); await setBackupFolder(info.suggested_backup); } }, "Set up backup"));
  } else {
    content.push(
      el("h3", {}, "Backups are off"),
      el("p", {}, "git is not installed, so blackbook cannot make backups of the card. Everything else works. Copy the whole card to your computer yourself before you save anything."));
    actions.push(
      el("button", { onclick: async () => { await finish(); openHelp("git"); } }, "How to install git"),
      el("button", { class: "primary", onclick: finish }, "Start"));
  }
  fill(document.getElementById("welcome-content"), content);
  fill(document.getElementById("welcome-actions"), actions);
  dialog.oncancel = finish;
  dialog.showModal();
}

// ---------- updates ----------

async function checkForUpdate() {
  let info;
  try { info = await api("GET", "/api/update/check"); } catch (_) { return; }
  if (info.available) renderUpdateBanner(info);
}

// Inline Markdown of release notes as nodes: **bold**, `code`, [text](https://...) and <https://...>
function notesInline(text) {
  const nodes = [];
  const pattern = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https:\/\/[^)\s]+)\)|<(https:\/\/[^>\s]+)>/g;
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[1] !== undefined) nodes.push(el("strong", {}, m[1]));
    else if (m[2] !== undefined) nodes.push(el("code", {}, m[2]));
    else {
      const href = m[4] || m[5];
      nodes.push(el("a", { href, target: "_blank", rel: "noopener noreferrer" }, m[3] || href));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

// Release notes (Markdown from GitHub) as headings, lists and paragraphs; built as nodes, never as HTML
function notesBlocks(markdown) {
  const out = [];
  let list = null;
  let para = [];
  const flush = () => {
    if (para.length) out.push(el("p", {}, notesInline(para.join(" "))));
    para = [];
  };
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    const item = line.match(/^\s*[-*]\s+(.*)$/);
    if (heading) { flush(); list = null; out.push(el("h4", {}, notesInline(heading[1]))); }
    else if (item) { flush(); if (!list) { list = el("ul"); out.push(list); } list.append(el("li", {}, notesInline(item[1]))); }
    else if (!line.trim()) { flush(); list = null; }
    else if (list && /^\s+/.test(raw)) list.lastChild.append(" ", ...notesInline(line.trim()));
    else { list = null; para.push(line.trim()); }
  }
  flush();
  return out;
}

function renderUpdateBanner(info) {
  const banner = document.getElementById("update-banner");
  if (info.mode === "git") {
    fill(banner,
      el("span", { class: "grow" }, el("strong", {}, `${info.behind} new commit${info.behind === 1 ? "" : "s"} available. `), "Development checkout: update with git pull, then start blackbook again."),
      el("button", { class: "small", onclick: () => { banner.hidden = true; } }, "Later"));
  } else {
    fill(banner,
      el("span", { class: "grow" }, el("strong", {}, `blackbook ${info.latest} is available. `), `You have ${info.current}.`),
      info.url ? el("span", { class: "update-notes" },
        el("a", { href: info.url, target: "_blank", rel: "noopener noreferrer" }, "What is new"),
        (info.notes || []).length ? el("div", { class: "update-pop" },
          (info.notes || []).flatMap((n) => [
            el("div", { class: "update-pop-head" }, el("strong", {}, n.version), n.date ? el("span", { class: "muted" }, n.date) : null),
            ...(n.body.trim() ? notesBlocks(n.body) : [el("p", { class: "muted" }, "No notes for this release.")]),
          ])) : null) : null,
      el("button", { class: "primary small", onclick: installUpdate }, "Update now"),
      el("button", { class: "small", onclick: () => { banner.hidden = true; } }, "Later"));
  }
  banner.hidden = false;
}

async function installUpdate(ev) {
  const button = ev.currentTarget;
  button.disabled = true;
  button.textContent = "Updating ...";
  try {
    const result = await api("POST", "/api/update/apply");
    fill(document.getElementById("update-content"),
      el("h2", {}, `Updated to ${result.version}`),
      el("p", {}, "blackbook stops now. Start it again the same way as before (start.sh, start.bat or start.command). The next start may take a moment to set up the new version."),
      el("p", { class: "hint" }, "Your settings, your backup and your card are not changed by the update."));
    document.getElementById("update-ok").onclick = async () => {
      try { await api("POST", "/api/shutdown"); } catch (_) { /* already stopping */ }
      document.getElementById("update-dialog").close();
      showStopped("Start it again to use the new version, then reload this page.");
    };
    document.getElementById("update-dialog").showModal();
  } catch (err) {
    toast(err.message, true);
    button.disabled = false;
    button.textContent = "Update now";
  }
}

// ---------- server control ----------

function showStopped(text) {
  clearInterval(state.pollTimer);
  document.body.replaceChildren(el("div", { class: "stopped" }, el("h2", {}, "blackbook has stopped"), el("p", {}, text)));
}

async function shutdownServer() {
  const ok = await confirmDialog("Stop blackbook",
    "blackbook stops and this page no longer works.\n\nTo use blackbook again, start it the same way as before (start.sh, start.bat or start.command).",
    "Stop");
  if (!ok) return;
  try { await api("POST", "/api/shutdown"); } catch (_) { /* already stopping */ }
  showStopped("Start it again the same way as before, then reload this page.");
}

async function restartServer() {
  const ok = await confirmDialog("Restart blackbook",
    "blackbook stops and starts again. This takes a few seconds, the page reloads by itself.",
    "Restart");
  if (!ok) return;
  let before;
  try {
    before = (await api("GET", "/api/info")).started_at;
    await api("POST", "/api/restart");
  } catch (err) {
    toast(err.message, true);
    return;
  }
  clearInterval(state.pollTimer);
  document.body.replaceChildren(el("div", { class: "stopped" }, el("h2", {}, "Restarting blackbook ..."), el("p", { class: "muted" }, "The page reloads when blackbook is back.")));
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      if ((await api("GET", "/api/info")).started_at !== before) { location.reload(); return; }
    } catch (_) { /* not up yet */ }
  }
  showStopped("blackbook did not come back. Start it again the same way as before, then reload this page.");
}

document.getElementById("restart-btn").addEventListener("click", restartServer);
document.getElementById("shutdown-btn").addEventListener("click", shutdownServer);

// Reload the backup view when snapshots or events changed while it is shown
async function refreshBackupIfVisible() {
  if (!document.getElementById("view-backup").classList.contains("active")) return;
  try {
    const status = await api("GET", "/api/backup/status");
    const events = status.events || [];
    if (`${status.commits}|${events.length ? events[0].time + events[0].text : ""}` !== state.backupStamp) await loadBackup();
  } catch (_) { /* server unreachable */ }
}

// ---------- start ----------

async function start() {
  setupAudioControls();
  renderBuilderFx();
  const info = await api("GET", "/api/info");
  const kinds = ["oneshot", "loop", "shredder", "multisample", "slicer"];
  const tables = await Promise.all(kinds.map((kind) => api("GET", "/api/padparams?kind=" + kind)));
  state.padParamsByType = Object.fromEntries(kinds.map((kind, i) => [kind, tables[i]]));
  state.padSelection = new Set();
  state.roots = info.roots;
  state.cardPath = info.card;
  await loadLibrary();
  loadProjects();
  tagChips(document.getElementById("b-tags"), state.buildTags);
  renderPads();
  await pollCard();
  state.pollTimer = setInterval(pollCard, 4000);
  const fresh = await api("GET", "/api/info");
  if (fresh.first_start) showWelcome(fresh);
  else await offerCloneAtStart();
  checkForUpdate();
  loadNotices();
  await loadBrowser();
}

start().catch((err) => toast(err.message, true));
