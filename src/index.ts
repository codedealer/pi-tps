import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "pi-tps";
const PERSISTED_STATE = "pi-tps-session-work";
const SAMPLE_WINDOW_MS = 10_000;
const MIN_RATE_TOKENS = 1;
const MIN_ESTIMATE_TOKENS = 3;
const MIN_RATE_DURATION_MS = 250;

interface Sample {
  at: number;
  tokens: number;
}

interface PersistedWorkTime {
  sessionId: string;
  totalMs: number;
  lastTurn?: DisplayedTurn;
}

interface Turn {
  startedAt: number;
  estimatedCharacters: number;
  estimatedTokens: number;
  samples: Sample[];
  providerUsage: Map<string, number>;
  toolCalls: Set<string>;
  pausedAt?: number;
  toolPausedMs: number;
  toolPauses: Array<{ start: number; end: number }>;
}

function createTurn(now: number): Turn {
  return {
    startedAt: now,
    estimatedCharacters: 0,
    estimatedTokens: 0,
    samples: [],
    providerUsage: new Map(),
    toolCalls: new Set(),
    toolPausedMs: 0,
    toolPauses: [],
  };
}

function readDisplayedTurn(value: unknown): DisplayedTurn | undefined {
  if (!value || typeof value !== "object") return undefined;
  const turn = value as { durationMs?: unknown; rate?: unknown; source?: unknown };
  if (typeof turn.durationMs !== "number" || !Number.isFinite(turn.durationMs) || turn.durationMs < 0) return undefined;
  if (turn.rate === undefined && turn.source === undefined) return { durationMs: turn.durationMs };
  if (typeof turn.rate !== "number" || !Number.isFinite(turn.rate) || turn.rate <= 0) return undefined;
  if (turn.source !== "provider" && turn.source !== "est") return undefined;
  return { durationMs: turn.durationMs, rate: turn.rate, source: turn.source };
}
interface DisplayedTurn {
  durationMs: number;
  rate?: number;
  source?: "provider" | "est";
}

interface State {
  sessionId: string;
  sessionWorkMs: number;
  turn?: Turn;
  lastTurn?: DisplayedTurn;
}

function validTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function assistantUsage(message: unknown): number | undefined {
  if (!message || typeof message !== "object") return undefined;
  const usage = (message as { usage?: { output?: unknown } }).usage;
  return validTokenCount(usage?.output);
}

function assistantIdentity(message: unknown, fallback: string): string {
  if (message && typeof message === "object") {
    const value = (message as { timestamp?: unknown }).timestamp;
    if (typeof value === "number" && Number.isFinite(value)) return `message:${value}`;
  }
  return fallback;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.floor(seconds % 60).toString().padStart(2, "0")}s`;
}

function activeElapsed(turn: Turn, now: number): number {
  const pausedNow = turn.pausedAt === undefined ? 0 : Math.max(0, now - turn.pausedAt);
  return Math.max(0, now - turn.startedAt - turn.toolPausedMs - pausedNow);
}

function totalProviderTokens(turn: Turn): number {
  return [...turn.providerUsage.values()].reduce((total, count) => total + count, 0);
}

function estimateRate(turn: Turn, now: number): number | undefined {
  const cutoff = now - SAMPLE_WINDOW_MS;
  const samples = turn.samples.filter((sample) => sample.at >= cutoff);
  if (samples.length === 0) return undefined;
  const first = samples[0]!;
  const generated = samples.reduce((sum, sample) => sum + sample.tokens, 0);
  const excludedMs = turn.toolPauses.reduce((sum, pause) => {
    const overlapStart = Math.max(first.at, pause.start);
    const overlapEnd = Math.min(now, pause.end);
    return sum + Math.max(0, overlapEnd - overlapStart);
  }, 0) + (turn.pausedAt === undefined ? 0 : Math.max(0, now - Math.max(first.at, turn.pausedAt)));
  const elapsed = Math.max(0, now - first.at - excludedMs);
  if (generated < MIN_ESTIMATE_TOKENS || elapsed < MIN_RATE_DURATION_MS) return undefined;
  return generated / (elapsed / 1000);
}

function providerRate(turn: Turn, now: number): number | undefined {
  const tokens = totalProviderTokens(turn);
  const elapsed = activeElapsed(turn, now);
  if (tokens < MIN_RATE_TOKENS || elapsed < MIN_RATE_DURATION_MS) return undefined;
  return tokens / (elapsed / 1000);
}

function render(state: State, now: number): string {
  const turn = state.turn;
  let rate: number | undefined;
  let source: "provider" | "est" | undefined;
  let duration: number | undefined;
  let liveSessionMs = state.sessionWorkMs;
  if (turn) {
    duration = Math.max(0, now - turn.startedAt);
    liveSessionMs += duration;
    rate = providerRate(turn, now);
    if (rate !== undefined) source = "provider";
    else {
      rate = estimateRate(turn, now);
      if (rate !== undefined) source = "est";
    }
  } else if (state.lastTurn) {
    ({ durationMs: duration, rate, source } = state.lastTurn);
  }
  const tps = rate === undefined ? "—" : `${rate.toFixed(1)} ${source}`;
  const turnText = duration === undefined ? "—" : formatDuration(duration);
  return `TPS: ${tps} | Turn: ${turnText} | Session: ${formatDuration(liveSessionMs)}`;
}

function readPersistedWorkTime(context: ExtensionContext, sessionId: string): PersistedWorkTime {
  const entries = context.sessionManager.getEntries() as unknown as Array<Record<string, unknown>>;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== PERSISTED_STATE) continue;
    const data = entry.data as Partial<PersistedWorkTime> | undefined;
    const lastTurn = readDisplayedTurn(data?.lastTurn);
    if (data?.sessionId === sessionId && typeof data.totalMs === "number" && Number.isFinite(data.totalMs)) {
      return { sessionId, totalMs: Math.max(0, data.totalMs), ...(lastTurn ? { lastTurn } : {}) };
    }
  }
  return { sessionId, totalMs: 0 };
}

function updateProviderUsage(turn: Turn, message: unknown, fallback: string): void {
  const usage = assistantUsage(message);
  if (usage === undefined) return;
  const key = assistantIdentity(message, fallback);
  const previous = turn.providerUsage.get(key) ?? 0;
  // Provider counters occasionally reset or arrive out of order; never regress the accepted count.
  if (usage >= previous) turn.providerUsage.set(key, usage);
}

function deltaText(event: unknown): string {
  if (!event || typeof event !== "object") return "";
  const delta = event as { type?: unknown; delta?: unknown };
  if (!["text_delta", "thinking_delta", "toolcall_delta"].includes(String(delta.type))) return "";
  return typeof delta.delta === "string" ? delta.delta : "";
}

function estimateTokenDelta(turn: Turn, text: string): number {
  turn.estimatedCharacters += [...text].length;
  const totalTokens = Math.ceil(turn.estimatedCharacters / 4);
  const delta = Math.max(0, totalTokens - turn.estimatedTokens);
  turn.estimatedTokens = totalTokens;
  return delta;
}

export default function activate(pi: ExtensionAPI): void {
  let state: State | undefined;

  const publish = (context: ExtensionContext, now = Date.now()): void => {
    if (state) context.ui.setStatus(STATUS_KEY, render(state, now));
  };
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let activeContext: ExtensionContext | undefined;
  const startRefresh = (context: ExtensionContext): void => {
    activeContext = context;
    if (refreshTimer) return;
    refreshTimer = setInterval(() => {
      if (activeContext && state?.turn) publish(activeContext);
    }, 1_000);
  };

  const persist = (): void => {
    if (state) pi.appendEntry(PERSISTED_STATE, {
      sessionId: state.sessionId,
      totalMs: state.sessionWorkMs,
      ...(state.lastTurn ? { lastTurn: state.lastTurn } : {}),
    });
  };

  const finishTurn = (context: ExtensionContext, now: number): void => {
    if (!state?.turn) return;
    const turn = state.turn;
    const durationMs = Math.max(0, now - turn.startedAt);
    if (turn.pausedAt !== undefined) {
      turn.toolPausedMs += Math.max(0, now - turn.pausedAt);
      turn.toolPauses.push({ start: turn.pausedAt, end: now });
      delete turn.pausedAt;
    }
    const providerTokens = totalProviderTokens(turn);
    const providerElapsed = Math.max(0, durationMs - turn.toolPausedMs);
    const provider = providerTokens > 0 && providerElapsed >= MIN_RATE_DURATION_MS
      ? providerTokens / (providerElapsed / 1000)
      : undefined;
    const estimate = estimateRate(turn, now);
    state.sessionWorkMs += durationMs;
    state.lastTurn = provider !== undefined
      ? { durationMs, rate: provider, source: "provider" }
      : estimate !== undefined
        ? { durationMs, rate: estimate, source: "est" }
        : { durationMs };
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = undefined;
    activeContext = undefined;
    delete state.turn;
    persist();
    publish(context, now);
  };

  pi.on("session_start", (_event, context) => {
    const sessionId = context.sessionManager.getSessionId();
    const persisted = readPersistedWorkTime(context, sessionId);
    state = {
      sessionId,
      sessionWorkMs: persisted.totalMs,
      ...(persisted.lastTurn ? { lastTurn: persisted.lastTurn } : {}),
    };
    publish(context);
  });

  pi.on("agent_start", (_event, context) => {
    if (!state || state.turn) return;
    state.turn = createTurn(Date.now());
    startRefresh(context);
    publish(context);
  });

  pi.on("message_start", (event, context) => {
    if (!state || event.message.role !== "assistant") return;
    if (!state.turn) state.turn = createTurn(Date.now());
    startRefresh(context);
    updateProviderUsage(state.turn, event.message, "assistant:0");
    publish(context);
  });

  pi.on("message_update", (event, context) => {
    if (!state || event.message.role !== "assistant") return;
    if (!state.turn) state.turn = createTurn(Date.now());
    startRefresh(context);
    const turn = state.turn;
    updateProviderUsage(turn, event.message, "assistant:0");
    const text = deltaText(event.assistantMessageEvent);
    const count = estimateTokenDelta(turn, text);
    if (count > 0) {
      const now = Date.now();
      turn.samples.push({ at: now, tokens: count });
      turn.samples = turn.samples.filter((sample) => sample.at >= now - SAMPLE_WINDOW_MS);
    }
    publish(context);
  });

  pi.on("tool_execution_start", (event, context) => {
    if (!state?.turn || state.turn.toolCalls.has(event.toolCallId)) return;
    const turn = state.turn;
    if (turn.toolCalls.size === 0) turn.pausedAt = Date.now();
    turn.toolCalls.add(event.toolCallId);
    publish(context);
  });

  pi.on("tool_execution_end", (event, context) => {
    if (!state?.turn || !state.turn.toolCalls.has(event.toolCallId)) return;
    const turn = state.turn;
    turn.toolCalls.delete(event.toolCallId);
    if (turn.toolCalls.size === 0 && turn.pausedAt !== undefined) {
      turn.toolPausedMs += Math.max(0, Date.now() - turn.pausedAt);
      turn.toolPauses.push({ start: turn.pausedAt, end: Date.now() });
      delete turn.pausedAt;
    }
    publish(context);
  });

  pi.on("agent_end", (event, context) => {
    const turn = state?.turn;
    if (turn) {
      event.messages.forEach((message, index) => {
        if (message.role === "assistant") updateProviderUsage(turn, message, `assistant:${index}`);
      });
    }
    publish(context);
  });

  pi.on("agent_settled", (_event, context) => {
    finishTurn(context, Date.now());
  });

  pi.on("session_shutdown", (_event, context) => {
    finishTurn(context, Date.now());
    context.ui.setStatus(STATUS_KEY, undefined);
  });
}
