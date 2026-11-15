// Why a Claude turn started, when nobody typed it. Zero dependencies, no file access: the
// parser uses it on transcript entries, and the dashboard server (a copy sits beside each
// viewer bundle) on stored rows whose transcripts are gone.
//
// Claude Code marks each user entry with `origin` (newer versions also `turnOrigin`):
//  - "task-notification": a background task (agent, shell command, scheduled task) finished,
//    stopped or failed. Written as a plain, visible entry, so older versions of this tool
//    took it for a typed prompt. The text starts "<task-notification>" in every version.
//  - "peer": a message from another agent, written as a hidden (isMeta) entry. A subagent's
//    hand-back carries `handback: true` and its agent id in `from`; a message from another
//    session carries `fromSession` ("local_<id>") and that session's title in `name`.
// A "human" origin, or none at all (older versions), is a typed prompt.

const TASK_PREFIX = "<task-notification>";

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
  return "";
};

/** The status a task notification reports: completed, stopped, failed, killed, or null. */
export function taskStatus(text) {
  const m = /<status>\s*([a-z_-]+)\s*<\/status>/i.exec(String(text || ""));
  return m ? m[1].toLowerCase() : null;
}

/** A task notification's own one-line summary, or null. */
export function taskSummary(text) {
  const m = /<summary>([\s\S]*?)<\/summary>/i.exec(String(text || ""));
  return m ? m[1].trim().split("\n")[0].trim() || null : null;
}

// Only the fields that are known.
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));

export const isTaskText = (text) => String(text || "").trimStart().startsWith(TASK_PREFIX);

/**
 * Why a transcript entry starts a turn: null for a typed prompt, else
 * { kind: "task", status } | { kind: "peer", via: "subagent" | "session", from, name } | { kind }.
 */
export function entryTrigger(e) {
  if (!e || typeof e !== "object") return null;
  const origin = e.origin && typeof e.origin === "object" ? e.origin : null;
  const kind = (origin && origin.kind) || (typeof e.turnOrigin === "string" ? e.turnOrigin : null);
  const text = textOf(e.message && e.message.content);
  if (kind === "task-notification" || kind === "task_notification" || ((!kind || kind === "human") && isTaskText(text))) {
    return compact({ kind: "task", status: taskStatus(text) });
  }
  if (kind === "peer") {
    const o = origin || {};
    const fromSession = typeof o.fromSession === "string" ? o.fromSession : null;
    const via = o.handback === true || (!fromSession && /^a[0-9a-f]{8,}$/.test(String(o.from || ""))) ? "subagent" : "session";
    return compact({
      kind: "peer", via,
      from: via === "session" ? fromSession : (typeof o.from === "string" ? o.from : null),
      name: typeof o.name === "string" ? o.name : null,
    });
  }
  if (kind && kind !== "human") return { kind: String(kind) };
  return null;
}

// Entries Claude Code writes as user entries that are not a request to the model:
//  - "<command-name>/compact</command-name>" (newer versions lead with "<command-message>"):
//    a slash command. One that set the model to work (a skill, a custom command) is a real
//    request and stays a prompt; one that did no model work (/compact, /clear, /model) is not.
//  - "<local-command-stdout>Compacted</local-command-stdout>": a local command's output.
//  - "[Request interrupted by user]": written when the user stops a turn.
const COMMAND = /^\s*<command-(?:name|message)>/;
const LOCAL_COMMAND = /^\s*<local-command-/;
const INTERRUPTED = /^\s*\[Request interrupted\b/;

/** "/grill-me plan a comparison app": a slash command's own line, or null. */
export function commandLine(text) {
  const t = String(text || "");
  if (!COMMAND.test(t)) return null;
  const named = /<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(t)?.[1];
  const message = /<command-message>\s*([^<]*?)\s*<\/command-message>/.exec(t)?.[1];
  const name = named || message;
  if (!name) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim().split("\n")[0] || "";
  return (name.startsWith("/") ? name : "/" + name) + (args ? " " + args : "");
}

/**
 * Why a turn that no entry origin explains is still not a typed request, from its text and
 * whether the model did any work in it: { kind: "command", name? } | { kind: "interrupted" } | null.
 */
export function textTrigger(text, worked) {
  const t = String(text || "");
  if (INTERRUPTED.test(t)) return { kind: "interrupted" };
  if (LOCAL_COMMAND.test(t)) return { kind: "command" };
  if (COMMAND.test(t) && !worked) return compact({ kind: "command", name: commandLine(t)?.split(" ")[0] || null });
  return null;
}

/** The kinds that are not counted as prompts: nobody typed a request to the model. */
export const NOT_TYPED = new Set(["task", "peer", "command", "interrupted"]);

/** A hidden entry that still opens a turn: a message from another agent or session. */
export const opensHiddenTurn = (e) => !!e && e.isMeta === true && entryTrigger(e)?.kind === "peer";

/**
 * A short line to show instead of a labelled turn's raw prompt, which is markup nobody typed:
 * "task completed: <summary>", or the first line of another agent's message. Null for a typed
 * prompt, or when nothing readable is found.
 */
export function promptLabel(row) {
  const text = String((row && row.prompt) || "");
  const kind = row && row.trigger && row.trigger.kind;
  if (kind === "task") {
    const summary = taskSummary(text);
    return `task ${row.trigger.status || "finished"}${summary ? ": " + summary : ""}`;
  }
  if (kind === "peer") {
    const body = text.includes("The report follows:") ? text.slice(text.indexOf("The report follows:") + 19) : text;
    const line = body.replace(/<[^>]*>/g, "\n").replace(/^\s*Another Claude session sent a message:/, "")
      .split("\n").map((s) => s.trim()).find(Boolean);
    return line ? line.slice(0, 200) : null;
  }
  if (kind === "interrupted") return "interrupted";
  if (LOCAL_COMMAND.test(text)) {
    const out = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    return out ? "command output: " + out.slice(0, 160) : "command output";
  }
  // A slash command, whether or not it set the model to work, reads as the user wrote it.
  const command = commandLine(text);
  return command ? command.slice(0, 200) : null;
}

/**
 * Label a stored row the way a fresh read would, for rows whose transcript is gone: a Claude
 * row with no label whose prompt is a task notification, a slash command that did no model
 * work, a command's output or an interruption, and a Claude model's row stored
 * before rows named their vendor (before August 2026) — only where the row recorded its
 * other metadata, since a project that turned that group off keeps it off. Returns the same
 * row when unchanged.
 */
export function labelStoredRow(row) {
  if (!row || (row.provider && row.provider !== "claude")) return row;
  let next = row;
  if (!row.synthetic && isTaskText(row.prompt)) {
    next = { ...next, synthetic: "task", trigger: compact({ kind: "task", status: taskStatus(row.prompt) }) };
  } else if (!row.synthetic) {
    const worked = (row.counts?.apiCalls || 0) > 0 || (Array.isArray(row.subagents) && row.subagents.length > 0);
    const trigger = textTrigger(row.prompt, worked);
    if (trigger) next = { ...next, synthetic: trigger.kind, trigger };
  }
  if (!row.vendor && row.cliVersion && /^claude-[a-z]/i.test(String(row.model || ""))) next = { ...next, vendor: "anthropic" };
  return next;
}
