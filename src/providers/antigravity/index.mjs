// Antigravity CLI (`agy`) provider. agy keeps each conversation in its own SQLite database
// (see store.mjs), with every model call's token usage stored as protobuf. Like Cursor and
// OpenCode, this provider is scan-based:
//   - a Stop hook in ~/.gemini/config/hooks.json runs record.mjs --provider antigravity when
//     agy's loop ends, which rescans recently changed conversations ({ rescan: true });
//   - sync.mjs backfills full history via discoverTranscripts().
// The "transcript reference" is { conversationId, cwd }, not a file.
//
// Only the CLI is read. The Antigravity IDE encrypts its conversations, and it shares the
// ~/.gemini/config hooks with the CLI, so a hook payload from the IDE is ignored.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { nodeSupported } from "../../lib/sqlite.mjs";
import { readJsonObject } from "../../lib/jsonfile.mjs";
import { detect, listConversations, stamp } from "./store.mjs";
import { buildTurns as buildAgyTurns } from "./transcript.mjs";
export { pricedModel, guessedModels, clearGuessedModels } from "./pricing.mjs";

export { detect, nodeSupported };
export const id = "antigravity";
export const displayName = "Antigravity CLI";

/** ~/.gemini/config/hooks.json: the hooks agy (and the IDE) load for every workspace. */
export const hooksFile = () => path.join(os.homedir(), ".gemini", "config", "hooks.json");
const HOOK_NAME = "ai-usage-inspector";

// ---- record-time ----

/**
 * agy's Stop payload names the conversation and its transcript, but the hook runs from the
 * folder that holds hooks.json, and a rescan already routes each conversation to its own
 * workspace — so the payload only decides whether to rescan. The IDE writes its transcripts
 * under antigravity/ or antigravity-ide/, never antigravity-cli/.
 */
export function normalizePayload(raw) {
  let payload = null;
  try {
    payload = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {}
  const transcript = payload && typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
  if (transcript && !/[\\/]antigravity-cli[\\/]/i.test(transcript)) return { skip: true };
  return { rescan: true };
}

export async function buildTurns(ref) {
  return buildAgyTurns(ref);
}

/** Conversations changed at or after `sinceMs`: { transcriptPath: {conversationId, cwd}, opts }. */
export async function discoverTranscripts({ sinceMs = 0 } = {}) {
  return (await discoverTranscriptsStatus({ sinceMs })).transcripts;
}

export async function discoverTranscriptsStatus({ sinceMs = 0 } = {}) {
  const listed = await listConversations({ sinceMs });
  return {
    status: listed.status,
    detail: listed.detail || null,
    transcripts: listed.conversations.map((c) => ({
      transcriptPath: { conversationId: c.id, cwd: c.cwd },
      cwd: c.cwd,
      opts: { cwd: c.cwd },
    })),
  };
}

/** Changes whenever the conversation's database, its WAL or its transcript changes. */
export function stampTranscript(ref) {
  return ref && ref.conversationId ? stamp(ref.conversationId) : null;
}

/** Which conversation a batch of rows came from. */
export function transcriptId(ref) {
  return ref && typeof ref.conversationId === "string" ? ref.conversationId : null;
}

// ---- install-time (a named hook in ~/.gemini/config/hooks.json) ----

// The hooks object, {} for a missing or blank file, or null when the file is not a JSON object.
const readHooks = readJsonObject;

/**
 * The hook's command line. agy runs it through `sh -c` (quotes work) or, on Windows, `cmd /c`
 * with the command passed as an escaped argument — there a quote reaches node as part of the
 * path ("Cannot find module '...\config\"C:\...\record.mjs"'). agy runs hooks from the folder
 * that holds hooks.json, so on Windows the command never holds a quote:
 *   - the recorder named relative to that folder (the installer's own layout: the app lives
 *     under the same home, and the path holds neither the user's name nor a space);
 *   - otherwise (an app on another drive) its absolute path, when that needs no quoting;
 *   - otherwise a small launcher written beside hooks.json (SHIM), which agy names bare.
 */
const SHIM = "ai-usage-inspector-hook.mjs";
// What cmd would split on or expand (`!` under delayed expansion) unless quoted.
const UNQUOTABLE = /[\s"&|<>^%!]/;
export function hookCmd(appPath, hooksPath = hooksFile(), platform = process.platform) {
  const record = (platform === "win32" ? path.win32 : path.posix).join(appPath, "src", "record.mjs");
  if (platform === "win32") {
    const dir = path.win32.dirname(hooksPath);
    const slashes = (p) => p.replace(/\\/g, "/");
    // cmd cannot start in a network share (\\server\share): it starts in the Windows folder
    // instead, so a home there needs absolute paths. (One that also needs quoting cannot work.)
    // (Not \\?\ or \\.\, the long-path and device prefixes of local paths.)
    const share = /^[\\/]{2}(?![?.][\\/])/.test(dir);
    if (!share) {
      const rel = slashes(path.win32.relative(dir, record));
      if (rel && !UNQUOTABLE.test(rel) && !path.win32.isAbsolute(rel)) return `node ${rel} --provider ${id}`;
    }
    const abs = slashes(record);
    if (!UNQUOTABLE.test(abs)) return `node ${abs} --provider ${id}`;
    return `node ${share ? slashes(path.win32.join(dir, SHIM)) : SHIM} --provider ${id}`;
  }
  return `node "${record}" --provider ${id}`;
}

/**
 * The launcher's source: it runs record.mjs as if node had been given its path (record.mjs
 * runs only when it is the script node was started with).
 */
export function shimSource(record) {
  return [
    "// Written by ai-usage-inspector's installer. agy on Windows cannot run a quoted command, and",
    "// the recorder's path needs quoting, so agy's hook runs this file instead.",
    `process.argv[1] = ${JSON.stringify(record)};`,
    `await import(${JSON.stringify(pathToFileURL(record).href)});`,
    "",
  ].join("\n");
}

export function install({ appPath }) {
  const file = hooksFile();
  // Reading agy's databases needs node:sqlite (Node >= 22.5); a hook that reads nothing would
  // only slow agy down.
  if (!nodeSupported()) return { file, action: "unsupported-node", node: process.versions.node };
  const hooks = readHooks(file);
  // A hooks.json we cannot parse is the user's to fix; overwriting it would lose their hooks.
  if (!hooks) return { file, action: "unreadable" };
  const command = hookCmd(appPath, file);
  const shim = path.join(path.dirname(file), SHIM);
  if (command.includes(SHIM)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(shim, shimSource(path.join(appPath, "src", "record.mjs")));
  } else {
    fs.rmSync(shim, { force: true });
  }
  const entry = { Stop: [{ type: "command", command, timeout: 10 }] };
  if (JSON.stringify(hooks[HOOK_NAME]) === JSON.stringify(entry)) return { file, action: "exists" };
  const action = hooks[HOOK_NAME] ? "updated" : "added";
  hooks[HOOK_NAME] = entry;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(hooks, null, 2) + "\n");
  return { file, action };
}

export function uninstall() {
  const file = hooksFile();
  fs.rmSync(path.join(path.dirname(file), SHIM), { force: true });
  const hooks = readHooks(file);
  if (!hooks || !hooks[HOOK_NAME]) return { file, removed: 0 };
  delete hooks[HOOK_NAME];
  fs.writeFileSync(file, JSON.stringify(hooks, null, 2) + "\n");
  return { file, removed: 1 };
}
