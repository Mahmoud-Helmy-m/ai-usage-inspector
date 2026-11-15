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
  return null;
}

/**
 * Label a stored row the way a fresh read would, for rows whose transcript is gone: a Claude
 * row with no label whose prompt is a task notification, and a Claude model's row stored
 * before rows named their vendor (before August 2026) — only where the row recorded its
 * other metadata, since a project that turned that group off keeps it off. Returns the same
 * row when unchanged.
 */
export function labelStoredRow(row) {
  if (!row || (row.provider && row.provider !== "claude")) return row;
  let next = row;
  if (!row.synthetic && isTaskText(row.prompt)) {
    next = { ...next, synthetic: "task", trigger: compact({ kind: "task", status: taskStatus(row.prompt) }) };
  }
  if (!row.vendor && row.cliVersion && /^claude-[a-z]/i.test(String(row.model || ""))) next = { ...next, vendor: "anthropic" };
  return next;
}
