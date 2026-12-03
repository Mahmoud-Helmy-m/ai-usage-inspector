import "../test-support/isolate.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";

// agy keeps each conversation in SQLite (node:sqlite, Node >= 22.5); skip the file on older
// Node, exactly as the provider degrades at runtime.
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const needsSqlite = { skip: DatabaseSync ? false : "node:sqlite unavailable (Node < 22.5)" };

const agy = await import("../src/providers/antigravity/index.mjs");
const pb = await import("../src/providers/antigravity/protobuf.mjs");
const { normalize, costOfCall, pricedModel } = await import("../src/providers/antigravity/pricing.mjs");
const { typedPrompt, effortOf } = await import("../src/providers/antigravity/transcript.mjs");
const { uriToPath } = await import("../src/providers/antigravity/store.mjs");

// ---- a tiny protobuf writer, enough to build agy's messages by field number ----
function varint(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}
const key = (field, wire) => varint(field * 8 + wire);
const vint = (field, n) => Buffer.concat([key(field, 0), varint(n)]);
const bytes = (field, buf) => Buffer.concat([key(field, 2), varint(buf.length), buf]);
const msg = (field, ...parts) => bytes(field, Buffer.concat(parts));
const text = (field, s) => bytes(field, Buffer.from(s, "utf8"));
const packed = (field, ns) => bytes(field, Buffer.concat(ns.map(varint)));
const fixed64 = (field) => Buffer.concat([key(field, 1), Buffer.alloc(8, 7)]);
const fixed32 = (field) => Buffer.concat([key(field, 5), Buffer.alloc(4, 7)]);
const stamp = (field, ms) => msg(field, vint(1, Math.floor(ms / 1000)), vint(2, (ms % 1000) * 1e6));

/** One gen_metadata row: a model call. */
function call({ steps, model = "gemini-3.8-flash-n", label = null, requested = null, input = 0, output = 0,
  cacheRead = 0, cacheWrite = 0, thinking = 0, response = 0, window = 256000, retries = 0 }) {
  const usage = Buffer.concat([vint(1, 1318), vint(2, input), vint(3, output),
    ...(cacheWrite ? [vint(4, cacheWrite)] : []), ...(cacheRead ? [vint(5, cacheRead)] : []),
    vint(6, 24), vint(9, thinking), vint(10, response)]);
  const chat = Buffer.concat([
    bytes(4, usage),
    msg(9, msg(10, vint(1, 99999), vint(4, window))),
    text(19, model),
    ...(label ? [text(21, label)] : []),
    // A retry repeats the usage it adds up to: never to be counted again.
    ...Array.from({ length: retries }, () => msg(17, bytes(2, usage))),
    fixed64(30), fixed32(31),
  ]);
  return Buffer.concat([packed(2, steps), bytes(1, chat), ...(requested ? [msg(3, text(28, requested))] : [])]);
}
const failedCall = (steps = []) => Buffer.concat([packed(2, steps), msg(1, msg(4, vint(1, 1318), vint(6, 24)))]);

const T0 = Date.UTC(2026, 10, 20, 10, 0, 0);
const stepMeta = (created, completed = null) => Buffer.concat([stamp(1, created), ...(completed ? [stamp(8, completed)] : [])]);

const IDS = { a: "11111111-1111-4111-8111-111111111111", b: "22222222-2222-4222-8222-222222222222" };

/**
 * Lay out ~/.gemini/antigravity-cli for one conversation under the test HOME. `steps` are
 * [idx, type, createdOffsetMs, completedOffsetMs]; `transcript` is a list of JSON lines.
 */
function conversation(home, id, { workspaces = ["file:///K:/Work/proj"], branch = "main", steps, calls,
  transcript = null, parents = [], extraWal = false }) {
  const dir = path.join(home, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.db`);
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE steps (idx integer, step_type integer, status integer, metadata blob, PRIMARY KEY (idx));
    CREATE TABLE gen_metadata (idx integer, data blob, size integer, PRIMARY KEY (idx));
    CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id));
    CREATE TABLE parent_references (idx integer, data blob, PRIMARY KEY (idx));`);
  const meta = Buffer.concat([
    ...workspaces.map((w, i) => msg(1, text(1, w), text(2, w), ...(i === 0 && branch ? [text(4, branch)] : []))),
    stamp(2, T0 - 1000), text(3, id),
  ]);
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(meta);
  for (const [idx, type, c, d] of steps) {
    db.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)").run(idx, type, stepMeta(T0 + c, d == null ? null : T0 + d));
  }
  calls.forEach((data, i) => db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(i, data, data.length));
  parents.forEach((data, i) => db.prepare("INSERT INTO parent_references VALUES (?, ?)").run(i, data));
  db.close();
  if (transcript) {
    const logs = path.join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, "transcript.jsonl"), transcript.map((o) => JSON.stringify(o)).join("\n") + "\n");
    // Copies agy also writes; never read.
    fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), transcript.map((o) => JSON.stringify(o)).join("\n") + "\n");
  }
  if (extraWal) fs.writeFileSync(`${file}-wal`, "");
  return file;
}

function freshHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-usage-agy-"));
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

const userLine = (idx, request) => ({ step_index: idx, type: "USER_INPUT", created_at: "2026-11-20T10:00:00Z",
  content: `<USER_REQUEST>\n${request}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>` });
const plannerLine = (idx, tools = 0) => ({ step_index: idx, type: "PLANNER_RESPONSE", input_tokens: 1, cache_read_tokens: 0, output_tokens: 1,
  tool_calls: Array.from({ length: tools }, () => ({ name: "view_file", args: {} })) });

/** Two prompts: the first with two calls (one retried), the second with one call. */
function standard(home, id = IDS.a, extra = {}) {
  return conversation(home, id, {
    steps: [[0, 14, 0], [1, 15, 100, 2000], [2, 132, 2000, 2500], [3, 15, 2600, 4000], [4, 14, 10000], [5, 15, 10200, 12000]],
    calls: [
      call({ steps: [1, 2], input: 1000, cacheRead: 9000, output: 500, thinking: 400, response: 100, retries: 1, label: "Gemini 3.8 Flash (Medium)" }),
      call({ steps: [3], input: 200, cacheRead: 20000, output: 50, thinking: 30, response: 20 }),
      failedCall(),
      call({ steps: [5], input: 300, cacheRead: 1000, output: 80, thinking: 60, response: 20, requested: "gemini-3.8-flash-high" }),
    ],
    transcript: [userLine(0, "fix the login bug"), plannerLine(1, 2), plannerLine(3, 1), userLine(4, "now add a test"), plannerLine(5, 0)],
    ...extra,
  });
}

// ---- protobuf reader ----

test("protobuf: nested paths, packed and unpacked repeats, unknown fixed-width fields skipped", () => {
  const buf = Buffer.concat([fixed64(9), packed(2, [3, 300]), vint(2, 7), msg(1, fixed32(5), msg(4, vint(2, 12345))), text(5, "hi")]);
  assert.deepEqual(pb.ints(buf, [2]), [3, 300, 7]);
  assert.equal(pb.int(buf, [1, 4, 2]), 12345);
  assert.equal(pb.str(buf, [5]), "hi");
  assert.equal(pb.get(buf, [8]), null);
  assert.equal(pb.timestampMs(stamp(1, T0 + 250), [1]), T0 + 250);
});

test("protobuf: malformed input is refused, not guessed", () => {
  assert.throws(() => pb.fields(Buffer.from([0x0a, 0x05, 0x01])), pb.ProtobufError);
  assert.throws(() => pb.fields(Buffer.from([0x0b])), pb.ProtobufError); // wire type 3
  assert.throws(() => pb.fields(Buffer.from([0x08, 0xff])), pb.ProtobufError);
});

// ---- turns ----

test("agy: turns split at typed prompts; tokens land in the right buckets; retries and failures not counted", needsSqlite, async (t) => {
  const home = freshHome(t);
  standard(home);
  const found = await agy.discoverTranscriptsStatus({ sinceMs: 0 });
  assert.equal(found.status, "ok");
  assert.equal(found.transcripts.length, 1);
  const ref = found.transcripts[0];
  assert.equal(ref.cwd, path.resolve("K:/Work/proj") === "K:\\Work\\proj" ? "K:\\Work\\proj" : uriToPath("file:///K:/Work/proj"));
  const turns = await agy.buildTurns(ref.transcriptPath);
  assert.equal(turns.length, 2);
  const [a, b] = turns;
  assert.equal(a.id, `${IDS.a}:0`);
  assert.equal(b.id, `${IDS.a}:1`);
  assert.equal(a.provider, "antigravity");
  assert.equal(a.sessionId, IDS.a);
  assert.equal(a.prompt, "fix the login bug");
  assert.equal(b.prompt, "now add a test");
  // Input excludes cache reads; output includes thinking, shown again as reasoning.
  assert.deepEqual({ ...a.usage }, { input: 1200, output: 550, reasoning: 430, cacheCreate: 0, cacheRead: 29000,
    cacheCreate1h: 0, cacheCreate5m: 0, webSearch: 0, webFetch: 0 });
  assert.equal(a.counts.apiCalls, 2);
  assert.equal(a.counts.toolCalls, 3);
  assert.equal(b.usage.input, 300);
  assert.equal(b.counts.apiCalls, 1);
  // The largest request is the context fill, against that call's own window.
  assert.equal(a.contextTokens, 20200);
  assert.equal(a.contextMax, 256000);
  assert.equal(a.contextFillPct, 7.9);
  assert.equal(a.ts, new Date(T0).toISOString());
  assert.equal(a.endTs, new Date(T0 + 4000).toISOString());
  assert.equal(a.durationMs, 4000);
  assert.equal(a.firstResponseMs, 100);
  assert.equal(a.model, "gemini-3.8-flash-n");
  assert.equal(a.vendor, "google");
  assert.equal(a.gitBranch, "main");
  assert.equal(a.entrypoint, "agy");
  assert.equal(a.effortLevel, "medium");
  assert.equal(b.effortLevel, "high");
  assert.equal(a.schema, 2);
  assert.equal(agy.transcriptId(ref.transcriptPath), IDS.a);
});

test("agy: a prompt with no finished call writes nothing, and later ids keep their numbers", needsSqlite, async (t) => {
  const home = freshHome(t);
  conversation(home, IDS.a, {
    steps: [[0, 14, 0], [1, 17, 50], [2, 14, 1000], [3, 15, 1100, 1500]],
    calls: [failedCall([1]), call({ steps: [3], input: 10, output: 5, response: 5 })],
  });
  const turns = await agy.buildTurns({ conversationId: IDS.a, cwd: null });
  assert.deepEqual(turns.map((r) => r.id), [`${IDS.a}:1`]);
});

test("agy: no transcript still records usage, with an empty prompt and tool steps counted", needsSqlite, async (t) => {
  const home = freshHome(t);
  conversation(home, IDS.a, {
    steps: [[0, 14, 0], [1, 15, 10, 20], [2, 132, 20, 30], [3, 132, 30, 40]],
    calls: [call({ steps: [1, 2, 3], input: 10, output: 5, response: 5 })],
  });
  const [turn] = await agy.buildTurns({ conversationId: IDS.a, cwd: null });
  assert.equal(turn.prompt, "");
  assert.equal(turn.usage.input, 10);
  assert.equal(turn.counts.toolCalls, 2);
});

test("agy: several workspaces — the first is home, usage counted once", needsSqlite, async (t) => {
  const home = freshHome(t);
  standard(home, IDS.a, { workspaces: ["file:///K:/Work/one", "file:///K:/Work/two%20b"] });
  const turns = await agy.buildTurns({ conversationId: IDS.a, cwd: null });
  assert.equal(turns.length, 2);
  assert.equal(turns[0].workspaces.length, 2);
  assert.equal(turns[0].cwd, turns[0].workspaces[0]);
  assert.match(turns[0].workspaces[1], /two b$/);
  assert.equal(turns.reduce((n, r) => n + r.usage.input, 0), 1500);
});

test("agy: only a subagent fork nests under its parent; a plain fork does not", needsSqlite, async (t) => {
  const home = freshHome(t);
  const ref = (type) => Buffer.concat([text(1, "traj-1"), vint(5, type), text(6, IDS.b)]);
  standard(home, IDS.a, { parents: [ref(6)] });
  assert.equal((await agy.buildTurns({ conversationId: IDS.a }))[0].parentSessionId, IDS.b);
  standard(home, IDS.a, { parents: [ref(2)] });
  assert.equal((await agy.buildTurns({ conversationId: IDS.a }))[0].parentSessionId, undefined);
});

test("agy: a database missing a table reports its status rather than empty history", needsSqlite, async (t) => {
  const home = freshHome(t);
  const file = standard(home);
  const db = new DatabaseSync(file);
  db.exec("DROP TABLE gen_metadata");
  db.close();
  await assert.rejects(agy.buildTurns({ conversationId: IDS.a }), (e) => e.scanStatus === "unsupported-schema");
});

test("agy: a deleted conversation has nothing to record", needsSqlite, async (t) => {
  freshHome(t);
  assert.deepEqual(await agy.buildTurns({ conversationId: IDS.a }), []);
});

test("agy: an undecodable call is skipped, the rest still recorded", needsSqlite, async (t) => {
  const home = freshHome(t);
  conversation(home, IDS.a, {
    steps: [[0, 14, 0], [1, 15, 10, 20], [2, 15, 30, 40]],
    calls: [Buffer.from([0x0a, 0x50, 0x01]), call({ steps: [2], input: 7, output: 3, response: 3 })],
  });
  const [turn] = await agy.buildTurns({ conversationId: IDS.a });
  assert.equal(turn.usage.input, 7);
  assert.equal(turn.counts.apiCalls, 1);
});

test("agy: the stamp moves when the database, its WAL or the transcript changes", needsSqlite, async (t) => {
  const home = freshHome(t);
  const file = standard(home, IDS.a, { extraWal: true });
  const ref = { conversationId: IDS.a };
  const before = agy.stampTranscript(ref);
  fs.appendFileSync(`${file}-wal`, "x");
  const afterWal = agy.stampTranscript(ref);
  assert.notEqual(afterWal, before);
  fs.appendFileSync(path.join(home, ".gemini", "antigravity-cli", "brain", IDS.a, ".system_generated", "logs", "transcript.jsonl"), "\n");
  assert.notEqual(agy.stampTranscript(ref), afterWal);
});

test("agy: discovery honours the time window and detect follows the folder", needsSqlite, async (t) => {
  const home = freshHome(t);
  assert.equal(agy.detect(), false);
  standard(home);
  assert.equal(agy.detect(), true);
  assert.equal((await agy.discoverTranscripts({ sinceMs: Date.now() + 60_000 })).length, 0);
  assert.equal((await agy.discoverTranscripts({ sinceMs: 0 })).length, 1);
});

// ---- prompt, effort, pricing ----

test("agy: the typed request is taken out of agy's wrapper", () => {
  assert.equal(typedPrompt("<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>"), "hello");
  assert.equal(typedPrompt("<USER_REQUEST>\nno close\n<ADDITIONAL_METADATA>x"), "no close");
  assert.equal(typedPrompt("<USER_REQUEST>\nsettings\n<USER_SETTINGS_CHANGE>y</USER_SETTINGS_CHANGE>"), "settings");
  assert.equal(typedPrompt("plain"), "plain");
});

test("agy: effort comes from the label, else the requested model; Thinking is not an effort", () => {
  assert.equal(effortOf({ label: "Gemini 3.8 Flash (High)" }), "high");
  assert.equal(effortOf({ label: "Claude Opus 4.6 (Thinking)" }), null);
  assert.equal(effortOf({ label: null, requested: "gemini-3.8-flash-low" }), "low");
  assert.equal(effortOf({}), null);
});

test("agy pricing: suffixes dropped for the price only; Claude from Anthropic's table", () => {
  assert.equal(normalize("gemini-3.8-flash-n"), "gemini-3.8-flash");
  assert.equal(normalize("gemini-3.8-flash-high"), "gemini-3.8-flash");
  assert.equal(normalize("claude-opus-4-6-thinking"), "claude-opus-4-6");
  assert.equal(pricedModel("claude-opus-4-6-thinking"), true);
  const c = costOfCall("claude-opus-4-6-thinking", { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 0 });
  assert.equal(c.source, "priced");
  assert.equal(c.input, 5);
  assert.equal(c.output, 25);
  assert.equal(c.cacheRead, 0.5);
});

test("agy pricing: a model no price list knows is a labelled guess, and reported as guessed", async () => {
  const { guessedModels, clearGuessedModels } = await import("../src/providers/antigravity/pricing.mjs");
  clearGuessedModels();
  const c = costOfCall("gemini-99-mystery-n", { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(c.source, "estimated");
  assert.equal(c.estimatedRate, true);
  assert.equal(c.input, 0.75);
  assert.deepEqual(guessedModels(), ["gemini-99-mystery"]);
  assert.equal(pricedModel("gemini-99-mystery-n"), false);
  assert.equal(costOfCall("gemini-99-mystery", { input: 0, output: 0 }).source, "priced");
});

test("agy pricing: a listed Gemini model is priced per call from models.dev, cache writes without a price are a guess", async (t) => {
  const { CACHE_FILE: file } = await import("../src/lib/vendors/modelsdev/remote-pricing.mjs");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rates = { google: { "gemini-3.8-flash": { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: null, contextMax: 1048576 } } };
  fs.writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), rates }));
  t.after(() => fs.rmSync(file, { force: true }));
  const c = costOfCall("gemini-3.8-flash-n", { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 0 });
  assert.equal(c.source, "priced");
  assert.equal(c.rateSource, "models.dev");
  assert.equal(c.total, 0.75 + 3.75 + 0.075);
  assert.equal(pricedModel("gemini-3.8-flash-n"), true);
  const w = costOfCall("gemini-3.8-flash-n", { input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6 });
  assert.equal(w.source, "estimated");
  assert.equal(w.estimatedRate, true);
});

// ---- hook ----

test("agy hook: install adds one named Stop hook and keeps the user's own; uninstall removes only ours", needsSqlite, (t) => {
  freshHome(t);
  const file = agy.hooksFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = { "lint-checker": { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] } };
  fs.writeFileSync(file, JSON.stringify(mine));
  assert.equal(agy.install({ appPath: "/app" }).action, "added");
  assert.equal(agy.install({ appPath: "/app" }).action, "exists");
  const hooks = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(hooks["lint-checker"], mine["lint-checker"]);
  const stop = hooks["ai-usage-inspector"].Stop;
  assert.equal(stop.length, 1);
  assert.match(stop[0].command, /record\.mjs"? --provider antigravity$/);
  assert.equal(agy.uninstall().removed, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), mine);
  assert.equal(agy.uninstall().removed, 0);
});

test("agy hook: a hooks.json that is not JSON is left alone", needsSqlite, (t) => {
  freshHome(t);
  const file = agy.hooksFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ not json");
  assert.equal(agy.install({ appPath: "/app" }).action, "unreadable");
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
});

test("agy hook: the CLI's payload rescans; the IDE's is ignored", () => {
  const cli = JSON.stringify({ conversationId: IDS.a, transcriptPath: "C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\x\\transcript.jsonl" });
  const ide = JSON.stringify({ conversationId: IDS.a, transcriptPath: "/home/u/.gemini/antigravity-ide/brain/x/transcript.jsonl" });
  assert.deepEqual(agy.normalizePayload(cli), { rescan: true });
  assert.deepEqual(agy.normalizePayload(ide), { skip: true });
  assert.deepEqual(agy.normalizePayload("not json"), { rescan: true });
});

test("agy hook: the launcher answers agy with an empty JSON decision; other agents get no output", (t) => {
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), "ai-usage-agy-spool-"));
  t.after(() => fs.rmSync(spool, { recursive: true, force: true }));
  const run = (provider) => spawnSync(process.execPath, ["src/record.mjs", "--provider", provider], {
    input: "{}", encoding: "utf8", env: { ...process.env, AI_USAGE_SPOOL_DIR: spool, AI_USAGE_NO_WORKER: "1" },
  });
  assert.equal(run("antigravity").stdout.trim(), "{}");
  assert.equal(run("claude").stdout, "");
});

// ---- shared code: storing, correcting estimates, refreshing Claude's rates ----

test("agy: rows land in the conversation's own project, and a guessed price is corrected once known", needsSqlite, async (t) => {
  const home = freshHome(t);
  const project = path.join(home, "proj");
  fs.mkdirSync(project, { recursive: true });
  const { pathToFileURL } = await import("node:url");
  conversation(home, IDS.a, {
    workspaces: [pathToFileURL(project).href],
    steps: [[0, 14, 0], [1, 15, 10, 20]],
    calls: [call({ steps: [1], model: "gemini-77-flash-n", input: 1e6, output: 0 })],
    transcript: [userLine(0, "hello")],
  });
  const { ingestTranscript } = await import("../src/lib/ingest.mjs");
  const { correctEstimatedCosts, storesOf } = await import("../src/lib/estimates.mjs");
  const [ref] = await agy.discoverTranscripts({ sinceMs: 0 });
  assert.equal(path.resolve(ref.cwd), path.resolve(project));
  assert.equal(await ingestTranscript(agy, ref), 1);
  const store = path.join(project, ".ai-usage", "usage.ndjson");
  const read = () => JSON.parse(fs.readFileSync(store, "utf8").trim().split("\n").pop());
  assert.equal(read().cost.source, "estimated");
  assert.equal(read().transcriptId, IDS.a);
  // Estimate correction finds the store from the reference's own folder.
  assert.deepEqual(storesOf([ref]).map((f) => path.resolve(f)), [path.resolve(store)]);
  // The models.dev cache path is fixed when the module loads (the suite's own home).
  const { CACHE_FILE: cache } = await import("../src/lib/vendors/modelsdev/remote-pricing.mjs");
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  t.after(() => fs.rmSync(cache, { force: true }));
  fs.writeFileSync(cache, JSON.stringify({ fetchedAt: Date.now(), rates: { google: { "gemini-77-flash": { input: 2, output: 4, cacheRead: 0.2, cacheWrite: null, contextMax: 1e6 } } } }));
  const c = await correctEstimatedCosts(agy, { transcripts: [ref] });
  assert.equal(c.priced, 1);
  assert.equal(read().cost.source, "priced");
  assert.equal(read().cost.total, 2);
});

test("agy: the worker refreshes Claude's rates for agy's Claude guesses even without Claude Code", async () => {
  const { refreshRatesAndCorrect } = await import("../src/worker.mjs");
  const claudeCalls = [];
  const fakeAgy = { id: "antigravity", guessedModels: () => ["claude-opus-9"], clearGuessedModels: () => {}, pricedModel: () => false, transcriptId: () => null };
  await refreshRatesAndCorrect({
    providers: [fakeAgy],
    refreshers: { claude: async (o) => { claudeCalls.push(o); return { status: "fresh" }; }, modelsdev: async () => ({ status: "fresh" }) },
    refreshZai: async () => ({ status: "fresh" }),
    correct: async () => ({ rows: 0 }),
    ratesChanged: () => false,
    unpricedFile: path.join(os.tmpdir(), `ai-usage-agy-unpriced-${process.pid}.json`),
  });
  assert.equal(claudeCalls.length, 1);
  assert.equal(claudeCalls[0].ttlMs, 3600e3, "a guessed Claude model refreshes within the hour");
});

test("agy: an upgrade asks for agy's whole history once; a fresh install does not", async (t) => {
  const { recordInstall, repairDue, REPAIR_EPOCH } = await import("../src/lib/scan-state.mjs");
  assert.equal(REPAIR_EPOCH, 12);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ai-usage-agy-scan-")), "scan.json");
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify({ schema: 1, installedRepairEpoch: 10, providers: {} }));
  await recordInstall({ file, upgrading: true, providerIds: ["claude", "antigravity", "codex"] });
  assert.equal(repairDue("antigravity", { file }), 12);
  const after11 = file + ".11";
  fs.writeFileSync(after11, JSON.stringify({ schema: 1, installedRepairEpoch: 11, providers: {} }));
  await recordInstall({ file: after11, upgrading: true, providerIds: ["claude", "antigravity", "codex"] });
  assert.equal(repairDue("antigravity", { file: after11 }), null, "agy's epoch-11 import is not repeated");
  assert.equal(repairDue("claude", { file: after11 }), 12);
  assert.equal(repairDue("codex", { file: after11 }), 12);
  const fresh = file + ".fresh";
  await recordInstall({ file: fresh, upgrading: false, providerIds: ["antigravity"] });
  assert.equal(repairDue("antigravity", { file: fresh }), null);
});

test("agy: sync and the installer list the provider; the IDE note no longer calls agy unsupported", () => {
  const install = fs.readFileSync("install.mjs", "utf8");
  assert.match(install, /"--antigravity"/);
  assert.match(install, /Antigravity IDE: detected but not recorded/);
  assert.doesNotMatch(install, /Antigravity: detected but not supported/);
  assert.match(fs.readFileSync("src/sync.mjs", "utf8"), /--provider claude\|codex\|cursor\|opencode\|cline\|roo\|kilo\|antigravity/);
});

test("agy: a turn mixing models prices each call at its own model and measures the peak call's window", needsSqlite, async (t) => {
  const home = freshHome(t);
  conversation(home, IDS.a, {
    steps: [[0, 14, 0], [1, 15, 10, 20], [2, 15, 30, 40]],
    calls: [
      call({ steps: [1], model: "claude-opus-4-6-thinking", input: 1e6, output: 0, window: 160000 }),
      call({ steps: [2], model: "gemini-3.8-flash-n", input: 1000, output: 0, window: 256000 }),
    ],
  });
  const [turn] = await agy.buildTurns({ conversationId: IDS.a });
  assert.equal(turn.model, "gemini-3.8-flash-n", "the turn is labelled with its last call's model");
  assert.equal(turn.contextMax, 160000, "the window of the largest request, not of the last call");
  assert.ok(turn.cost.input >= 5, "the Claude call is charged at Anthropic's rate");
});

// Read-only Codex review of 2.13.0, each finding reproduced as written.
test("agy review: a timestamp past what a Date holds is treated as missing, the turn still recorded", needsSqlite, async (t) => {
  const home = freshHome(t);
  const file = conversation(home, IDS.a, { steps: [[0, 14, 0], [1, 15, 10, 20]], calls: [call({ steps: [1], input: 5, output: 1, response: 1 })] });
  const db = new DatabaseSync(file);
  db.prepare("UPDATE steps SET metadata = ? WHERE idx = 0").run(Buffer.concat([msg(1, vint(1, 9e15))]));
  db.close();
  const [turn] = await agy.buildTurns({ conversationId: IDS.a });
  assert.equal(turn.usage.input, 5);
  assert.equal(turn.ts, new Date(T0 - 1000).toISOString(), "falls back to the conversation's creation time");
});

test("agy review: an empty hooks.json with whitespace is valid, and gets the hook", needsSqlite, (t) => {
  freshHome(t);
  const file = agy.hooksFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const body of ["{\n}\n", "", "   \n"]) {
    fs.writeFileSync(file, body);
    assert.equal(agy.install({ appPath: "/app" }).action, "added", JSON.stringify(body));
  }
  fs.writeFileSync(file, "[1, 2]");
  assert.equal(agy.install({ appPath: "/app" }).action, "unreadable", "an array is not a hooks file");
  assert.equal(agy.uninstall().removed, 0);
});

// A real agy run on Windows: agy hands the command to cmd /c with its quotes escaped, and node
// was given `...\config\"C:\...\record.mjs"` — so the Windows command carries no quotes at all.
test("agy hook: on Windows the recorder is named relative to hooks.json, with no quotes", () => {
  const cmd = agy.hookCmd(String.raw`C:\Users\Jane Doe\.ai-usage-inspector\app`, String.raw`C:\Users\Jane Doe\.gemini\config\hooks.json`, "win32");
  assert.equal(cmd, "node ../../.ai-usage-inspector/app/src/record.mjs --provider antigravity");
  assert.doesNotMatch(cmd, /"/);
  const other = agy.hookCmd(String.raw`D:\apps\aui\app`, String.raw`C:\Users\jane\.gemini\config\hooks.json`, "win32");
  assert.equal(other, "node D:/apps/aui/app/src/record.mjs --provider antigravity", "another drive: absolute, still unquoted");
  const spaced = agy.hookCmd(String.raw`D:\My Apps\aui\app`, String.raw`C:\Users\jane\.gemini\config\hooks.json`, "win32");
  assert.equal(spaced, "node ai-usage-inspector-hook.mjs --provider antigravity", "another drive with a space: the launcher beside hooks.json");
  assert.equal(agy.hookCmd("/home/jane/.ai-usage-inspector/app", "/home/jane/.gemini/config/hooks.json", "linux"),
    'node "/home/jane/.ai-usage-inspector/app/src/record.mjs" --provider antigravity', "sh -c honours quotes");
});

// The launcher agy runs when the recorder's path would need quotes: started by its bare name
// from the hooks folder, it must run record.mjs as the script node was given, with the args.
test("agy hook: the launcher runs a recorder whose path holds a space", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-shim-"));
  const app = path.join(root, "My Apps", "app");
  const config = path.join(root, "config");
  fs.mkdirSync(path.join(app, "src"), { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  const record = path.join(app, "src", "record.mjs");
  fs.writeFileSync(record, [
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "const direct = path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));",
    'process.stdout.write(JSON.stringify({ direct, args: process.argv.slice(2) }));',
  ].join("\n"));
  fs.writeFileSync(path.join(config, "ai-usage-inspector-hook.mjs"), agy.shimSource(record));
  const out = spawnSync(process.execPath, ["ai-usage-inspector-hook.mjs", "--provider", "antigravity"], { cwd: config, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { direct: true, args: ["--provider", "antigravity"] });
  fs.rmSync(root, { recursive: true, force: true });
});
