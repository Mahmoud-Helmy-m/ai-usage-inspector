import "../test-support/isolate.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildTurns } from "../src/providers/claude/transcript.mjs";
import { entryTrigger, labelStoredRow, promptLabel, taskStatus } from "../src/lib/trigger.mjs";

// Claude Code writes a background task's notification as a plain user entry, and another
// agent's or session's message as a hidden one. The first was stored as a typed prompt (582 of
// 3,147 turns on one machine); after the second, its work was folded into the prompt before.

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-usage-trigger-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
}
const usage = (input, output) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
const user = (ts, text, extra = {}) => ({ type: "user", uuid: `u-${ts}`, sessionId: "sess-1", cwd: "K:\\repo", timestamp: ts, message: { content: text }, ...extra });
const asst = (ts, id, blocks = [{ type: "text", text: "ok" }], u = usage(100, 10)) => ({ type: "assistant", timestamp: ts, message: { id, model: "claude-sonnet-4-5", content: blocks, usage: u } });

const TASK = (status) => `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<output-file>C:\\tmp\\b1.output</output-file>\n<status>${status}</status>\n<summary>Background command "Run tests" ${status}</summary>\n</task-notification>`;
// Shapes as Claude Code 2.1.295 wrote them on 2026-10-12.
const handback = (ts, from) => user(ts, `Another Claude session sent a message:\n<agent-message from="${from}">\n[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n  README.txt\n</agent-message>`, {
  isMeta: true, turnOrigin: "peer", promptSource: "system",
  origin: { kind: "peer", from, senderTaskId: from, name: "general-purpose", body: "…", handback: true },
});
const fromSession = (ts) => user(ts, `Another Claude session sent a message:\n<cross-session-message from="uds:\\\\.\\pipe\\LOCAL\\cc-msg-1" from-session="local_ed8e" from-name="Yes">\ndone: README.txt\n</cross-session-message>`, {
  isMeta: true, turnOrigin: "peer", promptSource: "system",
  origin: { kind: "peer", from: "uds:\\\\.\\pipe\\LOCAL\\cc-msg-1", msg_id: "m1", name: "Yes", fromSession: "local_ed8e", hopChain: ["h"], fromMode: "prompting", body: "done: README.txt" },
});

function transcript(t, entries, subagents = {}) {
  const dir = temp(t);
  const file = path.join(dir, "sess-1.jsonl");
  writeJsonl(file, entries);
  for (const [name, records] of Object.entries(subagents)) writeJsonl(path.join(dir, "sess-1", "subagents", name), records);
  return file;
}
const total = (turns) => turns.reduce((a, r) => a + r.cost.total, 0);

test("entries are classified by origin, by turnOrigin, and by text when older versions wrote neither", () => {
  assert.equal(entryTrigger(user("t", "hello", { origin: { kind: "human" } })), null);
  assert.equal(entryTrigger(user("t", "hello")), null, "no origin at all: typed");
  for (const extra of [{ origin: { kind: "task-notification" } }, { turnOrigin: "task_notification" }, {}]) {
    assert.deepEqual(entryTrigger(user("t", TASK("failed"), extra)), { kind: "task", status: "failed" }, JSON.stringify(extra));
  }
  assert.deepEqual(entryTrigger(handback("t", "a8a2316997a218297")), { kind: "peer", via: "subagent", from: "a8a2316997a218297", name: "general-purpose" });
  assert.deepEqual(entryTrigger(fromSession("t")), { kind: "peer", via: "session", from: "local_ed8e", name: "Yes" });
  // A named teammate's hand-back: only the flag says it came from inside this session.
  const teammate = handback("t", "worker");
  assert.equal(entryTrigger(teammate).via, "subagent");
  // Without a flag or a session, an agent-shaped id is a subagent; a session id always wins.
  const bare = { ...teammate, origin: { kind: "peer", from: "a8a2316997a218297" } };
  assert.equal(entryTrigger(bare).via, "subagent");
  assert.equal(entryTrigger({ ...bare, origin: { ...bare.origin, fromSession: "local_1" } }).via, "session");
  assert.deepEqual(entryTrigger(user("t", "x", { origin: { kind: "voice" } })), { kind: "voice" }, "an unknown origin is kept as written");
  for (const s of ["completed", "stopped", "failed", "killed"]) assert.equal(taskStatus(TASK(s)), s);
  assert.equal(taskStatus("<task-notification>no status</task-notification>"), null);
});

test("a task notification opens a labelled turn that is not counted as a prompt", (t) => {
  const file = transcript(t, [
    user("2026-10-12T10:00:00.000Z", "run the tests in the background", { origin: { kind: "human" } }),
    asst("2026-10-12T10:00:01.000Z", "m1"),
    user("2026-10-12T10:05:00.000Z", TASK("completed"), { origin: { kind: "task-notification" }, turnOrigin: "task_notification", promptSource: "system" }),
    asst("2026-10-12T10:05:01.000Z", "m2"),
  ]);
  const [typed, task] = buildTurns(file);
  assert.equal(typed.synthetic, undefined);
  assert.equal(typed.trigger, undefined);
  assert.equal(task.synthetic, "task");
  assert.deepEqual(task.trigger, { kind: "task", status: "completed" });
  assert.equal(task.prompt, TASK("completed"), "the stored text stays as written");
  assert.equal(promptLabel(task), 'task completed: Background command "Run tests" completed');
});

test("a subagent's hand-back opens its own turn; the work after it leaves the prompt before, and no cost moves anywhere else", (t) => {
  const entries = [
    user("2026-10-12T10:00:00.000Z", "look into it", { origin: { kind: "human" } }),
    asst("2026-10-12T10:00:01.000Z", "m1"),
    handback("2026-10-12T11:00:00.000Z", "a8a2316997a218297"),
    asst("2026-10-12T11:00:02.000Z", "m2", undefined, usage(5000, 500)),
  ];
  const turns = buildTurns(transcript(t, entries));
  assert.equal(turns.length, 2);
  assert.equal(turns[0].usage.input, 100, "the typed prompt keeps only its own work");
  assert.equal(turns[1].synthetic, "peer");
  assert.deepEqual(turns[1].trigger, { kind: "peer", via: "subagent", from: "a8a2316997a218297", name: "general-purpose" });
  assert.equal(turns[1].usage.input, 5000);
  assert.equal(turns[1].durationMs, 2000, "timed from the hand-back, not from the prompt an hour before");
  assert.equal(promptLabel(turns[1]), "README.txt");
  // The same messages, folded into one turn as before, cost the same in total.
  const folded = buildTurns(transcript(t, entries.map((e) => (e.isMeta ? { ...e, origin: undefined, turnOrigin: undefined } : e))));
  assert.equal(folded.length, 1);
  assert.ok(Math.abs(total(folded) - total(turns)) < 1e-12);
});

test("another session's message opens a turn, and the subagent it asked for is counted on that turn", (t) => {
  const launch = "toolu_014GkQWD2LSaccoudUuCi5xp";
  const file = transcript(t, [
    user("2026-10-12T15:00:00.000Z", "yes", { origin: { kind: "human" } }),
    asst("2026-10-12T15:00:01.000Z", "m1"),
    fromSession("2026-10-12T15:16:00.000Z"),
    asst("2026-10-12T15:16:01.000Z", "m2", [{ type: "tool_use", id: launch, name: "Agent", input: { description: "List folder files" } }]),
    { type: "user", timestamp: "2026-10-12T15:17:12.000Z", message: { content: [{ type: "tool_result", tool_use_id: launch, content: "README.txt" }] } },
    asst("2026-10-12T15:17:13.000Z", "m3"),
  ], {
    "agent-a8a2316997a218297.jsonl": [
      { type: "user", isSidechain: true, agentId: "a8a2316997a218297", timestamp: "2026-10-12T15:16:02.000Z", message: { content: "List the files" } },
      { ...asst("2026-10-12T15:16:05.000Z", "s1", undefined, usage(2000, 50)), isSidechain: true, agentId: "a8a2316997a218297" },
    ],
  });
  fs.writeFileSync(path.join(path.dirname(file), "sess-1", "subagents", "agent-a8a2316997a218297.meta.json"),
    JSON.stringify({ agentType: "general-purpose", description: "List folder files", toolUseId: launch }));
  const [typed, peer] = buildTurns(file);
  assert.equal(typed.subagents, undefined);
  assert.equal(peer.synthetic, "peer");
  assert.deepEqual(peer.trigger, { kind: "peer", via: "session", from: "local_ed8e", name: "Yes" });
  assert.equal(peer.subagents.length, 1, "the subagent belongs to the turn that launched it");
  assert.equal(peer.usage.input, 100 + 100 + 2000, "its tokens roll into that turn once");
  assert.equal(promptLabel(peer), "done: README.txt");
});

test("other hidden entries still never open a turn, and an unknown origin is recorded but counted as typed", (t) => {
  const file = transcript(t, [
    user("2026-10-12T10:00:00.000Z", "hello"),
    user("2026-10-12T10:00:00.500Z", "<command-name>/clear</command-name>", { isMeta: true }),
    asst("2026-10-12T10:00:01.000Z", "m1"),
    user("2026-10-12T10:01:00.000Z", "spoken", { origin: { kind: "voice" } }),
    asst("2026-10-12T10:01:01.000Z", "m2"),
  ]);
  const turns = buildTurns(file);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].synthetic, undefined);
  assert.deepEqual(turns[1].trigger, { kind: "voice" });
});

test("a stored row whose transcript is gone is labelled from its text; anything else is returned untouched", () => {
  const old = { provider: "claude", id: "x", prompt: TASK("stopped") };
  assert.deepEqual(labelStoredRow(old), { ...old, synthetic: "task", trigger: { kind: "task", status: "stopped" } });
  for (const row of [{ provider: "claude", prompt: "typed" }, { provider: "codex", prompt: TASK("completed") }, { ...old, synthetic: "compact-summary" }]) {
    assert.equal(labelStoredRow(row), row);
  }
});

test("each dashboard bundle carries the labeller, and stored Claude rows are read again once", async () => {
  const { VIEWER_SIDECARS } = await import("../src/lib/ingest.mjs");
  assert.ok(VIEWER_SIDECARS.some(([from, to]) => from === "lib/trigger.mjs" && to === "trigger.mjs"));
  const { REPAIR_EPOCH } = await import("../src/lib/scan-state.mjs");
  assert.ok(REPAIR_EPOCH >= 10);
});

test("a Claude row stored before rows named their vendor is given it on read, unless its metadata was off", () => {
  const old = { provider: "claude", model: "claude-opus-4-7", cliVersion: "2.1.120", prompt: "typed" };
  assert.equal(labelStoredRow(old).vendor, "anthropic");
  assert.equal(labelStoredRow({ ...old, cliVersion: undefined }).vendor, undefined, "meta group off: left as stored");
  for (const model of ["<synthetic>", "unknown", "gpt-5.5"]) assert.equal(labelStoredRow({ ...old, model }).vendor, undefined, model);
  const both = labelStoredRow({ ...old, prompt: "<task-notification>\n<status>completed</status>\n</task-notification>" });
  assert.equal(both.vendor, "anthropic");
  assert.equal(both.synthetic, "task");
});

// Slash commands, a local command's output and an interruption are written as user entries.
// 416 such rows on one machine were counted as typed prompts; 122 commands that set the model
// to work stay prompts, shown as the command line instead of markup.
const COMPACT = "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>";
const SKILL = "<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>plan a comparison app\nwith details</command-args>";

test("a slash command with no model work, a command's output and an interruption are not prompts", (t) => {
  const file = transcript(t, [
    user("2026-10-12T10:00:00.000Z", COMPACT),
    user("2026-10-12T10:00:01.000Z", "<local-command-stdout>Compacted </local-command-stdout>"),
    user("2026-10-12T10:01:00.000Z", SKILL),
    asst("2026-10-12T10:01:01.000Z", "m1"),
    user("2026-10-12T10:02:00.000Z", "[Request interrupted by user for tool use]"),
    asst("2026-10-12T10:02:01.000Z", "m2"),
  ]);
  const [compactCmd, output, skill, stopped] = buildTurns(file);
  assert.equal(compactCmd.synthetic, "command");
  assert.deepEqual(compactCmd.trigger, { kind: "command", name: "/compact" });
  assert.equal(output.synthetic, "command");
  assert.equal(promptLabel(output), "command output: Compacted");
  assert.equal(skill.synthetic, undefined, "a command the model worked on is a request");
  assert.equal(promptLabel(skill), "/grill-me plan a comparison app");
  assert.equal(stopped.synthetic, "interrupted", "written by Claude Code, whatever followed");
  assert.equal(promptLabel(stopped), "interrupted");
});

test("stored command and interruption rows are labelled on read by whether they did model work", () => {
  const row = (prompt, apiCalls) => ({ provider: "claude", prompt, counts: { apiCalls } });
  assert.equal(labelStoredRow(row(COMPACT, 0)).synthetic, "command");
  assert.equal(labelStoredRow(row(SKILL, 3)).synthetic, undefined);
  assert.equal(labelStoredRow({ ...row(SKILL, 0), subagents: [{ agentId: "a" }] }).synthetic, undefined, "a run is work too");
  assert.equal(labelStoredRow(row("[Request interrupted by user]", 0)).synthetic, "interrupted");
  assert.equal(labelStoredRow(row("<local-command-stdout>ok</local-command-stdout>", 2)).synthetic, "command");
  assert.equal(labelStoredRow(row("please run /compact later", 0)).synthetic, undefined, "a prompt mentioning a command");
  assert.equal(labelStoredRow(row("why is <command-name>/compact</command-name> in my log?", 0)).synthetic, undefined, "a prompt quoting the markup");
  assert.equal(labelStoredRow(row("see [Request interrupted by user] above", 0)).synthetic, undefined);
});

// Read-only Codex review of 2.12.0, each finding reproduced as written.
test("review: a turn split at a hand-back keeps no stale whole-turn cost when tokens are not recorded", async (t) => {
  const { upsertSession } = await import("../src/lib/store.mjs");
  const { applyFieldSelection } = await import("../src/lib/config.mjs");
  const strip = (rows) => rows.map((r) => applyFieldSelection(r, { tokens: false }));
  const entries = [
    user("2026-10-12T10:00:00.000Z", "look into it", { origin: { kind: "human" } }),
    asst("2026-10-12T10:00:01.000Z", "m1", undefined, usage(1_000_000, 0)),
    handback("2026-10-12T11:00:00.000Z", "a8a2316997a218297"),
    asst("2026-10-12T11:00:02.000Z", "m2", undefined, usage(1_000_000, 0)),
  ];
  const folded = buildTurns(transcript(t, entries.map((e) => (e.isMeta ? { ...e, origin: undefined, turnOrigin: undefined } : e))));
  const split = buildTurns(transcript(t, entries));
  const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ai-usage-split-")), "usage.ndjson");
  t.after(() => fs.rmSync(path.dirname(store), { recursive: true, force: true }));
  await upsertSession(store, "sess-1", strip(folded));
  await upsertSession(store, "sess-1", strip(split));
  const rows = fs.readFileSync(store, "utf8").trim().split("\n").map(JSON.parse);
  const stored = rows.reduce((a, r) => a + r.cost.total, 0);
  assert.equal(rows.length, 2);
  assert.ok(Math.abs(stored - total(folded)) < 1e-9, `${stored} stored for a turn that cost ${total(folded)}`);
});

test("review: missing counts are not evidence that a command did no work", () => {
  const skill = { provider: "claude", prompt: SKILL, cost: { total: 0.4 }, usage: { input: 900, output: 80 } };
  assert.equal(labelStoredRow(skill).synthetic, undefined, "counts off, but cost and tokens show work");
  assert.equal(labelStoredRow({ provider: "claude", prompt: SKILL }).synthetic, undefined, "nothing recorded: unknown, so a prompt");
  assert.equal(labelStoredRow({ provider: "claude", prompt: SKILL, cost: { total: 0 } }).synthetic, "command");
});

test("review: only the exact generated forms are labelled, and a recorded origin is kept", () => {
  const typed = (prompt, extra = {}) => labelStoredRow({ provider: "claude", prompt, counts: { apiCalls: 0 }, ...extra });
  assert.equal(typed("[Request interrupted by user] What does this error mean?").synthetic, undefined);
  assert.equal(typed("<command-name> is an XML element. Explain it.").synthetic, undefined);
  assert.equal(typed("<local-command-stdout> is what tag?").synthetic, undefined);
  assert.equal(typed("<task-notification> what is this tag?").synthetic, undefined);
  const voice = typed("<task-notification>\n<status>completed</status>\n</task-notification>", { trigger: { kind: "voice" } });
  assert.equal(voice.synthetic, undefined, "the origin recorded at ingestion wins");
});
