// @name Claude quota
// @desc Plan usage of the 5-hour or 7-day limit, with pace marker and reset countdown.
// @title Quota
// @icon claude
// @interval 30
// @param kind=five_hour Limit: five_hour or seven_day
// Reads what the mod in mod/minideck-usage writes to ~/.code-command-center/usage.
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

if ((process.argv[2] ?? "render") !== "render") process.exit(0);

const kind = process.env.MINIDECK_PARAM_KIND === "seven_day" ? "seven_day" : "five_hour";
const windowMs = kind === "five_hour" ? 5 * 3600e3 : 7 * 86400e3;
const label = kind === "five_hour" ? "5h" : "7d";
const dir = path.join(os.homedir(), ".code-command-center/usage");
const now = Date.now();

let newest;
for (const name of (() => { try { return readdirSync(dir); } catch { return []; } })()) {
  if (!name.endsWith(".json")) continue;
  try {
    const r = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    const limit = r.limits?.find((l) => l.kind === kind);
    if (limit && (!newest || r.writtenAt > newest.writtenAt)) newest = { writtenAt: r.writtenAt, limit };
  } catch {}
}

const out = (o) => console.log(JSON.stringify({ top: label, ...o }));

if (!newest) {
  out({ value: "—", footer: "no data", fg: "#7d8494" });
  process.exit(0);
}

const resetsAt = Date.parse(newest.limit.resetsAt) || Number(newest.limit.resetsAt) || undefined;
if (resetsAt && now >= resetsAt) {
  out({ value: "0%", progress: 0, footer: "reset", accent: "#5fd38d" });
  process.exit(0);
}

const pct = Math.round(Math.max(0, Math.min(100, newest.limit.percentUsed)));
const pace = resetsAt ? Math.max(0, Math.min(100, ((now - (resetsAt - windowMs)) / windowMs) * 100)) : undefined;

function countdown(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(mm).padStart(2, "0")}m`;
  return `${mm}m`;
}

const stale = now - newest.writtenAt > 3600e3;
const clock = new Date(newest.writtenAt).toTimeString().slice(0, 5);
let accent = "#5fd38d";
if (pct >= 90) accent = "#ff6b6b";
else if (pct >= 70 || (pace !== undefined && pct > pace + 10)) accent = "#ffae4d";

out({
  value: `${pct}%`,
  progress: pct,
  marker: pace,
  accent,
  footer: stale ? `as of ${clock}` : resetsAt ? countdown(resetsAt - now) : "",
});
