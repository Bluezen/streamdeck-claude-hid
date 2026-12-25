// @name Claude session
// @desc Shows a Claude Code thread (project, thread name, status as color: green idle, blue busy, orange needs input, grey stopped). Press to open it. When it waits for a permission and is already in front, the key shows "OK ?" and a press allows it once.
// @icon claude
// @title Claude
// @color #16181d
// @accent #d97757
// @interval 3
// @param slot=1 Thread slot (1 = running thread you last wrote in, not pinned elsewhere; stopped threads come after)
// @param project Pin to a project folder (absolute path, overrides slot)
// @param client=desktop Which sessions: desktop (Claude app only) or all
// @param stopped:bool=true Show stopped threads (Claude app threads whose process ended, most recent first)
// @param stop_on_hold:bool=true Long-press stops the thread and hides it from the deck until it is used again (the key then moves to the next one)
// @param allow:bool=true Second press answers "Allow once" to a permission prompt (needs Accessibility for mini-hid)
// @hold
// @attention
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const event = process.argv[2] ?? "render";
const slot = Math.max(1, Number(process.env.MINIDECK_PARAM_SLOT) || 1);
const project = (process.env.MINIDECK_PARAM_PROJECT ?? "").replace(/\/+$/, "");
const client = process.env.MINIDECK_PARAM_CLIENT || "desktop";
const showStopped = process.env.MINIDECK_PARAM_STOPPED !== "false";
const allowOnPress = process.env.MINIDECK_PARAM_ALLOW !== "false";
const CLAUDE_APP = "com.anthropic.claudefordesktop";

function claudeBinary() {
  const home = os.homedir();
  for (const f of [path.join(home, ".local/bin/claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]) {
    if (existsSync(f)) return f;
  }
  return "claude";
}

const CACHE = path.join(os.tmpdir(), "minideck-claude-threads.json");
const APP_SESSIONS = path.join(os.homedir(), "Library/Application Support/Claude/claude-code-sessions");
const STATE_DIR = path.join(process.env.MINIDECK_HOME ?? path.join(os.homedir(), ".minideck"), "state");
const SEEN_FILE = path.join(STATE_DIR, "claude-seen.json");
// Threads hidden by a long-press: cliSessionId -> time. They come back once used again.
const HIDDEN_FILE = path.join(STATE_DIR, "claude-hidden.json");
// Thread for which this key currently shows "OK ?": only that one can be allowed by a press.
const ARMED_FILE = path.join(process.env.MINIDECK_STATE_DIR ?? STATE_DIR, "armed.json");
const ALLOW_HELPER = path.join(import.meta.dirname, "../build/claude-allow");

// Several keys refresh at once: share one listing for a few seconds.
function listing() {
  try {
    if (Date.now() - statSync(CACHE).mtimeMs < 2500) return JSON.parse(readFileSync(CACHE, "utf8"));
  } catch {}
  const threads = buildThreads();
  try { writeFileSync(CACHE, JSON.stringify(threads)); } catch {}
  return threads;
}

// Running Claude Code processes, with the app hosting each one.
function liveAgents() {
  const agents = JSON.parse(
    execFileSync(claudeBinary(), ["agents", "--json"], {
      timeout: 6000,
      env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    }).toString(),
  ).filter((a) => a.kind === "interactive" && a.pid !== undefined);
  const ps = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,comm="]).toString();
  const procs = new Map();
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3] });
  }
  for (const a of agents) {
    // Walk up the process tree to find the app hosting the session.
    let pid = a.pid;
    for (let i = 0; i < 12 && pid > 1; i++) {
      const p = procs.get(pid);
      if (!p) break;
      const app = /^(.*?\.app)\/Contents\/MacOS\//.exec(p.comm);
      if (app && !p.comm.includes("/claude-code/")) {
        a.app = app[1];
        break;
      }
      pid = p.ppid;
    }
    a.desktop = a.app?.endsWith("/Claude.app") ?? false;
  }
  return agents;
}

// Thread records of the Claude app, recently touched, by Claude Code session id.
// The app keeps a thread after its process stops (sleep, quit, stop): those show as stopped.
function appSessions() {
  const byCli = new Map();
  const recent = Date.now() - 3 * 86400e3;
  const walk = (dir, depth) => {
    let names = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const file = path.join(dir, name);
      if (depth < 2) { walk(file, depth + 1); continue; }
      if (!name.startsWith("local_") || !name.endsWith(".json")) continue;
      try {
        if (statSync(file).mtimeMs < recent) continue;
        const s = JSON.parse(readFileSync(file, "utf8"));
        if (s.cliSessionId) byCli.set(s.cliSessionId, s);
      } catch {}
    }
  };
  walk(APP_SESSIONS, 0);
  return byCli;
}

function buildThreads() {
  const records = appSessions();
  const agents = liveAgents();
  const live = new Map(agents.map((a) => [a.sessionId, a]));
  const threads = [];
  for (const r of records.values()) {
    if (r.isArchived) continue;
    const a = live.get(r.cliSessionId);
    threads.push({
      id: r.sessionId,
      cliSessionId: r.cliSessionId,
      cwd: r.cwd ?? a?.cwd,
      name: r.title || a?.name,
      status: a?.status ?? "stopped",
      waitingFor: a?.waitingFor,
      pid: a?.pid,
      desktop: true,
      createdAt: r.createdAt ?? 0,
      lastActivityAt: r.lastActivityAt ?? 0,
      // Your last message in the thread: moves when you use it, not on every Claude turn.
      lastUsedAt: r.latestUserFrameAt ?? r.createdAt ?? 0,
      lastFocusedAt: r.lastFocusedAt ?? 0,
      lastTurnEdgeAt: r.lastTurnEdgeAt ?? 0,
    });
    live.delete(r.cliSessionId);
  }
  // Running sessions the app has no thread for (terminal, IDE).
  for (const a of live.values()) {
    threads.push({
      cliSessionId: a.sessionId,
      cwd: a.cwd,
      name: a.name,
      status: a.status,
      pid: a.pid,
      app: a.app,
      desktop: a.desktop,
      createdAt: a.startedAt ?? 0,
      lastActivityAt: a.startedAt ?? 0,
      lastUsedAt: a.startedAt ?? 0,
    });
  }
  markSeen(threads);
  return threads;
}

// ---------- "needs to be seen" ----------
// The Claude app records, per thread, when it was last opened (lastFocusedAt) and
// when its last turn ended (lastTurnEdgeAt). A thread needs to be seen when a turn
// ended after the user last looked at it. The thread open in the Claude app while
// the app is in front counts as looked at; that is remembered in SEEN_FILE.

function claudeInFront() {
  try {
    const asn = execFileSync("/usr/bin/lsappinfo", ["front"], { timeout: 1000 }).toString().trim();
    const info = execFileSync("/usr/bin/lsappinfo", ["info", "-only", "bundleid", asn], { timeout: 1000 }).toString();
    return info.includes(CLAUDE_APP);
  } catch {
    return false;
  }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; }
}

function writeJson(file, value) {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  } catch {}
}

const readSeen = () => readJson(SEEN_FILE);
const writeSeen = (seen) => writeJson(SEEN_FILE, seen);

function markSeen(threads) {
  const seen = readSeen();
  let open;
  for (const t of threads) {
    if (t.id && (open === undefined || t.lastFocusedAt > open.lastFocusedAt)) open = t;
  }
  const now = Date.now();
  if (open && claudeInFront()) {
    open.inFront = true;
    seen[open.cliSessionId] = now;
  }
  for (const t of threads) {
    if (!t.id) continue;
    const lastLook = Math.max(t.lastFocusedAt, seen[t.cliSessionId] ?? 0);
    t.unseen = (t.status === "idle" || t.status === "stopped") && t.lastTurnEdgeAt > lastLook + 1500;
  }
  // Forget threads that are gone.
  const known = new Set(threads.map((t) => t.cliSessionId));
  for (const id of Object.keys(seen)) if (!known.has(id)) delete seen[id];
  writeSeen(seen);
}

// Projects pinned on other keys are not offered to slot keys.
function pinnedProjects() {
  try {
    const home = process.env.MINIDECK_HOME ?? path.join(os.homedir(), ".minideck");
    const config = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"));
    const pins = new Set();
    for (const page of config.pages ?? []) {
      for (const b of Object.values(page.keys ?? {})) {
        if (b.action === "claude-session.mjs" && b.params?.project) pins.add(b.params.project.replace(/\/+$/, ""));
      }
    }
    return pins;
  } catch {
    return new Set();
  }
}

function inProject(cwd, dir) {
  return cwd === dir || cwd?.startsWith(dir + "/");
}

// Running threads first, then stopped ones, each by your last message in the thread
// (most recent first). Claude's own turns do not reorder the keys.
function pick() {
  const hidden = readJson(HIDDEN_FILE);
  const pool = listing().filter(
    (t) => (client === "all" || t.desktop) && !(hidden[t.cliSessionId] >= t.lastActivityAt && !t.pid),
  );
  const byUse = (a, b) => b.lastUsedAt - a.lastUsedAt;
  const running = pool.filter((t) => t.pid).sort(byUse);
  const stopped = showStopped ? pool.filter((t) => !t.pid).sort(byUse) : [];
  if (project) {
    return running.find((t) => inProject(t.cwd, project)) ?? stopped.find((t) => inProject(t.cwd, project));
  }
  const pins = [...pinnedProjects()];
  const free = [...running, ...stopped].filter((t) => !pins.some((p) => inProject(t.cwd, p)));
  return free[slot - 1];
}

const asksPermission = (t) => allowOnPress && t?.status === "waiting" && t.waitingFor === "permission prompt";
const canAllow = (t) => asksPermission(t) && !!t.inFront && !!t.id;

function freshThread(cliSessionId) {
  rmSync(CACHE, { force: true });
  return listing().find((t) => t.cliSessionId === cliSessionId);
}

const STATUS = {
  idle: { top: "idle", color: "#0f2e1b", accent: "#5fd38d" },
  busy: { top: "busy", color: "#10233f", accent: "#7fb0ff" },
  waiting: { top: "input", color: "#4a2508", accent: "#ffae4d" },
  stopped: { top: "stopped", color: "#1c1e23", accent: "#6b7280", fg: "#a3a9b4" },
};

let session;
try {
  session = pick();
} catch (err) {
  if (event === "render") {
    console.log(JSON.stringify({ icon: "claude", title: "error", top: "claude", accent: "#ff6b6b" }));
    process.exit(0);
  }
}

const armed = readJson(ARMED_FILE).cliSessionId;
// A key on a page that is not displayed never arms: nobody has seen its "OK ?".
if (event === "render" && !process.env.MINIDECK_HIDDEN && canAllow(session)) writeJson(ARMED_FILE, { cliSessionId: session.cliSessionId });
else rmSync(ARMED_FILE, { force: true });

if (event === "render") {
  if (!session) {
    const label = project ? path.basename(project) : `slot ${slot}`;
    console.log(JSON.stringify({ icon: "claude", title: label, accent: "#3c4250", fg: "#7d8494" }));
  } else {
    const s = STATUS[session.status] ?? STATUS.idle;
    const projectName = path.basename(session.cwd ?? "?");
    // Named thread: project on top, thread name fills the key, status shows as the key color.
    // Unnamed thread: icon, status on top, project at the bottom.
    const view = session.name
      ? { bgIcon: "claude", top: projectName, text: session.name, color: s.color, accent: s.accent }
      : { icon: "claude", top: s.top, title: projectName, color: s.color, accent: s.accent };
    if (s.fg) view.fg = s.fg;
    if (canAllow(session)) view.footer = "OK ?";
    // Glowing outline: slow while thinking, fast while asking, steady pulse when a reply waits to be seen.
    if (session.status === "busy") view.glow = "slow";
    else if (session.status === "waiting") view.glow = "fast";
    else if (session.unseen) view.glow = true;
    const isWaiting = session.status === "waiting" && !session.inFront;
    if (isWaiting || session.unseen) {
      view.attention = {
        id: isWaiting ? `${session.cliSessionId}:waiting` : `${session.cliSessionId}:${session.lastTurnEdgeAt}`,
        level: isWaiting ? "urgent" : "info",
        label: session.name || projectName,
        color: "#ff7a1a",
      };
    }
    console.log(JSON.stringify(view));
  }
} else if (event === "hold" && process.env.MINIDECK_PARAM_STOP_ON_HOLD !== "false") {
  if (!session) process.exit(1);
  // Ends the Claude Code process of the thread. The Claude app keeps the thread, stopped, in its sidebar.
  const alive = () => { try { process.kill(session.pid, 0); return true; } catch { return false; } };
  if (session.pid) {
    process.kill(session.pid, "SIGTERM");
    const deadline = Date.now() + 4000;
    while (alive() && Date.now() < deadline) execFileSync("/bin/sleep", ["0.2"]);
    if (alive()) process.exit(1);
  }
  // Hide it from the deck until it is used again.
  const hidden = readJson(HIDDEN_FILE);
  const known = new Set(listing().map((t) => t.cliSessionId));
  for (const id of Object.keys(hidden)) if (!known.has(id)) delete hidden[id];
  hidden[session.cliSessionId] = Date.now();
  writeJson(HIDDEN_FILE, hidden);
  // Drop the shared listing so every key moves on at its next render.
  rmSync(CACHE, { force: true });
} else if (event === "press" && armed && armed === session?.cliSessionId && canAllow(freshThread(armed))) {
  // The app records a thread switch one second late, so the helper checks which thread is on screen.
  execFileSync(ALLOW_HELPER, [session.id], { timeout: 6000, stdio: ["ignore", "ignore", "inherit"] });
  rmSync(CACHE, { force: true });
} else if (event === "press" || event === "hold") {
  if (session?.cliSessionId) {
    const seen = readSeen();
    seen[session.cliSessionId] = Date.now();
    writeSeen(seen);
    rmSync(CACHE, { force: true });
  }
  if (/^local_[A-Za-z0-9-]{1,64}$/.test(session?.id ?? "")) {
    // Opens the app's own thread, running or stopped (a stopped one resumes when you write in it).
    execFileSync("/usr/bin/open", ["-b", CLAUDE_APP, `claude://code/continue?session=${session.id}`]);
  } else if (session?.desktop && /^[0-9a-f-]{36}$/i.test(session.cliSessionId ?? "")) {
    execFileSync("/usr/bin/open", ["-b", CLAUDE_APP, `claude://resume?session=${session.cliSessionId}`]);
  } else if (session?.app) {
    execFileSync("/usr/bin/open", ["-a", session.app]);
  } else {
    execFileSync("/usr/bin/open", ["-b", CLAUDE_APP]);
  }
}

// The key redraws right after a press: wait for the thread to be in front so it can show "OK ?" at once.
if (event === "press" && asksPermission(session) && armed !== session.cliSessionId) {
  const deadline = Date.now() + 2000;
  while (!canAllow(freshThread(session.cliSessionId)) && Date.now() < deadline) execFileSync("/bin/sleep", ["0.2"]);
}
