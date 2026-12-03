// Reading the Antigravity CLI's (`agy`) own records. Node builtins only; node:sqlite is
// loaded lazily (Node >= 22.5) through the shared helpers, so the package still imports on
// older Node.
//
// ~/.gemini/antigravity-cli/
//   conversations/<id>.db   one SQLite database per conversation (WAL mode):
//     steps(idx, step_type, metadata, ...)  every step; metadata is a CortexStepMetadata
//                                           message (created_at=1, completed_at=8)
//     gen_metadata(idx, data)               one CortexStepGeneratorMetadata per model call
//     trajectory_metadata_blob(id, data)    workspaces, branch, creation time
//     parent_references(idx, data)          a CortexTrajectoryReference per parent
//   brain/<id>/.system_generated/logs/transcript.jsonl
//                                           one JSON line per step — read only for the
//                                           typed prompt and the tool calls; its token
//                                           counts repeat what the database holds.
// The IDE (~/.gemini/antigravity, antigravity-ide) encrypts its conversations; nothing of
// it is read here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openROStatus, queryAll, queryGet, sqliteScanError } from "../../lib/sqlite.mjs";
import * as pb from "./protobuf.mjs";

export function cliHome() {
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}
export const conversationsDir = () => path.join(cliHome(), "conversations");
export const transcriptFile = (id) => path.join(cliHome(), "brain", id, ".system_generated", "logs", "transcript.jsonl");

export const STEP = Object.freeze({ USER_INPUT: 14, PLANNER_RESPONSE: 15, ERROR: 17, SYSTEM: 101, TOOL: 132 });
// CortexTrajectoryReferenceType: only a subagent's conversation belongs under its parent;
// a fork or a pruned copy is a conversation of its own.
export const SUBAGENT_FORK = 6;

const SCHEMA = {
  steps: ["idx", "step_type", "metadata"],
  gen_metadata: ["idx", "data"],
  trajectory_metadata_blob: ["data"],
};
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function detect() {
  try {
    return fs.statSync(conversationsDir()).isDirectory();
  } catch {
    return false;
  }
}

function stat(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

/** The files behind a conversation: its database, the database's WAL, and its transcript. */
export function sourceFiles(id) {
  const db = path.join(conversationsDir(), `${id}.db`);
  return [db, `${db}-wal`, transcriptFile(id)];
}

/** A marker that changes whenever any file behind the conversation changes. */
export function stamp(id) {
  return sourceFiles(id).map((f) => {
    const s = stat(f);
    return s ? `${s.mtimeMs}:${s.size}` : "-";
  }).join("|");
}

/** A workspace URI ("file:///K:/Tools/x") as a local path ("K:\Tools\x"), or null. */
export function uriToPath(uri) {
  if (typeof uri !== "string" || !uri) return null;
  if (!/^file:/i.test(uri)) return path.isAbsolute(uri) ? uri : null;
  try {
    return fileURLToPath(uri);
  } catch {
    // A Windows drive URI read on another OS (or the reverse): decode it by hand.
    const m = /^file:\/\/\/?([A-Za-z]:)?(\/.*)?$/.exec(uri);
    if (!m) return null;
    return decodeURIComponent((m[1] || "") + (m[2] || ""));
  }
}

/** Workspaces, branch and creation time from a trajectory_metadata_blob row. */
export function parseTrajectoryMeta(buf) {
  const out = { workspaces: [], branch: null, createdMs: null };
  if (!buf) return out;
  try {
    for (const ws of pb.getAll(buf, [1])) {
      if (!Buffer.isBuffer(ws)) continue;
      const p = uriToPath(pb.str(ws, [1]));
      if (p && !out.workspaces.includes(p)) out.workspaces.push(p);
      if (out.branch == null) out.branch = pb.str(ws, [4]) || null;
    }
    out.createdMs = pb.timestampMs(buf, [2]);
  } catch {}
  return out;
}

/**
 * One model call from a gen_metadata row, or null when the row carries no usage (a call that
 * failed). Retries (chat_model.retry_infos) repeat the usage they add up to; they are never
 * counted on top of it.
 */
export function parseCall(buf) {
  const usage = pb.get(buf, [1, 4]);
  if (!Buffer.isBuffer(usage)) return null;
  const n = (f) => pb.int(usage, [f]) || 0;
  const call = {
    steps: pb.ints(buf, [2]),
    model: pb.str(buf, [1, 19]) || null,
    label: pb.str(buf, [1, 21]) || null,
    requested: pb.str(buf, [3, 28]) || null,
    input: n(2),
    output: n(3),
    cacheWrite: n(4),
    cacheRead: n(5),
    thinking: n(9),
    response: n(10),
    window: pb.int(buf, [1, 9, 10, 4]) || null,
  };
  if (!(call.input || call.output || call.cacheWrite || call.cacheRead)) return null;
  return call;
}

/**
 * Conversations whose files changed at or after `sinceMs`:
 * { status, detail?, conversations: [{ id, cwd, mtimeMs }] }. cwd comes from the database, so
 * every reference knows which project's store it belongs in before it is parsed.
 */
export async function listConversations({ sinceMs = 0 } = {}) {
  let names = [];
  try {
    names = fs.readdirSync(conversationsDir());
  } catch {
    return { status: "ok", conversations: [] };
  }
  const conversations = [];
  let status = "ok";
  let detail = null;
  for (const name of names) {
    if (!name.endsWith(".db")) continue;
    const id = name.slice(0, -3);
    if (!ID.test(id)) continue;
    const mtimeMs = Math.max(0, ...sourceFiles(id).map((f) => stat(f)?.mtimeMs || 0));
    if (mtimeMs < sinceMs) continue;
    const meta = await readMeta(id);
    if (meta.status !== "ok") {
      status = meta.status;
      detail = meta.detail || detail;
      continue;
    }
    conversations.push({ id, cwd: meta.workspaces[0] || null, mtimeMs });
  }
  conversations.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return { status, detail, conversations };
}

async function readMeta(id) {
  const opened = await openROStatus(path.join(conversationsDir(), `${id}.db`), { schema: { trajectory_metadata_blob: ["data"] } });
  if (opened.status !== "ok") return { status: opened.status, detail: opened.detail, workspaces: [] };
  try {
    const r = await queryGet(opened.db, "SELECT data FROM trajectory_metadata_blob LIMIT 1");
    if (r.status !== "ok") return { ...r, workspaces: [] };
    return { status: "ok", ...parseTrajectoryMeta(r.row && r.row.data ? Buffer.from(r.row.data) : null) };
  } finally {
    try { opened.db.close(); } catch {}
  }
}

/**
 * Everything one conversation's turns are built from, read in a single transaction so the
 * steps and the calls agree with each other:
 * { workspaces, branch, createdMs, parentId, steps: [{ idx, type, createdMs, completedMs }],
 *   calls: [call], undecodable }, or null when the conversation no longer exists. Throws a
 * scan error (locked / unsupported-schema) rather than return an empty conversation.
 */
export async function readConversation(id) {
  const opened = await openROStatus(path.join(conversationsDir(), `${id}.db`), { schema: SCHEMA });
  // A conversation deleted since it was listed has nothing left to record.
  if (opened.status === "missing" && !fs.existsSync(path.join(conversationsDir(), `${id}.db`))) return null;
  if (opened.status !== "ok") throw sqliteScanError(opened.status, opened.detail);
  const db = opened.db;
  let open = false;
  try {
    db.exec("BEGIN");
    open = true;
    const meta = await queryGet(db, "SELECT data FROM trajectory_metadata_blob LIMIT 1");
    if (meta.status !== "ok") throw sqliteScanError(meta.status, meta.detail);
    const out = { ...parseTrajectoryMeta(meta.row && meta.row.data ? Buffer.from(meta.row.data) : null), parentId: null, steps: [], calls: [], undecodable: 0 };

    const steps = await queryAll(db, "SELECT idx, step_type, metadata FROM steps ORDER BY idx");
    if (steps.status !== "ok") throw sqliteScanError(steps.status, steps.detail);
    for (const s of steps.rows) {
      let createdMs = null;
      let completedMs = null;
      try {
        const m = s.metadata ? Buffer.from(s.metadata) : null;
        if (m) {
          createdMs = pb.timestampMs(m, [1]);
          completedMs = pb.timestampMs(m, [8]) || pb.timestampMs(m, [7]);
        }
      } catch {
        out.undecodable++;
      }
      out.steps.push({ idx: Number(s.idx), type: Number(s.step_type), createdMs, completedMs });
    }

    // Row by row: one call's metadata can approach a megabyte.
    const calls = await queryAll(db, "SELECT idx FROM gen_metadata ORDER BY idx");
    if (calls.status !== "ok") throw sqliteScanError(calls.status, calls.detail);
    for (const { idx } of calls.rows) {
      const row = await queryGet(db, "SELECT data FROM gen_metadata WHERE idx = ?", idx);
      if (row.status !== "ok") throw sqliteScanError(row.status, row.detail);
      if (!row.row || !row.row.data) continue;
      try {
        const call = parseCall(Buffer.from(row.row.data));
        if (call) out.calls.push(call);
      } catch {
        out.undecodable++;
      }
    }

    // Optional table: older databases may not have it.
    const parents = await queryAll(db, "SELECT data FROM parent_references ORDER BY idx");
    if (parents.status === "locked") throw sqliteScanError(parents.status, parents.detail);
    for (const r of parents.rows || []) {
      try {
        const ref = Buffer.from(r.data);
        if (pb.int(ref, [5]) === SUBAGENT_FORK) {
          out.parentId = pb.str(ref, [6]) || pb.str(ref, [1]) || null;
          break;
        }
      } catch {
        out.undecodable++;
      }
    }
    return out;
  } finally {
    if (open) {
      try { db.exec("COMMIT"); } catch {}
    }
    try { db.close(); } catch {}
  }
}

/**
 * The transcript's view of each step, by step index: the typed prompt of a user step and the
 * tool calls of a model step. Missing or unreadable lines are skipped; a missing file is an
 * empty map, and the turn is still recorded from the database.
 */
export function readTranscript(id) {
  const out = new Map();
  let text = "";
  try {
    text = fs.readFileSync(transcriptFile(id), "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!o || !Number.isInteger(o.step_index)) continue;
    out.set(o.step_index, {
      type: typeof o.type === "string" ? o.type : null,
      content: typeof o.content === "string" ? o.content : null,
      toolCalls: Array.isArray(o.tool_calls) ? o.tool_calls.length : 0,
    });
  }
  return out;
}
