import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import activate from "../src/index.js";

type Handler = (event: any, context: ExtensionContext) => void;
interface SavedEntry { type: "custom"; customType: string; data: unknown }

function createHarness(sessionId = "session-1", saved: SavedEntry[] = []) {
  const handlers = new Map<string, Handler>();
  const entries = saved;
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI;
  const setStatus = vi.fn<(key: string, text: string | undefined) => void>();
  const fg = vi.fn((_color: string, text: string) => text);
  const context = {
    ui: { setStatus, theme: { fg } },
    sessionManager: { getSessionId: () => sessionId, getEntries: () => entries },
  } as unknown as ExtensionContext;
  const emit = (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, context);
  const status = () => setStatus.mock.calls.at(-1)?.[1];
  return { handlers, context, entries, emit, status, setStatus, fg, pi };
}

const assistant = (timestamp: number, output?: number) => ({
  role: "assistant",
  timestamp,
  ...(output === undefined ? {} : { usage: { output } }),
});
const update = (timestamp: number, type: string, delta: unknown, output?: number) => ({
  message: assistant(timestamp, output),
  assistantMessageEvent: { type, delta },
});

afterEach(() => vi.useRealTimers());

describe("agent activity status lifecycle", () => {
  it("registers the lifecycle events and renders unavailable values before activity", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    expect([...harness.handlers.keys()]).toEqual([
      "session_start", "agent_start", "ui_prompt_start", "ui_prompt_end",
      "message_start", "message_update", "tool_execution_start", "tool_execution_end",
      "agent_end", "agent_settled", "session_shutdown",
    ]);
    harness.emit("session_start", { reason: "new" });
    expect(harness.status()).toBe("TPS: — | Turn: — | Session: 0.0s");
    expect(harness.fg).toHaveBeenLastCalledWith("muted", "TPS: — | Turn: — | Session: 0.0s");
    vi.advanceTimersByTime(10_000);
    expect(harness.status()).toBe("TPS: — | Turn: — | Session: 0.0s");
  });

  it("prefers streamed provider usage and retains the completed turn rate and time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("agent_start");
    vi.advanceTimersByTime(500);
    harness.emit("message_update", update(10, "text_delta", "", 8));
    expect(harness.status()).toBe("TPS: 16.0 provider | Turn: 0.5s | Session: 0.5s");
    expect(harness.fg).toHaveBeenLastCalledWith("muted", harness.status());
    vi.advanceTimersByTime(500);
    harness.emit("agent_end", { messages: [assistant(10, 8)] });
    harness.emit("agent_settled");
    expect(harness.status()).toBe("TPS: 8.0 provider | Turn: 1.0s | Session: 1.0s");
    const resumed = createHarness("session-1", harness.entries);
    activate(resumed.pi);
    resumed.emit("session_start", { reason: "resume" });
    expect(resumed.status()).toBe("TPS: 8.0 provider | Turn: 1.0s | Session: 1.0s");
  });

  it("uses final-only provider usage when available and handles invalid or decreasing usage safely", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const finalOnly = createHarness();
    activate(finalOnly.pi);
    finalOnly.emit("session_start");
    finalOnly.emit("agent_start");
    vi.advanceTimersByTime(700);
    finalOnly.emit("agent_end", { messages: [assistant(20, 7)] });
    finalOnly.emit("agent_settled");
    expect(finalOnly.status()).toBe("TPS: 10.0 provider | Turn: 0.7s | Session: 0.7s");

    const invalid = createHarness();
    activate(invalid.pi);
    invalid.emit("session_start");
    invalid.emit("agent_start");
    invalid.emit("message_update", update(30, "text_delta", "", 8));
    vi.advanceTimersByTime(100);
    invalid.emit("message_update", update(30, "text_delta", "x", 4));
    invalid.emit("agent_end", { messages: [assistant(30, Number.NaN)] });
    invalid.emit("agent_settled", { aborted: true });
    expect(invalid.status()).toBe("TPS: — | Turn: 0.1s | Session: 0.1s");
  });
  it("falls back to the estimate when provider output usage is explicitly zero", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("agent_start");
    vi.advanceTimersByTime(500);
    harness.emit("message_update", update(31, "text_delta", "estimated output", 0));
    vi.advanceTimersByTime(500);
    harness.emit("agent_end", { messages: [assistant(31, 0)] });
    harness.emit("agent_settled");
    expect(harness.status()).toBe("TPS: 8.0 est | Turn: 1.0s | Session: 1.0s");
  });

  it("ignores malformed persisted last-turn data", () => {
    const harness = createHarness("session-1", [{
      type: "custom",
      customType: "pi-tps-session-work",
      data: { sessionId: "session-1", totalMs: 1_000, lastTurn: { rate: 10, source: "provider" } },
    }]);
    activate(harness.pi);
    harness.emit("session_start");
    expect(harness.status()).toBe("TPS: — | Turn: — | Session: 1.0s");
    expect(harness.status()).not.toContain("NaN");
  });


  it("estimates across assistant continuations and excludes duplicate/overlapping tool time from TPS only", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("agent_start");
    vi.advanceTimersByTime(300);
    harness.emit("message_update", update(1, "text_delta", "abcdefgh"));
    harness.emit("tool_execution_start", { toolCallId: "tool-1" });
    harness.emit("tool_execution_start", { toolCallId: "tool-1" });
    harness.emit("tool_execution_start", { toolCallId: "tool-2" });
    vi.advanceTimersByTime(5_000);
    harness.emit("tool_execution_end", { toolCallId: "tool-1" });
    harness.emit("tool_execution_end", { toolCallId: "tool-1" });
    vi.advanceTimersByTime(500);
    harness.emit("tool_execution_end", { toolCallId: "tool-2" });
    expect(harness.status()).toContain("Turn: 5.8s | Session: 5.8s");
    harness.emit("tool_execution_start", { toolCallId: "tool-3" });
    vi.advanceTimersByTime(200);
    harness.emit("tool_execution_end", { toolCallId: "tool-3" });
    vi.advanceTimersByTime(300);
    harness.emit("message_update", update(2, "thinking_delta", "abcdefgh"));
    expect(harness.status()).toContain(" est | Turn: 6.3s | Session: 6.3s");
    harness.emit("agent_end", { messages: [assistant(1), assistant(2)] });
    expect(harness.status()).toContain(" est | Turn: 6.3s | Session: 6.3s");
  });

  it("uses final output usage across continuation messages instead of adding it to estimates", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("agent_start");
    vi.advanceTimersByTime(500);
    harness.emit("message_update", update(1, "text_delta", "estimated text"));
    vi.advanceTimersByTime(500);
    const messages = [assistant(1, 4), assistant(2, 6)];
    harness.emit("agent_end", { messages });
    expect(harness.status()).toBe("TPS: 10.0 provider | Turn: 1.0s | Session: 1.0s");
    harness.emit("agent_settled");
  });

  it("keeps retries and continuations in one turn and reconciles usage once", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("agent_start");
    vi.advanceTimersByTime(500);
    harness.emit("agent_end", { messages: [assistant(40, 8)] });
    expect(harness.status()).toBe("TPS: 16.0 provider | Turn: 0.5s | Session: 0.5s");
    vi.advanceTimersByTime(500);
    harness.emit("agent_start");
    vi.advanceTimersByTime(500);
    harness.emit("agent_end", { messages: [assistant(40, 8), assistant(41, 4)] });
    expect(harness.status()).toBe("TPS: 8.0 provider | Turn: 1.5s | Session: 1.5s");
    harness.emit("agent_settled");
    expect(harness.status()).toBe("TPS: 8.0 provider | Turn: 1.5s | Session: 1.5s");
    expect(harness.entries.filter((entry) => entry.customType === "pi-tps-session-work")).toHaveLength(1);
    harness.emit("session_shutdown", { reason: "quit" });
    expect(harness.entries.filter((entry) => entry.customType === "pi-tps-session-work")).toHaveLength(1);
  });

  it("keeps short streams unavailable, closes incomplete turns once, and restores same-session work time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const first = createHarness();
    activate(first.pi);
    first.emit("session_start");
    first.emit("agent_start");
    vi.advanceTimersByTime(100);
    first.emit("message_update", update(5, "text_delta", "x"));
    expect(first.status()).toBe("TPS: — | Turn: 0.1s | Session: 0.1s");
    vi.advanceTimersByTime(2_400);
    first.emit("session_shutdown", { reason: "quit" });
    expect(first.status()).toBeUndefined();
    const stored = first.entries;

    const resumed = createHarness("session-1", stored);
    activate(resumed.pi);
    resumed.emit("session_start", { reason: "resume" });
    expect(resumed.status()).toBe("TPS: — | Turn: 2.5s | Session: 2.5s");
    resumed.emit("agent_end", { messages: [] });
    expect(resumed.status()).toBe("TPS: — | Turn: 2.5s | Session: 2.5s");

    const other = createHarness("session-2", stored);
    activate(other.pi);
    other.emit("session_start", { reason: "new" });
    expect(other.status()).toBe("TPS: — | Turn: — | Session: 0.0s");
  });

  it("excludes user idle time from session work and persists completed turns", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const first = createHarness();
    activate(first.pi);
    first.emit("session_start");
    first.emit("agent_start");
    vi.advanceTimersByTime(1_000);
    expect(first.status()).toContain("Turn: 1.0s | Session: 1.0s");
    vi.advanceTimersByTime(1_000);
    first.emit("agent_end", { messages: [] });
    first.emit("agent_settled");
    expect(first.status()).toContain("Turn: 2.0s | Session: 2.0s");
    vi.advanceTimersByTime(60_000);
    expect(first.status()).toContain("Turn: 2.0s | Session: 2.0s");

    const resumed = createHarness("session-1", first.entries);
    activate(resumed.pi);
    resumed.emit("session_start", { reason: "resume" });
    expect(resumed.status()).toBe("TPS: — | Turn: 2.0s | Session: 2.0s");
    resumed.emit("agent_start");
    vi.advanceTimersByTime(1_000);
    resumed.emit("agent_end", { messages: [] });
    resumed.emit("agent_settled");
    expect(resumed.status()).toContain("Turn: 1.0s | Session: 3.0s");
  });
  it("excludes user prompt idle from work and TPS, coalesces nesting, and closes idle at finalization", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("ui_prompt_start"); // ignored before a turn
    harness.emit("agent_start");
    harness.emit("message_update", update(99, "text_delta", "", 8));
    vi.advanceTimersByTime(500);
    harness.emit("ui_prompt_start");
    vi.advanceTimersByTime(1_000);
    harness.emit("ui_prompt_start");
    vi.advanceTimersByTime(1_000);
    harness.emit("ui_prompt_end");
    vi.advanceTimersByTime(1_000);
    harness.emit("ui_prompt_end");
    vi.advanceTimersByTime(500);
    harness.emit("agent_settled");
    expect(harness.status()).toBe("TPS: 8.0 provider | Turn: 1.0s | Session: 1.0s");
    const persisted = harness.entries.at(-1)?.data as { totalMs: number };
    expect(persisted.totalMs).toBe(1_000);
  });

  it("subtracts overlapping prompt and tool waits only once from TPS", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("agent_start");
    harness.emit("message_update", update(100, "text_delta", "", 8));
    vi.advanceTimersByTime(500);
    harness.emit("tool_execution_start", { toolCallId: "tool-1" });
    harness.emit("ui_prompt_start");
    vi.advanceTimersByTime(2_000);
    harness.emit("ui_prompt_end");
    harness.emit("tool_execution_end", { toolCallId: "tool-1" });
    vi.advanceTimersByTime(500);
    harness.emit("agent_settled");
    expect(harness.status()).toBe("TPS: 8.0 provider | Turn: 1.0s | Session: 1.0s");
  });

  it("closes an open prompt at finalization and adjusts estimate-rate denominator", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("agent_start");
    vi.advanceTimersByTime(500);
    harness.emit("message_update", update(101, "text_delta", "abcdefghijkl"));
    vi.advanceTimersByTime(500);
    harness.emit("ui_prompt_start");
    vi.advanceTimersByTime(1_000);
    harness.emit("agent_settled");
    expect(harness.status()).toBe("TPS: 6.0 est | Turn: 1.0s | Session: 1.0s");
  });

  it("omits an open prompt whose clipped span runs backwards", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness();
    activate(harness.pi);
    harness.emit("session_start");
    harness.emit("agent_start");
    harness.emit("message_update", update(102, "text_delta", "", 8));
    vi.advanceTimersByTime(2_000);
    harness.emit("tool_execution_start", { toolCallId: "tool-2" });
    harness.emit("ui_prompt_start");
    vi.setSystemTime(1_500);
    harness.emit("ui_prompt_start"); // publish while both open spans are in the future
    expect(harness.status()).toBe("TPS: 5.3 provider | Turn: 1.5s | Session: 1.5s");
    harness.emit("agent_settled");
    expect(harness.status()).toBe("TPS: 5.3 provider | Turn: 1.5s | Session: 1.5s");
  });

});
