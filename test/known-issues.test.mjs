import "../test-support/isolate.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { buildTurns as claudeTurns } from "../src/providers/claude/transcript.mjs";
import { buildTurns as codexTurns } from "../src/providers/codex/transcript.mjs";
import { isCodexContextRow } from "../src/lib/trigger.mjs";
import { nodeSupported } from "../src/lib/sqlite.mjs";

function tempFile(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-usage-known-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}
const writeJsonl = (file, records) => fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");

// ---- Codex 0.171: the prompt is a completed UserMessage item; AGENTS.md is context ----

const SID = "01a23c69-3e80-7d50-8e95-eaf351ba236a";
const TURN = "01a23c69-46c9-7fd1-b38a-e73d7bb3b2e1";
const ts = (s) => `2026-12-03T14:57:${String(s).padStart(2, "0")}.000Z`;
const userItem = (s, text) => ({ timestamp: ts(s), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
const codex171 = [
  { timestamp: ts(0), type: "session_meta", payload: { id: SID, cwd: "K:\\repo", cli_version: "0.171.0" } },
  { timestamp: ts(1), type: "event_msg", payload: { type: "task_started", turn_id: TURN } },
  userItem(2, "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nnotes\n</INSTRUCTIONS>"),
  userItem(2, "<environment_context>\n  <cwd>K:\\repo</cwd>\n</environment_context>"),
  { timestamp: ts(3), type: "turn_context", payload: { turn_id: TURN, model: "gpt-6.1-sol", cwd: "K:\\repo" } },
  userItem(4, "Reply with just the word: bravo"),
  { timestamp: ts(4), type: "event_msg", payload: { type: "item_completed", turn_id: TURN, item: { type: "UserMessage", content: [{ type: "text", text: "Reply with just the word: bravo" }] } } },
  { timestamp: ts(6), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "bravo" }] } },
  { timestamp: ts(6), type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: 21457, cached_input_tokens: 13824, output_tokens: 6, reasoning_output_tokens: 0 },
    last_token_usage: { input_tokens: 21457, cached_input_tokens: 13824, output_tokens: 6, reasoning_output_tokens: 0 } } } },
  { timestamp: ts(7), type: "event_msg", payload: { type: "task_complete", turn_id: TURN } },
];

test("codex 0.171: one turn per typed prompt; AGENTS.md and environment context are not prompts", async (t) => {
  const file = tempFile(t, `rollout-2026-12-03T16-57-41-${SID}.jsonl`);
  writeJsonl(file, codex171);
  const turns = await codexTurns(file, {});
  assert.equal(turns.length, 1);
  assert.equal(turns[0].prompt, "Reply with just the word: bravo");
  assert.equal(turns[0].id, TURN, "the turn keeps Codex's own turn id");
  assert.equal(turns[0].counts.apiCalls, 1);
  assert.equal(turns[0].usage.cacheRead, 13824);
});

test("codex: a rollout with neither user event still skips Codex's own context", async (t) => {
  const file = tempFile(t, `rollout-2026-12-03T16-57-41-${SID}.jsonl`);
  writeJsonl(file, codex171.filter((r) => !(r.payload && r.payload.type === "item_completed")));
  const turns = await codexTurns(file, {});
  assert.deepEqual(turns.map((r) => r.prompt), ["Reply with just the word: bravo"]);
});

test("codex: stored context rows with no work are recognised; rows with work never are", () => {
  const empty = { provider: "codex", prompt: "# AGENTS.md instructions\n\n<INSTRUCTIONS>", counts: { apiCalls: 0 },
    usage: { input: 0, output: 0, cacheRead: 0 }, cost: { total: 0 } };
  assert.equal(isCodexContextRow(empty), true);
  assert.equal(isCodexContextRow({ ...empty, prompt: "<environment_context>\n" }), true);
  assert.equal(isCodexContextRow({ ...empty, counts: { apiCalls: 1 } }), false);
  assert.equal(isCodexContextRow({ ...empty, usage: { input: 5 } }), false);
  assert.equal(isCodexContextRow({ ...empty, cost: { total: 0.01 } }), false);
  assert.equal(isCodexContextRow({ ...empty, provider: "claude" }), false);
  assert.equal(isCodexContextRow({ ...empty, prompt: "Read AGENTS.md instructions and fix it" }), false);
});

// ---- Claude: a compaction right after a prompt, before any reply ----

const cUser = (s, text, extra = {}) => ({ type: "user", uuid: `u-${s}`, sessionId: "sess-1", cwd: "K:\\repo",
  timestamp: `2026-12-03T14:13:${String(s).padStart(2, "0")}.000Z`, message: { content: text }, ...extra });
const cAsst = (s, id, input, output) => ({ type: "assistant", timestamp: `2026-12-03T14:13:${String(s).padStart(2, "0")}.000Z`,
  message: { id, model: "claude-sonnet-4-5", content: [{ type: "text", text: "ok" }],
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
const boundary = (s, parent) => ({ type: "system", subtype: "compact_boundary", uuid: `b-${s}`, parentUuid: null,
  logicalParentUuid: parent, timestamp: `2026-12-03T14:13:${String(s).padStart(2, "0")}.000Z` });
const summary = (s, promptId) => cUser(s, "This session is being continued from a previous conversation that ran out of context.",
  { isCompactSummary: true, isVisibleInTranscriptOnly: true, promptId });

test("claude: work after a compaction made before the first reply belongs to the prompt", (t) => {
  const file = tempFile(t, "sess-1.jsonl");
  writeJsonl(file, [
    cUser(5, "fix it first", { promptId: "p-1" }),
    boundary(12, "u-5"),
    summary(13, "p-1"),
    cAsst(46, "m1", 100, 10),
    cAsst(50, "m2", 200, 20),
  ]);
  const turns = claudeTurns(file);
  assert.deepEqual(turns.map((r) => [r.prompt, r.counts.apiCalls]), [["fix it first", 2]]);
  assert.equal(turns[0].usage.input, 300);
});

test("claude: a compaction after replies began still opens its own, labelled turn", (t) => {
  const file = tempFile(t, "sess-1.jsonl");
  writeJsonl(file, [
    cUser(5, "long task", { promptId: "p-1" }),
    cAsst(6, "m1", 100, 10),
    boundary(12, "u-5"),
    summary(13, "p-1"),
    cAsst(46, "m2", 200, 20),
  ]);
  const turns = claudeTurns(file);
  assert.deepEqual(turns.map((r) => [r.synthetic || "typed", r.counts.apiCalls]), [["typed", 1], ["compact-summary", 1]]);
});

test("claude: a summary for another prompt is not folded in", (t) => {
  const file = tempFile(t, "sess-1.jsonl");
  writeJsonl(file, [cUser(5, "hello", { promptId: "p-1" }), summary(13, "p-2"), cAsst(46, "m1", 100, 10)]);
  assert.deepEqual(claudeTurns(file).map((r) => r.counts.apiCalls), [0, 1]);
});

// ---- node:sqlite's experimental warning ----

test("loading node:sqlite prints no experimental warning; other warnings still print", { skip: !nodeSupported() }, () => {
  const lib = new URL("../src/lib/sqlite.mjs", import.meta.url).href;
  const run = (code) => spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  const quiet = run(`import { available } from ${JSON.stringify(lib)}; process.stdout.write(String(await available()));`);
  assert.equal(quiet.stdout, "true");
  assert.doesNotMatch(quiet.stderr, /ExperimentalWarning|experimental feature/);
  const other = run(`import { withoutSqliteWarning } from ${JSON.stringify(lib)}; await withoutSqliteWarning(async () => process.emitWarning("keep me"));`);
  assert.match(other.stderr, /keep me/);
  const direct = run(`import { DatabaseSync } from "node:sqlite";`);
  assert.match(direct.stderr, /experimental/i, "control: Node itself still warns when loaded directly");
});
