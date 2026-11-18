import "../test-support/isolate.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nameToId, parseModelsMarkdown, parsePricingMarkdown } from "../src/providers/claude/remote-pricing.mjs";
import { applyRemoteRates, contextMax, costOf, guessedModels, knownContextMax, modelInfo, pricedModel, RATES_REVISION } from "../src/providers/claude/pricing.mjs";
import * as modelsdev from "../src/lib/vendors/modelsdev/remote-pricing.mjs";
import { vendorOf } from "../src/lib/vendors/index.mjs";
import { correctEstimatedCosts } from "../src/lib/estimates.mjs";

// A Claude model launched after a release must be priced, fast and long-prompt rates
// included, with its window and vendor, from Anthropic's own pages without a code
// edit. Fixtures are trimmed copies of those pages as served on 2026-11-16.
const fixture = (name) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", name), "utf8");
const PRICING = fixture("claude-pricing-2026-11.md");
const MODELS = fixture("claude-models-2026-11.md");
const usage = (input, output, cacheRead = 0, cacheWrite = 0, extra = {}) => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, ...extra,
});
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("model names map to ids for any family, ignoring links and notes", () => {
  assert.equal(nameToId("Claude Opus 4.8"), "claude-opus-4-8");
  assert.equal(nameToId("Claude Lyric 1"), "claude-lyric-1", "a family this version has never seen");
  assert.equal(nameToId("[Claude Mythos 5.2](https://x/mythos-5-2) ([limited availability](https://y))"), "claude-mythos-5-2");
  assert.equal(nameToId("Claude Haiku 5.5 (for prompts over 100,000 tokens)"), "claude-haiku-5-5");
  assert.equal(nameToId("Claude Sonnet 5 through August 31, 2026"), "claude-sonnet-5");
  for (const cell of ["Model", "Claude API ID", "Claude Code", "Feature"]) assert.equal(nameToId(cell), null, cell);
});

test("the pricing page gives base, cache, fast and long-prompt rates; batch rows never leak in", () => {
  const rates = parsePricingMarkdown(PRICING);
  assert.deepEqual(rates["claude-fable-5-2"], { input: 8, output: 40, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.2, fast: { input: 16, output: 80 } });
  assert.deepEqual(rates["claude-mythos-5-2"].fast, { input: 16, output: 80 }, "fast rows written as $16 USD / MTok");
  assert.deepEqual(rates["claude-opus-5-5"].fast, { input: 8, output: 40 });
  assert.deepEqual(rates["claude-haiku-5-5"], {
    input: 0.1, output: 0.5, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01,
    tiers: [{ size: 100_000, input: 0.5, output: 2.5, cacheWrite5m: 0.625, cacheWrite1h: 1, cacheRead: 0.05 }],
  });
  assert.equal(rates["claude-haiku-4-5"].tiers, undefined);
});

test("the models page gives windows from both tables, older and limited-availability models included", () => {
  const windows = parseModelsMarkdown(MODELS);
  assert.equal(windows["claude-mythos-5-2"], 1_000_000, "only in the All models table");
  assert.equal(windows["claude-opus-4-5"], 200_000);
  assert.equal(windows["claude-haiku-4-5"], 200_000);
  assert.equal(windows["claude-fable-5-2"], 1_000_000, "from the Latest models table");
});

test("a model launched after this version is priced, sized and attributed from the pages alone", () => {
  const id = "claude-lyric-1";
  assert.equal(pricedModel(id), false, "a guess until the pages name it");
  const lyric = "| Claude Lyric 1 | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok |";
  const fast = "### Fast mode pricing\n| Model | Input | Output |\n| --- | --- | --- |\n| Claude Lyric 1 | $6 USD / MTok | $30 USD / MTok |";
  const rates = parsePricingMarkdown(`## Model pricing\n| Model | a | b | c | d | e |\n| --- | --- | --- | --- | --- | --- |\n${lyric}\n${fast}`);
  const windows = parseModelsMarkdown("| Model | Capabilities: Context window |\n| --- | --- |\n| [Claude Lyric 1](https://x) | 1M tokens |");
  applyRemoteRates(rates, windows);
  assert.equal(pricedModel(id), true);
  assert.equal(contextMax(id), 1_000_000);
  assert.equal(knownContextMax(id), 1_000_000);
  assert.equal(vendorOf(id), "anthropic");
  const c = costOf(id, usage(1e6, 1e6, 1e6, 1e6));
  assert.equal(c.source, "priced");
  near(c.total, 3 + 15 + 0.3 + 3.75);
  near(costOf(id, usage(1e6, 1e6, 0, 0, { speed: "fast" })).total, 36);
});

test("Haiku 5.5 requests over 100,000 prompt tokens, cache included, pay its long-prompt rates", () => {
  near(costOf("claude-haiku-5-5", usage(100_000, 1_000)).total, 0.01 + 0.0005);
  // 20,000 input + 70,000 cache reads + 10,001 cache writes = 100,001: over the line.
  const over = costOf("claude-haiku-5-5", usage(20_000, 1_000, 70_000, 10_001));
  near(over.total, (20_000 * 0.5 + 1_000 * 2.5 + 70_000 * 0.05 + 10_001 * 0.625) / 1e6);
  assert.equal(over.source, "priced");
  assert.equal(over.supersedes, 6, "stored costs from before revision 6 are worked out again");
  assert.equal(RATES_REVISION, 6);
  assert.equal(modelInfo("claude-haiku-5-5", 100_001).tier, 100_000);
});

test("a refresh that lists no tier keeps the known one while the prices are unchanged", () => {
  applyRemoteRates({ "claude-haiku-5-5": { input: 0.1, output: 0.5 } }, {});
  assert.equal(modelInfo("claude-haiku-5-5", 200_000).input, 0.5);
  applyRemoteRates({ "claude-haiku-5-5": { input: 0.2, output: 1 } }, {});
  assert.equal(modelInfo("claude-haiku-5-5", 200_000).input, 0.2, "new prices with no tier: none is assumed");
  applyRemoteRates(parsePricingMarkdown(PRICING), {});
  assert.equal(modelInfo("claude-haiku-5-5", 200_000).input, 0.5);
});

test("fast turns on the newest models are priced at their fast rates, not estimated", () => {
  for (const id of ["claude-fable-5-2", "claude-mythos-5-2"]) {
    const c = costOf(id, usage(1e6, 1e6, 0, 0, { speed: "fast" }));
    assert.equal(c.source, "priced", id);
    near(c.total, 96);
  }
});

test("before Anthropic's pages are fetched, a new Claude model takes models.dev's Anthropic listing, still estimated until they are", (t) => {
  const file = modelsdev.CACHE_FILE;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const listing = { anthropic: { models: { "claude-verse-2": {
    cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 }, limit: { context: 500_000 },
  } } } };
  fs.writeFileSync(file, JSON.stringify({ rates: modelsdev.parseModelsDev(listing), fetchedAt: Date.now() }));
  const at = new Date(Date.now() + 5_000);
  fs.utimesSync(file, at, at);
  t.after(() => fs.rmSync(file, { force: true }));
  const c = costOf("claude-verse-2", usage(1e6, 1e6, 1e6, 1e6));
  assert.equal(c.source, "estimated", "not Anthropic's figure: kept correctable");
  assert.equal(c.rateSource, "models.dev");
  near(c.total, 1 + 5 + 0.1 + 1.25);
  assert.equal(pricedModel("claude-verse-2"), false);
  assert.ok(guessedModels().includes("claude-verse-2"), "so the worker fetches Anthropic's pages within the hour");
  assert.equal(contextMax("claude-verse-2"), 500_000);
  assert.equal(vendorOf("claude-verse-2"), "anthropic");
  // Once the pages list it, the official price is used and the estimate can be corrected.
  applyRemoteRates({ "claude-verse-2": { input: 2, output: 8 } }, { "claude-verse-2": 500_000 });
  assert.equal(pricedModel("claude-verse-2"), true);
  const official = costOf("claude-verse-2", usage(1e6, 1e6));
  assert.equal(official.source, "priced");
  near(official.total, 10);
});

test("an estimates correction also re-measures stored context against windows learned since", async () => {
  const calls = [];
  const provider = {
    id: "claude", pricedModel: () => true, transcriptId: () => null, discoverTranscripts: async () => [],
    repairStoredContext: async (stores) => { calls.push(stores); return 3; },
  };
  const out = await correctEstimatedCosts(provider, { transcripts: [] });
  assert.deepEqual(calls, [[]]);
  assert.equal(out.remeasured, 3);
  // A store that could not be locked fails the correction, so it is not recorded as done.
  provider.repairStoredContext = async () => { throw new Error("locked"); };
  await assert.rejects(correctEstimatedCosts(provider, { transcripts: [] }), /locked/);
});

test("the models page also gives each model's max output, and the latest models' knowledge cutoff", async () => {
  const { parseModelFacts } = await import("../src/providers/claude/remote-pricing.mjs");
  const facts = parseModelFacts(MODELS);
  assert.deepEqual(facts["claude-fable-5-2"], { window: 1_000_000, maxOutput: 128_000, cutoff: "Jun 2026" });
  assert.deepEqual(facts["claude-mythos-5-2"], { window: 1_000_000, maxOutput: 128_000 }, "the All models table has no cutoff");
  assert.deepEqual(facts["claude-opus-4-5"], { window: 200_000, maxOutput: 64_000 });
});

// Read-only Codex review of 2.12.0, each finding reproduced as written.
test("review: a batch long-prompt row never stands in for a missing standard one", () => {
  const without = PRICING.split("\n").filter((l, i, all) => !(l.includes("(for prompts over 100,000 tokens)")
    && all.slice(0, i).findLastIndex((h) => /^#{1,3}\s/.test(h)) === all.findIndex((h) => /^## Model pricing/.test(h)))).join("\n");
  assert.equal(parsePricingMarkdown(without)["claude-haiku-5-5"].tiers, undefined);
  assert.equal(parsePricingMarkdown(PRICING)["claude-haiku-5-5"].tiers[0].input, 0.5);
});

test("review: revision 6 re-prices only first-party Haiku 5.5 requests over the threshold", () => {
  assert.equal(costOf("claude-haiku-5-5", usage(1_000, 10)).supersedes, undefined, "a short request was priced right");
  assert.equal(costOf("claude-haiku-5-5", usage(100_001, 10)).supersedes, 6);
  assert.equal(costOf("us.anthropic.claude-haiku-5-5-v1:0", usage(100_001, 10)).supersedes, undefined, "Bedrock bills its own rates");
});

test("review: a window learned before any price keeps models.dev's price", (t) => {
  const file = modelsdev.CACHE_FILE;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ rates: modelsdev.parseModelsDev({ anthropic: { models: { "claude-verse-3": {
    cost: { input: 1, output: 5 }, limit: { context: 200_000 } } } } }), fetchedAt: Date.now() }));
  const at = new Date(Date.now() + 9_000);
  fs.utimesSync(file, at, at);
  t.after(() => fs.rmSync(file, { force: true }));
  applyRemoteRates(null, { "claude-verse-3": 1_000_000 });
  const info = modelInfo("claude-verse-3");
  assert.deepEqual([info.input, info.output, info.contextMax, info.estimated], [1, 5, 1_000_000, true]);
});

test("review: a fast request over a long-prompt threshold is estimated, never billed at the base fast rate", () => {
  applyRemoteRates({ "claude-chord-1": { input: 1, output: 5, fast: { input: 2, output: 10 },
    tiers: [{ size: 100_000, input: 5, output: 25 }] } }, { "claude-chord-1": 1_000_000 });
  const c = costOf("claude-chord-1", usage(100_001, 1_000, 0, 0, { speed: "fast" }));
  assert.equal(c.source, "estimated");
  assert.ok(c.total >= costOf("claude-chord-1", usage(100_001, 1_000)).total);
  assert.equal(costOf("claude-chord-1", usage(1_000, 1_000, 0, 0, { speed: "fast" })).source, "priced");
});

test("review: a turn holding any long Haiku 5.5 request carries revision 6, however its parts are summed", async () => {
  const { addCost, zeroCost } = await import("../src/lib/pricing-core.mjs");
  const short = costOf("claude-haiku-5-5", usage(1_000, 10));
  const long = costOf("claude-haiku-5-5", usage(150_000, 10));
  for (const parts of [[short, long], [long, short], [short, short, long]]) {
    assert.equal(parts.reduce((a, c) => addCost(a, c), zeroCost()).supersedes, 6);
  }
  // A run's cost is summed into its turn the same way.
  const run = addCost(zeroCost(), long);
  assert.equal(addCost(addCost(zeroCost(), short), run).supersedes, 6);
  assert.equal(addCost(addCost(zeroCost(), short), short).supersedes, undefined);
});
