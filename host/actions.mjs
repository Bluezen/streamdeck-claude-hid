// Discovers action scripts and runs them. See actions/README.md for the contract.
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const PATH = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  path.join(HOME, ".local/bin"),
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
].join(":");

const INTERPRETERS = {
  ".sh": ["/bin/bash"],
  ".bash": ["/bin/bash"],
  ".zsh": ["/bin/zsh"],
  ".mjs": [process.execPath],
  ".js": [process.execPath],
  ".py": ["/usr/bin/env", "python3"],
  ".rb": ["/usr/bin/env", "ruby"],
};

const META_LINE = /^\s*(?:#|\/\/|--|;|\*)\s*@(\w+)\s*(.*?)\s*$/;

/** Reads the "@key value" header comments of a script. */
export function parseMeta(id, text) {
  const meta = { id, name: id.replace(/\.[^.]+$/, ""), params: [], interval: 0, hold: false };
  for (const line of text.split("\n").slice(0, 60)) {
    const m = META_LINE.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    switch (key) {
      case "name": meta.name = value; break;
      case "desc": meta.desc = value; break;
      case "icon": meta.icon = value; break;
      case "title": meta.title = value; break;
      case "color": meta.color = value; break;
      case "fg": meta.fg = value; break;
      case "accent": meta.accent = value; break;
      // seconds between renders, or "once" to render only when the key appears
      case "interval": meta.interval = value === "once" ? -1 : Math.max(0, Number(value) || 0); break;
      case "hold": meta.hold = value === "" || value === "true"; break;
      // Runs "down" when the key goes down and "up" when it comes back, instead of "press".
      case "updown": meta.updown = value === "" || value === "true"; break;
      case "attention": meta.attention = value === "" || value === "true"; break;
      case "param": {
        // @param id[:type][=default] Label shown in the UI. Types: text (default), bool, app, slack.
        const pm = /^([A-Za-z_]\w*)(?::(text|bool|app|slack))?(?:=(\S*))?\s*(.*)$/.exec(value);
        if (pm) {
          const type = pm[2] ?? "text";
          let def = pm[3] ?? "";
          if (type === "bool") def = def === "true" ? "true" : "false";
          meta.params.push({ id: pm[1], type, default: def, label: pm[4] || pm[1] });
        }
        break;
      }
    }
  }
  return meta;
}

export function scanActions(dir) {
  mkdirSync(dir, { recursive: true });
  const actions = new Map();
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".") || name.startsWith("_") || /\.(md|json|txt|svg|png|jpe?g)$/i.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = statSync(file);
      if (!st.isFile()) continue;
      const head = readFileSync(file, "utf8").slice(0, 8192);
      actions.set(name, { ...parseMeta(name, head), file, mtime: st.mtimeMs });
    } catch {
      // unreadable file: skip
    }
  }
  return actions;
}

/** The static look of an action, from its header. */
export function staticView(meta) {
  const view = {};
  for (const k of ["icon", "title", "color", "fg", "accent"]) if (meta[k] !== undefined) view[k] = meta[k];
  if (view.title === undefined && view.icon === undefined) view.title = meta.name;
  return view;
}

/** Interprets a script's stdout: an SVG, a JSON object, or plain text shown as the key's value. */
export function parseOutput(stdout) {
  const text = stdout.trim();
  if (text === "") return undefined;
  if (text.startsWith("<svg")) return { svg: text };
  if (text.startsWith("{")) {
    // Several JSON lines: the last complete one wins.
    const lines = text.split("\n").reverse();
    for (const line of [text, ...lines]) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
      } catch {}
    }
    return undefined;
  }
  return { value: text.split("\n")[0] };
}

/**
 * Runs one script event. Resolves with { ok, output, stderr, code }.
 * ctx: { event, key, page, params, stateDir, timeoutMs, hidden }
 */
export function runAction(meta, ctx) {
  const ext = path.extname(meta.file).toLowerCase();
  const interp = INTERPRETERS[ext];
  const [cmd, ...pre] = interp ?? [meta.file];
  const args = interp ? [...pre, meta.file, ctx.event] : [ctx.event];
  mkdirSync(ctx.stateDir, { recursive: true });
  const env = {
    HOME,
    USER: os.userInfo().username,
    PATH,
    LANG: process.env.LANG ?? "en_US.UTF-8",
    TMPDIR: os.tmpdir(),
    MINIDECK_EVENT: ctx.event,
    MINIDECK_KEY: String(ctx.key),
    MINIDECK_PAGE: String(ctx.page + 1),
    MINIDECK_STATE_DIR: ctx.stateDir,
    MINIDECK_ACTIONS_DIR: path.dirname(meta.file),
    MINIDECK_HIDDEN: ctx.hidden ? "1" : "",
  };
  for (const p of meta.params) {
    const v = ctx.params?.[p.id];
    let value = v === undefined || v === "" ? p.default : String(v);
    if (p.type === "bool") value = value === "true" ? "true" : "false";
    env[`MINIDECK_PARAM_${p.id.toUpperCase()}`] = value;
  }
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(cmd, args, { cwd: path.dirname(meta.file), env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ ok: false, stderr: String(err), code: -1 });
      return;
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), ctx.timeoutMs ?? 10_000);
    child.stdout.on("data", (d) => { if (stdout.length < 512 * 1024) stdout += d; });
    child.stderr.on("data", (d) => { if (stderr.length < 16 * 1024) stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, stderr: String(err), code: -1 });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: parseOutput(stdout), stderr: stderr.trim(), code: code ?? signal });
    });
  });
}
