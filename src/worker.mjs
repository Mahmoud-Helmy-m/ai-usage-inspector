#!/usr/bin/env node
// Detached spool consumer. Failures remain retriable without delaying hook.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ingest, ingestTranscript } from "./lib/ingest.mjs";
import { globalConfigPath } from "./lib/config.mjs";
import { getProvider, detectInstalled } from "./providers/index.mjs";
import { scanWindow, recordScanResult, claimScan, readScanState } from "./lib/scan-state.mjs";
import { backupCandidateStores, candidateStores, cleanUpCopies } from "./lib/copies.mjs";
import { correctEstimatedCosts, correctAll, ratesChangedSinceCorrection } from "./lib/estimates.mjs";
import { refreshPricing as refreshZaiPricing } from "./lib/vendors/zai/pricing.mjs";
import { refreshPricing as refreshModelsDevPricing, DOWNLOAD_TIMEOUT_MS as MODELS_DEV_TIMEOUT_MS } from "./lib/vendors/modelsdev/remote-pricing.mjs";
import { providerForId } from "./lib/vendors/modelsdev/pricing.mjs";
import { UNPRICED_FILE, readUnpriced, writeUnpriced } from "./lib/unpriced.mjs";

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WORK_STALE_MS = 15 * 60 * 1000;
const DEFAULT_TEMP_STALE_MS = 60 * 60 * 1000;
const ATTEMPT_RE = /-a(\d+)\.(event|work)$/;

export function defaultSpoolDir() {
  return process.env.AI_USAGE_SPOOL_DIR
    || path.join(os.homedir(), ".ai-usage-inspector", "spool");
}

function ageMs(file, now) {
  try {
    const stat = fs.statSync(file);
    return now - stat.mtimeMs;
  } catch {
    return Infinity;
  }
}

function attemptOf(file) {
  const match = path.basename(file).match(ATTEMPT_RE);
  return match ? Number(match[1]) : 0;
}

function withAttempt(file, attempt, state) {
  const base = file.replace(ATTEMPT_RE, "");
  return `${base}-a${attempt}.${state}`;
}

function safeUnlink(file) {
  try { fs.rmSync(file, { force: true }); } catch {}
}

function safeRename(from, to) {
  try {
    fs.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

function readEnvelope(file) {
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!value || value.schema !== 1 || typeof value.provider !== "string" || typeof value.raw !== "string") {
    throw new Error("invalid spool envelope");
  }
  return value;
}

function restoreEnv(name, previous) {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

/**
 * Rescan a scan-based provider (Cursor / OpenCode). The window comes from the
 * durable high-water mark rather than a fixed 24h look-back, so an outage longer
 * than a day no longer silently drops history. The mark is advanced ONLY when
 * the scan both reported a healthy store and ingested every transcript it found
 * — a locked DB, an unsupported schema, or a single failed ingest leaves the
 * mark where it was so the next run picks the work back up.
 */
export async function rescan(provider, norm, leaseId = null) {
  const { sinceMs, scanStartedAtMs, repairEpoch } = scanWindow(provider.id);
  const effectiveSince = Number.isFinite(norm.sinceMs) ? norm.sinceMs : sinceMs;
  // A caller that names its own window is not reading everything, so it cannot
  // finish a repair.
  const repairing = repairEpoch != null && !Number.isFinite(norm.sinceMs);

  let status = "ok";
  let detail = null;
  let completed = false;
  // A repair is done once the store answered and every transcript it listed was
  // stored — save those that moved while being read, which belong to a live
  // session its hook reads again anyway.
  let repaired = repairing;
  try {
    let found = [];
    if (typeof provider.discoverTranscriptsStatus === "function") {
      const result = await provider.discoverTranscriptsStatus({ sinceMs: effectiveSince });
      found = result.transcripts || [];
      status = result.status || "ok";
      detail = result.detail || null;
    } else {
      found = await provider.discoverTranscripts({ sinceMs: effectiveSince });
    }
    if (status !== "ok") repaired = false;
    const backup = repairing && provider.id === "claude" ? await backupCandidateStores({ transcripts: found }) : null;
    let allIngested = true;
    for (const transcript of found) {
      try {
        await ingestTranscript(provider, transcript);
      } catch (err) {
        allIngested = false;
        if (!(err && err.transcriptMoved)) repaired = false;
        if (err && err.scanStatus) {
          status = err.scanStatus;
          detail = err.message || detail;
        }
      }
    }
    completed = allIngested && status === "ok";
    // With every Claude session now whole in its own store, what older versions
    // stored twice can go, once, as part of the repair.
    if (repaired && provider.id === "claude") {
      try {
        await cleanUpCopies({ transcripts: found, backup });
      } catch {
        repaired = false;
      }
      // Rows whose transcripts are gone were not re-read; their context is
      // measured again from the request size each one stores.
      if (repaired && typeof provider.repairStoredContext === "function") {
        try {
          await provider.repairStoredContext([...candidateStores(found).values()]);
        } catch {
          repaired = false;
        }
      }
    }
  } catch (err) {
    status = (err && err.scanStatus) || status;
    detail = (err && err.message) || detail;
    completed = false;
    repaired = false;
  }
  try {
    await recordScanResult(provider.id, {
      scanStartedAtMs,
      status,
      detail,
      completed,
      leaseId,
      repairEpoch: repaired ? repairEpoch : null,
    });
  } catch {}
}

export async function processEnvelope(envelope) {
  const provider = getProvider(envelope.provider);
  if (!provider) return { permanent: true };

  const previousCwd = process.cwd();
  const previousUsageDir = process.env.AI_USAGE_DIR;
  try {
    if (typeof envelope.cwd === "string" && envelope.cwd) {
      try { process.chdir(envelope.cwd); } catch {}
    }
    if (typeof envelope.aiUsageDir === "string" && envelope.aiUsageDir) {
      process.env.AI_USAGE_DIR = envelope.aiUsageDir;
    } else {
      delete process.env.AI_USAGE_DIR;
    }

    const norm = provider.normalizePayload(envelope.raw);
    if (norm && norm.rescan && typeof provider.discoverTranscripts === "function") {
      await rescan(provider, norm);
    } else {
      // Older queued events have no record-time evidence; today's config cannot supply it.
      await ingest(provider, envelope.raw, envelope.pricing || {});
    }
    return { permanent: false };
  } finally {
    restoreEnv("AI_USAGE_DIR", previousUsageDir);
    try { process.chdir(previousCwd); } catch {}
  }
}

function recoverOrphans(dir, { now, workStaleMs, maxAgeMs, tempStaleMs }) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    const age = ageMs(file, now);
    if (name.endsWith(".tmp")) {
      if (age > tempStaleMs) safeUnlink(file);
      continue;
    }
    if (name.endsWith(".work")) {
      if (age > maxAgeMs) safeUnlink(file);
      else if (age > workStaleMs) safeRename(file, withAttempt(file, attemptOf(file), "event"));
      continue;
    }
    if (name.endsWith(".event") && age > maxAgeMs) safeUnlink(file);
  }
}

export async function drainSpool({
  dir = defaultSpoolDir(),
  handle = processEnvelope,
  now = Date.now(),
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  workStaleMs = DEFAULT_WORK_STALE_MS,
  tempStaleMs = DEFAULT_TEMP_STALE_MS,
} = {}) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return { processed: 0, failed: 0 }; }
  recoverOrphans(dir, { now, workStaleMs, maxAgeMs, tempStaleMs });

  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".event")).sort(); } catch {}
  let processed = 0;
  let failed = 0;

  for (const name of names) {
    const pending = path.join(dir, name);
    const previousAttempt = attemptOf(pending);
    if (previousAttempt >= maxAttempts || ageMs(pending, now) > maxAgeMs) {
      safeUnlink(pending);
      continue;
    }

    const attempt = previousAttempt + 1;
    const claimed = withAttempt(pending, attempt, "work");
    const claimedAt = new Date();
    try { fs.utimesSync(pending, claimedAt, claimedAt); } catch {}
    if (!safeRename(pending, claimed)) continue;
    try { fs.utimesSync(claimed, claimedAt, claimedAt); } catch {}

    let envelope;
    try {
      envelope = readEnvelope(claimed);
      envelope.attempts = attempt;
    } catch {
      failed += 1;
      safeUnlink(claimed);
      continue;
    }

    try {
      const result = await handle(envelope);
      processed += 1;
      safeUnlink(claimed);
      if (result && result.permanent) continue;
    } catch {
      failed += 1;
      if (attempt >= maxAttempts || ageMs(claimed, now) > maxAgeMs) {
        safeUnlink(claimed);
      } else {
        safeRename(claimed, withAttempt(claimed, attempt, "event"));
      }
    }
  }
  return { processed, failed };
}

// How recently another sweep must have run for this one to skip a provider.
// Long enough that a burst of turns does not re-walk every store, short enough
// that a delegated run shows up while the user is still looking at it.
const SWEEP_THROTTLE_MS = 60 * 1000;

/**
 * Import work done by agents that never fired a hook.
 *
 * A delegated CLI run -- "codex exec" behind a delegate skill, say -- writes its
 * own transcript but triggers no Stop hook, so its cost stays invisible until
 * something scans. This runs after the spool is drained, in the already-detached
 * worker, so the hook path is untouched: still spool-and-exit, still offline.
 * Best-effort by design -- a provider that cannot be read leaves its watermark
 * where it was and gets retried next time.
 */
// Global hook registrations. A hook recorded here means the user installed for
// the whole machine; a --local install writes into <project>/.claude/ instead.
const GLOBAL_HOOK_FILES = [
  path.join(os.homedir(), ".claude", "settings.json"),
  path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "hooks.json"),
  path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml"),
  path.join(os.homedir(), ".cursor", "hooks.json"),
  path.join(os.homedir(), ".config", "opencode", "plugins", "ai-usage-inspector.js"),
  path.join(os.homedir(), ".gemini", "config", "hooks.json"),
];

// The hook we write, not merely a mention of the file. A comment or an unrelated
// command naming record.mjs must not be read as an installation.
const HOOK_COMMAND = /record\.mjs\S*\s+--provider\s+\w/;

/** Did the user install this tool for the machine, rather than one project? */
function hasGlobalInstall() {
  for (const file of GLOBAL_HOOK_FILES) {
    try {
      if (HOOK_COMMAND.test(fs.readFileSync(file, "utf8"))) return true;
    } catch {}
  }
  return false;
}

/**
 * Providers the automatic sweep may look at.
 *
 * This is the same set `sync.mjs` and the dashboard's scan-on-start already use
 * (every detected agent), so a global install sweeps no wider than before. What
 * it changes is timing: history is imported after a turn instead of only when
 * someone opens the dashboard. Set "autoSweep": false in
 * ~/.ai-usage-inspector/config.json to turn that off.
 *
 * A `--local` install means "this project only". Its worker must not go looking
 * through every other agent's history on the machine, so it does not sweep at
 * all — the project's own turns still arrive through the hook.
 */
export function sweepAllowed() {
  try {
    const raw = JSON.parse(fs.readFileSync(globalConfigPath(), "utf8"));
    if (raw && raw.autoSweep === false) return false;
  } catch {}
  return hasGlobalInstall();
}

function installedForSweep() {
  return sweepAllowed() ? detectInstalled() : [];
}

export async function sweepProviders({
  now = Date.now(),
  throttleMs = SWEEP_THROTTLE_MS,
  providers = null,
  scan = rescan,
} = {}) {
  const swept = [];
  for (const provider of providers || installedForSweep()) {
    if (typeof provider.discoverTranscripts !== "function") continue;
    // Claim before scanning: two workers starting together must not both scan.
    let lease = false;
    try { lease = await claimScan(provider.id, { throttleMs, now }); } catch { lease = false; }
    if (!lease) continue;
    try {
      await scan(provider, {}, lease);
      swept.push(provider.id);
    } catch {}
  }
  return swept;
}

/** Is another worker still holding a claimed envelope? */
function spoolBusy(dir = defaultSpoolDir()) {
  try {
    return fs.readdirSync(dir).some((name) => name.endsWith(".work"));
  } catch {
    return false;
  }
}

/** Any envelope left to process? */
function spoolPending(dir = defaultSpoolDir()) {
  try {
    return fs.readdirSync(dir).some((name) => name.endsWith(".event"));
  } catch {
    return false;
  }
}

// How long a machine may go without a sweep before one runs regardless of spool
// activity. A continuously busy machine never presents a quiet instant, and
// waiting for one forever means delegated work is never imported.
const SWEEP_STARVATION_MS = 15 * 60 * 1000;

/**
 * How long the provider that has waited longest has been waiting.
 *
 * Taking the newest scan across all providers let a chatty one mask a starving
 * one, so this takes the OLDEST. A provider never scanned counts as starving
 * only once the machine itself has been up long enough to have tried — with no
 * state at all there is nothing to be starved of yet.
 */
export function msSinceLastScan(now = Date.now(), providers = null) {
  let longestWait = 0;
  let seen = 0;
  try {
    const state = readScanState();
    for (const provider of providers || detectInstalled()) {
      seen += 1;
      const entry = (state && state.providers && state.providers[provider.id]) || null;
      const at = entry == null ? null : Number(entry.lastScanAtMs);
      // Never scanned at all: nothing of this provider has ever been imported.
      if (at === null || !Number.isFinite(at) || at <= 0) return Infinity;
      longestWait = Math.max(longestWait, now - at);
    }
  } catch {}
  return seen > 0 ? longestWait : 0;
}

/**
 * May this worker sweep right now?
 *
 * Quiet spool: yes. Busy spool: normally no — another worker is writing the very
 * sessions a scan would parse. But a continuously busy machine never presents a
 * quiet instant, so once nothing has scanned for a long while, sweep anyway.
 * Overlapping a writer is survivable: ingestTranscript abandons a pass whose
 * transcript moved, and claimScan keeps two sweeps off the same provider.
 */
export function shouldSweepNow({ now = Date.now(), starvationMs = SWEEP_STARVATION_MS, providers = null } = {}) {
  if (!spoolPending() && !spoolBusy()) return true;
  return msSinceLastScan(now, providers) >= starvationMs;
}

const HOUR_MS = 60 * 60 * 1000;
const RATES_TTL_MS = 12 * HOUR_MS;

/**
 * Keep rates current from the worker, which already runs detached and off the agent's clock.
 * The hook itself never goes online. Rates are refetched once they are twelve hours old — or
 * after one hour when a turn this run had to guess a model's price, so a model released since
 * the last fetch gets its real rate within the hour instead of within the day. Each refresher
 * keeps its own backoff after a failure, and AI_USAGE_NO_PRICING_REFRESH=1 keeps them offline.
 * When the cached rates changed since stored estimates were last corrected — whoever fetched
 * them — the estimates that can now be priced are priced.
 * Everything is injectable for tests; nothing here may throw.
 */
export async function refreshRatesAndCorrect({
  providers = detectInstalled(),
  refreshers = {},
  refreshZai = refreshZaiPricing,
  // Its 5 MB body needs longer than the small price pages.
  refreshModelsDev = (o) => refreshModelsDevPricing({ ...o, timeoutMs: Math.max(o.timeoutMs || 0, MODELS_DEV_TIMEOUT_MS) }),
  unpricedFile = UNPRICED_FILE,
  now = Date.now(),
  correct = correctEstimatedCosts,
  ratesChanged = ratesChangedSinceCorrection,
  timeoutMs = 5_000,
} = {}) {
  const result = { guessed: [], refreshed: [], corrected: {} };
  const guesses = new Map();
  for (const provider of providers.filter(Boolean)) {
    try { guesses.set(provider, provider.guessedModels?.() || []); } catch { guesses.set(provider, []); }
  }
  result.guessed = [...guesses.values()].flat();
  const unpriced = readUnpriced(unpricedFile);
  const keyOf = (provider, id) => `${provider.id}:${id.toLowerCase()}`;
  const needsCheck = (provider, id) => {
    const at = unpriced[keyOf(provider, id)];
    return !Number.isFinite(at) || now < at || now - at >= RATES_TTL_MS;
  };
  const freshGuesses = [...guesses].flatMap(([p, ids]) => ids.filter((id) => needsCheck(p, id)));
  const guessedGlm = freshGuesses.some((m) => /^glm-/i.test(m));
  const statuses = {};
  let learned = false;
  const refresh = async (name, fn, guessed) => {
    try {
      const r = await fn({ timeoutMs, ttlMs: guessed ? HOUR_MS : RATES_TTL_MS, now });
      statuses[name] = r?.status;
      if (r?.status) result.refreshed.push(`${name}:${r.status}`);
      if (r?.status === "updated") learned = true;
    } catch {}
  };
  if (guesses.size) await refresh("modelsdev", refreshers.modelsdev || refreshModelsDev, freshGuesses.length > 0);
  // Antigravity runs Claude models too, priced from Anthropic's pages — which must stay current
  // on a machine where Claude Code itself is not installed.
  const agy = [...guesses].find(([p]) => p.id === "antigravity");
  const agyClaudeGuess = !!agy && agy[1].some((m) => /^claude-/i.test(m) && needsCheck(agy[0], m));
  const claudeProvider = getProvider("claude");
  for (const [provider, guessed] of guesses) {
    if (!["claude", "codex", "cursor"].includes(provider.id)) continue;
    await refresh(provider.id, refreshers[provider.id] || ((o) => provider.refreshPricing(o)),
      guessed.some((m) => needsCheck(provider, m) && (provider.id !== "claude" || !/^glm-/i.test(m)))
        || (provider.id === "claude" && agyClaudeGuess));
  }
  if (agy && !guesses.has(claudeProvider)) {
    await refresh("claude", refreshers.claude || ((o) => claudeProvider.refreshPricing(o)), agyClaudeGuess);
  }
  if (guesses.size) await refresh("zai", refreshers.zai || refreshZai, guessedGlm);
  const completed = new Set(["fresh", "updated", "unchanged", "not-modified"]);
  for (const [provider, ids] of guesses) {
    for (const id of ids) {
      try {
        const source = /^glm-/i.test(id) ? "zai" : providerForId(id) ? "modelsdev"
          : provider.id === "antigravity" && /^claude-/i.test(id) ? "claude" : provider.id;
        if (provider.pricedModel?.(id)) delete unpriced[keyOf(provider, id)];
        else if (needsCheck(provider, id) && completed.has(statuses[source])) unpriced[keyOf(provider, id)] = now;
      } catch {}
    }
  }
  writeUnpriced(unpriced, unpricedFile);
  // Rates another process fetched count as much as ours: the dashboard refetches on every start
  // and corrects nothing, and after it this run finds the cache fresh.
  let changed = false;
  try { changed = learned || ratesChanged(); } catch {}
  if (changed) {
    try { result.corrected = await correctAll([...guesses.keys()], { correct }); } catch {}
  } else {
    // A guess made this run may already be priceable: another process learned the rate after
    // this one loaded the cache. Only that provider's rows can be affected.
    for (const [provider, guessed] of guesses) {
      try {
        // Cursor's SQLite references have no transcriptId; correction needs file-backed rows.
        if (typeof provider.pricedModel === "function" && typeof provider.transcriptId === "function"
            && guessed.some((m) => provider.pricedModel(m))) {
          result.corrected[provider.id] = await correct(provider);
        }
      } catch {}
    }
  }
  for (const provider of guesses.keys()) {
    try { provider.clearGuessedModels?.(); } catch {}
  }
  return result;
}

async function main() {
  // One pass only enumerates the spool once, so an event that lands mid-drain is
  // left for the next worker. Loop until the spool is actually quiet — bounded,
  // because a spool that keeps refilling is another worker's job, not ours.
  for (let pass = 0; pass < 5; pass++) {
    try { await drainSpool(); } catch {}
    if (!spoolPending()) break;
  }
  // Prefer a quiet spool: another worker holding a claimed envelope is writing
  // the very sessions a scan would parse. But a busy machine never goes quiet,
  // and skipping forever means never importing delegated work — so once the
  // machine has gone long enough without any scan, sweep anyway. Overlapping a
  // writer is safe: ingestTranscript abandons a pass whose transcript moved, and
  // claimScan keeps two sweeps off the same provider.
  if (shouldSweepNow()) {
    try { await sweepProviders(); } catch {}
  }
  try { await refreshRatesAndCorrect(); } catch {}
}

const isDirect = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) main().catch(() => {});
