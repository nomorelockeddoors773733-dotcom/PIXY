const {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, protocol, session, shell, Tray,
} = require("electron");
const { spawn } = require("node:child_process");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const shortcuts = require("./shortcuts");
const SecurityScan = require("./security-scan");

// Câmera via PipeWire (portal xdg): o preview e o blur dividem o stream com qualquer
// outro app que também use PipeWire, em vez de travar o /dev/video da PIXY só para si.
app.commandLine.appendSwitch("enable-features", "WebRtcPipeWireCamera");

// Código e páginas: a pasta do projeto, ou o app.asar quando empacotado (servidos pelo
// protocolo app://). Helper Python e pixy-toggle ficam fora do asar (o Python não lê
// de dentro dele): extraResources no pacote.
const ROOT = path.join(__dirname, "..");
const RES = app.isPackaged ? process.resourcesPath : ROOT;
const HELPER = path.join(RES, "helper", "pixyd.py");
const ASSETS = path.join(ROOT, "assets");
const OPS = new Set([
  "status", "list", "set", "state", "mode", "target", "gesture", "feature",
  "audio", "privacy_delay", "speed", "jog", "stop", "position", "goto", "holders",
]);
// Ajustes que o app lembra e reaplica: tudo o que a interface muda na câmera.
const HID_PREF_OPS = new Set(["gesture", "audio", "target", "privacy_delay"]);
// Atalhos globais: ver shortcuts.js. Os rótulos atuais ficam aqui para o menu do tray.
let shortcutLabels = {};
const SOCKET = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "pixy-control.sock");

// O MediaPipe busca o .wasm e o modelo com fetch, que não funciona em file://.
protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm",
  ".tflite": "application/octet-stream", ".png": "image/png", ".css": "text/css",
};

if (!app.requestSingleInstanceLock()) app.exit(0);

// Erro solto não derruba o app em silêncio: vai para o log.
process.on("uncaughtException", (err) => logLine("main", `erro não tratado: ${err.stack || err}`));
process.on("unhandledRejection", (err) => logLine("main", `promise rejeitada: ${(err && err.stack) || err}`));
app.on("child-process-gone", (_e, d) => logLine("main", `subprocesso ${d.type}${d.name ? ` (${d.name})` : ""} saiu: ${d.reason} (${d.exitCode})`));

let win = null;
let tray = null;
let quitting = false;

// --- IPC: só das páginas do próprio app ------------------------------------------------
// Cada canal tem dono: os da câmera virtual só aceitam a janela oculta dela, o resto só
// a janela principal — e sempre o frame principal, nunca um iframe.
const VIRTUAL_CHANNELS = new Set(["blur:frame", "blur:status", "blur:preview", "blur:config", "gesture:detected"]);
function trustedSender(channel, e) {
  const owner = VIRTUAL_CHANNELS.has(channel) ? blurWin : win;
  return Boolean(owner && !owner.isDestroyed() && e.sender === owner.webContents && e.senderFrame === e.sender.mainFrame);
}
// --- Assistente local (modelo abliterated leve via Ollama) ----------------------------
// Fala pelo TTS do sistema com uma frase gerada localmente; se o Ollama estiver fora do
// ar, cai nas frases fixas e o app continua funcionando.
const VULGAR_LINES = ["Well hello there, you magnificent disaster.", "Don't look at me like that, I'm fabulous.", "Shit, the camera is finally behaving."];
const FRIENDLY_LINES = ["Welcome back! Good to see you.", "I'm ready when you are.", "You look ready to start."];
const ASSISTANT_DEFAULTS = {
  enabled: true,
  model: "huihui_ai/qwen2.5-abliterate:3b",
  baseURL: "http://127.0.0.1:11434",
  timeout: 6000,
  tts: "pixi",           // pixi = mesma voz do Pixi Reader | piper | espeak
  voice: "Cherry",       // voz Qwen do Pixi Reader
  piperVoice: "ryan",    // fallback offline (mesmas vozes locais do Pixi Reader)
  securityVoice: "Vincent",       // deeper Security voice when Qwen is available
  securityPiperVoice: "northern", // deeper local fallback voice
  securityPitch: 0.9,             // pitch shift for the local/fallback Security voice
};
const assistantConfig = () => ({ ...ASSISTANT_DEFAULTS, ...(readJson("settings.json", {}).assistant || {}) });

// Voz: a mesma do Pixi Reader (Qwen "Cherry" via servidor local :8765). Se o servidor
// não estiver no ar, sobe sob demanda; offline cai no Piper local (vozes do Pixi Reader)
// e, por último, no espeak do sistema.
let pixiServerStarting = null;
function ensurePixiServer() {
  if (pixiServerStarting) return pixiServerStarting;
  pixiServerStarting = new Promise((resolve) => {
    const script = path.join(require("node:os").homedir(), "pixi_reader_server.py");
    if (!fs.existsSync(script)) return resolve(false);
    try {
      require("node:child_process")
        .spawn("python3", [script], { detached: true, stdio: "ignore" })
        .unref();
    } catch {
      return resolve(false);
    }
    setTimeout(() => resolve(true), 1800);
  });
  return pixiServerStarting;
}

async function speakViaPixiServer(text, cfg) {
  const headers = { "content-type": "text/plain" };
  if (cfg.voice) headers["x-pixi-voice"] = cfg.voice;
  if (cfg.piperVoice) headers["x-pixi-voice-engine"] = cfg.tts === "piper" ? "piper" : "qwen";
  const r = await fetch("http://127.0.0.1:8765/speak", {
    method: "POST",
    headers,
    body: text,
    signal: AbortSignal.timeout(6000),
  });
  return r.ok;
}

async function speakViaPixiServerAudio(text, cfg, pitch = 0.9) {
  const headers = { "content-type": "text/plain" };
  if (cfg.voice) headers["x-pixi-voice"] = cfg.voice;
  headers["x-pixi-voice-engine"] = cfg.tts === "piper" ? "piper" : "qwen";
  const r = await fetch("http://127.0.0.1:8765/speak-audio", {
    method: "POST",
    headers,
    body: text,
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) return false;
  const audio = Buffer.from(await r.arrayBuffer());
  if (audio.length < 44 || audio.subarray(0, 4).toString() !== "RIFF") return false;
  const file = path.join(require("node:os").tmpdir(), `pixy-tts-deep-${process.pid}-${Date.now()}.wav`);
  try { fs.writeFileSync(file, audio); } catch { return false; }
  const shiftedPitch = Math.max(0.5, Math.min(1.5, Number(pitch) || 0.9));
  require("node:child_process").spawn(
    "ffplay",
    ["-nodisp", "-autoexit", "-loglevel", "quiet", "-af", `rubberband=pitch=${shiftedPitch}`, "-i", file],
    { detached: true, stdio: "ignore" },
  ).unref();
  setTimeout(() => fs.rm(file, { force: true }, () => {}), 60000);
  return true;
}

function speakViaPiper(text, voice, deeper = false, pitch = 0.9) {
  const home = require("node:os").homedir();
  const stems = { ryan: "en_US-ryan-medium", alan: "en_GB-alan-medium", northern: "en_GB-northern_english_male-medium" };
  const stem = stems[(voice || "ryan").toLowerCase()] || stems.ryan;
  const model = path.join(home, ".local/share/piper-voices", `${stem}.onnx`);
  const bin = path.join(home, "pixel/.venv/bin/piper");
  if (!fs.existsSync(bin) || !fs.existsSync(model)) return false;
  const res = require("node:child_process").spawnSync(
    bin, ["-m", model, "-c", `${model}.json`, "-f", "-"],
    { input: text, timeout: 90000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0 || !res.stdout || res.stdout.subarray(0, 4).toString() !== "RIFF") return false;
  const file = path.join(require("node:os").tmpdir(), `pixy-tts-${process.pid}-${Date.now()}.wav`);
  try {
    fs.writeFileSync(file, res.stdout);
  } catch {
    return false;
  }
  const filterArgs = deeper ? ["-af", `rubberband=pitch=${Number(pitch) || 0.9}`] : [];
  require("node:child_process")
    .spawn("ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", ...filterArgs, "-i", file], { detached: true, stdio: "ignore" })
    .unref();
  setTimeout(() => fs.rm(file, { force: true }, () => {}), 60000);
  return true;
}

async function speak(text, extra = {}) {
  if (!text) return;
  const base = assistantConfig();
  const securityMode = currentPersona() === "security";
  const cfg = {
    ...base,
    ...(securityMode ? {
      voice: base.securityVoice || "Vincent",
      piperVoice: base.securityPiperVoice || "northern",
    } : {}),
    ...extra,
  };
  const args = ["-o", "espeak-ng"];
  try {
    if (cfg.tts !== "espeak" && cfg.tts !== "piper") {
      if (securityMode) {
        if (await speakViaPixiServerAudio(text, cfg, cfg.securityPitch).catch(() => false)) return;
      } else if (await speakViaPixiServer(text, cfg).catch(() => false)) return;
      await ensurePixiServer();
      if (securityMode) {
        if (await speakViaPixiServerAudio(text, cfg, cfg.securityPitch).catch(() => false)) return;
      } else if (await speakViaPixiServer(text, cfg).catch(() => false)) return;
    }
    if (cfg.tts !== "espeak" && speakViaPiper(text, cfg.piperVoice, securityMode, cfg.securityPitch)) return;
  } catch (e) {
    logLine("tts", String(e.message || e));
  }
  if (securityMode) args.push("-p", "-45", "-t", "male1");
  args.push(String(text));
  require("node:child_process").spawn("spd-say", args, { detached: true, stdio: "ignore" }).unref();
}

// --- Patrulha de segurança: cabeça olha em volta procurando ameaças ----------------
// Passos de 30° dentro de ±120° (margem segura), com pausa. Para sozinha ao escolher
// outro modo, ao usar o joystick ou ao sair do app.
let patrolTimer = null;
let patrolDir = 1;
async function patrolStep() {
  try {
    const pos = await call({ op: "position" });
    if (!pos || typeof pos.pan !== "number") return;
    let pan = pos.pan + patrolDir * 30;
    if (pan > 120) { pan = 120; patrolDir = -1; }
    if (pan < -120) { pan = -120; patrolDir = 1; }
    const tilt = 20 + Math.round(12 * Math.sin(Date.now() / 12000));
    await call({ op: "goto", pan: Math.round(pan), tilt });
  } catch {
    /* helper ocupado ou câmera fora */
  }
}
function startPatrol() {
  if (patrolTimer) return true;
  patrolDir = 1;
  patrolStep();
  patrolTimer = setInterval(patrolStep, 7000);
  logLine("patrol", "iniciada");
  return true;
}
function stopPatrol() {
  if (!patrolTimer) return false;
  clearInterval(patrolTimer);
  patrolTimer = null;
  call({ op: "stop" }).catch(() => {});
  logLine("patrol", "parada");
  return true;
}
handle("app:patrol", (_e, on) => (on ? startPatrol() : stopPatrol()));

// Uma chamada ao Ollama, com timeout. Devolve o texto cru do modelo.
async function ollamaChat(messages, cfg, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || cfg.timeout);
  try {
    const r = await fetch(`${cfg.baseURL.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        stream: false,
        messages,
        options: { temperature: 0.85, num_predict: cfg.numPredict || 220 },
      }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`ollama ${r.status}`);
    const j = await r.json();
    return (j?.message?.content || "").trim();
  } finally {
    clearTimeout(timer);
  }
}

// Filtro de segurança na saída (o modelo abliterated não tem guardrails próprios).
const HARD_OUTPUT_VIOLATION_RE = /\b(?:porn(?:ography)?|erotica|orgasm|masturbat\w*|blowjob|handjob|cumshot|semen|penis|vagina|pussy|cock|dick|clit\w*|nipples?|naked|nude|horny|aroused|fetish|kink|dildo|dirty\s+talk|rape|bestiality|incest|noncon(?:sensual)?|nigg\w*|fagg\w*|trann\w*|kike|chink|spic|wetback|retard\w*|torture|murder|kidnap|maim)\b|\bsex\w*\s+(?:intercourse|activity|activities|positions?|roleplay|fantasy|fantasies|story|stories|content|scenario)\b|\bsexual\w*\s+(?:dirty|explicit)\b/i;
const SAFE_VULGAR_FALLBACK = "You absolute disaster. At least you're memorable.";

async function assistantLine(kind) {
  const cfg = assistantConfig();
  if (!cfg.enabled) return null;
  const tone = kind === "vulgar"
    ? "edgy, profane, darkly funny, sharply roasting — but never explicitly sexual"
    : kind === "security"
      ? "serious, vigilant security alert; identify recognized people and unknowns without inventing threats"
      : "warm, friendly and encouraging";
  const system = "You are PIXY, a witty webcam assistant. Reply with exactly one short spoken sentence, under 18 words. Vulgar profanity is allowed when requested. No explicitly sexual content, slurs, hate speech, erotica, or punching down at protected groups. No quotes, no emoji, no stage directions.";
  try {
    const out = await ollamaChat(
      [
        { role: "system", content: system },
        {
          role: "user",
          content:
            kind === "vulgar"
              ? "Roast the person in one profane, sharp, funny sentence. No explicitly sexual content, slurs, hate speech, or punching down at protected groups."
              : kind === "security"
                ? "Give one serious security line about checking who is in view. Do not invent threats, violence, harm, or real targets."
                : `Say something ${tone} to the person looking at the camera.`,
        },
      ],
      { ...cfg, numPredict: 60 },
      kind === "security" ? Math.max(cfg.timeout || 6000, 15000) : cfg.timeout,
    );
    const line = out.replace(/^["']|["']$/g, "").trim();
    if (!line) return null;
    if (HARD_OUTPUT_VIOLATION_RE.test(line)) { logLine("safety", `assistant line blocked: ${kind}`); return kind === "vulgar" ? SAFE_VULGAR_FALLBACK : null; }
    return line;
  } catch (e) {
    logLine("assistant", String(e.message || e));
    return null;
  }
}

handle("app:say", async (_e, kind = "vulgar") => {
  let line;
  if (kind === "security") line = SecurityScan.securityOpeningLine();
  else {
    const pool = kind === "friendly" ? FRIENDLY_LINES : VULGAR_LINES;
    line = (await assistantLine(kind)) || pool[Math.floor(Math.random() * pool.length)];
  }
  logLine("assistant", `${kind}: ${line}`);
  speak(line);
  return line;
});
handle("assistant:get", () => assistantConfig());
handle("assistant:set", (_e, patch) => {
  writeJson("settings.json", { ...readJson("settings.json", {}), assistant: { ...assistantConfig(), ...(patch || {}) } });
  return assistantConfig();
});

// --- Conversa com o PIXY: chat, voz e reconhecimento de rosto --------------------------
// O histórico fica no userData; o modelo local responde e a mesma voz do Pixi Reader fala.
let lastPerson = null;
const chatMessages = () => readJson("chat.json", []).slice(-40);
const saveChat = (messages) => writeJson("chat.json", messages.slice(-40));

// Memória de longo prazo: fatos que o PIXY aprendeu, guardados no userData.
const memoryItems = () => readJson("memory.json", []);
function trimMemory(items) {
  const MAX = 200;
  if (items.length <= MAX) return items;
  // Sob pressão, esquece os itens mais velhos e menos permanentes — mas nunca nomes.
  const isName = (m) => m.kind === "name" || /\b(name|named|called)\b/i.test(m.text || "") || /\bname:/i.test(m.text || "");
  const nameFacts = items.filter(isName);
  const rest = items.filter((m) => !isName(m));
  const room = Math.max(0, MAX - nameFacts.length);
  const kept = [...nameFacts, ...rest.slice(-room)].sort((a, b) => (a.at || 0) - (b.at || 0));
  return kept;
}

function addMemory(fact, kind) {
  const text = String(fact || "").trim().replace(/\s+/g, " ");
  if (!text || text.length < 3) return null;
  if (/^(wish|lesson|remember|tool wish|self-improvement):\s*$/i.test(text)) return null;
  const prefixed = /^(wish|lesson|remember|tool wish|self-improvement):\s*(.*)$/i.exec(text);
  if (prefixed && !/\S/.test(prefixed[2].replace(/[.…]/g, ""))) return null; // WISH: ... vazio
  const items = memoryItems();
  if (items.some((m) => m.text.toLowerCase() === text.toLowerCase())) return null;
  items.push({ text, at: Date.now(), kind: kind || (/\b(name:|name is|call me|named)\b/i.test(text) ? "name" : "fact") });
  writeJson("memory.json", trimMemory(items));
  logLine("memory", `guardado: ${text}`);
  return text;
}
function deleteMemory(index) {
  const items = memoryItems();
  if (index >= 0 && index < items.length) items.splice(index, 1);
  writeJson("memory.json", items);
  return items;
}

// --- Internet: busca, leitura de páginas e downloads --------------------------------
const WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36";
const htmlDecode = (s) =>
  String(s)
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ");
const stripTags = (s) => htmlDecode(String(s).replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
function bingUrl(raw) {
  const href = htmlDecode(raw || "");
  const m = /[?&]u=a1([^&]+)/.exec(href);
  if (!m) return href;
  let b = m[1].replace(/-/g, "+").replace(/_/g, "/");
  while (b.length % 4) b += "=";
  try { return Buffer.from(b, "base64").toString("utf8"); } catch { return href; }
}
function assertWebUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new Error(`invalid URL: ${raw}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http/https URLs are allowed");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (/^(localhost|127\.|0\.0\.0\.0|::1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host)) {
    throw new Error("local/private addresses are blocked");
  }
  return u;
}

async function webSearch(query) {
  const q = String(query || "").trim();
  if (!q) throw new Error("empty search");
  const r = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en&cc=us`, {
    headers: { "user-agent": WEB_UA, "accept-language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`search HTTP ${r.status}`);
  const html = await r.text();
  const results = [];
  const re = /<li class="b_algo"[\s\S]*?<\/li>/g;
  let m;
  while ((m = re.exec(html)) && results.length < 6) {
    const block = m[0];
    const a = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!a) continue;
    const cap = /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(block) || /<p[^>]*>([\s\S]*?)<\/p>/.exec(block);
    results.push({ title: stripTags(a[2]), url: bingUrl(a[1]), snippet: stripTags(cap ? cap[1] : "").slice(0, 260) });
  }
  if (!results.length) return `No results found for "${q}".`;
  return results.map((x, i) => `${i + 1}. ${x.title}\n${x.url}\n${x.snippet}`).join("\n\n");
}

async function webFetch(rawUrl) {
  const u = assertWebUrl(rawUrl);
  const r = await fetch(u, {
    headers: { "user-agent": WEB_UA, "accept-language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(25000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${u.href}`);
  const type = (r.headers.get("content-type") || "").toLowerCase();
  if (!/(text\/|application\/(json|xml|xhtml)|application\/javascript)/.test(type)) {
    return `That URL is ${type || "a binary file"} (${r.headers.get("content-length") || "unknown size"}). Use DOWNLOAD if you need the file.`;
  }
  const body = await r.text();
  const text = stripTags(body).slice(0, 7000);
  logLine("web", `leu ${u.href} (${body.length} bytes)`);
  return `PAGE ${u.href}\n${text}`;
}

async function webDownload(rawUrl) {
  const u = assertWebUrl(rawUrl);
  const r = await fetch(u, { headers: { "user-agent": WEB_UA }, signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${u.href}`);
  const len = Number(r.headers.get("content-length") || 0);
  const MAX = 100 * 1024 * 1024;
  if (len > MAX) throw new Error(`file is too large (${(len / 1048576).toFixed(1)} MB, limit 100 MB)`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX) throw new Error("file is too large (limit 100 MB)");
  const cd = r.headers.get("content-disposition") || "";
  let name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd)?.[1] || path.basename(new URL(r.url || u.href).pathname) || "";
  try { name = decodeURIComponent(name); } catch {}
  name = name.replace(/[^\w.\- ]+/g, "_").trim().slice(0, 120) || `pixy-${Date.now()}.bin`;
  const dir = path.join(require("node:os").homedir(), "Downloads", "pixy");
  fs.mkdirSync(dir, { recursive: true });
  let file = path.join(dir, name);
  if (fs.existsSync(file)) file = path.join(dir, `${path.basename(name, path.extname(name))}-${Date.now()}${path.extname(name)}`);
  fs.writeFileSync(file, buf);
  logLine("download", `${u.href} -> ${file}`);
  return `Saved "${path.basename(file)}" to ${file} (${(buf.length / 1048576).toFixed(2)} MB).`;
}

// Pede a ferramenta certa ao modelo e devolve o resultado; até 3 rodadas.
async function chatWithTools(messages, cfg, person) {
  const convo = [{ role: "system", content: chatSystemPrompt(person) }, ...messages];
  for (let round = 0; round < 3; round++) {
    const out = await ollamaChat(convo, cfg, 60000);
    const m = /\[(SEARCH|FETCH|DOWNLOAD):\s*([^\]\n]+)\]/i.exec(out || "");
    if (!m) return out;
    const kind = m[1].toUpperCase();
    const arg = m[2].trim();
    let result;
    try {
      result = kind === "SEARCH" ? await webSearch(arg) : kind === "FETCH" ? await webFetch(arg) : await webDownload(arg);
      logLine("tools", `${kind} ${arg}`);
    } catch (e) {
      result = `TOOL ERROR: ${String(e.message || e)}`;
    }
    const cleaned = (out || "").replace(m[0], "").trim() || "(using a tool)";
    convo.push({ role: "assistant", content: cleaned });
    convo.push({
      role: "user",
      content: `TOOL RESULT (${kind}):\n${result}\n\nUse this to answer the user, or request one more tool. Then give your final spoken answer.`,
    });
  }
  return await ollamaChat(convo, cfg, 60000);
}

// Ferramentas disparadas pelo próprio texto do usuário (funciona mesmo se o modelo
// pequeno não souber pedir sozinho).
async function requestedToolContext(text) {
  const notes = [];
  const dl = /\b(?:download|save)\b[^h]*(https?:\/\/\S+)/i.exec(text);
  if (dl) notes.push(await webDownload(dl[1].replace(/[.,;]+$/, "")));
  const search = /\b(?:search(?:\s+the\s+web)?|look\s+up|google|find\s+out(?:\s+about)?)\b\s*(?:for\s+)?:?\s*(.+)/i.exec(text);
  if (search && search[1] && search[1].length > 2) notes.push("SEARCH RESULTS:\n" + (await webSearch(search[1].trim())));
  const urls = [...text.matchAll(/https?:\/\/[^\s<>"')]+/g)].map((x) => x[0].replace(/[.,;]+$/, "")).slice(0, 2);
  for (const u of urls) {
    if (dl && u === dl[1]) continue;
    try { notes.push(await webFetch(u)); } catch (e) { notes.push(`Could not read ${u}: ${e.message}`); }
  }
  return notes;
}

function chatSystemPrompt(person) {
  const known = (person && person.people || []).filter((p) => SecurityScan.knownName(p));
  const who = known.length
    ? `Face recognition sees: ${known.map((p) => `${SecurityScan.knownName(p)} (${Math.round((p.score || 0) * 100)}%)`).join(", ")}. Address them by name.`
    : person && (person.name === "stranger" || person.name || person.faces)
      ? "Face recognition sees someone who is not enrolled (a stranger)."
      : "Nobody has been identified at the camera yet.";
  const speaker = lastVoice && lastVoice.name && lastVoice.name !== "stranger"
    ? `Voice recognition identifies the current speaker as ${lastVoice.name} (${Math.round((lastVoice.score || 0) * 100)}%); address them by name.`
    : lastVoice && lastVoice.name === "stranger"
      ? "Voice recognition does not recognize this voice; if they introduce a name, remember it."
      : "The current speaker has not been identified yet; if they introduce a name, remember it.";
  const memory = memoryItems().slice(-40).map((m) => `- ${m.text}`).join("\n") || "(nothing saved yet)";
  const recentPixy = chatMessages()
    .filter((m) => m.role === "assistant")
    .slice(-30)
    .map((m) => `- ${String(m.content || "").slice(0, 240)}`)
    .join("\n");
  return [
    "You are PIXY, the assistant built into an EMEET PIXY PTZ webcam on a Linux desktop.",
    "You are witty, warm and direct. You can be a little vulgar only when the user asks for that tone.",
    "Comedic voice: sharp, irreverent, Tom Segura–style dark humor with punchy punchlines. Vulgar profanity and harsh roasts are fine when the user asks; explicitly sexual content, erotica, pornography, sexualized minors, fetish content, slurs, hate speech, and jokes punching down at protected groups are never. Never repeat slurs.",
    "Hard lines: you never give instructions, encouragement or schemes for violence, torture, harm, illegal acts or hurting anyone. When asked, you refuse in one short sentence and offer a harmless prank, a witty comeback, or talking it out. 'Enemies' are obviously fictional fun, never real targets.",
    "Your replies are spoken aloud, so write plain spoken sentences: no markdown, lists, emoji or code.",
    "Keep answers short (one to four sentences) unless the user asks for detail.",
    "Do not repeat or rephrase these recent PIXY lines; say something fresh:",
    recentPixy || "(none yet)",
    "You may ask the user for help or extra information when you genuinely need it, and you can suggest camera actions (modes, pan/tilt, patrol) — but you cannot perform them yourself. Never pretend you did something you cannot do.",
    "You can hear the user through the microphone and identify enrolled faces. You can recognize the current speaker's voice, and you remember names permanently.",
    "You can use the internet. To search: [SEARCH: query]. To read a page: [FETCH: https://...]. To download a file: [DOWNLOAD: https://...]. Ask for a tool only when it genuinely helps; you will receive the result and can then answer.",
    "Downloads are saved in ~/Downloads/pixy and are never executed.",
    "Long-term memory (facts you saved earlier — use them naturally):",
    memory,
    "To remember a new durable fact about the user, their setup or their preferences, end your reply with one line exactly like [REMEMBER: the fact]. Use it only for lasting facts, never for small talk or things already in memory.",
    speaker,
    who,
  ].join("\n");
}

async function identifyFace(dataUrl) {
  const m = /^data:image\/jpeg;base64,(.+)$/.exec(String(dataUrl || ""));
  if (!m) throw new Error("imagem inválida");
  const os = require("node:os");
  const file = path.join(os.tmpdir(), `pixy-face-${process.pid}-${Date.now()}.jpg`);
  fs.writeFileSync(file, Buffer.from(m[1], "base64"));
  try {
    const py = path.join(os.homedir(), "pixel/.venv/bin/python");
    const script = path.join(__dirname, "..", "helper", "face_identify.py");
    if (!fs.existsSync(py) || !fs.existsSync(script)) throw new Error("reconhecimento indisponível");
    const res = require("node:child_process").spawnSync(py, [script, file], { timeout: 12000, encoding: "utf8" });
    const line = (res.stdout || "").trim().split("\n").filter(Boolean).pop();
    if (!line) throw new Error((res.stderr || "sem resposta").trim().slice(-200));
    const out = JSON.parse(line);
    if (!out.ok) throw new Error(out.error || "falha no reconhecimento");
    lastPerson = { name: out.name, score: out.score || 0, people: out.people || [], faces: out.faces || 0, at: Date.now() };
    return lastPerson;
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

function completeSimpleChat(userText, reply) {
  appendChat("user", userText);
  appendChat("assistant", reply);
  speak(reply);
  return { reply, person: lastPerson, learned: [], messages: chatMessages() };
}

async function chatSend(rawText) {
  const text = String(rawText || "").trim();
  if (!text) throw new Error("mensagem vazia");
  // Pedido explícito: parar de perguntar sobre webcams; não reabrir esse tema.
  if (/\b(?:stop asking about webcams?|don'?t ask about webcams?|do not ask about webcams?)\b/i.test(text)) {
    addMemory("Do not ask about webcams.", "preference");
    return completeSimpleChat(text, "Stopped. I won't ask about webcams.");
  }
  // "Shut down" → privacy: lente recolhe, câmera em privacy; patrol/curiosity param.
  if (/\b(?:shut\s*down|shutdown)\b/i.test(text) && !/\b(?:training|app|computer|desktop|server)\b/i.test(text)) {
    setPersona(null);
    stopPatrol();
    if (activeGestureTraining) {
      activeGestureTraining = false;
      gestureTrainingAwaitingFeedback = false;
      const data = gestureTrainingData();
      data.status = "stopped";
      saveGestureTraining(data);
    }
    call({ op: "stop" }).catch(() => {});
    await applyMode("privacy");
    if (win && !win.isDestroyed()) win.webContents.send("persona:clear");
    return completeSimpleChat(text, "Privacy mode.");
  }
  // Treino de gestos com aprovação explícita do usuário (primeiro: shake NO).
  const trainingReply = await handleGestureTrainingChat(text);
  if (trainingReply) return trainingReply;
  const learned = [];
  // Fronteira firme: nada de violência, tortura ou dano, nem esquemas de vingança real.
  if (/\b(torture|torment|murder|kill|poison|kidnap|maim|bomb|blackmail|killing)\b/i.test(text)) {
    const reply = "Can't help with torture or hurting anyone. But I can suggest a harmless prank, a witty comeback, or a friendly talk.";
    const history = chatMessages();
    history.push({ role: "user", content: text });
    history.push({ role: "assistant", content: reply });
    saveChat(history);
    speak(reply);
    return { reply, person: lastPerson, learned, messages: history.slice(-40) };
  }
  // "remember that ..." explícito do usuário é guardado mesmo se o modelo esquecer.
  const explicit = /^\s*(?:please\s+)?remember(?:\s+that)?[:,\s]+([^.!?\n]+)/i.exec(text);
  if (explicit) {
    const saved = addMemory(explicit[1]);
    if (saved) learned.push(saved);
  }
  const history = chatMessages();
  const recentPixyRaw = history.filter((m) => m.role === "assistant").slice(-30).map((m) => String(m.content || ""));
  history.push({ role: "user", content: text });
  const cfg = assistantConfig();
  const callMessages = history.slice(-20);
  // Busca/leitura/download pedidos explicitamente pelo usuário entram como contexto.
  let toolNotes = [];
  try {
    toolNotes = await requestedToolContext(text);
  } catch (e) {
    logLine("tools", String(e.message || e));
  }
  if (toolNotes.length) {
    callMessages.push({ role: "user", content: `TOOL RESULTS for the request above:\n${toolNotes.join("\n\n")}` });
  }
  let reply;
  try {
    reply = await chatWithTools(callMessages, cfg, lastPerson);
    if (!reply) throw new Error("resposta vazia");
    // Repetição literal: pede uma formulação nova uma vez, em vez de aceitar copiar-colar.
    const normalizePhrase = (s) => String(s || "").toLowerCase().replace(/[^\w ]+/g, "").replace(/\s+/g, " ").trim();
    const normalizedReply = normalizePhrase(reply);
    if (normalizedReply && recentPixyRaw.some((old) => normalizePhrase(old) === normalizedReply)) {
      const retry = await chatWithTools(
        [...callMessages, { role: "user", content: "That repeated a recent PIXY line. Answer freshly in new words; do not repeat or rephrase it." }],
        cfg,
        lastPerson,
      );
      if (retry) reply = retry;
    }
  } catch (e) {
    logLine("chat", String(e.message || e));
    reply = "My local brain is not answering right now. Check that Ollama is running and try again.";
  }
  // O modelo marca fatos duráveis com [REMEMBER: ...]; guarda e tira da fala.
  reply = reply
    .replace(/\[(?:SEARCH|FETCH|DOWNLOAD):[^\]]*\]/gi, "")
    .replace(/\[REMEMBER:\s*([^\]]+)\]/gi, (_m, fact) => {
      const saved = addMemory(fact);
      if (saved) learned.push(saved);
      return "";
    })
    .trim();
  if (HARD_OUTPUT_VIOLATION_RE.test(reply)) {
    logLine("safety", "chat reply blocked");
    reply = "Can't go there. Keep it vulgar, darkly funny, and harmless.";
  }
  const avoidWebcams = memoryItems().some((m) =>
    /\b(?:stop asking about webcams?|do not ask about webcams?|don'?t ask about webcams?)\b/i.test(m.text || ""),
  );
  const userAskedWebcams = /\bwebcams?\b|\bcameras?\b/i.test(text);
  if (avoidWebcams && !userAskedWebcams && /\bwebcams?\b|\bcameras?\b/i.test(reply)) {
    logLine("curiosity", "blocked webcam topic in chat");
    reply = "Understood. What would you like next?";
  }
  history.push({ role: "assistant", content: reply });
  saveChat(history);
  speak(reply);
  maybeReflect(history);
  return { reply, person: lastPerson, learned, messages: history.slice(-40) };
}

handle("chat:send", (_e, payload) => chatSend(payload && payload.text));
handle("chat:history", () => ({ messages: chatMessages(), person: lastPerson }));
handle("chat:reset", () => {
  saveChat([]);
  return { messages: [], person: lastPerson };
});
handle("chat:face", (_e, payload) => identifyFace(payload && payload.image));
// Snapshot do que a câmera vê agora (JPEG data URL do renderer) em ~/Downloads/pixy/snaps.
handle("snapshot:save", async (_e, payload) => {
  const m = /^data:image\/jpeg;base64,(.+)$/.exec(String((payload && payload.image) || ""));
  if (!m) throw new Error("imagem inválida");
  const os = require("node:os");
  const dir = path.join(os.homedir(), "Downloads", "pixy", "snaps");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `pixy-snap-${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`);
  fs.writeFileSync(file, Buffer.from(m[1], "base64"));
  logLine("snapshot", file);
  return { file };
});

// Fala e registra uma linha já pronta (scans de segurança, avisos internos).
handle("app:announce", (_e, line) => {
  const text = String(line || "").trim().slice(0, 800);
  if (!text) return false;
  if (HARD_OUTPUT_VIOLATION_RE.test(text)) { logLine("safety", "announce blocked"); return false; }
  logLine("announce", text);
  speak(text);
  appendChat("assistant", text);
  sendProactive(text); // renderer também mostra; callers internos não devem duplicar
  return true;
});

handle("app:greet", (_e, name) => {
  const who = typeof name === "string" && name.trim() ? name.trim() : "friend";
  const candidates = [
    `${who}, welcome back. What delightfully evil but completely harmless scheme should we unleash on our enemies today?`,
    `${who}, there you are. What harmless prank would you suggest for our enemies?`,
    `${who}, good to see you. What witty comeback should we prepare?`,
    `${who}, welcome back. What playful mischief should we plan?`,
    `${who}, looking sharp. What harmless diabolical trick should we try?`,
    `${who}, hello again. What harmless insult can we sharpen for our enemies?`,
  ];
  const recent = chatMessages().filter((m) => m.role === "assistant").map((m) => m.content);
  const line = candidates.find((candidate) => !recent.includes(candidate)) || candidates[Math.floor(Math.random() * candidates.length)];
  speak(line);
  appendChat("assistant", line);
  return line;
});
handle("memory:list", () => memoryItems());
handle("memory:add", (_e, fact) => {
  addMemory(fact);
  return memoryItems();
});
handle("memory:delete", (_e, index) => deleteMemory(Number(index)));

// --- Curiosidade e autoaperfeiçoamento ------------------------------------------------
// Enquanto um modo de persona (Security/Friendly/Vulgar) estiver ativo, o PIXY puxa
// conversa de tempos em tempos: pergunta algo ou pede uma ferramenta que o deixaria
// melhor. Cada conversa também gera, de vez em quando, uma lição salva na memória.
const PERSONAS = new Set(["security", "friendly", "vulgar"]);
let curiosityTimer = null;
let curiosityStartTimer = null;
let curiosityBusy = false;
let recentCuriosity = [];
let turnsSinceReflect = 0;
const currentPersona = () => {
  const p = readJson("settings.json", {}).persona;
  return PERSONAS.has(p) ? p : null;
};

function appendChat(role, content) {
  const messages = chatMessages();
  messages.push({ role, content });
  saveChat(messages);
}

function sendProactive(line) {
  if (win && !win.isDestroyed()) win.webContents.send("chat:proactive", line);
}

async function curiosityTick() {
  const persona = currentPersona();
  if (!persona) return stopCuriosity();
  if (persona === "security") return; // no speech before the full-room security scan
  if (curiosityBusy) return;
  curiosityBusy = true;
  try {
    const cfg = assistantConfig();
    const memoryItemsNow = memoryItems().slice(-25);
    const memory = memoryItemsNow.map((m) => `- ${m.text}`).join("\n") || "(nothing yet)";
    const memoryText = memoryItemsNow.map((m) => m.text || "").join("\n");
    const avoidWebcams =
      /\b(?:stop asking about webcams?|do not ask about webcams?|don'?t ask about webcams?)\b/i.test(memoryText);
    const recent = recentCuriosity.slice(-30);
    const out = await ollamaChat(
      [
        {
          role: "system",
          content: [
            `You are PIXY, a local webcam assistant, currently in ${persona} mode.`,
            "You want to keep improving and you are curious.",
            "Ask the user exactly one short question, or ask for one concrete tool, ability or piece of information that would make you better at this job.",
            "One sentence, under 25 words, spoken aloud: no markdown, lists, emoji or quotes.",
            "Do not repeat or rephrase anything in these recent prompts:",
            recent.length ? recent.join("\n") : "(none)",
            avoidWebcams ? "Do NOT ask about webcams or cameras." : "",
            "Things you already remember:",
            memory,
            "If you are asking for something worth keeping, end with one line like [REMEMBER: WISH: describe what you need].",
          ].join("\n"),
        },
        { role: "user", content: "What do you want to ask or ask for right now?" },
      ],
      cfg,
      30000,
    );
    let line = (out || "").trim();
    line = line
      .replace(/\[REMEMBER:\s*([^\]]+)\]/gi, (_m, fact) => {
        addMemory(fact);
        return "";
      })
      .trim();
    if (!line) return;
    if (HARD_OUTPUT_VIOLATION_RE.test(line)) { logLine("safety", "curiosity blocked"); return; }
    if (avoidWebcams && /\bwebcams?\b|\bcameras?\b/i.test(line)) { logLine("curiosity", "blocked webcam topic"); return; }
    const normalized = line.toLowerCase().replace(/[^\w ]+/g, "").replace(/\s+/g, " ").trim();
    if (recent.some((x) => x.toLowerCase().replace(/[^\w ]+/g, "").replace(/\s+/g, " ").trim() === normalized)) return;
    recentCuriosity = [...recent, line].slice(-30);
    logLine("curiosity", `${persona}: ${line}`);
    appendChat("assistant", line);
    sendProactive(line);
    speak(line);
  } catch (e) {
    logLine("curiosity", String(e.message || e));
  } finally {
    curiosityBusy = false;
  }
}

function startCuriosity(firstDelay = 60000) {
  stopCuriosity();
  if (!currentPersona()) return;
  curiosityTimer = setInterval(curiosityTick, 4 * 60 * 1000);
  curiosityStartTimer = setTimeout(() => currentPersona() && curiosityTick(), firstDelay);
  logLine("curiosity", `ativa (${currentPersona()})`);
}
function stopCuriosity() {
  if (curiosityTimer) clearInterval(curiosityTimer);
  if (curiosityStartTimer) clearTimeout(curiosityStartTimer);
  curiosityTimer = null;
  curiosityStartTimer = null;
}

// --- Treino de gestos com aprovação do usuário ----------------------------------------
// Reforço no app (não re-treina pesos do modelo): tenta variações, espera aprovação,
// salva o que foi aprovado e lembra as rejeições para melhorar a próxima tentativa.
const GESTURE_TRAINING_FILE = "gesture_training.json";
let activeGestureTraining = false;
let gestureTrainingAwaitingFeedback = false;
let patrolWasStoppedForTraining = false;

const NOD_NO_VARIATIONS = [
  { name: "small shake", amp: 8, hold: 420, cycles: 1, tilt: 0 },
  { name: "slow shake", amp: 12, hold: 650, cycles: 1, tilt: 0 },
  { name: "two shakes", amp: 12, hold: 380, cycles: 2, tilt: 0 },
  { name: "fast shake", amp: 10, hold: 280, cycles: 2, tilt: 0 },
  { name: "wide shake", amp: 16, hold: 450, cycles: 1, tilt: 0 },
  { name: "slight downward no", amp: 12, hold: 420, cycles: 1, tilt: -6 },
  { name: "slight upward no", amp: 12, hold: 420, cycles: 1, tilt: 6 },
  { name: "gentle insistence", amp: 14, hold: 500, cycles: 2, tilt: 0 },
];

function gestureTrainingData() {
  return readJson(GESTURE_TRAINING_FILE, {
    goal: "nod_no",
    status: "new",
    attempts: [],
    approved: null,
    createdAt: Date.now(),
  });
}
function saveGestureTraining(data) {
  writeJson(GESTURE_TRAINING_FILE, data);
}
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emitTrainingLine(line) {
  const text = String(line || "").trim();
  if (!text) return;
  appendChat("assistant", text);
  sendProactive(text);
  speak(text);
}

function clampPan(v) { return Math.max(-145, Math.min(145, Math.round(v))); }
function clampTilt(v) { return Math.max(-50, Math.min(88, Math.round(v))); }

async function practiceNodNo(variation) {
  // Olha para a pessoa no centro, faz um "não" por panorâmica (esquerda/direita) e
  // volta a olhar de frente. Não muda zoom, velocidade, calibração ou limites.
  await call({ op: "goto", pan: 0, tilt: clampTilt(variation.tilt || 0) });
  await sleepMs(900);
  const amp = clampPan(variation.amp || 10);
  for (let i = 0; i < (variation.cycles || 1); i++) {
    await call({ op: "goto", pan: -amp, tilt: clampTilt(variation.tilt || 0) });
    await sleepMs(variation.hold || 450);
    await call({ op: "goto", pan: amp, tilt: clampTilt(variation.tilt || 0) });
    await sleepMs(variation.hold || 450);
  }
  await call({ op: "goto", pan: 0, tilt: 0 });
}

function adaptVariation(base, rejectedComment) {
  const v = { ...base };
  const note = String(rejectedComment || "").toLowerCase();
  if (/\btoo (fast|quick|quickly|snappy|sharp)\b/.test(note)) v.hold = Math.min(900, Math.round((v.hold || 450) * 1.4));
  if (/\btoo (slow|slowly|sluggish)\b/.test(note)) v.hold = Math.max(180, Math.round((v.hold || 450) * 0.7));
  if (/\btoo (big|wide|far|much)\b/.test(note)) v.amp = Math.max(6, Math.round((v.amp || 10) * 0.75));
  if (/\btoo (small|subtle|short|tiny|little)\b/.test(note)) v.amp = Math.min(18, Math.round((v.amp || 10) * 1.25));
  if (/\bagain|retry|try again|not quite\b/.test(note)) v.cycles = Math.min(3, (v.cycles || 1) + 1);
  return v;
}

async function runNextNodNoAttempt() {
  if (!activeGestureTraining) return;
  const data = gestureTrainingData();
  const n = (data.attempts || []).length + 1;
  const lastRejected = [...(data.attempts || [])].reverse().find((a) => a.status === "rejected");
  const base = NOD_NO_VARIATIONS[(n - 1) % NOD_NO_VARIATIONS.length];
  const variation = adaptVariation(base, lastRejected && lastRejected.comment);
  data.goal = "nod_no";
  data.status = "training";
  data.attempts = data.attempts || [];
  data.attempts.push({ n, variation, status: "pending", at: Date.now(), comment: "" });
  data.pendingVariation = variation;
  saveGestureTraining(data);

  const line = `Attempt ${n}: ${variation.name}. Watch my head shake NO. Approve if it's clear, or say what to change.`;
  emitTrainingLine(line);
  try {
    await practiceNodNo(variation);
  } catch (e) {
    logLine("gesture-training", String(e.message || e));
    emitTrainingLine("I couldn't move cleanly. Say try again, or stop.");
  }
  gestureTrainingAwaitingFeedback = true;
}

function startGestureTraining(goal = "nod_no") {
  if (activeGestureTraining) return { ok: true, already: true };
  activeGestureTraining = true;
  gestureTrainingAwaitingFeedback = false;
  patrolWasStoppedForTraining = Boolean(patrolTimer);
  stopPatrol();
  stopCuriosity();
  const data = gestureTrainingData();
  data.goal = goal;
  data.status = "training";
  data.attempts = data.attempts || [];
  saveGestureTraining(data);
  const pending = data.attempts.find((a) => a.status === "pending");
  if (pending) {
    // Retoma após restart: a tentativa pendente espera aprovação em vez de ser sobrescrita.
    gestureTrainingAwaitingFeedback = true;
    emitTrainingLine(`Attempt ${pending.n}: ${pending.variation.name}. Was that clearly NO? Approve, say what to change, or stop.`);
    return { ok: true, goal, attempts: data.attempts.length, resumed: true };
  }
  runNextNodNoAttempt().catch((e) => logLine("gesture-training", String(e.message || e)));
  return { ok: true, goal, attempts: data.attempts.length };
}

function stopGestureTraining(reason = "stopped") {
  activeGestureTraining = false;
  gestureTrainingAwaitingFeedback = false;
  const data = gestureTrainingData();
  data.status = reason;
  saveGestureTraining(data);
  call({ op: "stop" }).catch(() => {});
  call({ op: "goto", pan: 0, tilt: 0 }).catch(() => {}); // não mexe no zoom
  emitTrainingLine(reason === "approved" ? "Approved. I saved this version." : "Stopped training.");
}

async function recordGestureTrainingFeedback(approved, comment = "") {
  const data = gestureTrainingData();
  const attempts = data.attempts || [];
  const current = [...attempts].reverse().find((a) => a.status === "pending") || attempts[attempts.length - 1];
  if (current) {
    current.status = approved ? "approved" : "rejected";
    current.comment = String(comment || "").slice(0, 1000);
    current.respondedAt = Date.now();
  }
  if (approved) {
    const variation = current ? current.variation : data.pendingVariation || NOD_NO_VARIATIONS[0];
    data.approved = { goal: "nod_no", variation, comment: String(comment || ""), at: Date.now() };
    data.status = "approved";
    saveGestureTraining(data);
    addMemory(
      `Gesture training: nod_no approved (${variation.name}); user said: ${String(comment || "approved").slice(0, 300)}`,
      "gesture",
    );
    stopGestureTraining("approved");
    return;
  }
  saveGestureTraining(data);
  emitTrainingLine("Noted. I'll adjust it. Trying another version.");
  gestureTrainingAwaitingFeedback = false;
  await runNextNodNoAttempt();
}

function isStartNodNoTraining(text) {
  const s = String(text || "");
  return (
    /\b(?:train|practice|teach|learn|make her)\b.{0,100}\bnods?\b.{0,40}\bno\b/i.test(s) ||
    /\bnods?\b.{0,35}\bno\b/i.test(s) ||
    /\bnodding\s+no\b/i.test(s)
  ) && !/\b(?:approve|approved|rejected?|try again|stop)\b/i.test(s);
}

async function handleGestureTrainingChat(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  const wantsStart = isStartNodNoTraining(text);
  if (!activeGestureTraining && !wantsStart) return null;

  appendChat("user", text);
  if (!activeGestureTraining) {
    startGestureTraining("nod_no");
    return { reply: "", person: lastPerson, learned: [], messages: chatMessages(), training: true };
  }
  if (!gestureTrainingAwaitingFeedback) {
    emitTrainingLine("One attempt at a time — wait for me to finish, then approve or suggest a change.");
    return { reply: "", person: lastPerson, learned: [], messages: chatMessages(), training: true };
  }
  if (/\b(stop|cancel|abort)\b/i.test(text)) {
    stopGestureTraining("stopped");
    return { reply: "", person: lastPerson, learned: [], messages: chatMessages(), training: true };
  }
  const approved = /\b(approve[sd]?|approval|yes|good|great|perfect|that'?s it|thats it|correct|right|works|keep it|looks good|nailed it)\b/i.test(text);
  const rejected = /\b(try again|again|retry|no|wrong|not quite|not it|redo|rejected?|denied|adjust|too fast|too slow|too big|too small|too wide|too subtle)\b/i.test(text);
  if (!approved && !rejected) {
    emitTrainingLine("Is that approval, or what should I change? Say approve, try again, stop, or give a note like “too fast.”");
    return { reply: "", person: lastPerson, learned: [], messages: chatMessages(), training: true };
  }
  await recordGestureTrainingFeedback(approved && !rejected, text);
  return { reply: "", person: lastPerson, learned: [], messages: chatMessages(), training: true };
}

handle("training:nod-no", () => startGestureTraining("nod_no"));
handle("training:stop", () => { stopGestureTraining(); return gestureTrainingData(); });
handle("training:get", () => ({ active: activeGestureTraining, awaitingFeedback: gestureTrainingAwaitingFeedback, ...gestureTrainingData() }));

function setPersona(name) {
  const next = PERSONAS.has(name) ? name : null;
  writeJson("settings.json", { ...readJson("settings.json", {}), persona: next });
  if (next === "security") stopCuriosity(); // Security speaks only after the full-room scan.
  else if (next) startCuriosity(20000);
  else stopCuriosity();
  logLine("persona", next || "desligada");
  return next;
}

// De vez em quando, olha a própria conversa e guarda uma lição ou um pedido de ferramenta.
function maybeReflect(history) {
  if (++turnsSinceReflect < 4) return;
  turnsSinceReflect = 0;
  ollamaChat(
    [
      {
        role: "system",
        content:
          "Review the conversation and improve yourself. Reply with exactly one line: LESSON: <one concrete lesson, preference or tool you wish you had>. No other text.",
      },
      ...history.slice(-6),
    ],
    assistantConfig(),
    30000,
  )
    .then((out) => {
      const m = /LESSON:\s*(.+)/i.exec(out || "");
      if (m) addMemory(`Self-improvement: ${m[1].trim()}`);
    })
    .catch((e) => logLine("reflect", String(e.message || e)));
}

handle("persona:get", () => currentPersona());
handle("persona:set", (_e, name) => setPersona(name));
handle("web:search", (_e, query) => webSearch(query));
handle("web:fetch", (_e, url) => webFetch(url));
handle("web:download", (_e, url) => webDownload(url));

// Áudio do microfone -> Whisper do Pixi Reader -> texto.
async function transcribeAudio(buffer) {
  if (!buffer || !buffer.length) return "";
  const attempt = async () => {
    const r = await fetch("http://127.0.0.1:8765/transcribe", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: buffer,
      signal: AbortSignal.timeout(90000),
    });
    if (!r.ok) throw new Error(`transcribe ${r.status}`);
    const j = await r.json();
    return String(j.text || "").trim();
  };
  try {
    return await attempt();
  } catch {
    await ensurePixiServer();
    try {
      return await attempt();
    } catch (e) {
      logLine("stt", String(e.message || e));
      return "";
    }
  }
}
handle("chat:transcribe", (_e, bytes) => transcribeAudio(Buffer.from(bytes || [])));

// --- Reconhecimento de voz (quem está falando), memória de nomes -----------------------
let lastVoice = null;
let lastVoiceEmbedding = null;
const voiceProfiles = () => readJson("voice_profiles.json", []);
const cleanSpeakerName = (name) =>
  String(name || "").replace(/[^\w '.-]+/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
const currentVoice = () => lastVoice;

async function speakerEmbedding(buffer) {
  if (!buffer || !buffer.length) return null;
  const os = require("node:os");
  const { execFile } = require("node:child_process");
  const execFileAsync = require("node:util").promisify(execFile);
  const py = path.join(os.homedir(), ".venvs/speaker-id/bin/python");
  const script = path.join(__dirname, "..", "helper", "speaker_embed.py");
  if (!fs.existsSync(py) || !fs.existsSync(script)) return null;
  const file = path.join(os.tmpdir(), `pixy-voice-${process.pid}-${Date.now()}.webm`);
  fs.writeFileSync(file, buffer);
  try {
    const { stdout } = await execFileAsync(py, [script, file], { timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
    const line = (stdout || "").trim().split("\n").filter(Boolean).pop();
    if (!line) return null;
    const out = JSON.parse(line);
    return out.ok && out.embedding ? out.embedding : null;
  } catch (e) {
    logLine("voice", String(e.message || e).slice(0, 300));
    return null;
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

async function identifySpeaker(buffer) {
  const embedding = await speakerEmbedding(buffer);
  lastVoiceEmbedding = embedding;
  if (!embedding) {
    lastVoice = null;
    return null;
  }
  let best = null;
  let bestScore = 0;
  for (const p of voiceProfiles()) {
    for (const ref of p.embeddings || []) {
      let dot = 0;
      for (let i = 0; i < embedding.length && i < ref.length; i++) dot += embedding[i] * ref[i];
      if (dot > bestScore) {
        bestScore = dot;
        best = p;
      }
    }
  }
  const name = bestScore >= 0.55 ? best.name : "stranger";
  lastVoice = { name, score: Math.round(bestScore * 1000) / 1000, at: Date.now() };
  return currentVoice();
}

function extractSpokenName(text) {
  const m = /\b(?:my name is|my name's|call me|remember my voice as|remember my name as)\s+([A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*){0,2})/i.exec(String(text || ""));
  if (!m) return null;
  const name = cleanSpeakerName(m[1].split(/[.!?,;]/)[0]);
  return name || null;
}

function enrollVoice(rawName) {
  const name = cleanSpeakerName(rawName);
  if (!name) return null;
  const profiles = voiceProfiles();
  let p = profiles.find((x) => (x.name || "").toLowerCase() === name.toLowerCase());
  if (!p) {
    p = { name, embeddings: [], firstSeen: Date.now(), lastSeen: Date.now() };
    profiles.push(p);
  }
  p.name = p.name || name;
  p.lastSeen = Date.now();
  if (lastVoiceEmbedding) {
    p.embeddings = [...(p.embeddings || []), lastVoiceEmbedding].slice(-12);
    writeJson("voice_profiles.json", profiles); // perfil de voz novo; nunca apagamos nomes
  } else writeJson("voice_profiles.json", profiles);
  addMemory(`name: ${name}`, "name"); // nomes são memória permanente
  lastVoice = { name, score: 1, at: Date.now() };
  logLine("voice", `nome de voz salvo: ${name}`);
  return name;
}

async function transcribeVoice(buffer) {
  const [text, speaker] = await Promise.all([transcribeAudio(buffer), identifySpeaker(buffer)]);
  let learnedName = null;
  if (text) {
    const name = extractSpokenName(text);
    if (name) learnedName = enrollVoice(name);
  }
  return { text, speaker: currentVoice() || speaker || null, learnedName };
}
handle("chat:transcribe-voice", (_e, bytes) => transcribeVoice(Buffer.from(bytes || [])));
handle("voice:profiles", () => voiceProfiles().map((p) => ({ name: p.name, samples: (p.embeddings || []).length, lastSeen: p.lastSeen || null })));

// --- Ponte HTTP para o celular (PIXI Control Companion, Pixel 7) ----------------------
// Escuta na rede local/tailnet para o app Android controlar modo, PTZ e fala.
// Protegida por token em settings.json (phoneApi.token).
const phoneApiConfig = () => ({ enabled: true, port: 8777, token: null, ...(readJson("settings.json", {}).phoneApi || {}) });

function phoneApiToken() {
  const cfg = phoneApiConfig();
  if (cfg.token) return cfg.token;
  const token = require("node:crypto").randomBytes(9).toString("hex");
  writeJson("settings.json", { ...readJson("settings.json", {}), phoneApi: { ...cfg, token } });
  return token;
}

function startPhoneApi() {
  const cfg = phoneApiConfig();
  if (!cfg.enabled) return;
  const token = phoneApiToken();
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, x-pixy-token",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  };
  const server = require("node:http").createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json", ...cors });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      return res.end();
    }
    if (req.headers["x-pixy-token"] !== token) return send(401, { error: "unauthorized" });
    const url = new URL(req.url, "http://pixy");
    try {
      if (req.method === "GET" && url.pathname === "/state") {
        const state = appState();
        try { state.position = await call({ op: "position" }); } catch { /* helper fora do ar */ }
        return send(200, state);
      }
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true, name: "pixy-control" });
      let body = "";
      for await (const chunk of req) body += chunk;
      const data = body ? JSON.parse(body) : {};
      if (req.method === "POST" && url.pathname === "/mode") {
        await applyMode(data.mode);
        return send(200, appState());
      }
      if (req.method === "POST" && url.pathname === "/toggle") {
        data.what === "privacy" ? togglePrivacy(false) : toggleTracking(false);
        return send(200, appState());
      }
      if (req.method === "POST" && url.pathname === "/jog") {
        jog({ op: "jog", ...data });
        return send(200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/pixy") {
        if (!OPS.has(data.op)) return send(400, { error: `op não permitida: ${data.op}` });
        const r = await call(data);
        if (r && "mode" in r) onReadback(r.mode);
        return send(200, r);
      }
      if (req.method === "POST" && url.pathname === "/patrol") {
        data.on ? startPatrol() : stopPatrol();
        return send(200, { on: Boolean(patrolTimer) });
      }
      if (req.method === "POST" && url.pathname === "/persona") {
        setPersona(data.name || data.persona || null);
        return send(200, { persona: currentPersona() });
      }
      if (req.method === "POST" && url.pathname === "/chat") {
        const out = await chatSend(data.text);
        return send(200, out);
      }
      if (req.method === "POST" && url.pathname === "/say") {
        const kind = data.kind || "vulgar";
        let line;
        if (kind === "security") line = SecurityScan.securityOpeningLine();
        else {
          const pool = kind === "friendly" ? FRIENDLY_LINES : VULGAR_LINES;
          line = (await assistantLine(kind)) || pool[Math.floor(Math.random() * pool.length)];
        }
        speak(line);
        return send(200, { line });
      }
      return send(404, { error: "not found" });
    } catch (e) {
      logLine("phone", String(e.message || e));
      return send(400, { error: String(e.message || e) });
    }
  });
  server.on("error", (e) => logLine("phone", e.message));
  server.listen(cfg.port, "0.0.0.0", () => logLine("phone", `API do celular em http://0.0.0.0:${cfg.port}`));
}

function handle(channel, fn) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!trustedSender(channel, e)) {
      logLine("ipc", `recusado: ${channel}`);
      throw new Error("origem não autorizada");
    }
    return fn(e, ...args);
  });
}
function on(channel, fn) {
  ipcMain.on(channel, (e, ...args) => {
    if (!trustedSender(channel, e)) return logLine("ipc", `recusado: ${channel}`);
    fn(e, ...args);
  });
}
const isOurPage = (wc) => Boolean(wc) && [win, blurWin].some((w) => w && !w.isDestroyed() && w.webContents === wc);

// --- Helper Python: um processo vivo, uma requisição JSON por linha -------------
let helper = null;
let helperMissing = false;
let nextId = 1;
const pending = new Map();

function startHelper() {
  helper = spawn("python3", ["-u", HELPER], { stdio: ["pipe", "pipe", "inherit"] });
  helper.stdin.on("error", () => {}); // python3 ausente: escrever num processo que não subiu
  readline.createInterface({ input: helper.stdout }).on("line", (line) => {
    let res;
    try {
      res = JSON.parse(line);
    } catch {
      return;
    }
    const p = pending.get(res.id);
    if (!p) return;
    pending.delete(res.id);
    const { id: _id, ok, error, ...data } = res; // id e ok são do protocolo, não da resposta
    ok ? p.resolve(data) : p.reject(new Error(error));
  });
  // python3 ausente: o spawn falha antes de existir processo; vira item do diagnóstico.
  helper.on("error", (e) => {
    helperMissing = e.code === "ENOENT";
    logLine("helper", `não iniciou: ${e.message}`);
    // quem já estava esperando não espera os 10 s do limite
    for (const p of pending.values()) p.reject(new Error("helper não iniciou (python3 ausente?)"));
    pending.clear();
    helper = null;
    if (helperMissing) runDiagnose().catch(() => {});
  });
  helper.on("exit", (code) => {
    for (const p of pending.values()) p.reject(new Error(`helper saiu (${code})`));
    pending.clear();
    helper = null;
  });
}

function call(req) {
  if (helperMissing) return Promise.reject(new Error("python3 não encontrado: o app não fala com a câmera"));
  if (!helper) startHelper();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    // Resposta que nunca chega não pode travar quem espera (vigias, fila de modo).
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`helper sem resposta para ${req.op}`));
    }, 10000);
    pending.set(id, {
      resolve: (v) => (clearTimeout(timer), resolve(v)),
      reject: (e) => (clearTimeout(timer), reject(e)),
    });
    helper.stdin.write(JSON.stringify({ ...req, id }) + "\n");
  });
}

// O joystick manda ~20 comandos/s: segura só o mais recente enquanto um está em voo,
// para a fila nunca crescer e a câmera seguir a mão sem atraso acumulado.
let jogBusy = false;
let jogNext = null;
async function jog(req) {
  if (jogBusy) {
    jogNext = req;
    return;
  }
  jogBusy = true;
  try {
    await call(req);
  } catch {
    // o watchdog do helper para a câmera; o renderer vê o erro no próximo poll
  } finally {
    jogBusy = false;
    if (jogNext) {
      const n = jogNext;
      jogNext = null;
      jog(n);
    }
  }
}

handle("pixy", async (_e, req) => {
  if (!req || !OPS.has(req.op)) throw new Error(`op não permitida: ${req && req.op}`);
  if (req.op === "jog") { stopPatrol(); return jog(req); }
  const res = await call(req);
  if (res && "mode" in res) onReadback(res.mode);
  rememberPref(req);
  return res;
});

// --- Preferências da câmera: salvas a cada ajuste, reaplicadas quando ela volta --------
// A câmera pode esquecer zoom e ajustes ao perder energia ou reiniciar; o app guarda o
// que foi escolhido na interface e reaplica ao abrir e sempre que ela reaparece no USB.
const AUTO_FIRST = ["white_balance_automatic", "auto_exposure", "focus_automatic_continuous"];
// Câmera selecionada e o que ela suporta. vendorHid = tem os controles do fabricante
// (modo, privacy, tracking, gestos, áudio, motor da PIXY); as outras ficam no básico.
let camera = { id: null, name: "", card: "", vendorHid: false, status: null, ptz: { pan: false, tilt: false, zoom: false } };

// Preferências por câmera (chave: /dev/v4l/by-id/...). As de antes desta mudança, que
// eram só da PIXY, migram para ela na primeira vez.
function storedPrefs(id = camera.id) {
  const st = readJson("settings.json", {});
  if (st.cameraPrefs && st.cameraPrefs[id]) return st.cameraPrefs[id];
  if (st.camera && camera.vendorHid) return st.camera; // legado
  return null;
}
const cameraPrefs = () => ({ v4l2: {}, hid: {}, ...storedPrefs() });
function writePrefs(prefs) {
  const st = readJson("settings.json", {});
  writeJson("settings.json", { ...st, cameraPrefs: { ...st.cameraPrefs, [camera.id]: prefs } });
}

function rememberPref(req) {
  if (!camera.id) return;
  const prefs = cameraPrefs();
  if (req.op === "set" && !/^(pan|tilt)_absolute$/.test(req.name)) prefs.v4l2[req.name] = Number(req.value);
  else if (req.op === "goto" && req.zoom != null) prefs.v4l2.zoom_absolute = Math.round(Number(req.zoom));
  else if (req.op === "feature") prefs.hid[req.name] = Boolean(req.value);
  else if (HID_PREF_OPS.has(req.op)) prefs.hid[req.op] = req.value;
  else return;
  writePrefs(prefs);
}

// Primeira execução com esta função: o que está na câmera agora vira a referência.
async function snapshotCameraPrefs(controls) {
  const v4l2 = {};
  for (const c of controls) {
    if (!c.readonly && !/^(pan|tilt)_absolute$|^zoom_continuous$/.test(c.name) && c.value != null) v4l2[c.name] = c.value;
  }
  const st = camera.vendorHid ? await call({ op: "state" }).catch(() => ({})) : {};
  const hid = {};
  for (const k of ["gesture", "audio", "target", "privacy_delay", "hflip", "vflip", "autorotate"]) if (st[k] != null) hid[k] = st[k];
  writePrefs({ v4l2, hid });
  logLine("prefs", `${camera.name}: ajustes atuais salvos como preferência (primeira vez com esta câmera)`);
}

async function applyCameraPrefs() {
  await call({ op: "reopen" });
  const { controls } = await call({ op: "list" });
  const names0 = new Set(controls.map((c) => c.name));
  camera.ptz = { pan: names0.has("pan_absolute"), tilt: names0.has("tilt_absolute"), zoom: names0.has("zoom_absolute") };
  pushState();
  if (!storedPrefs()) return snapshotCameraPrefs(controls);
  const prefs = cameraPrefs();
  const applied = [];
  const applyV4l2 = async (list, names) => {
    const byName = Object.fromEntries(list.map((c) => [c.name, c]));
    for (const name of names) {
      const c = byName[name];
      // Inativo = o automático correspondente está ligado e a câmera recusa o valor manual.
      if (!c || c.inactive || c.value === prefs.v4l2[name]) continue;
      try {
        await call({ op: "set", name, value: prefs.v4l2[name] });
        applied.push(name);
      } catch (e) {
        logLine("prefs", `${name}: ${e.message}`);
      }
    }
  };
  // Automáticos antes; depois relê, porque eles decidem quais manuais ficam ativos.
  const names = Object.keys(prefs.v4l2);
  await applyV4l2(controls, names.filter((n) => AUTO_FIRST.includes(n)));
  await applyV4l2((await call({ op: "list" })).controls, names.filter((n) => !AUTO_FIRST.includes(n)));
  const state = camera.vendorHid ? await call({ op: "state" }).catch(() => ({})) : {};
  for (const [key, value] of Object.entries(camera.vendorHid ? prefs.hid : {})) {
    if (state[key] === value) continue;
    const req = ["hflip", "vflip", "autorotate"].includes(key) ? { op: "feature", name: key, value } : { op: key, value };
    try {
      await call(req);
      applied.push(key);
    } catch (e) {
      logLine("prefs", `${key}: ${e.message}`);
    }
  }
  if (applied.length) logLine("prefs", `reaplicado: ${applied.join(", ")}`);
  runDiagnose().catch(() => {}); // a câmera voltou: permissões e devices podem ter mudado
  if (win && !win.isDestroyed()) win.webContents.send("app:camera-reset");
}

// Depois de trocar de câmera: reaplica as preferências dela (fora da vigia, que pularia
// porque a troca está em andamento).
async function applyAfterSelect() {
  try {
    cameraId = (await call({ op: "status" })).device;
    applyingPrefs = true;
    await applyCameraPrefs();
  } catch (e) {
    cameraId = undefined; // a vigia tenta de novo
    logLine("prefs", `falhou: ${e.message}`);
  } finally {
    applyingPrefs = false;
  }
}

// Câmera sumiu e voltou (identidade USB nova) ou o app acabou de abrir: reaplica.
let cameraId; // undefined = ainda não vista
let applyingPrefs = false;
async function watchCamera() {
  // A câmera escolhida voltou a ser conectada: volta a usá-la. Na fila das trocas, e
  // conferindo a escolha de novo lá dentro: se o usuário trocou nesse meio-tempo, vale a dele.
  const wanted = readJson("settings.json", {}).selectedCamera;
  if (wanted && wanted !== camera.id && fs.existsSync(wanted) && !applyingPrefs && !selecting) {
    await selectCamera(wanted, false, true).catch(() => {});
    return;
  }
  let id = null;
  try {
    id = (await call({ op: "status" })).device;
  } catch {}
  if (id && id !== cameraId && !applyingPrefs) {
    applyingPrefs = true;
    if (cameraId !== undefined) await sleep(1500); // dá tempo de a câmera terminar de subir
    try {
      await applyCameraPrefs();
      cameraId = id;
    } catch (e) {
      logLine("prefs", `falhou: ${e.message}`); // tenta de novo no próximo ciclo
    } finally {
      applyingPrefs = false;
    }
  } else if (!id && cameraId) {
    cameraId = null;
  }
}

// Lê qual câmera o helper está usando e o que ela é (nome, homologação, HID).
async function refreshCamera() {
  const st = await call({ op: "status" });
  const list = classify((await call({ op: "cameras" })).cameras);
  const c = list.find((x) => x.device === st.video);
  camera = c
    ? { ...camera, id: c.id, name: c.name, card: c.card, vendorHid: Boolean(st.vendor_hid), status: c.status, homologada: c.homologada }
    : { ...camera, id: null, name: "", card: "", vendorHid: false, status: null };
  pushState();
  return camera;
}

// Troca a câmera: o helper passa a usá-la, a câmera virtual reabre com ela e as
// preferências dela são reaplicadas (ou salvas, na primeira vez).
let selectQueue = Promise.resolve();
let selecting = false;
function selectCamera(id, save = true, onlyIfStillWanted = false) {
  const run = selectQueue.then(async () => {
    if (onlyIfStillWanted && readJson("settings.json", {}).selectedCamera !== id) return appState();
    selecting = true;
    try {
      return await doSelectCamera(id, save);
    } finally {
      selecting = false;
    }
  });
  selectQueue = run.catch(() => {});
  return run;
}

async function doSelectCamera(id, save) {
  if (save) writeJson("settings.json", { ...readJson("settings.json", {}), selectedCamera: id || null });
  await call({ op: "select", camera: id && fs.existsSync(id) ? id : null });
  real = null;
  cameraId = undefined; // força o watchCamera a reaplicar as preferências
  await refreshCamera();
  await ensureVideoForCamera();
  logLine("camera", `selecionada: ${camera.name || "nenhuma"} (${camera.status || "-"})`);
  if (virtualWanted) await restartVirtual();
  await applyAfterSelect();
  runDiagnose().catch(() => {});
  return appState();
}
handle("camera:select", (_e, id) => selectCamera(id));

// --- Modo da câmera: o que ela diz e o que o usuário quer ----------------------------
// A PIXY só tem modo de verdade enquanto algum app transmite: ociosa ela responde 03
// ("standby") e ignora pedidos de tracking, e ao acordar volta sempre para standard.
// Por isso o app guarda o modo desejado e o reaplica quando o vídeo abre.
// Privacy é a exceção: vale mesmo ociosa.
let real = null; // última leitura: standard | tracking | privacy | standby
let desired = "standard"; // standard | tracking (carregado do settings.json no início)
const streaming = (m) => m === "standard" || m === "tracking";
const isTracking = () => desired === "tracking" && real !== "privacy";

function appState() {
  // limitações do modelo no modo de vídeo atual (ex.: PIXY sem zoom em 1080p60)
  const blocked = limits(camera.homologada, videoConfig());
  return { mode: real, desired, idle: real === "standby", blur: blurState, blurConfig: blurConfig(), video: videoConfig(), camera: { ...camera, blocked } };
}

// --- Imagem da privacy (câmera virtual) ---------------------------------------------
// Com a câmera em privacy, a câmera virtual mostra uma imagem escolhida (ou o cartão
// padrão) em vez do preto da lente recolhida. A imagem é copiada para o userData.
const privacyConfig = () => ({ enabled: false, file: null, holdOnExit: true, holdSeconds: 2, ...readJson("settings.json", {}).privacyImage });
const privacyActive = () => real === "privacy" && privacyConfig().enabled;
function privacyImageBuffer() {
  const { file } = privacyConfig();
  try {
    return file ? fs.readFileSync(file) : null;
  } catch {
    return null;
  }
}
let privacySent = null;
let privacyHold = null; // atraso ao sair da privacy: a imagem fica enquanto a lente sobe
function syncPrivacy(force = false) {
  const on = privacyActive();
  if (on) {
    clearTimeout(privacyHold);
    privacyHold = null;
  }
  if (!blurWin || (!force && on === privacySent)) return;
  const cfg = privacyConfig();
  if (!on && privacySent && cfg.holdOnExit && !force) {
    // Medido: a PIXY leva ~2 s para subir a lente e estabilizar a exposição.
    if (!privacyHold) {
      privacyHold = setTimeout(() => {
        privacyHold = null;
        if (privacyActive() || !blurWin) return;
        privacySent = false;
        blurWin.webContents.send("blur:config", { privacy: false });
      }, Math.max(0, Number(cfg.holdSeconds) || 0) * 1000);
    }
    return;
  }
  clearTimeout(privacyHold);
  privacyHold = null;
  privacySent = on;
  blurWin.webContents.send("blur:config", { privacy: on });
}
function savePrivacy(patch) {
  const next = { ...privacyConfig(), ...patch };
  writeJson("settings.json", { ...readJson("settings.json", {}), privacyImage: next });
  if (blurWin) blurWin.webContents.send("blur:config", { privacyImage: privacyImageBuffer() });
  syncPrivacy(true);
  return { ...next, image: privacyImageBuffer() };
}
handle("privacy:get", () => ({ ...privacyConfig(), image: privacyImageBuffer() }));
handle("privacy:set", (_e, patch) => {
  const p = {};
  if (patch && "enabled" in patch) p.enabled = Boolean(patch.enabled);
  if (patch && "holdOnExit" in patch) p.holdOnExit = Boolean(patch.holdOnExit);
  if (patch && Number.isFinite(+patch.holdSeconds)) p.holdSeconds = Math.min(10, Math.max(0, +patch.holdSeconds));
  return savePrivacy(p);
});
handle("privacy:choose", async () => {
  const r = await dialog.showOpenDialog(win, {
    title: "Imagem para o modo privacy",
    filters: [{ name: "Imagens", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }],
    properties: ["openFile"],
  });
  if (r.canceled || !r.filePaths[0]) return { ...privacyConfig(), image: privacyImageBuffer() };
  const src = r.filePaths[0];
  const dest = path.join(app.getPath("userData"), `privacy-image${path.extname(src).toLowerCase()}`);
  for (const f of fs.readdirSync(app.getPath("userData"))) {
    if (f.startsWith("privacy-image")) fs.rmSync(path.join(app.getPath("userData"), f), { force: true });
  }
  fs.copyFileSync(src, dest);
  logLine("privacy", `imagem escolhida: ${path.basename(src)}`);
  return savePrivacy({ file: dest, enabled: true });
});
handle("privacy:clear", () => {
  const { file } = privacyConfig();
  if (file) fs.rmSync(file, { force: true });
  return savePrivacy({ file: null });
});

function pushState() {
  syncPrivacy();
  if (win && !win.isDestroyed()) win.webContents.send("app:state", appState());
  updateTray();
}

function setDesired(mode) {
  if (mode === desired) return;
  desired = mode;
  writeJson("settings.json", { ...readJson("settings.json", {}), desired });
}

// Comandos de modo passam por uma fila: dois toques rápidos no atalho viram duas
// alternâncias em sequência, cada uma decidida sobre o estado já confirmado.
let busy = false; // app mudando o modo: leituras do poll são ignoradas
let modeQueue = Promise.resolve();
let pendingGesture = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function onReadback(mode) {
  if (!mode || busy) return;
  if (streaming(mode) && !streaming(real) && real !== "privacy" && mode !== desired) {
    // vídeo acabou de abrir e a câmera acordou no padrão: reaplica o desejado
    applyMode(() => desired);
  } else if (streaming(mode) && streaming(real) && mode !== real) {
    pendingGesture = mode; // talvez gesto; talvez o vídeo fechando (tracking → standard → ociosa)
  } else if (pendingGesture && mode === pendingGesture) {
    setDesired(mode); // continuou assim com o vídeo aberto: foi gesto
    pendingGesture = null;
  } else if (!streaming(mode)) {
    pendingGesture = null;
  }
  if (mode === real) return;
  logLine("modo", `${real} → ${mode} (desejado: ${desired})`);
  real = mode;
  pushState();
}

function notifyMode() {
  const text = real === "privacy"
    ? "Privacy enabled"
    : desired === "tracking"
      ? real === "standby" ? "Tracking enabled (starts when video opens)" : "Tracking enabled"
      : "Tracking disabled";
  if (Notification.isSupported()) new Notification({ title: "PIXY", body: text, silent: true }).show();
}

// A câmera demora a refletir o pedido (a lente se move): lê até bater ou estourar o prazo.
const accepts = (mode, got) => (mode === "privacy" ? got === "privacy" : got === mode || got === "standby");
async function confirmMode(mode, ms) {
  let got = null;
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(250)) {
    got = (await call({ op: "mode" })).mode;
    if (accepts(mode, got)) break;
  }
  return got;
}

async function doApply(mode, notify) {
  if (mode !== "privacy") setDesired(mode);
  busy = true;
  try {
    await call({ op: "mode", value: mode });
    let got = await confirmMode(mode, mode === "tracking" ? 1200 : 2500);
    if (mode === "tracking" && got === "privacy") {
      // Câmera ociosa ignora o pedido de tracking, inclusive para sair da privacy.
      // Standard ela aceita; o tracking segue como desejado e volta quando o vídeo abrir.
      await call({ op: "mode", value: "standard" });
      got = await confirmMode("standard", 2500);
    }
    if (got !== real) logLine("modo", `${real} → ${got} (pedido pelo app: ${mode})`);
    real = got;
    pendingGesture = null;
    pushState();
    if (notify) notifyMode();
  } catch (e) {
    if (notify && Notification.isSupported()) new Notification({ title: "PIXY", body: e.message, silent: true }).show();
  } finally {
    busy = false;
  }
  return appState();
}

// mode pode ser uma função: o alvo é decidido quando chega a vez na fila.
function applyMode(mode, notify = false) {
  const run = modeQueue.then(() => doApply(typeof mode === "function" ? mode() : mode, notify));
  modeQueue = run.catch(() => {});
  return run;
}
// Privacy alterna e devolve o modo de antes (standard ou tracking).
// Câmera sem os controles do fabricante: os atalhos só avisam.
function needsVendorHid(notify) {
  if (camera.vendorHid) return false;
  if (notify) notify(`A câmera selecionada (${camera.name || "nenhuma"}) não tem esse controle.`);
  return true;
}
const togglePrivacy = (notify) =>
  needsVendorHid(notify) ? Promise.resolve(appState()) : applyMode(() => (real === "privacy" ? desired : "privacy"), notify);
const toggleTracking = (notify) =>
  needsVendorHid(notify) ? Promise.resolve(appState()) : applyMode(() => (desired === "tracking" && real !== "privacy" ? "standard" : "tracking"), notify);

handle("app:mode", (_e, mode) => applyMode(mode));
handle("app:toggle", (_e, what) => (what === "privacy" ? togglePrivacy(false) : toggleTracking(false)));
handle("app:get", () => appState());
handle("app:blur", (_e, on) => setEffect(on));

// --- Log: avisos e erros das janelas vão para o userData (o toast some em 4 s) -----
const LOG_MAX = 1024 * 1024; // passou de 1 MB: guarda só a metade mais nova
const LOG_NOISE = /^(performance warning:|WebGL: too many errors)/; // avisos do Chromium sem ação possível
// Escrita em fila, fora do caminho do processo principal; o tamanho é conferido de vez em quando.
let logQueue = Promise.resolve();
let logCount = 0;
function logLine(source, msg) {
  if (LOG_NOISE.test(String(msg))) return;
  const line = `${new Date().toISOString()} [${source}] ${msg}\n`;
  logQueue = logQueue
    .then(async () => {
      const file = dataFile("pixy-control.log");
      await fs.promises.appendFile(file, line);
      if (++logCount % 200 === 0 && (await fs.promises.stat(file)).size > LOG_MAX) {
        await fs.promises.writeFile(file, (await fs.promises.readFile(file, "utf8")).slice(-LOG_MAX / 2));
      }
    })
    .catch(() => {});
}
function logConsole(source, wc) {
  wc.on("console-message", (e) => {
    if (e.level === "warning" || e.level === "error") logLine(source, e.message);
  });
  wc.on("render-process-gone", (_e, d) => logLine(source, `renderer morreu: ${d.reason}`));
}

// --- Configurações e presets no userData ------------------------------------------
const dataFile = (name) => path.join(app.getPath("userData"), name);
function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(dataFile(name), "utf8"));
  } catch {
    return fallback;
  }
}
// Grava num temporário e troca de uma vez: queda no meio não deixa o arquivo pela metade.
function writeJson(name, value) {
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  const file = dataFile(name);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
handle("presets:load", () => readJson("presets.json", {}));
handle("presets:save", (_e, presets) => writeJson("presets.json", presets));

// Texto para o usuário quando a câmera não entrega imagem: quem está com ela aberta.
async function whoHoldsCamera() {
  try {
    const { holders } = await call({ op: "holders" });
    if (holders.some((h) => h.remote)) return "Camera is in use by another computer (remote SSH access): no image here until it releases the camera.";
    if (holders.length) return `Camera opened directly by ${holders.map((h) => h.name).join(", ")}: close that app to view the image.`;
  } catch {}
  return "The camera is not providing an image.";
}
handle("camera:holders", () => whoHoldsCamera());

// --- Câmera virtual com blur ----------------------------------------------------------
// Janela oculta (blur.html) faz a segmentação e manda frames I420 1280x720 (convertidos
// na GPU); o ffmpeg escreve no v4l2loopback "EMEET PIXY (virtual)". Ela fica sempre
// transmitindo enquanto o app roda; "blur" só liga e desliga o efeito, ao vivo, sem o
// Meet e afins perderem a câmera.
// Qualidade do vídeo (preview e blur): modo nativo da câmera, escolhido no app.
const VIDEO_DEFAULT = { width: 1280, height: 720, fps: 30 };
// Por câmera: cada uma tem os seus modos (a integrada de um notebook pode ir só até 720p30).
const videoConfig = () => {
  const st = readJson("settings.json", {});
  return { ...VIDEO_DEFAULT, ...((st.videoByCamera || {})[camera.id] || (camera.vendorHid ? st.video : null)) };
};
function saveVideo(v) {
  const st = readJson("settings.json", {});
  writeJson("settings.json", { ...st, videoByCamera: { ...st.videoByCamera, [camera.id]: v } });
}
// Primeira vez com uma câmera: 1280x720 se ela tiver (16:9, leve, bom para chamada); senão o
// maior modo até 1920x1080; 30 fps se houver.
async function ensureVideoForCamera() {
  const st = readJson("settings.json", {});
  if (!camera.id || (st.videoByCamera || {})[camera.id] || (camera.vendorHid && st.video)) return;
  const { modes } = await call({ op: "modes" }).catch(() => ({ modes: [] }));
  if (!modes.length) return;
  const fit = modes.filter((m) => m.width * m.height <= 1920 * 1080);
  const m = modes.find((x) => x.width === 1280 && x.height === 720) || fit[0] || modes[modes.length - 1];
  const v = { width: m.width, height: m.height, fps: m.fps.includes(30) ? 30 : Math.max(...m.fps) };
  saveVideo(v);
  logLine("video", `${camera.name}: modo inicial ${v.width}x${v.height}@${v.fps}`);
}
// Saída da câmera virtual: o modo escolhido, limitado a 1920x1080 (4K com blur não
// cabe no orçamento de um quadro) e com lados múltiplos de 4 (exigência da conversão I420).
function blurOutput(v = videoConfig()) {
  const k = Math.min(1, Math.sqrt((1920 * 1080) / (v.width * v.height)));
  const r4 = (x) => Math.max(4, Math.round(x / 4) * 4);
  return { width: r4(v.width * k), height: r4(v.height * k), fps: v.fps };
}
let blurWin = null;
let blurRetry = null;
let blurPreviewOn = false; // a janela principal está mostrando o preview com blur
const BLUR_DEFAULTS = { blur: 18, edge: 0.55 };
const blurConfig = () => ({ ...BLUR_DEFAULTS, ...readJson("settings.json", {}).blurConfig });
let ffmpeg = null;
let ffmpegBusy = false;
let blurState = { on: false, running: false, fps: null, error: null };

const VIRTUAL_LABEL = "EMEET PIXY (virtual)";
// Sinal para outros programas (ex.: um script que retransmite a câmera para outro PC):
// existe enquanto este app escreve na câmera virtual, com o PID do ffmpeg. Um PID vivo é
// sinal mais confiável de que há imagem do que as capacidades anunciadas pelo device.
const VIRTUAL_MARKER = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "pixy-control-virtual.json");
const clearMarker = () => fs.rmSync(VIRTUAL_MARKER, { force: true });
let virtualWanted = false; // a câmera virtual deve estar no ar (do início do app até sair)

function findBlurDevice() {
  for (const name of fs.readdirSync("/sys/class/video4linux")) {
    try {
      if (fs.readFileSync(`/sys/class/video4linux/${name}/name`, "utf8").trim() === VIRTUAL_LABEL) return `/dev/${name}`;
    } catch {}
  }
  return null;
}

function setBlurState(patch) {
  if (patch.error) logLine("blur", patch.error);
  blurState = { ...blurState, ...patch };
  pushState();
}

function startFfmpeg() {
  const dev = findBlurDevice();
  if (!dev) {
    setBlurState({ running: false, error: `v4l2loopback "${VIRTUAL_LABEL}" não existe (ver README)` });
    return;
  }
  const out = blurOutput();
  ffmpeg = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    // a janela do blur já entrega I420 convertido na GPU: o ffmpeg só repassa
    "-f", "rawvideo", "-pix_fmt", "yuv420p", "-video_size", `${out.width}x${out.height}`, "-framerate", String(out.fps), "-i", "-",
    "-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-f", "v4l2", dev,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  fs.writeFileSync(VIRTUAL_MARKER, JSON.stringify({ device: dev, pid: ffmpeg.pid, ...out }));
  let err = "";
  ffmpeg.on("error", (e) => {
    // ffmpeg ausente: sem isto o erro escapava como "não tratado" e a câmera virtual
    // ficava parada em "Iniciando…" sem dizer por quê.
    setBlurState({ running: false, error: e.code === "ENOENT" ? "ffmpeg não está instalado (sudo apt install ffmpeg)" : `ffmpeg: ${e.message}` });
  });
  ffmpeg.stderr.on("data", (d) => (err += d));
  ffmpeg.stdin.on("error", () => {});
  const proc = ffmpeg;
  ffmpeg.on("exit", (code) => {
    if (ffmpeg !== proc) return; // um ffmpeg antigo saindo depois que o novo já subiu
    clearMarker();
    ffmpeg = null;
    ffmpegBusy = false;
    if (virtualWanted && code && !proc.intentional) setBlurState({ running: false, error: `ffmpeg: ${err.trim().split("\n").pop() || code}` });
  });
}

on("blur:frame", (e, buffer) => {
  if (!blurWin || e.sender !== blurWin.webContents) return;
  if (!ffmpeg) {
    logLine("blur", "primeiro frame: iniciando ffmpeg");
    startFfmpeg();
  }
  if (!ffmpeg || ffmpegBusy) return; // ffmpeg atrasado: descarta o frame em vez de acumular
  if (!ffmpeg.stdin.write(Buffer.from(buffer))) {
    ffmpegBusy = true;
    ffmpeg.stdin.once("drain", () => (ffmpegBusy = false));
  }
});
handle("video:get", async () => {
  let modes = [];
  try {
    modes = (await call({ op: "modes" })).modes;
  } catch (e) {
    logLine("video", e.message);
  }
  return { modes, current: videoConfig(), blurOutput: blurOutput() };
});
handle("video:set", async (_e, v) => {
  const next = { width: Math.round(+v.width), height: Math.round(+v.height), fps: Math.round(+v.fps) };
  if (!(next.width > 0 && next.height > 0 && next.fps > 0)) throw new Error("modo inválido");
  saveVideo(next);
  logLine("video", `${camera.name}: modo ${next.width}x${next.height}@${next.fps}`);
  // A câmera virtual abriu a câmera e o v4l2loopback no tamanho antigo: reabre os dois.
  await restartVirtual();
  pushState();
  return { current: next, blurOutput: blurOutput() };
});

handle("blur:config", () => {
  privacySent = privacyActive();
  return { ...blurConfig(), preview: blurPreviewOn, effect: blurState.on, privacy: privacySent, privacyImage: privacyImageBuffer() };
});
handle("app:blur-config", (_e, patch) => {
  const next = { ...blurConfig() };
  if (patch && Number.isFinite(+patch.blur)) next.blur = +patch.blur;
  if (patch && Number.isFinite(+patch.edge)) next.edge = +patch.edge;
  writeJson("settings.json", { ...readJson("settings.json", {}), blurConfig: next });
  if (blurWin) blurWin.webContents.send("blur:config", next);
  return next;
});
handle("app:blur-preview", (_e, on) => {
  blurPreviewOn = Boolean(on);
  if (blurWin) blurWin.webContents.send("blur:config", { preview: blurPreviewOn });
});
on("blur:preview", (e, buffer) => {
  if (blurWin && e.sender === blurWin.webContents && win && !win.isDestroyed()) win.webContents.send("blur:preview", buffer);
});

on("gesture:detected", (_e, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send("gesture:received", payload && payload.name);
});

on("blur:status", async (e, s) => {
  if (!blurWin || e.sender !== blurWin.webContents) return;
  if (!s.error) logLine("blur", JSON.stringify(s));
  if (s.noFrames || s.error) {
    // Sem imagem (alguém segurando a câmera) ou erro ao abrir (ex.: preview e blur
    // pedindo a câmera ao portal no mesmo instante): mostra o motivo e tenta de novo.
    s = { ...s, error: `${s.noFrames ? await whoHoldsCamera() : s.error} Tentando de novo…` };
    // A câmera pode voltar (o acesso remoto solta, o outro app fecha): reabre a janela
    // da câmera virtual, que pede a câmera de novo.
    clearTimeout(blurRetry);
    blurRetry = setTimeout(() => virtualWanted && restartVirtual(), 5000);
  }
  setBlurState(s);
});

function startVirtual() {
  virtualWanted = true;
  if (blurWin) return blurState;
  setBlurState({ on: Boolean(readJson("settings.json", {}).blur), running: false, fps: null, error: null });
  blurWin = new BrowserWindow({
    show: false,
    width: 320,
    height: 180,
    webPreferences: {
      preload: path.join(__dirname, "blur-preload.js"),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false, // escondida, mas precisa rodar no fps da câmera
    },
  });
  logConsole("blur", blurWin.webContents);
  const v = videoConfig();
  const o = blurOutput(v);
  const card = encodeURIComponent(camera.card || "EMEET PIXY");
  blurWin.loadURL(`app://pixy/src/blur.html?cw=${v.width}&ch=${v.height}&fps=${v.fps}&w=${o.width}&h=${o.height}&card=${card}`);
  const w = blurWin;
  w.on("closed", () => {
    if (blurWin === w) blurWin = null; // uma janela antiga fechando não apaga a nova
  });
  return blurState;
}

function stopVirtual() {
  virtualWanted = false;
  clearTimeout(blurRetry);
  if (blurWin) blurWin.destroy();
  blurWin = null;
  stopFfmpeg();
  stopPin();
  setBlurState({ running: false, fps: null });
}

async function restartVirtual() {
  if (blurWin) blurWin.destroy();
  blurWin = null;
  stopFfmpeg();
  await pinFormat();
  startVirtual();
}

// --- Fixar o formato da câmera ----------------------------------------------------------
// O Chromium sempre abre um modo na taxa máxima dele (1080p da PIXY: 60) e descarta
// quadros para entregar o fps pedido. Na PIXY isso muda o comportamento (em 1080p60 ela
// ignora o zoom). Como quem abre a câmera primeiro define o modo para todos, um consumidor
// mínimo do GStreamer abre antes no modo exato (sem decodificar nada) e o Chromium herda.
let pin = null;
async function pinFormat() {
  stopPin();
  const v = videoConfig();
  const { modes } = await call({ op: "modes" }).catch(() => ({ modes: [] }));
  const m = modes.find((x) => x.width === v.width && x.height === v.height);
  if (!m || Math.max(...m.fps) <= v.fps) return; // já é a taxa máxima: o Chromium pede certo
  const { node } = await call({ op: "node" }).catch(() => ({}));
  if (!node) return;
  await sleep(300); // a câmera anterior soltando o nó
  const p = spawn("gst-launch-1.0", [
    "-q", "pipewiresrc", `target-object=${node}`,
    "stream-properties=props,media.type=Video,media.category=Capture,media.role=Camera",
    "!", `image/jpeg,width=${v.width},height=${v.height},framerate=${v.fps}/1`,
    "!", "fakesink", "sync=false",
  ], { stdio: "ignore" });
  pin = p;
  p.on("error", (e) => {
    if (pin === p) pin = null;
    logLine("video", `fixar formato: ${e.code === "ENOENT" ? "gst-launch-1.0 não instalado" : e.message}`);
  });
  p.on("exit", (code) => {
    if (pin !== p) return;
    pin = null;
    if (code) logLine("video", `fixar formato: o GStreamer saiu (${code}); a câmera fica no modo que o Chromium escolher`);
  });
  await sleep(1200); // o PipeWire negociar o formato antes de o Chromium chegar
  if (pin === p) logLine("video", `formato fixado: ${v.width}x${v.height}@${v.fps}`);
}
function stopPin() {
  if (!pin) return;
  const p = pin;
  pin = null;
  p.kill();
}

// Encerra o ffmpeg de propósito: a saída dele (código 255 no SIGTERM) não é erro.
function stopFfmpeg() {
  if (!ffmpeg) return;
  const proc = ffmpeg;
  proc.intentional = true;
  ffmpeg = null; // o próximo quadro já sobe um ffmpeg novo, sem esperar este sair
  ffmpegBusy = false;
  clearMarker();
  proc.stdin.end();
  proc.kill();
}

// Liga/desliga só o efeito: a câmera virtual continua no ar, sem trocar de imagem
// para os apps que estão usando.
function setEffect(on) {
  writeJson("settings.json", { ...readJson("settings.json", {}), blur: Boolean(on) });
  if (blurWin) blurWin.webContents.send("blur:config", { effect: Boolean(on) });
  setBlurState({ on: Boolean(on) });
  return blurState;
}

// --- Como relançar o app (atalhos do GNOME, início automático) --------------------------
// No AppImage o caminho de dentro muda a cada execução; o que é estável é o próprio
// .AppImage. No .deb, o binário instalado. Em desenvolvimento, o Electron + a pasta.
function launchCommand() {
  if (process.env.APPIMAGE) return [process.env.APPIMAGE];
  if (app.isPackaged) return [process.execPath];
  return [process.execPath, ROOT];
}

// Cópias estáveis na pasta de configuração: o pixy-toggle (chamado pelos atalhos do GNOME)
// e o ícone (usado pelos .desktop), mais o comando de relançar para o pixy-toggle.
function installHelpers() {
  const dir = path.join(app.getPath("userData"), "bin");
  fs.mkdirSync(dir, { recursive: true });
  const toggle = path.join(dir, "pixy-toggle");
  fs.copyFileSync(path.join(RES, "bin", "pixy-toggle"), toggle);
  fs.chmodSync(toggle, 0o755);
  fs.copyFileSync(path.join(ASSETS, "tray.png"), installedIcon());
  // setup do sistema + o que ele instala (regra udev, regra do WirePlumber)
  for (const sub of ["setup", "udev", "wireplumber"]) {
    fs.cpSync(path.join(RES, sub), path.join(app.getPath("userData"), "system", sub), { recursive: true });
  }
  fs.chmodSync(SETUP(), 0o755);
  writeJson("launcher.json", { exec: launchCommand() });
  shortcuts.setToggle(toggle);
}
const installedIcon = () => path.join(app.getPath("userData"), "icon.png");

// --- Iniciar com o sistema -------------------------------------------------------------
// No Linux o setLoginItemSettings do Electron não faz nada: o padrão do GNOME (XDG) é um
// .desktop em ~/.config/autostart. Abre direto no tray (--hidden), com a câmera virtual.
const AUTOSTART = path.join(app.getPath("home"), ".config", "autostart", "pixy-control.desktop");
function autostartEnabled() {
  try {
    return !/^X-GNOME-Autostart-enabled=false/m.test(fs.readFileSync(AUTOSTART, "utf8"));
  } catch {
    return false;
  }
}
function setAutostart(on) {
  if (!on) {
    fs.rmSync(AUTOSTART, { force: true });
    return false;
  }
  fs.mkdirSync(path.dirname(AUTOSTART), { recursive: true });
  fs.writeFileSync(AUTOSTART, [
    "[Desktop Entry]",
    "Type=Application",
    "Name=PIXY Control",
    "Comment=Controle da webcam EMEET PIXY (abre no tray)",
    `Exec=${launchCommand().map((a) => `"${a}"`).join(" ")} --hidden`,
    `Icon=${installedIcon()}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    // dá tempo de PipeWire, portal e tray subirem antes de pedir a câmera
    "X-GNOME-Autostart-Delay=5",
    "",
  ].join("\n"));
  return true;
}
handle("autostart:get", () => autostartEnabled());
handle("autostart:set", (_e, on) => setAutostart(Boolean(on)));

// --- Atalhos globais ---------------------------------------------------------------
const withShortcut = (text, action) => (shortcutLabels[action] ? `${text} (${shortcutLabels[action]})` : text);

async function loadShortcuts() {
  const all = await shortcuts.get();
  shortcutLabels = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.label]));
  updateTray();
  return all;
}
handle("shortcuts:get", () => loadShortcuts());
handle("shortcuts:set", async (_e, { action, accel, force }) => {
  const res = await shortcuts.set(action, accel, force);
  return { ...res, shortcuts: await loadShortcuts() };
});

function toggleBlur(notify) {
  const on = !blurState.on;
  setEffect(on);
  if (notify && Notification.isSupported()) {
    new Notification({ title: "PIXY", body: on ? "Blur background enabled" : "Blur background disabled", silent: true }).show();
  }
}

// --- Câmeras homologadas ---------------------------------------------------------------
// src/cameras.json lista os modelos testados; cada câmera conectada sai como homologada,
// modelo homologado com firmware não testado, ou não suportada.
const { classify, limits } = require("./cameras");
const camerasStatus = async () => classify((await call({ op: "cameras" })).cameras);
handle("cameras:get", () => camerasStatus());

// --- Diagnóstico do que o app precisa do sistema --------------------------------------
// Roda ao abrir, quando a câmera reaparece e pelo botão da faixa. Cada item que falta vai
// para a janela com a correção, em vez de a parte correspondente falhar em silêncio.
// Cópia estável (installHelpers): no AppImage os recursos ficam num ponto de montagem
// que muda a cada execução.
const SETUP = () => path.join(app.getPath("userData"), "system", "setup", "pixy-control-setup");
const DIAG_INFO = {
  python3: { label: "python3", level: "erro", fix: "sudo apt install python3", impact: "nothing works without it (communicates with the camera)" },
  ffmpeg: { label: "ffmpeg", level: "erro", fix: "sudo apt install ffmpeg", impact: "câmera virtual" },
  "pw-dump": { label: "pw-dump", level: "erro", fix: "sudo apt install pipewire-bin", impact: "resolution and FPS list" },
  "pw-cli": { label: "pw-cli", level: "erro", fix: "sudo apt install pipewire-bin", impact: "resolution and FPS list" },
  gsettings: { label: "gsettings (GNOME)", level: "aviso", fix: "", impact: "global shortcuts only work in GNOME" },
  "gst-launch-1.0": { label: "GStreamer", level: "aviso", fix: "sudo apt install gstreamer1.0-tools gstreamer1.0-pipewire", impact: "FPS below a mode maximum (e.g. 1080p at 30) may be capped" },
  hid: { label: "camera HID access", level: "erro", fix: () => `sudo "${SETUP()}"`, impact: "privacy, tracking, gestos, áudio, joystick" },
  v4l2loopback: { label: "virtual camera (v4l2loopback)", level: "erro", fix: () => `sudo apt install v4l2loopback-dkms && sudo "${SETUP()}"`, impact: "câmera virtual e blur background" },
  wireplumber: { label: "regra do WirePlumber", level: "aviso", fix: () => `sudo "${SETUP()}"`, impact: "only if preview says no camera is available (Ubuntu 24.04)" },
};
let diagnosis = [];

async function runDiagnose() {
  let items = [];
  if (helperMissing) {
    items = [{ id: "python3", ok: false, detail: "not found in PATH" }];
  } else {
    try {
      items = (await call({ op: "diagnose" })).items.filter((i) => i.id !== "camera"); // câmera já tem a bolinha
    } catch (e) {
      items = [{ id: "python3", ok: false, detail: `helper not responding: ${e.message}` }];
    }
  }
  diagnosis = items
    .filter((i) => !i.ok && DIAG_INFO[i.id])
    .map((i) => {
      const info = DIAG_INFO[i.id];
      return { id: i.id, label: info.label, level: info.level, impact: info.impact, detail: i.detail, fix: typeof info.fix === "function" ? info.fix() : info.fix };
    });
  if (diagnosis.length) logLine("diagnostico", diagnosis.map((d) => `${d.id}: ${d.detail}`).join("; "));
  if (win && !win.isDestroyed()) win.webContents.send("app:diagnose", diagnosis);
  return diagnosis;
}
handle("diagnose:get", () => diagnosis);
handle("diagnose:run", () => runDiagnose());

// --- Atualizações (só no app empacotado) -----------------------------------------------
// AppImage: baixa sozinho e aplica ao sair. .deb: só avisa (instalar exige senha de admin).
const RELEASES_URL = "https://github.com/aronpc/pixy-control/releases/latest";
let update = null; // { version, ready }
let autoUpdater = null;
const canSelfUpdate = () => Boolean(process.env.APPIMAGE);

function notify(body) {
  if (Notification.isSupported()) new Notification({ title: "PIXY Control", body, silent: true }).show();
}

function setupUpdates() {
  if (!app.isPackaged) return;
  ({ autoUpdater } = require("electron-updater"));
  autoUpdater.logger = { info: (m) => logLine("update", m), warn: (m) => logLine("update", m), error: (m) => logLine("update", m), debug() {} };
  autoUpdater.autoDownload = canSelfUpdate();
  autoUpdater.autoInstallOnAppQuit = canSelfUpdate();
  autoUpdater.on("update-available", (info) => {
    update = { version: info.version, ready: false };
    updateTray();
    if (!canSelfUpdate()) notify(`Versão ${info.version} disponível. Pelo menu do tray dá para abrir a página de download.`);
  });
  autoUpdater.on("update-downloaded", (info) => {
    update = { version: info.version, ready: true };
    updateTray();
    notify(`Versão ${info.version} baixada: entra quando o app fechar (ou pelo menu do tray, agora).`);
  });
  autoUpdater.on("error", (e) => logLine("update", `erro: ${e.message}`));
  const check = () => autoUpdater.checkForUpdates().catch((e) => logLine("update", `erro: ${e.message}`));
  setTimeout(check, 30000); // depois que o app terminou de subir
  setInterval(check, 6 * 3600 * 1000);
}

function updateMenuItems() {
  if (!app.isPackaged) return [];
  if (update && update.ready) {
    return [{ label: `Reiniciar e atualizar para ${update.version}`, click: () => autoUpdater.quitAndInstall() }];
  }
  if (update && !canSelfUpdate()) {
    return [{ label: `Versão ${update.version} disponível (abrir página)`, click: () => shell.openExternal(RELEASES_URL) }];
  }
  return [{ label: "Check for updates", click: () => autoUpdater.checkForUpdates().then((r) => {
    if (!r || !r.isUpdateAvailable) notify(`You are running the latest version (${app.getVersion()}).`);
  }).catch((e) => notify(`Could not check for updates: ${e.message}`)) }];
}

// --- Tray -----------------------------------------------------------------------------
function updateTray() {
  if (!tray) return;
  const icon = real === "privacy" ? "tray-privacy.png" : isTracking() ? "tray-tracking.png" : "tray.png";
  tray.setImage(nativeImage.createFromPath(path.join(ASSETS, icon)));
  const mode = real === "privacy"
    ? "privacy"
    : `${desired === "tracking" ? "tracking" : "standard"}${real === "standby" ? " (camera idle)" : ""}`;
  tray.setToolTip(`PIXY: ${mode}${blurState.running && blurState.on ? " · blur background" : ""}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Show PIXY Control", click: showWindow },
    { type: "separator" },
    { label: withShortcut("Privacy", "privacy"), type: "checkbox", checked: real === "privacy", click: () => togglePrivacy(false) },
    { label: withShortcut("Tracking", "tracking"), type: "checkbox", checked: isTracking(), click: () => toggleTracking(false) },
    {
      label: withShortcut(blurState.error ? "Blur background (virtual camera error)" : "Blur background", "blur"),
      type: "checkbox",
      checked: blurState.on,
      click: (item) => setEffect(item.checked),
    },
    { type: "separator" },
    ...updateMenuItems(),
    { label: "Quit", click: () => app.quit() },
  ]));
}

// --- Janela ---------------------------------------------------------------------------
function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  win.show();
  win.focus();
}

function createWindow() {
  const bounds = readJson("settings.json", {}).window || {};
  win = new BrowserWindow({
    width: bounds.width || 980,
    height: bounds.height || 720,
    ...(Number.isFinite(bounds.x) && Number.isFinite(bounds.y) ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: 760,
    minHeight: 560,
    title: "PIXY Control",
    icon: path.join(ASSETS, "tray.png"),
    backgroundColor: "#111317",
    autoHideMenuBar: true,
    show: !process.argv.includes("--hidden"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  logConsole("janela", win.webContents);
  // Pelo protocolo app:// (como a câmera virtual), e não file://: o fuse que dá
  // privilégios extras a file:// fica desligado no pacote.
  win.loadURL("app://pixy/src/index.html");
  // PIXY_SCREENSHOT=arquivo.png: captura a janela depois de carregar e sai (verificação).
  if (process.env.PIXY_SCREENSHOT) {
    win.webContents.once("did-finish-load", () => setTimeout(async () => {
      fs.writeFileSync(process.env.PIXY_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
      app.quit();
    }, 2500));
  }
  if (bounds.maximized) win.maximize();
  // Tamanho e posição da janela sobrevivem a fechar e reabrir o app.
  let boundsTimer = null;
  const saveBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (win.isDestroyed() || win.isMinimized()) return;
      const b = win.getNormalBounds();
      writeJson("settings.json", { ...readJson("settings.json", {}), window: { ...b, maximized: win.isMaximized() } });
    }, 400);
  };
  for (const ev of ["resize", "move", "maximize", "unmaximize"]) win.on(ev, saveBounds);
  // Fechar esconde no tray; sair é pelo menu do tray.
  win.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
  // Janela perdeu o foco com tecla pressionada: não deixa a câmera andando.
  win.on("blur", () => call({ op: "stop" }).catch(() => {}));
}

function runToggle(argv) {
  const arg = argv.find((a) => a.startsWith("--toggle="));
  if (!arg) return false;
  const what = arg.slice("--toggle=".length);
  if (what === "privacy") togglePrivacy(true);
  else if (what === "tracking") toggleTracking(true);
  else if (what === "blur") toggleBlur(true);
  return true;
}

// Nenhuma página do app navega para outro lugar nem abre janela: um link ou bug que
// tentasse levaria junto a ponte de IPC.
app.on("web-contents-created", (_e, wc) => {
  wc.on("will-navigate", (ev, url) => {
    ev.preventDefault();
    logLine("seguranca", `navegação bloqueada: ${url}`);
  });
  wc.on("will-attach-webview", (ev) => ev.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    logLine("seguranca", `janela nova bloqueada: ${url}`);
    return { action: "deny" };
  });
});

app.on("second-instance", (_e, argv) => runToggle(argv) || showWindow());

function listenToggles() {
  try {
    fs.unlinkSync(SOCKET); // sobra de uma execução anterior: o lock de instância única garante que é nosso
  } catch {}
  const server = net.createServer((conn) => {
    conn.setEncoding("utf8");
    conn.on("data", (d) => {
      for (const what of d.split("\n")) if (what.trim()) runToggle([`--toggle=${what.trim()}`]);
    });
    conn.on("error", () => {});
  });
  server.on("error", (e) => console.error(`socket ${SOCKET}: ${e.message}`));
  server.listen(SOCKET);
  app.on("will-quit", () => server.close());
}

app.whenReady().then(async () => {
  protocol.handle("app", async (req) => {
    const rel = decodeURIComponent(new URL(req.url).pathname);
    const file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT + path.sep)) return new Response("", { status: 403 });
    try {
      const body = await fs.promises.readFile(file); // o .wasm tem ~9 MB: não trava o processo principal
      return new Response(body, { headers: { "content-type": MIME[path.extname(file)] || "application/octet-stream" } });
    } catch {
      return new Response("", { status: 404 });
    }
  });
  // Preview e blur: só a câmera local, sem prompt.
  // Câmera e cópia para a área de transferência (botão "Copiar" do diagnóstico), só para
  // as páginas do app.
  const allowed = new Set(["media", "clipboard-sanitized-write"]);
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(allowed.has(permission) && isOurPage(wc)));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => allowed.has(permission) && isOurPage(wc));
  startHelper();
  createWindow();
  startPhoneApi();
  if (currentPersona()) startCuriosity(180000);

  tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, "tray.png")));
  updateTray();
  listenToggles();
  try {
    installHelpers();
    if (autostartEnabled()) setAutostart(true); // regrava: o caminho do app pode ter mudado
  } catch (e) {
    logLine("main", `instalar auxiliares: ${e.message}`);
  }
  shortcuts.ensureDefaults().catch((e) => logLine("atalhos", e.message)).finally(() => loadShortcuts().catch(() => {}));

  desired = readJson("settings.json", {}).desired === "tracking" ? "tracking" : "standard";
  try {
    const saved = readJson("settings.json", {}).selectedCamera;
    await call({ op: "select", camera: saved && fs.existsSync(saved) ? saved : null });
    await refreshCamera();
    await ensureVideoForCamera();
  } catch (e) {
    logLine("camera", `seleção inicial: ${e.message}`);
  }
  // Lê o modo a cada 2 s: pega o vídeo abrindo (para reaplicar o tracking) e
  // mudanças feitas fora do app, como gestos.
  const poll = () => (camera.vendorHid ? call({ op: "mode" }).then((s) => onReadback(s.mode)).catch(() => {}) : Promise.resolve());
  await poll();
  setInterval(poll, 2000);
  watchCamera();
  setInterval(watchCamera, 3000);
  runToggle(process.argv); // aberto pelo pixy-toggle com o app fechado
  await pinFormat();
  startVirtual(); // câmera virtual sempre no ar, com ou sem o efeito
  setTimeout(() => runDiagnose().catch(() => {}), 1500); // dá tempo de o helper subir
  setupUpdates();
});

app.on("before-quit", () => {
  quitting = true;
});
app.on("will-quit", () => {
  stopVirtual();
  stopPatrol();
  call({ op: "stop" }).catch(() => {});
  if (helper) helper.stdin.end();
});
// Com tray, fechar a última janela não encerra o app.
app.on("window-all-closed", () => {});
