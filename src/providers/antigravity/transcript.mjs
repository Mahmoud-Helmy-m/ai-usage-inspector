// Build turn records from one Antigravity CLI conversation. A turn starts at each step the
// user typed (USER_INPUT) and holds every model call agy made until the next one; each call
// names the steps it produced, and joins the turn its first step falls in.
import { STEP, readConversation, readTranscript } from "./store.mjs";
import { addCost, costOfCall, listedContextMax, vendorOf, zeroCost } from "./pricing.mjs";

// A malformed timestamp can decode to a number past what Date holds; treat it as missing
// rather than let one bad step stop the whole conversation from being recorded.
const MAX_DATE_MS = 8.64e15;
const validMs = (ms) => Number.isFinite(ms) && ms > 0 && ms <= MAX_DATE_MS;
const iso = (ms) => (validMs(ms) ? new Date(ms).toISOString() : null);

// The request the user typed: agy wraps it as <USER_REQUEST>…</USER_REQUEST> and appends
// metadata and settings blocks it generated itself. Older lines may omit the closing tag.
export function typedPrompt(content) {
  const text = String(content || "");
  const open = text.indexOf("<USER_REQUEST>");
  if (open === -1) return text.trim();
  const body = text.slice(open + "<USER_REQUEST>".length);
  const ends = ["</USER_REQUEST>", "<ADDITIONAL_METADATA>", "<USER_SETTINGS_CHANGE>"]
    .map((tag) => body.indexOf(tag))
    .filter((i) => i !== -1);
  return (ends.length ? body.slice(0, Math.min(...ends)) : body).trim();
}

// "Gemini 3.8 Flash (Medium)" → "medium"; "gemini-3.8-flash-high" → "high". "Thinking" names
// a model variant, not an effort level.
const LEVEL = /^(minimal|low|medium|high)$/;
export function effortOf(call) {
  const label = /\(([^)]+)\)\s*$/.exec(call.label || "");
  if (label && LEVEL.test(label[1].toLowerCase())) return label[1].toLowerCase();
  const requested = /-(minimal|low|medium|high)$/.exec(String(call.requested || "").toLowerCase());
  return requested ? requested[1] : null;
}

/**
 * Turns of one conversation. `ref` is { conversationId, cwd }. Returns [] for a conversation
 * that no longer exists; a locked or unreadable database throws a scan error instead.
 */
export async function buildTurns(ref) {
  const id = ref && ref.conversationId;
  if (!id) return [];
  const convo = await readConversation(id);
  if (!convo) return [];
  const transcript = readTranscript(id);

  const users = convo.steps.filter((s) => s.type === STEP.USER_INPUT).sort((a, b) => a.idx - b.idx);
  if (!users.length) return [];
  const turns = users.map((u, ordinal) => ({ ordinal, user: u, calls: [], steps: [] }));
  const turnOf = (stepIdx) => {
    let found = null;
    for (const t of turns) {
      if (t.user.idx <= stepIdx) found = t;
      else break;
    }
    return found;
  };
  for (const s of convo.steps) {
    const t = turnOf(s.idx);
    if (t) t.steps.push(s);
  }
  for (const call of convo.calls) {
    if (!call.steps.length) continue;
    const t = turnOf(Math.min(...call.steps));
    if (t) t.calls.push(call);
  }

  // The most recent requested effort carries forward: agy records it only when it changes.
  let effort = null;
  const out = [];
  for (const t of turns) {
    for (const c of t.calls) effort = effortOf(c) || effort;
    // A prompt whose only call failed, or one still running, has nothing to record yet; its
    // ordinal is kept, so later turns' ids never shift.
    if (!t.calls.length) continue;
    out.push(finalizeTurn(t, convo, transcript, { id, cwd: ref.cwd || convo.workspaces[0] || null, effort }));
  }
  return out;
}

function finalizeTurn(t, convo, transcript, ctx) {
  const usage = { input: 0, output: 0, reasoning: 0, cacheCreate: 0, cacheRead: 0, cacheCreate1h: 0, cacheCreate5m: 0, webSearch: 0, webFetch: 0 };
  let cost = { ...zeroCost(), source: "priced" };
  let peak = null;
  for (const c of t.calls) {
    usage.input += c.input;
    usage.output += c.output;
    usage.reasoning += c.thinking;
    usage.cacheRead += c.cacheRead;
    usage.cacheCreate += c.cacheWrite;
    cost = addCost(cost, costOfCall(c.model, c));
    const size = c.input + c.cacheRead + c.cacheWrite;
    if (!peak || size > peak.size) peak = { size, call: c };
  }
  const model = t.calls[t.calls.length - 1].model || null;

  const contextTokens = peak ? peak.size : 0;
  const contextMax = (peak && (peak.call.window || listedContextMax(peak.call.model))) || null;

  const user = transcript.get(t.user.idx);
  const prompt = user && user.type === "USER_INPUT" ? typedPrompt(user.content) : "";
  let toolCalls = 0;
  let toolSteps = 0;
  let response = "";
  for (const s of t.steps) {
    const line = transcript.get(s.idx);
    if (s.type === STEP.PLANNER_RESPONSE && line) toolCalls += line.toolCalls;
    if (s.type === STEP.TOOL) toolSteps++;
    if (s.type === STEP.PLANNER_RESPONSE && line && line.content) response = line.content;
  }
  if (!transcript.size) toolCalls = toolSteps;

  const startMs = t.user.createdMs || convo.createdMs || null;
  const firstReply = t.steps.find((s) => s.type === STEP.PLANNER_RESPONSE && s.createdMs);
  const endMs = Math.max(startMs || 0, ...t.steps.map((s) => s.completedMs || s.createdMs || 0)) || null;
  const ts = iso(startMs);
  const endTs = iso(endMs) || ts;

  return {
    id: `${ctx.id}:${t.ordinal}`,
    provider: "antigravity",
    sessionId: ctx.id,
    ...(convo.parentId ? { parentSessionId: convo.parentId } : {}),
    cwd: ctx.cwd,
    ...(convo.workspaces.length > 1 ? { workspaces: convo.workspaces } : {}),
    slug: null,
    gitBranch: convo.branch || null,
    cliVersion: null,
    entrypoint: "agy",
    ts,
    endTs,
    durationMs: startMs && endMs ? Math.max(0, endMs - startMs) : 0,
    firstResponseMs: startMs && firstReply ? Math.max(0, firstReply.createdMs - startMs) : 0,
    prompt,
    promptChars: prompt.length,
    response,
    responseChars: response.length,
    model,
    vendor: vendorOf(model),
    serviceTier: null,
    speed: null,
    permissionMode: "default",
    effortLevel: ctx.effort,
    skills: [],
    usage,
    contextTokens,
    contextMax,
    contextFillPct: contextMax ? Math.round((contextTokens / contextMax) * 1000) / 10 : null,
    counts: { apiCalls: t.calls.length, subagentCalls: 0, toolCalls, thinkingBlocks: 0 },
    cost,
    schema: 2,
  };
}
