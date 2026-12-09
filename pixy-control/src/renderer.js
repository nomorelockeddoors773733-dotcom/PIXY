const $ = (id) => document.getElementById(id);
const PAN = [-150, 150];
const TILT = [-52, 90];
const PTZ_CONTROLS = new Set(["pan_absolute", "tilt_absolute", "zoom_absolute", "zoom_continuous"]);
const LABELS = {
  brightness: "Brightness", contrast: "Contrast", saturation: "Saturation", hue: "Hue",
  gamma: "Gama", gain: "Gain (ISO)", sharpness: "Sharpness", backlight_compensation: "Backlight compensation",
  white_balance_automatic: "Automatic white balance", white_balance_temperature: "Temperature (K)",
  power_line_frequency: "Anti-flicker", auto_exposure: "Exposure", exposure_time_absolute: "Exposure time",
  focus_automatic_continuous: "Autofocus", focus_absolute: "Focus",
};
const MENU_LABELS = { "Manual Mode": "Manual", "Aperture Priority Mode": "Automatic", Disabled: "Off" };

let connected = false;
let controls = [];
let presets = {};

// --- Chamadas ------------------------------------------------------------------
async function call(op, args) {
  try {
    const res = await window.pixy.call(op, args);
    setConnected(true);
    return res;
  } catch (e) {
    const msg = String(e.message || e).replace(/^Error invoking remote method 'pixy': (Error: )?/, "");
    if (/não encontrad|No such device|ENODEV|Errno 19/.test(msg)) setConnected(false);
    else toast(msg);
    throw e;
  }
}

function setConnected(ok) {
  if (ok === connected) return;
  connected = ok;
  $("conn").className = "dot " + (ok ? "ok" : "off");
  $("conn").title = ok ? "PIXY connected" : "PIXY disconnected";
  if (ok) refreshAll();
}

let toastTimer;
function toast(msg) {
  console.warn(msg);
  $("toast").textContent = msg;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 4000);
}

// --- Estado HID ----------------------------------------------------------------
// O processo principal é a fonte do modo (janela, tray e atalhos globais).
let app = { mode: null, desired: "standard", idle: false };
const trackingOn = () => app.desired === "tracking" && app.mode !== "privacy";

// O que a câmera selecionada suporta: o resto fica apagado, com o motivo.
function applyCapabilities() {
  const cam = app.camera || {};
  const hid = Boolean(cam.vendorHid);
  const ptz = cam.ptz || {};
  const move = Boolean(ptz.pan || ptz.tilt);
  for (const b of $("modes").children) {
    b.disabled = !hid;
    b.title = hid ? "" : "Only supported cameras";
  }
  $("vendorSection").classList.toggle("unsupported", !hid);
  $("vendorNote").hidden = hid;
  $("vendorNote").classList.toggle("unsupported", false);
  for (const el of $("vendorSection").querySelectorAll("input, select")) el.disabled = !hid;
  for (const id of ["joy", "map", "presets", "center", "speed"]) $(id).classList.toggle("unsupported", !move);
  $("speed").disabled = !move;
  const zoomWhy = !ptz.zoom ? "The selected camera has no zoom" : (cam.blocked || {}).zoom;
  $("zoom").disabled = Boolean(zoomWhy);
  $("zoom").closest("label").classList.toggle("unsupported", Boolean(zoomWhy));
  $("zoomNote").textContent = zoomWhy && ptz.zoom ? `Zoom desativado: ${zoomWhy}.` : "";
  $("zoomNote").hidden = !$("zoomNote").textContent;
  $("joy").title = move ? "" : "The selected camera has no pan/tilt";
}

// Na primeira vez que a câmera é conhecida (ou quando ela troca), relê o estado dos
// controles do fabricante: ao abrir, a janela pedia o estado antes de saber se a câmera
// tinha HID, pulava a leitura e os toggles ficavam com valores velhos.
let stateCameraId = null;
// Persona (Security/Friendly/Vulgar): fica ativa e destacada até você escolher outro
// modo, com a última fala do modelo visível mesmo se o áudio estiver mudo.
let persona = null;
let personaLine = "";
const PERSONA_NOTES = {
  security: "SECURITY ACTIVE — full-room scan first; recognized + unknown people; serious, angry, deadpan; fast movement.",
  friendly: "Friendly persona — camera tracking, warm line.",
  vulgar: "Vulgar persona — one edgy line from the local model.",
};
function flashPersona(name) {
  if (name === "security") return startSecurityMode();
  persona = name;
  personaLine = "";
  stopSecurityScan();
  if (typeof app !== "undefined" && app) showMode(app);
}
function clearPersona() {
  persona = null;
  personaLine = "";
  stopSecurityScan();
}
function sayAs(name) {
  if (name === "security") return startSecurityMode();
  flashPersona(name);
  return window.pixy.say(name)
    .then((line) => { personaLine = line || ""; if (typeof app !== "undefined" && app) showMode(app); })
    .catch(() => {});
}
function showMode(s) {
  app = { ...app, ...s };
  applyCapabilities();
  if (app.camera && app.camera.id !== stateCameraId) {
    stateCameraId = app.camera.id;
    if (app.camera.vendorHid) call("state").then(showState).catch(() => {});
  }
  if (app.camera && !app.camera.vendorHid) {
    for (const b of $("modes").children) b.classList.remove("on");
    $("modeNote").textContent = app.camera.name ? `${app.camera.name}: modes, privacy, and tracking are available only on supported cameras.` : "";
    return;
  }
  const active = persona || (app.mode === "privacy" ? "privacy" : app.desired);
  for (const b of $("modes").children) b.classList.toggle("on", b.dataset.mode === active);
  $("modeNote").textContent = persona
    ? `${PERSONA_NOTES[persona] || ""}${personaLine ? `  “${personaLine}”` : ""}`
    : app.mode === "privacy"
    ? "Lens retracted: video is dark."
    : app.idle
      ? app.desired === "tracking"
        ? "Camera idle: tracking starts when an app opens the video."
        : "Camera idle (no app is using video)."
      : "";
}

// 180° = espelhar na horizontal e na vertical ao mesmo tempo.
const flips = { hflip: false, vflip: false };
function showState(s) {
  for (const k of ["hflip", "vflip"]) if (k in s && s[k] !== null) flips[k] = s[k];
  $("rotate180").checked = flips.hflip && flips.vflip;
  for (const k of ["gesture", "hflip", "vflip", "autorotate"]) if (k in s && s[k] !== null) $(k).checked = s[k];
  if (s.target) $("target").value = s.target;
  if (s.audio) $("audio").value = s.audio;
  if (s.privacy_delay != null) {
    const sel = $("privacyDelay");
    if (![...sel.options].some((o) => +o.value === s.privacy_delay)) {
      sel.add(new Option(`${s.privacy_delay} s`, s.privacy_delay));
    }
    sel.value = String(s.privacy_delay);
  }
}

async function setMode(mode) {
  showMode(await window.pixy.setMode(mode));
}

$("modes").addEventListener("click", (e) => {
  const mode = e.target.dataset && e.target.dataset.mode;
  if (!mode) return;
  // Privacy alterna: clicada de novo, volta ao modo de antes (igual ao atalho).
  if (mode === "privacy") { clearPersona(); window.pixy.persona(null).catch(() => {}); window.pixy.patrol(false); return window.pixy.toggle("privacy").then(showMode); }
  if (mode === "vulgar") { window.pixy.persona("vulgar").catch(() => {}); return sayAs("vulgar"); }
  if (mode === "security") return startSecurityMode();
  if (mode === "friendly") { window.pixy.persona("friendly").catch(() => {}); sayAs("friendly"); window.pixy.patrol(false); return setMode("tracking"); }
  window.pixy.patrol(false);
  window.pixy.persona(null).catch(() => {});
  clearPersona();
  setMode(mode);
});
$("target").addEventListener("change", async (e) => showState(await call("target", { value: e.target.value })));
$("gesture").addEventListener("change", async (e) => showState(await call("gesture", { value: e.target.checked })));
for (const name of ["hflip", "vflip", "autorotate"]) {
  $(name).addEventListener("change", async (e) => showState(await call("feature", { name, value: e.target.checked })));
}
$("rotate180").addEventListener("change", async (e) => {
  const on = e.target.checked;
  for (const name of ["hflip", "vflip"]) showState(await call("feature", { name, value: on }));
});
$("audio").addEventListener("change", async (e) => showState(await call("audio", { value: e.target.value })));
$("privacyDelay").addEventListener("change", async (e) => showState(await call("privacy_delay", { value: +e.target.value })));

// --- Controles de imagem (V4L2, gerados a partir do que a câmera anuncia) ---------
function renderImage() {
  const box = $("image");
  box.textContent = "";
  for (const c of controls) {
    if (PTZ_CONTROLS.has(c.name) || c.readonly) continue;
    const label = LABELS[c.name] || c.label;
    if (c.type === "bool") {
      const el = document.createElement("label");
      el.className = "toggle";
      el.innerHTML = `<input type="checkbox"><span></span>`;
      el.querySelector("span").textContent = label;
      const input = el.querySelector("input");
      input.checked = !!c.value;
      input.addEventListener("change", () => setControl(c, input.checked ? 1 : 0, true));
      box.append(el);
    } else if (c.type === "menu") {
      const el = document.createElement("div");
      el.className = "field";
      el.innerHTML = `<span></span><select></select>`;
      el.querySelector("span").textContent = label;
      const sel = el.querySelector("select");
      for (const m of c.menu) sel.add(new Option(MENU_LABELS[m.label] || m.label, m.value));
      sel.value = String(c.value);
      sel.addEventListener("change", () => setControl(c, +sel.value, true));
      box.append(el);
    } else {
      const el = document.createElement("div");
      el.className = "slider" + (c.inactive ? " inactive" : "");
      el.innerHTML = `<div class="lbl"><span></span><b></b></div><input type="range">`;
      el.querySelector("span").textContent = label;
      const out = el.querySelector("b");
      const input = el.querySelector("input");
      Object.assign(input, { min: c.min, max: c.max, step: c.step || 1, value: c.value, disabled: c.inactive });
      out.textContent = c.value;
      input.addEventListener("input", () => {
        out.textContent = input.value;
        setControlThrottled(c, +input.value);
      });
      input.addEventListener("change", () => input.blur());
      input.addEventListener("dblclick", () => {
        input.value = c.default;
        out.textContent = c.default;
        setControl(c, c.default);
      });
      input.title = `Double-click: default (${c.default})`;
      box.append(el);
    }
  }
}

async function setControl(c, value, relist = false) {
  await call("set", { name: c.name, value });
  c.value = value;
  // Ligar/desligar um automático ativa ou desativa os sliders dependentes.
  if (relist) await loadControls();
}

const throttles = new Map();
function setControlThrottled(c, value) {
  const t = throttles.get(c.name) || {};
  t.value = value;
  if (!t.timer) {
    t.timer = setTimeout(() => {
      t.timer = null;
      setControl(c, t.value).catch(() => {});
    }, 60);
  }
  throttles.set(c.name, t);
}

async function loadControls() {
  const res = await call("list");
  controls = res.controls;
  renderImage();
  const zoom = controls.find((c) => c.name === "zoom_absolute");
  if (zoom) showZoom(zoom.value);
}

$("resetImage").addEventListener("click", async () => {
  // Automáticos (menus e liga/desliga) primeiro; depois relê, porque com o automático
  // ligado o manual correspondente fica inativo e a câmera recusa mudá-lo.
  const reset = async (list) => {
    for (const c of list) {
      if (PTZ_CONTROLS.has(c.name) || c.readonly || c.inactive || c.value === c.default) continue;
      await call("set", { name: c.name, value: c.default }).catch(() => {});
    }
  };
  await reset(controls.filter((c) => c.type !== "int"));
  await loadControls();
  await reset(controls.filter((c) => c.type === "int"));
  await loadControls();
});

// --- Zoom e velocidade --------------------------------------------------------------
let zoom = 100;
function showZoom(v) {
  zoom = v;
  $("zoom").value = v;
  $("zoomVal").textContent = (v / 100).toFixed(2).replace(/0$/, "") + "×";
}
let zoomTimer;
function setZoom(v) {
  v = Math.max(100, Math.min(150, Math.round(v)));
  showZoom(v);
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => call("set", { name: "zoom_absolute", value: v }).catch(() => {}), 40);
}
$("zoom").addEventListener("input", (e) => setZoom(+e.target.value));
$("zoom").addEventListener("change", (e) => e.target.blur());
$("joy").addEventListener("wheel", (e) => {
  e.preventDefault();
  setZoom(zoom - Math.sign(e.deltaY) * 3);
}, { passive: false });

let maxSpeed = 60;
$("speed").addEventListener("input", (e) => {
  maxSpeed = +e.target.value;
  $("speedVal").textContent = `${maxSpeed}°/s`;
});
$("speed").addEventListener("change", (e) => {
  e.target.blur();
  try { localStorage.setItem("maxSpeed", maxSpeed); } catch {}
});
try {
  const saved = +localStorage.getItem("maxSpeed");
  if (saved) {
    maxSpeed = saved;
    $("speed").value = saved;
    $("speedVal").textContent = `${saved}°/s`;
  }
} catch {}

// --- Joystick ------------------------------------------------------------------------
const joy = { x: 0, y: 0, active: false };
const keys = new Set();
let fast = false;

function joyFromPointer(e) {
  const r = $("joy").getBoundingClientRect();
  const radius = r.width / 2;
  let x = (e.clientX - r.left - radius) / radius;
  let y = (e.clientY - r.top - radius) / radius;
  const len = Math.hypot(x, y);
  if (len > 1) { x /= len; y /= len; }
  joy.x = x;
  joy.y = y;
  drawKnob(x, y);
}
function drawKnob(x, y) {
  const r = $("joy").getBoundingClientRect().width / 2;
  const k = r * 0.66; // o knob para na borda do anel
  $("knob").style.transform = `translate(calc(-50% + ${x * k}px), calc(-50% + ${y * k}px))`;
}

$("joy").addEventListener("pointerdown", (e) => {
  $("joy").setPointerCapture(e.pointerId);
  $("joy").classList.add("active");
  joy.active = true;
  joyFromPointer(e);
});
$("joy").addEventListener("pointermove", (e) => joy.active && joyFromPointer(e));
for (const ev of ["pointerup", "pointercancel"]) {
  $("joy").addEventListener(ev, () => {
    joy.active = false;
    joy.x = joy.y = 0;
    $("joy").classList.remove("active");
    drawKnob(0, 0);
  });
}

const KEYMAP = {
  ArrowLeft: [-1, 0], KeyA: [-1, 0], Numpad4: [-1, 0],
  ArrowRight: [1, 0], KeyD: [1, 0], Numpad6: [1, 0],
  ArrowUp: [0, -1], KeyW: [0, -1], Numpad8: [0, -1],
  ArrowDown: [0, 1], KeyS: [0, 1], Numpad2: [0, 1],
};

function keyVector() {
  let x = 0, y = 0;
  for (const k of keys) {
    const v = KEYMAP[k];
    if (v) { x += v[0]; y += v[1]; }
  }
  // Teclado: ~60% da velocidade máxima (a curva é quadrática), Shift leva a 100%.
  const mag = fast ? 1 : 0.78;
  const len = Math.hypot(x, y) || 1;
  return [(x / len) * mag, (y / len) * mag];
}

let wasMoving = false;
let jogsSinceMove = 0;
setInterval(() => {
  const ptz = (app.camera && app.camera.ptz) || {};
  if (!ptz.pan && !ptz.tilt) return; // câmera sem pan/tilt
  let [x, y] = joy.active ? [joy.x, joy.y] : keyVector();
  if (!joy.active && keys.size) drawKnob(x, y);
  const moving = Math.abs(x) > 0.05 || Math.abs(y) > 0.05;
  if (moving || wasMoving) {
    // y da tela cresce para baixo; tilt positivo é para cima.
    window.pixy.call("jog", { pan: -x, tilt: -y, max_speed: maxSpeed }).catch(() => {});
    // Mão no joystick: o tracking brigaria com ele.
    if (moving && app.camera && app.camera.vendorHid && trackingOn() && jogsSinceMove++ === 0) setMode("standard").catch(() => {});
  }
  if (!moving) jogsSinceMove = 0;
  wasMoving = moving;
}, 50);

function isTyping(e) {
  return e.target instanceof HTMLSelectElement || (e.target instanceof HTMLInputElement && e.target.type !== "checkbox");
}

window.addEventListener("keydown", (e) => {
  if (isTyping(e) || e.ctrlKey || e.altKey || e.metaKey) return;
  fast = e.shiftKey;
  if (KEYMAP[e.code]) {
    e.preventDefault();
    keys.add(e.code);
    return;
  }
  if (e.repeat && !["KeyQ", "KeyE", "Equal", "Minus", "NumpadAdd", "NumpadSubtract"].includes(e.code)) return;
  const digit = /^(Digit|Numpad)([1-4])$/.exec(e.code);
  if (digit) {
    e.preventDefault();
    return e.shiftKey ? savePreset(digit[2]) : recallPreset(digit[2]);
  }
  switch (e.code) {
    case "KeyQ": case "Minus": case "NumpadSubtract": return setZoom(zoom - 2);
    case "KeyE": case "Equal": case "NumpadAdd": return setZoom(zoom + 2);
    case "KeyC": case "Home": case "Numpad5": e.preventDefault(); return goto({ pan: 0, tilt: 0 });
    case "KeyT":
    case "KeyP":
      if (app.camera && !app.camera.vendorHid) return toast("The selected camera does not support this control.");
      return window.pixy.toggle(e.code === "KeyT" ? "tracking" : "privacy").then(showMode);
    case "Space": e.preventDefault(); return call("stop");
  }
});
window.addEventListener("keyup", (e) => {
  fast = e.shiftKey;
  keys.delete(e.code);
  if (!keys.size && !joy.active) drawKnob(0, 0);
});
window.addEventListener("blur", () => {
  keys.clear();
  drawKnob(0, 0);
});

// --- Posição, mapa e presets ----------------------------------------------------------
function showPos(p) {
  if (p.pan == null) return;
  $("panVal").textContent = `${p.pan.toFixed(1)}°`;
  $("tiltVal").textContent = `${p.tilt.toFixed(1)}°`;
  const x = (p.pan - PAN[0]) / (PAN[1] - PAN[0]);
  const y = (TILT[1] - p.tilt) / (TILT[1] - TILT[0]);
  $("mapDot").style.left = `${Math.max(0, Math.min(1, x)) * 100}%`;
  $("mapDot").style.top = `${Math.max(0, Math.min(1, y)) * 100}%`;
  if (p.zoom != null && document.activeElement !== $("zoom")) showZoom(p.zoom);
}

async function goto(target) {
  if (trackingOn()) await setMode("standard");
  await call("goto", target);
}

$("map").addEventListener("click", (e) => {
  const r = $("map").getBoundingClientRect();
  const pan = PAN[0] + ((e.clientX - r.left) / r.width) * (PAN[1] - PAN[0]);
  const tilt = TILT[1] - ((e.clientY - r.top) / r.height) * (TILT[1] - TILT[0]);
  goto({ pan, tilt });
});
$("center").addEventListener("click", () => goto({ pan: 0, tilt: 0 }));

function renderPresets() {
  const box = $("presets");
  box.textContent = "";
  for (const n of ["1", "2", "3", "4"]) {
    const p = presets[n];
    const b = document.createElement("button");
    b.className = p ? "" : "empty";
    b.innerHTML = `Preset ${n}<small></small>`;
    b.querySelector("small").textContent = p
      ? `${Math.round(p.pan)}° / ${Math.round(p.tilt)}° · ${(p.zoom / 100).toFixed(1)}×`
      : "Shift+" + n + " or right-click to save";
    b.title = "Click: move · Right-click: save current position";
    b.addEventListener("click", () => recallPreset(n));
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      savePreset(n);
    });
    box.append(b);
  }
}

async function savePreset(n) {
  const p = await call("position");
  presets[n] = { pan: p.pan, tilt: p.tilt, zoom: p.zoom };
  await window.pixy.savePresets(presets);
  renderPresets();
}
async function recallPreset(n) {
  const p = presets[n];
  if (!p) return toast(`Preset ${n} is empty: Shift+${n} saves the current position.`);
  showZoom(p.zoom);
  await goto(p);
}

// Posição: rápido enquanto há movimento, devagar parado.
let polling = false;
async function pollPosition() {
  if (polling || document.hidden) return;
  polling = true;
  try {
    showPos(await call("position"));
  } catch {
    // setConnected já tratou
  } finally {
    polling = false;
  }
}
setInterval(() => (wasMoving || joy.active || keys.size) && pollPosition(), 150);
setInterval(pollPosition, 1500);

// --- Preview opcional -----------------------------------------------------------------
// Ligado, o preview insiste: se a câmera não entrega imagem (outro computador com ela pelo
// acesso remoto, outro app abrindo o device direto), mostra quem está segurando e tenta
// de novo a cada poucos segundos até a imagem voltar.
let stream = null;
let previewOn = false;
let previewTimer = null;
const PREVIEW_RETRY_MS = 4000;

function stopStream() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  $("preview").srcObject = null;
}

function stageEmpty() {
  $("stageEmpty").hidden = previewOn;
}

function previewStatus(text) {
  $("previewStatus").textContent = text || "";
  $("previewStatus").hidden = !text;
}

async function openPreview() {
  clearTimeout(previewTimer);
  if (!previewOn || previewSource !== "original") return;
  stopStream();
  try {
    // Câmera selecionada, pelo nome que o Chromium mostra; com dois sensores de mesmo nome
    // (comum e infravermelho), o de maior resolução.
    const card = (app.camera && app.camera.card) || "EMEET PIXY";
    const width = (d) => ((typeof d.getCapabilities === "function" && d.getCapabilities().width) || {}).max || 0;
    const pick = (list) => list
      .filter((d) => d.kind === "videoinput" && d.label.startsWith(card) && !/remota|blur|virtual/i.test(d.label))
      .sort((a, b) => width(b) - width(a))[0];
    let dev = pick(await navigator.mediaDevices.enumerateDevices());
    if (!dev) {
      // Rótulos só aparecem depois de uma permissão. A sondagem já pede 720p: se a câmera
      // padrão for a PIXY, o formato aberto aqui é reaproveitado, e o padrão dela
      // (1280x960) só rende ~20 fps para todo mundo que dividir a câmera.
      const probe = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
      probe.getTracks().forEach((t) => t.stop());
      dev = pick(await navigator.mediaDevices.enumerateDevices());
    }
    if (!dev) throw Object.assign(new Error("PIXY does not appear in the camera list"), { name: "NoPixy" });
    // Modo nativo exato (sem recorte): com "ideal" o Chromium chegava a escolher o
    // 1280x960 da PIXY e recortar, e esse modo só rende ~20 fps.
    const s = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: dev.deviceId },
        width: { exact: video.width },
        height: { exact: video.height },
        frameRate: { ideal: video.fps, max: video.fps },
        resizeMode: "none",
      },
    });
    if (!previewOn) return s.getTracks().forEach((t) => t.stop());
    stream = s;
    const v = $("preview");
    v.srcObject = s;
    v.hidden = false;
    previewStatus("Abrindo câmera…");
    // Quando um track morre (câmera desplugada), volta a tentar.
    s.getVideoTracks()[0].addEventListener("ended", () => previewOn && retryPreview("Camera disconnected."));
    previewTimer = setTimeout(async () => {
      if (stream !== s || !previewOn) return;
      if (v.videoWidth) return previewStatus("");
      retryPreview(await window.pixy.whoHoldsCamera());
    }, 5000);
  } catch (e) {
    const hint = {
      NotFoundError: "PipeWire did not show a camera to the app (see README, WirePlumber rule)",
      NotReadableError: "outro app abriu a câmera direto, sem PipeWire",
      NotAllowedError: "Camera permission denied by the portal",
    }[e.name];
    retryPreview(hint || e.message);
  }
}

function retryPreview(reason) {
  if (!previewOn || previewSource !== "original") return;
  stopStream();
  previewStatus(`${reason} Tentando de novo…`);
  previewTimer = setTimeout(openPreview, PREVIEW_RETRY_MS);
}

$("preview").addEventListener("playing", () => previewStatus(""));
function savePreviewPref() {
  try {
    localStorage.setItem("preview", JSON.stringify({ on: previewOn, source: wantedSource }));
  } catch {}
}

$("previewBtn").addEventListener("click", () => {
  previewOn = !previewOn;
  savePreviewPref();
  $("previewBtn").textContent = previewOn ? "Desligar preview" : "Ligar preview";
  $("previewSource").hidden = !previewOn;
  stageEmpty();
  if (previewOn) return setPreviewSource(wantedSource);
  clearTimeout(previewTimer);
  stopStream();
  window.pixy.setBlurPreview(false);
  $("preview").hidden = true;
  $("blurPreview").hidden = true;
  previewStatus("");
});

// --- Qualidade do vídeo (preview e blur) ----------------------------------------------
// O máximo é o que a PIXY anuncia para o modo (60 em 1080p/720p/576p/360p).
const APP_MAX_FPS = 60;
let video = { width: 1280, height: 720, fps: 30 };
let modes = [];

const ratio = (w, h) => {
  const g = (a, b) => (b ? g(b, a % b) : a);
  const d = g(w, h);
  return `${w / d}:${h / d}`;
};

function renderVideo(blurOut) {
  const res = $("videoRes");
  res.textContent = "";
  for (const m of modes) {
    const o = new Option(`${m.width}×${m.height} (${ratio(m.width, m.height)})`, `${m.width}x${m.height}`);
    res.add(o);
  }
  res.value = `${video.width}x${video.height}`;
  const mode = modes.find((m) => m.width === video.width && m.height === video.height);
  const max = Math.min(APP_MAX_FPS, mode ? Math.max(...mode.fps) : APP_MAX_FPS);
  const fps = $("videoFps");
  fps.textContent = "";
  for (const f of [60, 50, 30, 25, 24, 20, 15, 10].filter((f) => f <= max)) fps.add(new Option(`${f} fps`, f));
  fps.value = String(Math.min(video.fps, max));
  const notes = [];
  // A câmera é dividida pelo PipeWire: o formato é o de quem abriu primeiro (Meet,
  // OBS...). Se outro app já estiver com ela a 30, este modo de 60 fica em 30.
  if (video.fps > 30) notes.push("If another app is already using the camera in a different mode, its mode takes priority until it releases the camera.");
  if (blurOut && (blurOut.width !== video.width || blurOut.height !== video.height)) {
    notes.push(`Com blur, a câmera virtual sai em ${blurOut.width}×${blurOut.height}.`);
    // Medido em 14/10/26: 4K com blur fica perto de 20 fps; 1440p e abaixo seguem em 30.
    if (video.width * video.height > 2560 * 1440) notes.push("At 4K, blur runs at around 20 fps (the PIXY delivers less in this mode and processing is demanding); 2560×1440 or lower maintains 30 fps.");
  }
  $("videoNote").textContent = notes.join(" ");
  $("videoNote").hidden = !notes.length;
}

async function loadVideo() {
  const v = await window.pixy.getVideo();
  modes = v.modes;
  video = v.current;
  renderVideo(v.blurOutput);
}

async function saveVideo() {
  const [w, h] = $("videoRes").value.split("x").map(Number);
  const mode = modes.find((m) => m.width === w && m.height === h);
  const max = Math.min(APP_MAX_FPS, mode ? Math.max(...mode.fps) : APP_MAX_FPS);
  // O preview solta a câmera antes: segurando o modo antigo, o novo não consegue ser fixado.
  if (previewOn && previewSource === "original") stopStream();
  const res = await window.pixy.setVideo({ width: w, height: h, fps: Math.min(+$("videoFps").value || 30, max) });
  video = res.current;
  renderVideo(res.blurOutput);
  if (previewOn && previewSource === "original") openPreview(); // reabre no modo novo
}
$("videoRes").addEventListener("change", saveVideo);
$("videoFps").addEventListener("change", saveVideo);
loadVideo().catch(() => {});

// --- Preview: original (câmera) ou com blur (o que sai na câmera virtual) ---------------
let previewSource = "original";
let wantedSource = "original"; // escolha salva; vale quando o blur estiver ligado
let blurOn = false;
let blurFrameUrl = null;
let blurFrameTimer = null;

function setPreviewSource(src, remember = true) {
  if (src === "blur" && !blurOn) src = "original";
  previewSource = src;
  if (remember) savePreviewPref();
  for (const b of $("previewSource").children) b.classList.toggle("on", b.dataset.src === src);
  if (!previewOn) return;
  if (src === "blur") {
    clearTimeout(previewTimer);
    stopStream(); // a imagem vem da janela do blur, não precisa da câmera aqui
    $("preview").hidden = true;
    $("blurPreview").hidden = !blurFrameUrl;
    previewStatus("Aguardando a imagem do blur…");
    window.pixy.setBlurPreview(true);
  } else {
    window.pixy.setBlurPreview(false);
    $("blurPreview").hidden = true;
    openPreview();
  }
}

$("previewSource").addEventListener("click", (e) => {
  const src = e.target.dataset && e.target.dataset.src;
  if (!src) return;
  wantedSource = src;
  setPreviewSource(src);
});

// Preview como estava da última vez (ligado/desligado e qual imagem).
try {
  const saved = JSON.parse(localStorage.getItem("preview") || "{}");
  wantedSource = saved.source === "blur" ? "blur" : "original";
  previewSource = wantedSource;
  if (saved.on) setTimeout(() => $("previewBtn").click(), 500);
} catch {}

window.pixy.onBlurPreview((buffer) => {
  if (previewSource !== "blur" || !previewOn) return;
  const url = URL.createObjectURL(new Blob([buffer], { type: "image/jpeg" }));
  const img = $("blurPreview");
  img.onload = () => {
    if (blurFrameUrl && blurFrameUrl !== url) URL.revokeObjectURL(blurFrameUrl);
    blurFrameUrl = url;
  };
  img.src = url;
  img.hidden = false;
  previewStatus("");
  // Sem frame novo por 3 s: o blur parou ou perdeu a câmera.
  clearTimeout(blurFrameTimer);
  blurFrameTimer = setTimeout(() => previewSource === "blur" && previewStatus("O blur parou de mandar imagem."), 3000);
});

// --- Câmera virtual com blur e estado vindo do tray/atalhos ----------------------------
function showBlur(b) {
  if (!b) return;
  $("blur").checked = b.on;
  // A visão "Virtual" do preview depende só de a câmera virtual estar no ar (com ou
  // sem efeito), não do blur.
  blurOn = b.running || previewSource === "blur";
  $("previewSource").querySelector('[data-src="blur"]').disabled = !blurOn;
  if (blurOn && wantedSource === "blur" && previewSource !== "blur") setPreviewSource("blur", false);
  const st = $("blurStatus");
  st.classList.toggle("err", Boolean(b.error));
  st.textContent = b.error
    ? b.error
    : b.running
      ? `"EMEET PIXY (virtual)" no ar${b.on ? ", com fundo desfocado" : ", sem efeito"}${b.fps ? ` · ${b.fps} fps` : ""}`
      : "Iniciando a câmera virtual…";
}
$("blur").addEventListener("change", async (e) => showBlur(await window.pixy.setBlur(e.target.checked)));
window.pixy.onAppState((s) => {
  showMode(s);
  showBlur(s.blur);
});
window.pixy.getApp().then((s) => {
  showMode(s);
  showBlur(s.blur);
  showBlurConfig(s.blurConfig);
});

// Ajustes do blur: aplicados ao vivo (com folga de 80 ms entre envios) e salvos.
function showBlurConfig(c) {
  if (!c) return;
  $("blurAmount").value = c.blur;
  $("blurAmountVal").textContent = `${c.blur}px`;
  $("blurEdge").value = c.edge;
  $("blurEdgeVal").textContent = Number(c.edge).toFixed(2);
}
let blurCfgTimer = null;
for (const [id, key] of [["blurAmount", "blur"], ["blurEdge", "edge"]]) {
  $(id).addEventListener("input", (e) => {
    const v = +e.target.value;
    if (key === "blur") $("blurAmountVal").textContent = `${v}px`;
    else $("blurEdgeVal").textContent = v.toFixed(2);
    clearTimeout(blurCfgTimer);
    blurCfgTimer = setTimeout(() => window.pixy.setBlurConfig({ [key]: v }), 80);
  });
  $(id).addEventListener("change", (e) => e.target.blur());
}

// --- Atalhos globais (gravados nos atalhos personalizados do GNOME) ---------------------
const SHORTCUT_NAMES = { privacy: "Privacy", tracking: "Tracking", blur: "Blur background" };
// KeyboardEvent.code -> keysym do GNOME
const KEYSYMS = {
  Space: "space", Minus: "minus", Equal: "equal", Comma: "comma", Period: "period", Slash: "slash",
  Backslash: "backslash", Semicolon: "semicolon", Quote: "apostrophe", Backquote: "grave",
  BracketLeft: "bracketleft", BracketRight: "bracketright", ArrowUp: "Up", ArrowDown: "Down",
  ArrowLeft: "Left", ArrowRight: "Right", Home: "Home", End: "End", PageUp: "Page_Up",
  PageDown: "Page_Down", Insert: "Insert", Delete: "Delete", Pause: "Pause", PrintScreen: "Print",
  Enter: "Return", Tab: "Tab",
};
const MODIFIER_CODES = /^(Control|Shift|Alt|Meta|OS|Super)(Left|Right)?$|^AltGraph$/;
let recording = null; // ação sendo gravada

function keysym(code) {
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return m[1].toLowerCase();
  if ((m = /^Digit(\d)$/.exec(code))) return m[1];
  if ((m = /^F(\d{1,2})$/.exec(code))) return code;
  if ((m = /^Numpad(\d)$/.exec(code))) return `KP_${m[1]}`;
  return KEYSYMS[code] || null;
}

function renderShortcuts(all, messages = {}) {
  const box = $("shortcuts");
  box.textContent = "";
  for (const [action, name] of Object.entries(SHORTCUT_NAMES)) {
    const sc = all[action] || { accel: "", label: "" };
    const row = document.createElement("div");
    row.className = "sc-row";
    const title = document.createElement("span");
    title.textContent = name;
    const key = document.createElement("button");
    key.className = "sc-key" + (recording === action ? " recording" : sc.accel ? "" : " empty");
    key.textContent = recording === action ? "pressione…" : sc.label || "nenhum";
    key.addEventListener("click", () => {
      recording = recording === action ? null : action;
      renderShortcuts(all);
    });
    const clear = document.createElement("button");
    clear.className = "sc-clear";
    clear.textContent = "×";
    clear.title = "Remove shortcut";
    clear.disabled = !sc.accel;
    clear.addEventListener("click", () => saveShortcut(action, ""));
    row.append(title, key, clear);
    const msg = messages[action];
    if (msg) {
      const m = document.createElement("div");
      m.className = "sc-msg";
      m.textContent = msg.text;
      if (msg.force) {
        const b = document.createElement("button");
        b.textContent = "Use anyway";
        b.addEventListener("click", () => saveShortcut(action, msg.force, true));
        m.append(b);
      }
      row.append(m);
    }
    box.append(row);
  }
  shortcutState = all;
}
let shortcutState = {};

async function saveShortcut(action, accel, force = false) {
  recording = null;
  try {
    const res = await window.pixy.setShortcut(action, accel, force);
    const messages = {};
    if (res.conflict) messages[action] = { text: `Already used by ${res.conflict}.`, force: accel };
    renderShortcuts(res.shortcuts, messages);
  } catch (e) {
    toast(`Could not save shortcut: ${e.message}`);
    renderShortcuts(shortcutState);
  }
}

// Captura antes de qualquer outro atalho da janela (setas, T, P...).
window.addEventListener("keydown", (e) => {
  if (!recording) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.repeat || MODIFIER_CODES.test(e.code) || MODIFIER_CODES.test(e.key)) return;
  const mods = (e.ctrlKey ? "<Primary>" : "") + (e.altKey ? "<Alt>" : "") + (e.shiftKey ? "<Shift>" : "") + (e.metaKey ? "<Super>" : "");
  if (!mods && e.code === "Escape") {
    recording = null;
    return renderShortcuts(shortcutState);
  }
  if (!mods && e.code === "Backspace") return saveShortcut(recording, "");
  const key = keysym(e.code);
  if (!key) return;
  // Sem modificador só teclas que não atrapalham a digitação (F1–F12, Pause...).
  if (!mods && !/^(F\d+|Pause|Print|Insert)$/.test(key)) {
    return renderShortcuts(shortcutState, { [recording]: { text: "Use Ctrl, Alt, Shift ou Super junto." } });
  }
  saveShortcut(recording, mods + key);
}, true);
window.addEventListener("blur", () => {
  if (recording) {
    recording = null;
    renderShortcuts(shortcutState);
  }
});
window.pixy.getShortcuts().then((all) => renderShortcuts(all)).catch(() => {});

// --- Início ---------------------------------------------------------------------------
async function refreshAll() {
  try {
    await loadControls();
    if (app.camera && app.camera.vendorHid) showState(await call("state"));
    await pollPosition();
  } catch {}
}

(async () => {
  presets = await window.pixy.loadPresets();
  renderPresets();
  try {
    const st = await window.pixy.call("status");
    setConnected(Boolean(st.video));
  } catch {
    setConnected(false);
  }
})();

// Hotplug: enquanto desconectada, tenta de novo a cada 3 s.
setInterval(async () => {
  if (connected) return;
  try {
    const st = await window.pixy.call("status");
    if (st.video) setConnected(true);
  } catch {}
}, 3000);
// Iniciar com o sistema: o .desktop em ~/.config/autostart é a própria preferência.
window.pixy.getAutostart().then((on) => ($("autostart").checked = on)).catch(() => {});
$("autostart").addEventListener("change", async (e) => {
  try {
    e.target.checked = await window.pixy.setAutostart(e.target.checked);
  } catch (err) {
    toast(`Could not change startup setting: ${err.message}`);
    e.target.checked = !e.target.checked;
  }
});

// --- Imagem do modo privacidade (câmera virtual) ----------------------------------------
let privUrl = null;
function showPrivacyImage(cfg) {
  $("privImgOn").checked = Boolean(cfg.enabled);
  $("privHold").checked = cfg.holdOnExit !== false;
  $("privHoldSec").value = String(cfg.holdSeconds ?? 2);
  $("privHoldSec").disabled = !$("privHold").checked;
  if (privUrl) URL.revokeObjectURL(privUrl);
  privUrl = cfg.image ? URL.createObjectURL(new Blob([cfg.image])) : null;
  $("privImg").hidden = !privUrl;
  if (privUrl) $("privImg").src = privUrl;
  $("privDefault").hidden = Boolean(privUrl);
  $("privClear").hidden = !cfg.file;
}
$("privImgOn").addEventListener("change", async (e) => showPrivacyImage(await window.pixy.setPrivacyImage({ enabled: e.target.checked })));
$("privHold").addEventListener("change", async (e) => showPrivacyImage(await window.pixy.setPrivacyImage({ holdOnExit: e.target.checked })));
$("privHoldSec").addEventListener("change", async (e) => showPrivacyImage(await window.pixy.setPrivacyImage({ holdSeconds: +e.target.value })));
$("privChoose").addEventListener("click", async () => showPrivacyImage(await window.pixy.choosePrivacyImage()));
$("privClear").addEventListener("click", async () => showPrivacyImage(await window.pixy.clearPrivacyImage()));
window.pixy.getPrivacyImage().then(showPrivacyImage).catch(() => {});

// --- Câmeras conectadas e homologação ----------------------------------------------------
const CAM_STATUS = {
  homologada: "homologada",
  "firmware-untested": "firmware not tested",
  "unsupported": "not supported",
};
async function loadCameras() {
  const list = $("cams");
  let cams = [];
  try {
    cams = await window.pixy.getCameras();
  } catch {}
  list.textContent = "";
  if (!cams.length) {
    const li = document.createElement("li");
    li.textContent = "No USB camera found.";
    list.append(li);
    return;
  }
  for (const c of cams) {
    const li = document.createElement("li");
    li.classList.toggle("selected", c.selected);
    // Troca só pelo botão: com o cartão inteiro clicável, rolar o painel trocava de câmera.
    let use = null;
    if (!c.selected) {
      use = document.createElement("button");
      use.className = "use";
      use.textContent = "Use";
      use.title = `Passar a usar ${c.name}`;
      use.addEventListener("click", async () => {
        use.disabled = true;
        try {
          showMode(await window.pixy.selectCamera(c.id));
        } catch (e) {
          toast(`Could not switch cameras: ${e.message}`);
        }
        loadCameras();
        loadVideo().catch(() => {});
        refreshAll();
        if (previewOn && previewSource === "original") openPreview();
      });
    }
    const tag = document.createElement("span");
    tag.className = `tag ${c.status}`;
    tag.textContent = CAM_STATUS[c.status];
    const sub = document.createElement("small");
    sub.textContent = `${c.vendor}:${c.product} · firmware ${c.firmware}` + (
      c.status === "firmware-untested" ? ` (testado: ${c.homologada.firmwares.join(", ")}); pode funcionar, mas sem garantia`
        : c.status === "unsupported" ? "; the app controls only supported models" : "");
    li.append(...(use ? [use] : []), tag, document.createTextNode(c.name), sub);
    if (c.homologada) li.title = `Testado em ${c.homologada.testado_em}: ${c.homologada.recursos.join(", ")}`;
    list.append(li);
  }
}
loadCameras();

// --- Diagnóstico: o que falta no sistema, com a correção --------------------------------
function showDiagnosis(items) {
  const box = $("diag");
  box.textContent = "";
  box.hidden = !items || !items.length;
  if (box.hidden) return;
  box.classList.toggle("only-warn", items.every((i) => i.level === "aviso"));
  const head = document.createElement("div");
  head.className = "diag-head";
  const title = document.createElement("b");
  const errors = items.filter((i) => i.level === "erro").length;
  title.textContent = errors ? `Falta configurar ${errors === 1 ? "1 item" : `${errors} itens`} no sistema` : "Avisos do sistema";
  const again = document.createElement("button");
  again.textContent = "Verificar de novo";
  again.addEventListener("click", async () => showDiagnosis(await window.pixy.runDiagnosis()));
  head.append(title, again);
  box.append(head);
  for (const it of items) {
    const row = document.createElement("div");
    row.className = "diag-item";
    const lvl = document.createElement("span");
    lvl.className = `lvl ${it.level}`;
    lvl.textContent = it.level;
    const text = document.createElement("span");
    text.textContent = `${it.label}: ${it.detail}. Afeta: ${it.impact}.`;
    if (it.fix) {
      const code = document.createElement("code");
      code.textContent = it.fix;
      text.append(" ", code);
    }
    row.append(lvl, text);
    if (it.fix) {
      const copy = document.createElement("button");
      copy.textContent = "Copiar";
      copy.addEventListener("click", () => navigator.clipboard.writeText(it.fix).then(() => (copy.textContent = "Copiado")));
      row.append(copy);
    } else {
      row.append(document.createElement("span"));
    }
    box.append(row);
  }
}
window.pixy.onDiagnosis(showDiagnosis);
window.pixy.getDiagnosis().then(showDiagnosis).catch(() => {});

// O app reaplicou os ajustes salvos (abriu, ou a câmera voltou): mostra os valores reais.
window.pixy.onCameraReset(() => {
  refreshAll();
  loadCameras();
});
// Estado dos controles do fabricante ao voltar para a janela: só em câmeras com HID.
window.addEventListener("focus", () => connected && app.camera && app.camera.vendorHid && call("state").then(showState).catch(() => {}));

// --- Abas do painel lateral (a última aberta fica salva) -------------------------------
function showTab(name) {
  for (const b of $("tabs").children) {
    const on = b.dataset.tab === name;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", on);
  }
  for (const p of document.querySelectorAll(".tab-panel")) p.hidden = p.dataset.panel !== name;
  document.body.classList.toggle("chat-active", name === "chat");
  if (name === "chat") queueMicrotask(() => initChat());
  try {
    localStorage.setItem("tab", name);
  } catch {}
}
$("tabs").addEventListener("click", (e) => e.target.dataset && e.target.dataset.tab && showTab(e.target.dataset.tab));
let savedTab = "camera";
try {
  savedTab = localStorage.getItem("tab") || "camera";
} catch {}
showTab(savedTab);

// --- Chat com o PIXY: texto, voz, rosto e memória -------------------------------------
let chatReady = false;
let micStream = null;
let recorder = null;
let recChunks = [];
let micMode = null;
let listenOn = false;
let listenOnBeforeTraining = false;
let listenTimer = null;
let listenCooldownUntil = 0;
let lastGreeted = new Set();

function chatMsg(role, text) {
  const log = $("chatLog");
  const div = document.createElement("div");
  div.className = `chat-msg ${role}`;
  div.textContent = text;
  log.append(div);
  log.scrollTop = log.scrollHeight;
}
function chatStatus(text) {
  $("chatStatus").textContent = text;
}
function showWho(p) {
  if (!p) {
    $("chatWho").textContent = "camera off";
    return;
  }
  const people = (p.people || []).filter((x) => SecurityScan.knownName(x));
  if (people.length) {
    $("chatWho").textContent = people.map((x) => `${x.name} ${Math.round((x.score || 0) * 100)}%`).join(" · ");
  } else if (!p.name) $("chatWho").textContent = p.faces ? "stranger" : "nobody in view";
  else if (p.name === "stranger") $("chatWho").textContent = "stranger";
  else if (SecurityScan.knownName(p)) $("chatWho").textContent = `${p.name} · ${Math.round((p.score || 0) * 100)}%`;
  else $("chatWho").textContent = "stranger";
}

function frameToJpeg(src, w, h) {
  const c = document.createElement("canvas");
  const k = Math.min(1, 1280 / Math.max(w, h));
  c.width = Math.round(w * k);
  c.height = Math.round(h * k);
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

async function captureFrame() {
  const v = $("preview");
  if (v && v.videoWidth) return frameToJpeg(v, v.videoWidth, v.videoHeight);
  const img = $("blurPreview");
  if (img && !img.hidden && img.naturalWidth) return frameToJpeg(img, img.naturalWidth, img.naturalHeight);
  let s;
  try {
    s = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
  } catch {
    return null;
  }
  try {
    const tmp = document.createElement("video");
    tmp.muted = true;
    tmp.playsInline = true;
    tmp.srcObject = s;
    await tmp.play().catch(() => {});
    if (!tmp.videoWidth) {
      await new Promise((resolve) => {
        tmp.addEventListener("loadeddata", resolve, { once: true });
        setTimeout(resolve, 1500);
      });
    }
    return tmp.videoWidth ? frameToJpeg(tmp, tmp.videoWidth, tmp.videoHeight) : null;
  } finally {
    s.getTracks().forEach((t) => t.stop());
  }
}

// --- Security: full-room sweep before every report; known + unknown people ----------------
let securityScanTimer = null;
let securityScanBusy = false;
let securityScanGeneration = 0;
let lastSecuritySignature = "";

const SecurityScan = window.PixiSecurity;
const securityReport = SecurityScan.securityReport;

const ROOM_PAN_LIMIT = 150;
const ROOM_PAN_STEP = 30;
const ROOM_SCAN_SETTLE_MS = 60;
const SECURITY_MOVE_SPEED = 240;
const SECURITY_SCAN_ZOOM = 100; // widest available view while scanning
const SECURITY_RESCAN_MS = 10000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAxis(axis, target, timeoutMs = 450) {
  const started = Date.now();
  const tolerance = axis === "zoom" ? 1 : 3;
  while (Date.now() - started < timeoutMs) {
    const position = await call("position").catch(() => null);
    const value = position && position[axis];
    if (typeof value === "number" && Math.abs(value - target) <= tolerance) return true;
    await sleep(30);
  }
  return false;
}

async function readSecurityFrame() {
  const img = await captureFrame().catch(() => null);
  if (!img) return null;
  return window.pixy.chatFace(img);
}

async function scanWholeRoom() {
  const ptz = (app.camera && app.camera.ptz) || {};
  const scanningPanTilt = Boolean(ptz.pan || ptz.tilt);
  let originalPosition = null;
  let restorePosition = {};
  let speedChanged = false;
  let resumeTracking = false;
  const scans = [];

  try {
    originalPosition = await call("position").catch(() => null);
    const originalPan = originalPosition && typeof originalPosition.pan === "number" ? originalPosition.pan : 0;
    const scanTilt = originalPosition && typeof originalPosition.tilt === "number" ? originalPosition.tilt : 20;
    for (const key of ["pan", "tilt", "zoom"]) {
      if (originalPosition && typeof originalPosition[key] === "number") restorePosition[key] = originalPosition[key];
    }

    resumeTracking = trackingOn();
    if (resumeTracking) await setMode("standard").catch(() => {});
    await call("stop").catch(() => {});

    // Start wide. Restore the user's original zoom after every full-room check.
    if (ptz.zoom) {
      await call("goto", { zoom: SECURITY_SCAN_ZOOM }).catch(() => {});
      await waitForAxis("zoom", SECURITY_SCAN_ZOOM, 350);
      await sleep(ROOM_SCAN_SETTLE_MS);
    }

    if (!scanningPanTilt) {
      const current = await readSecurityFrame().catch(() => null);
      if (current) {
        scans.push(current);
        showWho(current);
      }
      return SecurityScan.mergeRoomScans(scans);
    }

    await call("speed", { value: SECURITY_MOVE_SPEED }).catch(() => {});
    speedChanged = true;

    if (ptz.pan) {
      const panStops = SecurityScan.roomPanStops(originalPan, ROOM_PAN_LIMIT, ROOM_PAN_STEP);
      for (const pan of panStops) {
        // Send pan alone. Some PIXY firmware drops pan when pan+tilt are combined.
        await call("goto", { pan }).catch(() => {});
        await waitForAxis("pan", pan, 500);
        await sleep(ROOM_SCAN_SETTLE_MS);
        const view = await readSecurityFrame().catch(() => null);
        if (view) {
          scans.push(view);
          showWho(view);
        }
        if (persona !== "security") break;
      }
    } else {
      // Tilt-only cameras cannot sweep pan, but still scan the current view;
      // then sweep the available vertical range instead of silently stopping.
      const tiltStops = [-45, 0, 45].map((tilt) => Math.max(-52, Math.min(90, tilt)));
      for (const tilt of [...new Set([scanTilt, ...tiltStops].map(Math.round))].sort((a, b) => a - b)) {
        await call("goto", { tilt }).catch(() => {});
        await waitForAxis("tilt", tilt, 450);
        await sleep(ROOM_SCAN_SETTLE_MS);
        const view = await readSecurityFrame().catch(() => null);
        if (view) scans.push(view);
        if (persona !== "security") break;
      }
    }
  } finally {
    await call("stop").catch(() => {});
    // Restore each axis separately; combined pan+tilt can be dropped by PIXY firmware.
    if (restorePosition.pan != null) {
      await call("goto", { pan: restorePosition.pan }).catch(() => {});
      await waitForAxis("pan", restorePosition.pan, 450);
    }
    if (restorePosition.tilt != null) {
      await call("goto", { tilt: restorePosition.tilt }).catch(() => {});
      await waitForAxis("tilt", restorePosition.tilt, 450);
    }
    if (restorePosition.zoom != null) await call("goto", { zoom: restorePosition.zoom }).catch(() => {});
    if (speedChanged) await call("speed", { value: maxSpeed }).catch(() => {});
    if (resumeTracking && persona === "security") await setMode("tracking").catch(() => {});
  }

  return SecurityScan.mergeRoomScans(scans);
}

async function securityScan(opening = false) {
  if (persona !== "security") return stopSecurityScan();
  if (securityScanBusy) return;
  const generation = securityScanGeneration;
  securityScanBusy = true;
  try {
    const room = await scanWholeRoom();
    if (persona !== "security" || generation !== securityScanGeneration) return;
    showWho(room);
    const report = securityReport(room);
    const changed = report.signature !== lastSecuritySignature;
    if (!opening && !changed) return;
    lastSecuritySignature = report.signature;
    const line = opening ? `${SecurityScan.securityOpeningLine()} ${report.line}` : report.line;
    personaLine = line;
    showMode(app);
    await window.pixy.announce(line).catch(() => {});
  } catch { /* camera unavailable; retry on the next sweep */ }
  finally {
    if (generation === securityScanGeneration) securityScanBusy = false;
  }
}

async function startSecurityScan(opening = false) {
  stopSecurityScan();
  lastSecuritySignature = "";
  await securityScan(opening);
  if (persona !== "security") return;
  securityScanTimer = setInterval(() => { securityScan(); }, SECURITY_RESCAN_MS);
}

function stopSecurityScan() {
  securityScanGeneration++;
  if (securityScanTimer) clearInterval(securityScanTimer);
  securityScanTimer = null;
  securityScanBusy = false;
  lastSecuritySignature = "";
}

async function startSecurityMode() {
  stopSecurityScan();
  persona = "security";
  personaLine = "";
  showMode(app);
  window.pixy.persona("security").catch(() => {});
  window.pixy.patrol(false).catch(() => {});
  await setMode("standard").catch(() => {});
  await startSecurityScan(true); // no speech or report until the full room has been scanned
  if (persona === "security") await setMode("tracking").catch(() => {});
}

async function identifyFace(greet) {
  const img = await captureFrame().catch(() => null);
  if (!img) return showWho(null);
  try {
    const p = await window.pixy.chatFace(img);
    showWho(p);
    if (greet) {
      const known = (p.people || []).filter((x) => SecurityScan.knownName(x)).map((x) => SecurityScan.knownName(x));
      if (!known.length && SecurityScan.knownName(p)) known.push(SecurityScan.knownName(p));
      const fresh = known.filter((n) => !lastGreeted.has(n));
      for (const name of fresh) lastGreeted.add(name);
      for (const name of fresh) {
        chatMsg("note", `Recognized: ${name}`);
        const line = await window.pixy.greet(name).catch(() => "");
        if (line) chatMsg("pixy", line);
      }
    }
    return p;
  } catch {
    $("chatWho").textContent = "unknown";
  }
}

async function loadMemory() {
  let items = [];
  try {
    items = await window.pixy.memoryList();
  } catch {}
  const box = $("memoryList");
  box.textContent = "";
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "memory-empty";
    empty.textContent = "Nothing saved yet. Say “remember that…” or save one below.";
    box.append(empty);
    return;
  }
  items.forEach((m, i) => {
    const row = document.createElement("div");
    row.className = "memory-item";
    const text = document.createElement("span");
    text.textContent = m.text;
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "×";
    del.title = "Forget this";
    del.addEventListener("click", () => window.pixy.memoryDelete(i).then(() => loadMemory()).catch(() => {}));
    row.append(text, del);
    box.append(row);
  });
}

async function initChat() {
  if (!chatReady) {
    chatReady = true;
    try {
      const h = await window.pixy.chatHistory();
      if (!h.messages.length) chatMsg("note", "Local chat — say hi. PIXY keeps his memory between restarts.");
      for (const m of h.messages) chatMsg(m.role === "user" ? "user" : "pixy", m.content);
      showWho(h.person);
    } catch {}
    loadMemory();
  }
  identifyFace(true);
}

async function sendChat(text) {
  text = String(text || "").trim();
  if (!text) return;
  chatMsg("user", text);
  chatStatus("PIXY is thinking…");
  try {
    const r = await window.pixy.chatSend(text);
    if (r.reply) chatMsg("pixy", r.reply);
    for (const fact of r.learned || []) chatMsg("note", `Remembered: ${fact}`);
    if (r.learned && r.learned.length) loadMemory();
    showWho(r.person);
    chatStatus("Local model · Pixi Reader voice");
    listenCooldownUntil = Date.now() + Math.min(15000, Math.max(5000, ((r.reply || "").length + (r.learned || []).join("").length) * 90)); // não ouvir a própria voz
  } catch (e) {
    chatMsg("note", "Error: " + e.message);
    chatStatus("Error — is the desktop app awake?");
  }
}

async function ensureMic() {
  if (micStream && micStream.active) return micStream;
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  return micStream;
}

function stopRecording() {
  clearTimeout(listenTimer);
  if (recorder && recorder.state !== "inactive") recorder.stop();
}

async function startRecording(mode) {
  if (recorder && recorder.state === "recording") return;
  try {
    await ensureMic();
    recChunks = [];
    micMode = mode;
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
    const rec = new MediaRecorder(micStream, { mimeType: mime });
    recorder = rec;
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) recChunks.push(e.data);
    };
    rec.onstop = async () => {
      const blob = new Blob(recChunks, { type: "audio/webm" });
      recorder = null;
      clearTimeout(listenTimer);
      try {
        if (blob.size > 1500) {
          chatStatus("Hearing you…");
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const heard = await window.pixy.chatTranscribeVoice(bytes);
          const speakerName = heard.speaker && heard.speaker.name && heard.speaker.name !== "stranger" ? heard.speaker.name : "";
          if (heard.learnedName) chatMsg("note", `Remembered name: ${heard.learnedName}`);
          else if (speakerName) chatMsg("note", `Recognized voice: ${speakerName}`);
          if (heard.text) await sendChat(heard.text);
          else if (mode === "single") chatStatus("Heard nothing — try again.");
        } else if (mode === "single") {
          chatStatus("Too short — hold on a moment longer.");
        }
      } catch (e) {
        chatMsg("note", "Mic: " + e.message);
      } finally {
        if (mode === "single") {
          $("chatMic").classList.remove("listening");
          $("chatMic").textContent = "Talk";
          if ($("chatStatus").textContent === "Recording… click again to send") {
            chatStatus("Local model · Pixi Reader voice");
          }
        }
        if (mode === "loop" && listenOn) {
          const wait = Math.max(600, listenCooldownUntil - Date.now());
          setTimeout(() => listenOn && startRecording("loop"), wait);
        }
      }
    };
    rec.start();
    $("chatMic").classList.toggle("listening", mode === "single");
    $("chatMic").textContent = mode === "single" ? "Stop & send" : "Talk";
    chatStatus(mode === "loop" ? "Listening…" : "Recording… click again to send");
    if (mode === "loop") listenTimer = setTimeout(() => recorder && recorder.state === "recording" && recorder.stop(), 6000);
  } catch (e) {
    chatMsg("note", "Microphone unavailable: " + e.message);
    chatStatus("Microphone unavailable");
    listenOn = false;
    $("chatListen").checked = false;
  }
}

$("chatForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("chatText");
  const text = input.value;
  input.value = "";
  sendChat(text);
});

$("chatMic").addEventListener("click", () => {
  if (listenOn) {
    listenOn = false;
    $("chatListen").checked = false;
    stopRecording();
    chatStatus("Always listen off");
    return;
  }
  if (recorder && recorder.state === "recording") {
    recorder.stop();
  } else {
    startRecording("single");
  }
});

$("chatListen").addEventListener("change", (e) => {
  listenOn = e.target.checked;
  if (listenOn) {
    chatMsg("note", "Always listening — PIXY hears you when you talk.");
    startRecording("loop");
  } else {
    stopRecording();
    chatStatus("Always listen off");
  }
});

$("chatClear").addEventListener("click", () => {
  window.pixy.chatReset().then(() => {
    $("chatLog").textContent = "";
    chatMsg("note", "Chat cleared. Long-term memory is kept.");
  }).catch(() => {});
});

$("memoryForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("memoryText");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  window.pixy.memoryAdd(text).then(() => loadMemory()).catch(() => {});
});

$("memoryRefresh").addEventListener("click", loadMemory);

window.pixy.onChatProactive((line) => {
  if (!line) return;
  chatMsg("pixy", line);
  chatStatus("PIXY spoke up at " + new Date().toLocaleTimeString());
  listenCooldownUntil = Date.now() + Math.min(15000, Math.max(5000, String(line).length * 90)); // não transcrever a própria voz
});

// Retoma o destaque da persona que ficou ativa antes de fechar o app.
window.pixy.personaGet().then((p) => {
  if (!p) return;
  if (p === "security") return startSecurityMode();
  persona = p;
  if (typeof app !== "undefined" && app) showMode(app);
}).catch(() => {});

// --- Gestos rápidos de mão (MediaPipe no pipeline da câmera) --------------------------
let appGesturesOn = true;
try {
  appGesturesOn = localStorage.getItem("appGestures") !== "off";
} catch {}
let lastGestureRun = new Map();

function clickMode(mode) {
  const btn = document.querySelector(`#modes [data-mode="${mode}"]`);
  if (btn) btn.click();
}

async function stopMotion() {
  window.pixy.patrol(false).catch(() => {});
  await call("stop").catch(() => {});
}

async function jogPulse(pan, tilt) {
  window.pixy.patrol(false).catch(() => {});
  await call("jog", { pan, tilt }).catch(() => {}); // sem mexer em velocidade ou calibração
  setTimeout(() => call("stop").catch(() => {}), 450); // pulso curto
}

function setZoomSafe(v) {
  setZoom(Math.max(100, Math.min(150, Math.round(v))));
}

async function takeSnapshot() {
  const img = await captureFrame().catch(() => null);
  if (!img) return chatMsg("note", "Snapshot failed — no camera frame.");
  try {
    const { file } = await window.pixy.snapshot(img);
    chatMsg("note", `Snapshot saved: ${file}`);
  } catch (e) {
    chatMsg("note", "Snapshot failed: " + e.message);
  }
}

const GESTURE_MAP = {
  // mão nativa do MediaPipe
  Open_Palm: () => stopMotion(),
  Closed_Fist: () => clickMode("privacy"),
  Pointing_Up: () => clickMode("tracking"),
  Thumb_Up: () => window.pixy.say("friendly").catch(() => {}),
  Thumb_Down: () => stopMotion(),
  Victory: () => takeSnapshot(),
  ILoveYou: () => clickMode("friendly"),
  // gestos rápidos próprios
  Swipe_Left: () => jogPulse(-1, 0),
  Swipe_Right: () => jogPulse(1, 0),
  Swipe_Up: () => jogPulse(0, 1),
  Swipe_Down: () => jogPulse(0, -1),
  Pinch: () => setZoomSafe(zoom + 5),
  Spread: () => setZoomSafe(zoom - 5),
  TwoHand_Pinch: () => setZoomSafe(zoom + 10),
  TwoHand_Spread: () => setZoomSafe(zoom - 10),
};

function runGesture(name) {
  if (!appGesturesOn || !name) return;
  const fn = GESTURE_MAP[name];
  if (!fn) return;
  const now = Date.now();
  if (now - (lastGestureRun.get(name) || 0) < 350) return;
  lastGestureRun.set(name, now);
  if ($("gestureStatus")) $("gestureStatus").textContent = `Gesture: ${name}`;
  try {
    const r = fn();
    if (r && r.catch) r.catch(() => {});
  } catch {}
}

window.pixy.onGesture((name) => runGesture(name));
window.pixy.onPersonaClear(() => { clearPersona(); showMode(app); });

if ($("gestureApp")) {
  $("gestureApp").checked = appGesturesOn;
  $("gestureApp").addEventListener("change", (e) => {
    appGesturesOn = e.target.checked;
    try {
      localStorage.setItem("appGestures", appGesturesOn ? "on" : "off");
    } catch {}
    if (!appGesturesOn) stopMotion(); // corta qualquer pulso em curso
  });
}

if ($("trainNodNo")) $("trainNodNo").addEventListener("click", async () => {
  try {
    listenOnBeforeTraining = listenOn;
    await window.pixy.trainNodNo();
    listenOn = true;
    $("chatListen").checked = true;
    chatMsg("note", "Training mode: I'm listening for your approval or guidance.");
    if (!recorder || recorder.state !== "recording") await startRecording("loop");
  } catch (e) { chatMsg("note", e.message); }
});
if ($("stopTraining")) $("stopTraining").addEventListener("click", async () => {
  try { await window.pixy.stopTraining(); } catch {}
  if (!listenOnBeforeTraining) {
    listenOn = false;
    $("chatListen").checked = false;
    stopRecording();
    chatStatus("Training stopped; listening off");
  }
});
if ($("approveTraining")) $("approveTraining").addEventListener("click", () => sendChat("approve"));
