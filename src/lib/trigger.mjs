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

// The whole generated form, not just its opening: a typed prompt that quotes the tag stays typed.
export const isTaskText = (text) => {
  const t = String(text || "").trim();
  return t.startsWith(TASK_PREFIX) && t.includes("</task-notification>");
};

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
// Each only in the exact form Claude Code writes, so a typed prompt that starts with the same
// words ("[Request interrupted by user] what does this mean?") is still a prompt.
const COMMAND = /^\s*<command-(name|message)>[^<]*<\/command-\1>/;
const LOCAL_COMMAND = /^\s*<local-command-(stdout|stderr)>[\s\S]*<\/local-command-\1>\s*$/;
const INTERRUPTED = /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/;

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
 * whether the model did any work in it — true, false, or null when that is not known (a row
 * stored with its counts and tokens off): { kind: "command", name? } | { kind: "interrupted" }
 * | null. A slash command is a request unless it is known that the model did nothing for it.
 */
export function textTrigger(text, worked) {
  const t = String(text || "");
  if (INTERRUPTED.test(t)) return { kind: "interrupted" };
  if (LOCAL_COMMAND.test(t)) return { kind: "command" };
  if (COMMAND.test(t) && worked === false) return compact({ kind: "command", name: commandLine(t)?.split(" ")[0] || null });
  return null;
}

// Whether a stored row's model did any work: true or false where its counts, tokens or cost say
// so, null where none was recorded.
function storedWork(row) {
  const tokens = row.usage && typeof row.usage === "object"
    ? Object.values(row.usage).reduce((a, v) => a + (typeof v === "number" ? v : 0), 0) : null;
  const evidence = [
    typeof row.counts?.apiCalls === "number" ? row.counts.apiCalls > 0 : null,
    Array.isArray(row.subagents) ? row.subagents.length > 0 : null,
    tokens === null ? null : tokens > 0,
    typeof row.cost?.total === "number" ? row.cost.total > 0 : null,
  ];
  if (evidence.includes(true)) return true;
  return evidence.includes(false) ? false : null;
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
  // A row that recorded why it started (an origin this version may not know) keeps that.
  if (!row.synthetic && !row.trigger && isTaskText(row.prompt)) {
    next = { ...next, synthetic: "task", trigger: compact({ kind: "task", status: taskStatus(row.prompt) }) };
  } else if (!row.synthetic && !row.trigger) {
    const trigger = textTrigger(row.prompt, storedWork(row));
    if (trigger) next = { ...next, synthetic: trigger.kind, trigger };
  }
  if (!row.vendor && row.cliVersion && /^claude-[a-z]/i.test(String(row.model || ""))) next = { ...next, vendor: "anthropic" };
  return next;
}

// Context Codex sends in the user role (AGENTS.md, the environment, user instructions).
// Codex 0.171 stopped writing the event that marked real prompts, so older versions of this
// tool stored each such block as a prompt of its own, with no work in it.
const CODEX_CONTEXT = /^\s*(# AGENTS\.md instructions|<environment_context>|<user_instructions>)/;

/**
 * A stored Codex row that is only that context: no request, no tokens, no cost. A re-read
 * drops it; this reaches rows whose rollout is gone. A row with any work is never matched.
 */
export function isCodexContextRow(row) {
  if (!row || row.provider !== "codex" || !CODEX_CONTEXT.test(String(row.prompt || ""))) return false;
  const usage = row.usage || {};
  const tokens = Object.values(usage).reduce((n, v) => n + (Number(v) || 0), 0);
  return !(row.counts && row.counts.apiCalls) && tokens === 0 && !(row.cost && row.cost.total);
}
