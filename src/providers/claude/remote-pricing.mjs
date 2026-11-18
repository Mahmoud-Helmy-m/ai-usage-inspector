// Dynamic model pricing: fetch current per-MTok rates and context windows from
// Claude's public docs and cache them on disk, so recorded costs and context
// fill track new models and price changes without a code edit. Zero-dependency,
// fully offline-safe.
//
// Split of responsibilities:
//   - The viewer, `install` and `sync` (interactive, have network) call
//     refreshPricing() to keep the cache current. The viewer refreshes on every
//     start; install and sync only when the cache is older than its ttl, so
//     neither is slowed by a fetch that already happened today.
//   - The Stop hook (short-lived, must stay fast) never hits the network. It
//     reads the cached rates and windows synchronously — see pricing.mjs, which
//     applies them over the built-in table at import.
//
// The built-in table in pricing.mjs is always the fallback: if the network is
// down, the page format changes, or nothing has been cached yet, costs still
// compute from the bundled rates.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Anthropic's public pricing page, in machine-readable markdown. No API key
// needed. The "Model pricing" table lists one model per row as `$N / MTok`.
export const PRICING_URL =
  "https://platform.claude.com/docs/en/about-claude/pricing.md";

// The models overview. Its "Latest models" table runs one column per model, with a
// "Claude API ID" row and a "Context window" row; its "All models" table runs one
// row per model, older and limited-availability ones (Mythos) included. A model is
// listed here from its launch, which is exactly when the built-in table does not
// know it yet. (The old /about-claude/models/overview.md redirects here.)
export const MODELS_URL =
  "https://platform.claude.com/docs/en/models/overview.md";

// Shared across every project on this machine — pricing is global, not
// per-project. Lives beside the installed app's global config. Per-provider
// file so providers never clobber each other's cached rates.
export const CACHE_FILE = path.join(
  os.homedir(),
  ".ai-usage-inspector",
  "pricing-claude.json",
);

const PRICE_FIELDS = ["input", "output", "cacheWrite5m", "cacheWrite1h", "cacheRead"];

// "Claude Opus 4.8" -> "claude-opus-4-8". Any one-word family is read, so a family
// launched after this version still gets its own id and price. Links and notes in
// the cell ("Claude Mythos 5.2 ([limited availability](...))", "(for prompts over
// 100,000 tokens)") are ignored: only the leading `Claude <family> <version>`.
export function nameToId(name) {
  const plain = String(name || "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").trim();
  const m = /^Claude\s+([A-Za-z]+)\s+(\d+(?:\.\d+)?)\b/i.exec(plain);
  if (!m) return null;
  return `claude-${m[1].toLowerCase()}-${m[2].replace(/\./g, "-")}`;
}

// "$12.50 / MTok" -> 12.5, "$16 USD / MTok" -> 16 (the fast-mode table names the
// currency, which until 2.12.0 left every fast rate unread), "From $0.10 / MTok"
// -> 0.1 ; non-price cells -> null.
function parsePrice(cell) {
  const m = /\$\s*([\d.,]+)\s*(?:[A-Z]{3}\s*)?\/\s*MTok/i.exec(String(cell || ""));
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

// "(for prompts over 100,000 tokens)" -> 100000: a row priced for long prompts only.
function overTokens(cell) {
  const m = /for prompts over\s+([\d,]+)\s*(K)?\s*tokens/i.exec(String(cell || ""));
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, "")) * (m[2] ? 1_000 : 1);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Parse the pricing markdown into { "<model-id>": { input, output, ... } }.
// Each model row renders as: Model | Base Input | 5m | 1h | Cache hit | Output.
// Input is the first price and output the last, so the column count can shift
// without breaking; the three cache prices are read only when a row carries all
// five, because a model's cache prices do not always follow its input — Fable
// 5.1's cache hits are 0.025x input, not the usual 0.1x. First row for a given
// id wins: the canonical "Model pricing" table sits above the batch/fast-mode
// tables, and currently effective pricing is listed before any future price.
// A model priced by prompt length (Haiku 5.5) has a second row "(for prompts over
// 100,000 tokens)"; it becomes a tier, { size, input, output, ... }, which a
// request whose whole prompt — input, cache reads and cache writes — is over
// `size` pays instead.
export function parsePricingMarkdown(md) {
  const rates = {};
  const tiers = {};
  const fastRates = {};
  // A long-prompt row counts only in the table its model's base row came from: the batch
  // table repeats both Haiku rows at half price, and must never stand in for a missing one.
  const baseSection = {};
  let section = 0;
  let fast = false;
  for (const line of String(md || "").split("\n")) {
    if (/^#{1,3}\s/.test(line)) {
      fast = /^###\s+Fast mode pricing\s*$/i.test(line);
      section++;
    }
    if (line[0] !== "|") continue;
    const cells = line.split("|").map((c) => c.trim());
    if (fast) {
      const input = parsePrice(cells[2]), output = parsePrice(cells[3]);
      if (input === null || output === null) continue;
      for (const name of cells[1].split(/\s+\/\s+/)) {
        const id = nameToId(name);
        if (id && !fastRates[id]) fastRates[id] = { input, output };
      }
      continue;
    }
    if (cells[1].includes(" / ")) continue;
    const id = nameToId(cells[1]);
    if (!id) continue;
    const over = overTokens(cells[1]);
    if (over ? (tiers[id] || []).some((t) => t.size === over) : id in rates) continue;
    const prices = cells.slice(2).map(parsePrice).filter((n) => n != null);
    if (prices.length < 2) continue;
    const input = prices[0];
    const output = prices[prices.length - 1];
    if (!(input >= 0 && output >= 0)) continue;
    const rate = { input, output };
    if (prices.length === 5 && prices.slice(1, 4).every((n) => n >= 0)) {
      [rate.cacheWrite5m, rate.cacheWrite1h, rate.cacheRead] = prices.slice(1, 4);
    }
    if (over) {
      if (baseSection[id] === section) (tiers[id] ||= []).push({ size: over, ...rate });
    } else {
      rates[id] = rate;
      baseSection[id] = section;
    }
  }
  for (const [id, list] of Object.entries(tiers)) {
    if (rates[id]) rates[id].tiers = list.sort((a, b) => a.size - b.size);
  }
  for (const [id, rate] of Object.entries(fastRates)) {
    if (rates[id]) rates[id].fast = rate;
  }
  return rates;
}

// "1M tokens" -> 1000000, "200K tokens" -> 200000, "1,000,000 tokens" -> 1000000.
function parseWindow(cell) {
  const m = /([\d.,]+)\s*([KM])?\s*tokens?/i.exec(String(cell || ""));
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  const scale = m[2] ? (m[2].toUpperCase() === "M" ? 1_000_000 : 1_000) : 1;
  const tokens = Math.round(n * scale);
  return tokens >= 1_000 ? tokens : null;
}

// "Jun 2026" / "January 2025" — a knowledge cutoff as the page writes it, or null.
function parseCutoff(cell) {
  const m = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{4})\b/i.exec(String(cell || ""));
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1, 3).toLowerCase()} ${m[2]}` : null;
}

/**
 * Parse the models overview into { "<model-id>": { window, maxOutput, cutoff } }, each
 * field only where the page gives it. The "Latest models" table runs one model per
 * column, so its ids and figures are read from their own rows ("Claude API ID",
 * "Context window", "Max output", "Reliable knowledge cutoff") and matched by column.
 * The "All models" table runs one model per row under "Context window" and "Max
 * output" columns; its rows name models ("Claude Mythos 5.2"), read as the pricing
 * page's are. What the first table gives wins. Dated ids ("claude-haiku-4-5-20251001")
 * are keyed without the date, as the rate table is.
 */
export function parseModelFacts(md) {
  const latest = {};
  const byName = {};
  let ids = null;
  let columns = null;
  const label = (cell) => cell.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").trim();
  const put = (into, id, key, value) => { if (id && value != null && into[id]?.[key] == null) (into[id] ||= {})[key] = value; };
  for (const line of String(md || "").split("\n")) {
    if (line[0] !== "|") { ids = null; columns = null; continue; }
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    // A separator row starts a new table: its columns are not the old table's,
    // so ids read above it must never be matched to figures read below it. The
    // header just above it names the columns of the table it starts.
    if (cells.length && cells.every((c) => /^:?-{2,}:?$/.test(c))) { ids = null; continue; }
    const name = label(cells[0] || "");
    if (/^Model$/i.test(name)) {
      const at = (re) => { const i = cells.findIndex((c) => re.test(label(c))); return i > 0 ? i : null; };
      columns = { window: at(/context window/i), maxOutput: at(/max output/i) };
      if (columns.window === null && columns.maxOutput === null) columns = null;
      continue;
    }
    if (columns) {
      const id = nameToId(name);
      if (columns.window !== null) put(byName, id, "window", parseWindow(cells[columns.window]));
      if (columns.maxOutput !== null) put(byName, id, "maxOutput", parseWindow(cells[columns.maxOutput]));
      continue;
    }
    if (/^Claude API ID$/i.test(name)) {
      ids = cells.slice(1).map((c) => {
        const m = /`?(claude-[a-z0-9-]+)`?/i.exec(c);
        return m ? m[1].toLowerCase().replace(/-\d{8}$/, "") : null;
      });
      continue;
    }
    if (!ids || cells.length - 1 !== ids.length) continue;
    const field = /^Context window$/i.test(name) ? ["window", parseWindow]
      : /^Max output$/i.test(name) ? ["maxOutput", parseWindow]
        : /knowledge cutoff/i.test(name) ? ["cutoff", parseCutoff] : null;
    if (field) cells.slice(1).forEach((cell, i) => put(latest, ids[i], field[0], field[1](cell)));
  }
  const out = {};
  for (const id of new Set([...Object.keys(byName), ...Object.keys(latest)])) out[id] = { ...byName[id], ...latest[id] };
  return out;
}

/** The models overview's context windows: { "<model-id>": tokens }. See parseModelFacts. */
export function parseModelsMarkdown(md) {
  const windows = {};
  for (const [id, f] of Object.entries(parseModelFacts(md))) if (f.window) windows[id] = f.window;
  return windows;
}

function readCache(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeCache(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch {}
}

/** Cached rate map ({id:{input,output,...}}) or null. Sync, never throws. */
export function readCachedRates(file = CACHE_FILE) {
  const c = readCache(file);
  return c && c.rates ? c.rates : null;
}

/** Cached context windows ({id: tokens}) or null. Sync, never throws. */
export function readCachedWindows(file = CACHE_FILE) {
  const c = readCache(file);
  return c && c.windows && typeof c.windows === "object" ? c.windows : null;
}

// What actually changed between two rate maps: a model added, removed, or
// repriced. This — not an ETag — is how we know there's a real change, since
// the docs CDN doesn't send validators. Returns [] when nothing moved.
export function diffRates(oldRates, nextRates) {
  const a = oldRates || {};
  const b = nextRates || {};
  const changes = [];
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[id];
    const y = b[id];
    if (!y) changes.push({ id, type: "removed", from: x });
    else if (!x) changes.push({ id, type: "added", to: y });
    else if (PRICE_FIELDS.some((k) => x[k] !== y[k]) || ["input", "output"].some((k) => x.fast?.[k] !== y.fast?.[k])
      || JSON.stringify(x.tiers || []) !== JSON.stringify(y.tiers || []))
      changes.push({ id, type: "changed", from: x, to: y });
  }
  return changes;
}

/** Windows that were added or moved. A model dropping off the page is not a change. */
export function diffWindows(oldWindows, nextWindows) {
  const a = oldWindows || {};
  const changes = [];
  for (const [id, tokens] of Object.entries(nextWindows || {})) {
    if (a[id] !== tokens) changes.push({ id, type: "window", from: a[id] ?? null, to: tokens });
  }
  return changes;
}

async function fetchText(fetchImpl, url, headers, timeoutMs) {
  const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  return fetchImpl(url, { headers, ...(signal ? { signal } : {}) });
}

/**
 * Refresh the on-disk pricing cache from the public docs. Best-effort and
 * non-blocking by contract — every failure path falls back to the cached (or
 * null) rates and the caller keeps using the built-in table.
 *
 * Returns { status, rates, windows, changes? }. status is one of: no-fetch,
 * fresh (cache still within ttl, skipped network), not-modified (304 from
 * server), unchanged (re-fetched but nothing parsed differently), updated (a
 * rate or a window actually differs — `changes` lists what moved), offline,
 * http-<code>, read-error, parse-thin.
 */
export async function refreshPricing({
  file = CACHE_FILE,
  url = PRICING_URL,
  modelsUrl = MODELS_URL,
  ttlMs = 12 * 60 * 60 * 1000,
  // After a failed attempt, how long before trying again. A page that is down must
  // not cost every sync two slow requests; capped at ttlMs, so the dashboard's
  // ttlMs of 0 still tries on every start.
  retryMs = 60 * 60 * 1000,
  timeoutMs = 10_000,
  now = Date.now(),
  // AI_USAGE_NO_PRICING_REFRESH=1 keeps a run off the network entirely: the test
  // suite sets it, and so can anyone on a machine that must not reach out.
  fetchImpl = process.env.AI_USAGE_NO_PRICING_REFRESH === "1" ? null : globalThis.fetch,
} = {}) {
  const cached = readCache(file);
  const cachedWindows = (cached && cached.windows) || null;
  if (typeof fetchImpl !== "function") {
    return { status: "no-fetch", rates: cached ? cached.rates || null : null, windows: cachedWindows };
  }
  // Don't even open a socket if we refreshed recently, or failed to recently.
  if (cached && cached.fetchedAt && now - cached.fetchedAt < ttlMs) {
    return { status: "fresh", rates: cached.rates || null, windows: cachedWindows };
  }
  if (cached && cached.attemptedAt && now - cached.attemptedAt < Math.min(retryMs, ttlMs)) {
    return { status: "backoff", rates: cached.rates || null, windows: cachedWindows };
  }

  // Windows come from their own page. A failure there leaves the last known
  // windows in place; it never holds back a rate refresh.
  let windows = cachedWindows;
  let windowChanges = [];
  let facts = (cached && cached.facts) || null;
  try {
    const res = await fetchText(fetchImpl, modelsUrl, { accept: "text/markdown, text/plain, */*" }, timeoutMs);
    if (res.ok) {
      const md = await res.text();
      const parsed = parseModelsMarkdown(md);
      if (Object.keys(parsed).length) {
        windowChanges = diffWindows(cachedWindows, parsed);
        windows = { ...(cachedWindows || {}), ...parsed };
        // Max output and knowledge cutoff: shown with a turn, never used to price it.
        facts = { ...(cached?.facts || {}), ...parseModelFacts(md) };
      }
    }
  } catch {}

  const headers = { accept: "text/markdown, text/plain, */*" };
  if (cached && cached.etag) headers["if-none-match"] = cached.etag;

  // The rate page failed. Keep what was known, keep any windows that did arrive
  // even with no rates cached yet, and note the attempt so the next sync backs off.
  const keep = (status) => {
    writeCache(file, { ...(cached || {}), windows, facts, attemptedAt: now });
    return { status, rates: cached ? cached.rates || null : null, windows, ...(windowChanges.length ? { changes: windowChanges } : {}) };
  };

  let res;
  try {
    res = await fetchText(fetchImpl, url, headers, timeoutMs);
  } catch {
    return keep("offline");
  }

  // Unchanged since last fetch — bump the timestamp, skip re-parsing.
  if (res.status === 304 && cached) {
    writeCache(file, { ...cached, windows, facts, fetchedAt: now });
    return windowChanges.length
      ? { status: "updated", rates: cached.rates || null, windows, changes: windowChanges }
      : { status: "not-modified", rates: cached.rates || null, windows };
  }
  if (!res.ok) return keep(`http-${res.status}`);

  let md;
  try {
    md = await res.text();
  } catch {
    return keep("read-error");
  }

  const rates = parsePricingMarkdown(md);
  // Guard against a page redesign silently zeroing out prices: keep the old
  // cache if the parse came back implausibly thin.
  if (Object.keys(rates).length < 3) return keep("parse-thin");

  const etag = res.headers.get("etag") || (cached && cached.etag) || null;
  const changes = [...diffRates(cached && cached.rates, rates), ...windowChanges];
  // Re-fetched, but the numbers are identical — no real change. Just record
  // that we checked (bump fetchedAt / refresh the etag) and report it.
  if (cached && changes.length === 0) {
    writeCache(file, { ...cached, etag, fetchedAt: now, rates, windows, facts });
    return { status: "unchanged", rates, windows };
  }
  writeCache(file, { etag, fetchedAt: now, source: url, rates, windows, facts });
  return { status: "updated", rates, windows, changes };
}
