// MiniDeck host: maps keys to action scripts, draws keys, serves the config UI.
// Talks to mini-hid over stdin (device events) and stdout (images). Logs go to stderr.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runAction, scanActions, staticView } from "./actions.mjs";
import { ICON_NAMES, renderScreenSvg, renderSvg, svgToMiniBmp, svgToPng } from "./render.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = process.env.MINIDECK_HOME ?? path.join(os.homedir(), ".minideck");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const ICONS_DIR = path.join(DATA_DIR, "icons");
const SLACK_FILE = path.join(DATA_DIR, "slack.json");
const SLACK_SIDEBAR = path.join(ROOT, "build/slack-sidebar");
const APP_INFO = path.join(ROOT, "build/app-info");
const MODELS = {
  mini: { id: "mini", name: "Stream Deck Mini", keys: 6, cols: 3, screen: false, touch: 0 },
  neo: { id: "neo", name: "Stream Deck Neo", keys: 8, cols: 4, keyPixels: 96, screen: true, touch: 2 },
};
const MAX_KEYS = Math.max(...Object.values(MODELS).map((m) => m.keys));
const HOLD_MS = 600;

const log = (msg) => process.stderr.write(`[${new Date().toISOString()}] ${msg}\n`);

// ---------- config ----------

const DEFAULT_CONFIG = {
  port: 7357,
  brightness: 80,
  model: "mini", // last connected deck: keeps the UI layout while unplugged
  actionsDir: path.join(ROOT, "actions"),
  pages: [{ keys: {} }],
};

function loadConfig() {
  try {
    const c = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    return normalizeConfig({ ...DEFAULT_CONFIG, ...c });
  } catch {
    return normalizeConfig(structuredClone(DEFAULT_CONFIG));
  }
}

function normalizeConfig(c) {
  if (!Array.isArray(c.pages) || c.pages.length === 0) c.pages = [{ keys: {} }];
  c.pages = c.pages.map((p) => {
    const keys = {};
    for (const [k, b] of Object.entries(p?.keys ?? {})) {
      const i = Number(k);
      if (Number.isInteger(i) && i >= 0 && i < MAX_KEYS && b && typeof b.action === "string") {
        keys[i] = { action: b.action, params: typeof b.params === "object" && b.params ? b.params : {} };
      }
    }
    return { name: typeof p?.name === "string" ? p.name : "", keys };
  });
  c.brightness = Math.max(0, Math.min(100, Number(c.brightness) || 0));
  if (!Object.hasOwn(MODELS, c.model)) c.model = DEFAULT_CONFIG.model;
  return c;
}

function saveConfig() {
  mkdirSync(DATA_DIR, { recursive: true });
  const tmp = CONFIG_PATH + ".tmp";
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  renameSync(tmp, CONFIG_PATH);
}

let config = loadConfig();
if (!existsSync(CONFIG_PATH)) saveConfig();
let actions = scanActions(config.actionsDir);
let page = 0;
let device = MODELS[config.model];

// ---------- device link ----------

let connected = false;
const toDevice = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

// MINIDECK_STANDALONE=1 runs the UI and scripts without a device (for testing).
if (!process.stdin.isTTY && !process.env.MINIDECK_STANDALONE) {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.type === "connected") {
      connected = true;
      log(`device connected: ${msg.product} ${msg.serial}`);
      toDevice({ type: "brightness", percent: config.brightness });
      setModel(msg.model);
      for (let i = 0; i < device.keys; i++) pushImage(i);
      pushScreen();
      pushTouchColors();
      notify();
    } else if (msg.type === "disconnected") {
      connected = false;
      log("device disconnected");
      notify();
    } else if (msg.type === "key") {
      onKey(msg.key, msg.pressed);
    } else if (msg.type === "touch") {
      onTouch(msg.index, msg.pressed);
    }
  });
  process.stdin.on("end", () => { log("supervisor gone, exiting"); process.exit(0); });
}

// ---------- keys ----------

/** Runtime state of the physical keys for the current page. */
const keys = Array.from({ length: MAX_KEYS }, () => ({}));

function binding(i) {
  return config.pages[page]?.keys?.[i];
}

function stateDir(i, p = page) {
  return path.join(DATA_DIR, "state", `p${p + 1}-k${i}`);
}

function unmountKey(i) {
  const k = keys[i];
  clearInterval(k.timer);
  clearTimeout(k.holdTimer);
  clearTimeout(k.alertTimer);
  keys[i] = { generation: (k.generation ?? 0) + 1 };
}

function mountKey(i) {
  unmountKey(i);
  const k = keys[i];
  const b = binding(i);
  const meta = b ? actions.get(b.action) : undefined;
  k.binding = b;
  k.meta = meta;
  k.dynamic = undefined;
  if (b && !meta) k.missing = true;
  if (meta && meta.interval !== 0) runEvent(i, "render");
  if (meta?.interval > 0) {
    k.timer = setInterval(() => runEvent(i, "render"), Math.max(1, meta.interval) * 1000);
  }
  draw(i);
}

function mountPage() {
  acknowledgePage();
  for (let i = 0; i < device.keys; i++) mountKey(i);
  drawScreen();
  pushTouchColors();
  notify();
}

function setModel(id) {
  const next = MODELS[id] ?? MODELS.mini;
  if (next === device) return;
  for (let i = 0; i < MAX_KEYS; i++) unmountKey(i);
  device = next;
  config.model = next.id;
  saveConfig();
  mountPage();
}

function viewOf(i) {
  const k = keys[i];
  if (k.missing) return { title: "missing", icon: "x", color: "#3a1214", accent: "#ff6b6b" };
  if (!k.meta) return { color: "#000000" };
  // Script output replaces the header look; only the header colors carry over.
  const base = staticView(k.meta);
  const view = k.dynamic ? { color: base.color, fg: base.fg, accent: base.accent, ...k.dynamic } : base;
  return { ...view, pressed: k.pressed, alert: k.alert };
}

const svgs = new Array(MAX_KEYS).fill("");

function draw(i) {
  svgs[i] = renderSvg(viewOf(i), config.actionsDir);
  pushImage(i);
  notify();
}

function pushImage(i, svg = svgs[i]) {
  if (!connected || !svg) return;
  try {
    if (device.id === "neo") toDevice({ type: "image", key: i, png: svgToPng(svg, device.keyPixels).toString("base64") });
    else toDevice({ type: "image", key: i, bmp: svgToMiniBmp(svg).toString("base64") });
  } catch (err) {
    log(`render key ${i} failed: ${err.message}`);
  }
}

// ---------- glow animation ----------
// Keys whose view has "glow" pulse on the device. The UI keeps a still frame.

const GLOW_FPS = 8;
const GLOW_PERIOD_MS = { slow: 2400, fast: 900 };

setInterval(() => {
  if (!connected) return;
  const t = Date.now();
  for (let i = 0; i < device.keys; i++) {
    const view = viewOf(i);
    if (!view.glow) continue;
    const period = GLOW_PERIOD_MS[view.glow] ?? 1500;
    // 16 brightness steps, so frames repeat and come from the render cache.
    const glowPhase = Math.round(((Math.sin((2 * Math.PI * t) / period) + 1) / 2) * 16) / 16;
    pushImage(i, renderSvg({ ...view, glowPhase }, config.actionsDir));
  }
}, 1000 / GLOW_FPS);

let screenSvg = "";

function drawScreen() {
  const now = new Date();
  const { notice, dots } = signals();
  const svg = !device.screen ? "" : renderScreenSvg({
    notice,
    dots,
    title: config.pages[page]?.name || `Page ${page + 1}`,
    page,
    pages: config.pages.length,
    time: now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
    date: now.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }),
  });
  if (svg === screenSvg) return;
  screenSvg = svg;
  pushScreen();
  notify();
}

function pushScreen() {
  if (!connected || !screenSvg) return;
  try {
    toDevice({ type: "screen", png: svgToPng(screenSvg, 248).toString("base64") });
  } catch (err) {
    log(`render screen failed: ${err.message}`);
  }
}

setInterval(drawScreen, 1000);

const touchPressed = [false, false];
const touchSent = [];

/** Grey at rest, steady color for news on another page, slow pulse when something there waits for you. */
function pushTouchColors(force = true) {
  if (!connected) return;
  const { sides } = signals();
  const wave = Math.round(((Math.sin((2 * Math.PI * Date.now()) / 2400) + 1) / 2) * 16) / 16;
  for (let i = 0; i < device.touch; i++) {
    const level = config.pages.length < 2 ? 0 : touchPressed[i] ? 255 : 60;
    let rgb = [level, level, level];
    if (sides[i] && !touchPressed[i]) {
      const strength = sides[i].urgent ? 0.12 + 0.88 * wave : 0.3;
      rgb = [1, 3, 5].map((at) => Math.round(parseInt(sides[i].color.slice(at, at + 2), 16) * strength));
    }
    if (!force && String(rgb) === touchSent[i]) continue;
    touchSent[i] = String(rgb);
    toDevice({ type: "touchColor", index: i, rgb });
  }
}

setInterval(() => pushTouchColors(false), 1000 / GLOW_FPS);

/** What each key reports as worth a look: "<page>:<key>" -> { id, level, label, color }. */
const attention = new Map();
/** Reports already seen, because their page was displayed. */
const acknowledged = new Set();
const SWEEP_MS = 10_000;
let sweeping = false;
let configVersion = 0;

function setAttention(p, i, report) {
  const valid = report && typeof report === "object" && report.id;
  if (!valid) attention.delete(`${p}:${i}`);
  else {
    const color = /^#[0-9a-f]{6}$/i.test(report.color) ? report.color : "#ffffff";
    attention.set(`${p}:${i}`, { page: p, id: String(report.id), urgent: report.level === "urgent", label: String(report.label ?? ""), color });
    if (p === page) acknowledged.add(String(report.id));
  }
}

function acknowledgePage() {
  for (const a of attention.values()) if (a.page === page) acknowledged.add(a.id);
}

/** Sums up the other pages: a color per touch key, on the shorter way to the page, and a notice for the screen. */
function signals() {
  const n = config.pages.length;
  const found = [];
  for (let p = 0; p < n; p++) {
    const fresh = p === page ? [] : [...attention.values()].filter((a) => a.page === p && !acknowledged.has(a.id));
    if (fresh.length === 0) continue;
    const urgent = fresh.some((a) => a.urgent);
    const top = fresh.filter((a) => a.urgent === urgent);
    const forward = (p - page + n) % n;
    found.push({ page: p, urgent, color: top[0].color, label: top[0].label, count: new Set(top.map((a) => a.id)).size,
      side: n - forward < forward ? 0 : 1, distance: Math.min(forward, n - forward) });
  }
  found.sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.distance - b.distance);
  const [best] = found;
  return {
    sides: [0, 1].map((side) => found.find((f) => f.side === side)),
    dots: Object.fromEntries(found.map((f) => [f.page, f.color])),
    notice: best && {
      text: `${config.pages[best.page].name || `Page ${best.page + 1}`}: ${best.label}${best.count > 1 ? ` +${best.count - 1}` : ""}`,
      urgent: best.urgent,
    },
  };
}

/** Renders the keys of the pages that are not displayed, one at a time, only for what they report. */
async function sweepPages() {
  if (sweeping || (!connected && sseClients.size === 0)) return;
  sweeping = true;
  const version = configVersion;
  try {
    for (let p = 0; p < config.pages.length; p++) {
      for (let i = 0; i < device.keys; i++) {
        const b = config.pages[p]?.keys?.[i];
        const meta = b && actions.get(b.action);
        if (p === page || !meta?.attention) continue;
        const result = await runAction(meta, { event: "render", key: i, page: p, params: b.params, stateDir: stateDir(i, p), timeoutMs: 8000, hidden: true });
        if (version !== configVersion) return;
        if (result.ok && p !== page) setAttention(p, i, result.output?.attention);
      }
    }
    const current = new Set([...attention.values()].map((a) => a.id));
    for (const id of acknowledged) if (!current.has(id)) acknowledged.delete(id);
  } finally {
    sweeping = false;
    drawScreen();
    notify();
  }
}

setInterval(sweepPages, SWEEP_MS);

function onTouch(i, pressed) {
  touchPressed[i] = pressed;
  if (pressed) {
    log(`touch ${i}: ${i === 0 ? "previous" : "next"} page`);
    gotoPage(i === 0 ? "prev" : "next");
  }
  pushTouchColors();
}

async function runEvent(i, event) {
  const k = keys[i];
  if (!k.meta) return;
  if (event === "render" && k.rendering) return;
  const generation = k.generation;
  if (event === "render") k.rendering = true;
  const result = await runAction(k.meta, {
    event,
    key: i,
    page,
    params: k.binding?.params,
    stateDir: stateDir(i),
    timeoutMs: event === "render" ? 8000 : 15000,
  });
  if (keys[i].generation !== generation) return; // key was remounted meanwhile
  k.rendering = false;
  if (!result.ok) {
    log(`${k.meta.id} ${event} failed (${result.code}): ${result.stderr.split("\n").slice(-3).join(" | ")}`);
    if (event !== "render") flashAlert(i);
  }
  if (result.output) applyOutput(i, result.output);
  else if (result.ok && event !== "render" && k.meta.interval !== 0) runEvent(i, "render");
}

function applyOutput(i, output) {
  const { goto, brightness, attention: report, ...view } = output;
  setAttention(page, i, report);
  if (Object.keys(view).length > 0) {
    keys[i].dynamic = view;
    draw(i);
  }
  if (typeof brightness === "number") setBrightness(brightness);
  if (goto !== undefined) gotoPage(goto);
}

function flashAlert(i) {
  const k = keys[i];
  k.alert = true;
  draw(i);
  clearTimeout(k.alertTimer);
  k.alertTimer = setTimeout(() => { k.alert = false; draw(i); }, 1200);
}

// Down and up events run one after the other, so "up" never overtakes a slow "down".
function queueEvent(i, event) {
  const k = keys[i];
  k.chain = (k.chain ?? Promise.resolve()).then(() => runEvent(i, event));
  return k.chain;
}

function onKey(i, pressed) {
  const k = keys[i];
  if (!k) return;
  if (k.meta?.updown) {
    if (pressed === !!k.pressed) return;
    k.pressed = pressed;
    draw(i);
    queueEvent(i, pressed ? "down" : "up");
    log(`key ${i} ${pressed ? "down" : "up"}: ${k.meta.id}`);
    return;
  }
  if (pressed) {
    k.pressed = true;
    k.holdFired = false;
    draw(i);
    if (k.meta?.hold) {
      clearTimeout(k.holdTimer);
      k.holdTimer = setTimeout(() => {
        k.holdFired = true;
        runEvent(i, "hold");
      }, HOLD_MS);
    }
  } else {
    if (!k.pressed) return;
    k.pressed = false;
    clearTimeout(k.holdTimer);
    draw(i);
    if (!k.holdFired) runEvent(i, "press");
    log(`key ${i} ${k.holdFired ? "hold" : "press"}: ${k.meta?.id ?? "empty"}`);
  }
}

function gotoPage(target) {
  const n = config.pages.length;
  let next = page;
  if (target === "next") next = (page + 1) % n;
  else if (target === "prev") next = (page - 1 + n) % n;
  else if (Number.isInteger(Number(target))) next = Math.max(0, Math.min(n - 1, Number(target) - 1));
  if (next === page) return;
  page = next;
  mountPage();
}

function setBrightness(percent) {
  config.brightness = Math.max(0, Math.min(100, Math.round(percent)));
  saveConfig();
  if (connected) toDevice({ type: "brightness", percent: config.brightness });
  notify();
}

// ---------- actions folder watch ----------

let rescanTimer;
function watchActions() {
  try {
    watch(config.actionsDir, () => {
      clearTimeout(rescanTimer);
      rescanTimer = setTimeout(rescan, 300);
    });
  } catch (err) {
    log(`cannot watch ${config.actionsDir}: ${err.message}`);
  }
}

function rescan() {
  const before = actions;
  actions = scanActions(config.actionsDir);
  for (let i = 0; i < device.keys; i++) {
    const id = binding(i)?.action;
    const a = id && before.get(id);
    const b = id && actions.get(id);
    if (a?.mtime !== b?.mtime || !a !== !b) mountKey(i);
  }
  notify();
}

// ---------- HTTP UI ----------

const sseClients = new Set();
let notifyTimer;
function notify() {
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => {
    const data = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const res of sseClients) res.write(data);
  }, 50);
}

function snapshot() {
  return {
    connected,
    page,
    config,
    device,
    keys: svgs.slice(0, device.keys),
    screen: screenSvg,
    touch: signals().sides.map((s) => s && { color: s.color, urgent: s.urgent, page: s.page }),
    icons: ICON_NAMES,
    actions: [...actions.values()].map((a) => ({
      id: a.id,
      name: a.name,
      desc: a.desc ?? "",
      params: a.params,
      hold: a.hold,
      updown: !!a.updown,
      interval: a.interval,
      preview: renderSvg(staticView(a), config.actionsDir),
    })),
  };
}

let slackReader;
let slackRetryAt = 0;

function needsSlack() {
  return config.pages.some((p) => Object.values(p.keys).some((b) => actions.get(b.action)?.params.some((q) => q.type === "slack")));
}

/** Runs the sidebar reader while a key needs it. It is long-lived because it keeps hold of Slack's window. */
function superviseSlack() {
  if (!needsSlack()) return slackReader?.kill();
  if (slackReader || Date.now() < slackRetryAt) return;
  slackRetryAt = Date.now() + 30_000;
  const args = process.env.MINIDECK_DEBUG ? [SLACK_FILE, "--debug"] : [SLACK_FILE];
  slackReader = spawn(SLACK_SIDEBAR, args, { stdio: ["pipe", "ignore", "inherit"] });
  slackReader.on("error", (err) => { log(`slack-sidebar: ${err.message}`); slackReader = undefined; });
  slackReader.on("exit", () => { slackReader = undefined; });
}

setInterval(superviseSlack, 2000);

let appsRequest;

/** Installed applications, for the UI's picker. The first call exports every icon and takes a few seconds. */
function listApps() {
  appsRequest ??= promisify(execFile)(APP_INFO, ["list", ICONS_DIR], { timeout: 60_000, maxBuffer: 8e6 })
    .then(({ stdout }) => JSON.parse(stdout).map((a) => ({ ...a, icon: a.icon && path.basename(a.icon) })))
    .finally(() => { appsRequest = undefined; });
  return appsRequest;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
  });
}

function send(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  // Only same-origin requests from the page itself may change anything.
  const origin = req.headers.origin;
  if (req.method !== "GET" && origin && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) {
    return send(res, 403, { error: "forbidden" });
  }
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(readFileSync(path.join(ROOT, "ui/index.html")));
    }
    if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, snapshot());
    if (req.method === "GET" && url.pathname === "/api/apps") return send(res, 200, await listApps());
    if (req.method === "GET" && url.pathname === "/api/slack") {
      return send(res, 200, existsSync(SLACK_FILE) ? JSON.parse(readFileSync(SLACK_FILE, "utf8")) : { conversations: [] });
    }
    const icon = /^\/api\/app-icons\/([0-9a-f]+\.png)$/.exec(url.pathname);
    if (req.method === "GET" && icon) {
      const file = path.join(ICONS_DIR, icon[1]);
      if (!existsSync(file)) return send(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=300" });
      return res.end(readFileSync(file));
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (req.method === "PUT" && url.pathname === "/api/config") {
      const body = await readBody(req);
      const next = normalizeConfig({ ...config, pages: body.pages ?? config.pages, brightness: body.brightness ?? config.brightness });
      const brightnessChanged = next.brightness !== config.brightness;
      config = next;
      configVersion++;
      attention.clear();
      saveConfig();
      if (Number.isInteger(body.page) && body.page >= 0) page = body.page;
      if (page >= config.pages.length) page = config.pages.length - 1;
      if (brightnessChanged && connected) toDevice({ type: "brightness", percent: config.brightness });
      mountPage();
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/page") {
      const body = await readBody(req);
      gotoPage(Number(body.page) + 1);
      notify();
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/press") {
      const body = await readBody(req);
      const i = Number(body.key);
      if (!(i >= 0 && i < device.keys)) return send(res, 400, { error: "bad key" });
      const event = ["hold", "down", "up"].includes(body.event) ? body.event : "press";
      await queueEvent(i, event);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/reload") {
      rescan();
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 500, { error: String(err) });
  }
});

server.on("error", (err) => {
  log(`http server: ${err.message}`);
  process.exit(1);
});
server.listen(config.port, "127.0.0.1", () => log(`config UI on http://127.0.0.1:${config.port}`));

const keepAlive = setInterval(() => {
  for (const res of sseClients) res.write(": ping\n\n");
}, 20_000);

function shutdown() {
  clearInterval(keepAlive);
  for (let i = 0; i < MAX_KEYS; i++) unmountKey(i);
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

watchActions();
mountPage();
log(`actions from ${config.actionsDir}: ${[...actions.keys()].join(", ") || "none"}`);
