import { execFileSync, spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";

const enabled = process.env.PI_TPS_E2E === "1";
const piBin = process.env.PI_BIN ?? "pi";
const DEFAULT_TIMEOUT_MS = 180_000;

function parseTimeoutMs(value: string | undefined): number {
  const parsed = Number(value ?? DEFAULT_TIMEOUT_MS);
  return Number.isFinite(parsed) ? parsed : DEFAULT_TIMEOUT_MS;
}
const timeoutMs = parseTimeoutMs(process.env.PI_TPS_E2E_TIMEOUT_MS);
const extensionPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const prompt = 'Reply with one sentence (at least ten words) confirming this end-to-end status validation worked.';

const routes = [
  { id: "github-copilot/gpt-6-luna", provider: "github-copilot", requiresAuth: true },
  { id: "local/qwen-3.8-27b", provider: "local", requiresAuth: false },
] as const;

type RpcRecord = Record<string, any>;

function runPi(args: string[], timeout = 30_000): string {
  try {
    return execFileSync(piBin, args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to run '${piBin} ${args.join(" ")}'. Check Pi is installed and configured. ${detail}`);
  }
}

function checkPrerequisites(route: (typeof routes)[number]): void {
  const listing = runPi(["--list-models", route.id]);
  if (!listing.includes(route.provider) || !listing.includes(route.id.split("/")[1]!)) {
    throw new Error(`Prerequisite unavailable: Pi does not list ${route.id}. Configure this model in Pi before running provider E2E tests.`);
  }
  if (route.requiresAuth) {
    let auth: { status?: string };
    try {
      auth = JSON.parse(runPi(["auth", "check", "--model", route.id, "--json"]));
    } catch (error) {
      throw new Error(`Prerequisite unavailable: GitHub Copilot credentials for ${route.id} are not ready. Run 'pi auth login github-copilot' and 'pi auth check --model ${route.id}'. ${error instanceof Error ? error.message : String(error)}`);
    }
    if (auth.status !== "ready") {
      throw new Error(`Prerequisite unavailable: Copilot auth status is '${auth.status ?? "unknown"}'. Run 'pi auth login github-copilot'.`);
    }
  }
}

function waitForRecord(
  records: RpcRecord[],
  subscribe: (listener: () => void) => () => void,
  predicate: (record: RpcRecord) => boolean,
  label: string,
  ms: number,
): Promise<RpcRecord> {
  const existing = records.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const cleanup = subscribe(() => {
      const record = records.find(predicate);
      if (record) {
        clearTimeout(timer);
        cleanup();
        resolve(record);
      }
    });
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for Pi RPC ${label}.`));
    }, ms);
  });
}

function usageOutput(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const output = (usage as { output?: unknown }).output;
  return typeof output === "number" && Number.isFinite(output) && output > 0 ? output : undefined;
}

function sawProviderUsage(records: RpcRecord[]): boolean {
  return records.some((record) => {
    if (record.type === "message_update" && usageOutput(record.usage) !== undefined) return true;
    if ((record.type === "message_start" || record.type === "message_end") && usageOutput(record.message?.usage) !== undefined) return true;
    if (record.type === "agent_end" && Array.isArray(record.messages)) {
      return record.messages.some((message: RpcRecord) => message.role === "assistant" && usageOutput(message.usage) !== undefined);
    }
    return false;
  });
}

function emittedAssistantText(records: RpcRecord[]): string {
  return records
    .filter((record) => record.type === "message_update" && record.assistantMessageEvent?.type === "text_delta")
    .map((record) => typeof record.assistantMessageEvent.delta === "string" ? record.assistantMessageEvent.delta : "")
    .join("");
}

function durationSeconds(text: string): number | undefined {
  const match = /^(?:(\d+)m)?(\d+(?:\.\d+)?)s$/.exec(text.trim());
  if (!match) return undefined;
  return Number(match[1] ?? 0) * 60 + Number(match[2]);
}

async function runRealTurn(model: string): Promise<{ records: RpcRecord[]; statuses: string[]; diagnostics: string }> {
  const child = spawn(piBin, [
    "--mode", "rpc", "--no-session", "--no-extensions", "--extension", extensionPath,
    "--model", model, "--no-tools",
  ], { stdio: ["pipe", "pipe", "pipe"] });
  const records: RpcRecord[] = [];
  const statuses: string[] = [];
  const listeners = new Set<() => void>();
  let buffered = "";
  let stderr = "";
  let closed = false;
  let processError: Error | undefined;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    let newline: number;
    while ((newline = buffered.indexOf("\n")) !== -1) {
      const line = buffered.slice(0, newline).replace(/\r$/, "");
      buffered = buffered.slice(newline + 1);
      if (!line) continue;
      try {
        const record = JSON.parse(line) as RpcRecord;
        records.push(record);
        if (record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "pi-tps" && typeof record.statusText === "string") {
          statuses.push(record.statusText);
        }
        listeners.forEach((listener) => listener());
      } catch {
        processError = new Error(`Pi emitted invalid RPC JSON: ${line.slice(0, 300)}`);
        child.kill("SIGTERM");
      }
    }
  });
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4_000); });
  child.on("error", (error) => { processError = error; listeners.forEach((listener) => listener()); });
  child.on("close", () => { closed = true; listeners.forEach((listener) => listener()); });
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  const failIfExited = () => {
    if (processError) throw processError;
    if (closed) throw new Error(`Pi exited before completing the E2E turn. ${stderr}`);
  };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    timeout = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    await waitForRecord(records, subscribe, (record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "pi-tps" && typeof record.statusText === "string", "extension status initialization", 20_000).catch((error) => {
      failIfExited();
      throw new Error(`${error instanceof Error ? error.message : String(error)} ${stderr}`);
    });
    child.stdin.write(`${JSON.stringify({ id: "pi-tps-e2e-prompt", type: "prompt", message: prompt })}\n`);
    const settled = await waitForRecord(records, subscribe, (record) => record.type === "agent_settled", "agent_settled", timeoutMs).catch((error) => {
      failIfExited();
      throw new Error(`${error instanceof Error ? error.message : String(error)} ${stderr}`);
    });
    if (settled.aborted) throw new Error(`Pi aborted the ${model} E2E turn. ${stderr}`);
    if (processError) throw processError;
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
    child.stdin.end();
    if (!closed) {
      await Promise.race([
        new Promise<void>((resolve) => child.once("close", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      ]);
      if (!closed) child.kill("SIGTERM");
    }
  }
  return { records, statuses, diagnostics: stderr };
}

function assertStatus(status: string, records: RpcRecord[]): void {
  const match = /^TPS: (—|([\d.]+) (provider|est)) \| Turn: (.+) \| Session: (.+)$/.exec(status);
  expect(match, `Expected a rendered Pi TPS/turn/session status, received '${status}'`).not.toBeNull();
  const source = match![3];
  const providerUsageWasAvailable = sawProviderUsage(records);
  if (providerUsageWasAvailable) {
    expect(source, "Provider metadata was observed, so the final status should report provider-derived TPS").toBe("provider");
  } else {
    expect(source, "No usable provider usage was observed; the real streamed response must produce a valid estimated TPS fallback").toBe("est");
  }
  const rate = Number(match![2]);
  expect(Number.isFinite(rate) && rate > 0, "A completed status must have a positive, finite TPS rate").toBe(true);
  const turnSeconds = durationSeconds(match![4]!);
  const sessionSeconds = durationSeconds(match![5]!);
  expect(turnSeconds, "Turn time must render as a non-negative duration").toBeDefined();
  expect(sessionSeconds, "Session work time must render as a non-negative duration").toBeDefined();
  expect(turnSeconds!).toBeGreaterThanOrEqual(0);
  expect(sessionSeconds!).toBeGreaterThanOrEqual(0);
  expect(sessionSeconds! + 0.11).toBeGreaterThanOrEqual(turnSeconds!);
}

describe("E2E timeout override", () => {
  it("falls back to the default for a non-finite override", () => {
    expect(parseTimeoutMs("not-a-number")).toBe(DEFAULT_TIMEOUT_MS);
  });
});

describe("Pi provider/local end-to-end status", () => {
  for (const route of routes) {
    const testName = `renders a real ${route.id} turn with provider-aware TPS`;
    if (!enabled) {
      it.skip(`${testName} (skipped: set PI_TPS_E2E=1; see README prerequisites)`, () => {});
      continue;
    }
    it(testName, async () => {
      checkPrerequisites(route);
      const result = await runRealTurn(route.id);
      const assistantText = emittedAssistantText(result.records).trim();
      if (assistantText.length === 0) {
        const errors = result.records
          .filter((record) => record.type === "error" || (record.type === "message_end" && record.message?.role === "assistant" && record.message?.stopReason === "error"))
          .map((record) => JSON.stringify(record));
        throw new Error(`Real ${route.id} generation produced no assistant text. This may be a transient empty completion; retry the turn. Also check Copilot credentials or the llama-swap endpoint/model. Pi diagnostics: ${[...errors, result.diagnostics].filter(Boolean).join("\\n") || "no provider diagnostic was emitted"}`);
      }
      const status = result.statuses.at(-1);
      expect(status, "The extension should publish its completed status through Pi's RPC UI interface").toBeDefined();
      assertStatus(status!, result.records);
    }, timeoutMs + 40_000);
  }
});
