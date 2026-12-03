// Pricing for the Antigravity CLI. agy bills against a Google plan's quota, not per token, and
// records no amount locally — so, as for Claude Code and Codex subscribers, a turn's cost is
// what its tokens would cost at the model lab's API list price.
//
//   gemini-*  → models.dev's Google listing (src/lib/vendors/modelsdev), per call so a
//               long-context tier applies to the call that crossed it
//   claude-*  → Anthropic's rates (src/providers/claude/pricing.mjs)
//
// agy names models with suffixes no price list uses: "gemini-3.8-flash-n" (meaning unknown;
// the same id is recorded under "Medium" and "High"), "-high"/"-medium"/"-low" thinking
// levels, and "claude-opus-4-6-thinking". Gemini and Claude charge the same per-token rates at
// every thinking level, so the suffix is dropped for pricing only; rows keep the raw id.
import { M, addCost, zeroCost } from "../../lib/pricing-core.mjs";
import { lookup, providerForId } from "../../lib/vendors/modelsdev/pricing.mjs";
import { vendorOf as vendorOfModel } from "../../lib/vendors/index.mjs";
import {
  costOf as claudeCostOf,
  pricedModel as claudePricedModel,
  knownContextMax as claudeKnownContextMax,
} from "../claude/pricing.mjs";

export { addCost, zeroCost };

// A model this version cannot find is charged at Antigravity's default model, Gemini 3.8
// Flash, and labelled estimated until its real rate is known.
const FALLBACK = { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: null };

const GUESSED = new Set();
const MODEL_ID = /^[a-z0-9][a-z0-9._-]*$/;
export function guessedModels() {
  return [...GUESSED];
}
export function clearGuessedModels() {
  GUESSED.clear();
}

/** The id a price list knows: lowercased, thinking-level suffixes removed. */
export function normalize(modelId) {
  return String(modelId || "")
    .trim()
    .toLowerCase()
    .replace(/-thinking$/, "")
    .replace(/-(?:n|minimal|low|medium|high)$/, "");
}

const isClaude = (id) => /^claude-/.test(id);

/** Whether a model is priced from a listed rate rather than a guess. */
export function pricedModel(modelId) {
  const id = normalize(modelId);
  if (!id) return false;
  return isClaude(id) ? claudePricedModel(id) : !!lookup(id);
}

/** The lab behind a model ("google", "anthropic"), or null. */
export function vendorOf(modelId) {
  const id = normalize(modelId);
  // A family the lab routing knows (gemini → google) names its vendor before any rate is cached.
  return vendorOfModel(id) || (id.includes("/") ? null : providerForId(id));
}

/** A model's window as its price list states it, for a call that did not record its own. */
export function listedContextMax(modelId) {
  const id = normalize(modelId);
  if (isClaude(id)) return claudeKnownContextMax(id);
  const r = lookup(id);
  return r && r.windowKnown ? r.contextMax : null;
}

/**
 * Cost (USD) of one model call: { input, output, cacheRead, cacheWrite } tokens, where input
 * excludes cache reads and output includes thinking. Returns the shared cost object.
 */
export function costOfCall(modelId, call) {
  const tokens = {
    input: Math.max(0, call.input || 0),
    output: Math.max(0, call.output || 0),
    cacheRead: Math.max(0, call.cacheRead || 0),
    cacheWrite: Math.max(0, call.cacheWrite || 0),
  };
  const used = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  if (!used) return { ...zeroCost(), source: "priced" };
  const id = normalize(modelId);
  const guess = () => {
    if (MODEL_ID.test(id) && id !== "unknown") GUESSED.add(id);
  };

  if (isClaude(id)) {
    const cost = claudeCostOf(id, {
      input_tokens: tokens.input,
      output_tokens: tokens.output,
      cache_read_input_tokens: tokens.cacheRead,
      cache_creation_input_tokens: tokens.cacheWrite,
    });
    if (cost.source === "estimated") guess();
    return cost;
  }

  const promptSize = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const listed = id ? lookup(id, null, promptSize) : null;
  const r = listed || FALLBACK;
  const input = (tokens.input * r.input) / M;
  const output = (tokens.output * r.output) / M;
  const cacheRead = (tokens.cacheRead * (r.cacheRead ?? r.input)) / M;
  const cacheWrite = (tokens.cacheWrite * (r.cacheWrite ?? r.input)) / M;
  // A bucket the lab lists no price for is charged at the input rate, and says it is a guess.
  const estimated = !listed
    || (tokens.cacheRead > 0 && r.cacheRead == null)
    || (tokens.cacheWrite > 0 && r.cacheWrite == null);
  if (estimated) guess();
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
    source: estimated ? "estimated" : "priced",
    ...(estimated ? { estimatedRate: true } : {}),
    ...(listed ? { rateSource: "models.dev" } : {}),
  };
}
