// @name Slack conversation
// @desc Opens a Slack conversation. Lights up when unread, glows for a mention or a direct message.
// @title Slack

// @icon mail
// @interval 3
// @attention

// @param conversation:slack Conversation
// @param label Key label (defaults to the conversation name)

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const FILE = path.join(process.env.MINIDECK_STATE_DIR, "../../slack.json");
const [team, id] = (process.env.MINIDECK_PARAM_CONVERSATION ?? "").split("/");

if (process.argv[2] === "press") {
  if (!team || !id) throw new Error("no conversation chosen");
  execFileSync("/usr/bin/open", [`slack://channel?team=${encodeURIComponent(team)}&id=${encodeURIComponent(id)}`]);
  process.exit(0);
}
if (process.argv[2] !== "render") process.exit(0);

const out = (view) => console.log(JSON.stringify({ bgIcon: "mail", color: "#16181d", ...view }));

let reading;
try { reading = JSON.parse(readFileSync(FILE, "utf8")); } catch {}
const found = reading?.conversations.find((c) => c.id === id);

if (!id) {
  out({ text: "Choose a conversation", dim: true });
} else {
  const isDirect = id.startsWith("D");
  const text = process.env.MINIDECK_PARAM_LABEL || (found ? `${isDirect ? "" : "#"}${found.name}` : "Slack");
  // Slack cannot always be read: past two minutes, show when the state was seen.
  const isStale = !reading || Date.now() - reading.readAt > 120_000;
  const seenAt = reading && new Date(reading.readAt).toTimeString().slice(0, 5);
  if (!found) out({ text, footer: "no state", accent: "#7d8494" });
  else if (found.unread) {
    const isUrgent = isDirect || found.mentions > 0;
    out({
      attention: isStale ? undefined : { id: `${id}:${found.mentions}`, level: isUrgent ? "urgent" : "info", label: text, color: "#a040ff" },
      text,
      color: "#3b1d3f",
      accent: "#e0a3e8",
      footer: isStale ? `at ${seenAt}` : found.mentions > 0 ? `${found.mentions} new` : "new",
      glow: !isStale && isUrgent ? "slow" : undefined,
      glowColor: "#e0a3e8",
    });
  } else out({ text, footer: isStale ? `at ${seenAt}` : undefined, accent: "#7d8494", fg: "#b4bac8" });
}
