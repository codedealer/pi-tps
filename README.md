# pi-tps

A Pi extension for an agent activity status readout. It displays live and final output
TPS (provider usage when available, otherwise a tagged estimate), turn duration, and
session work time. Tool execution contributes to turn/session duration but is excluded
from TPS timing. Completed session work time and the latest turn summary are restored
when resuming the same Pi session.

## Prerequisites

- Node.js 22.19 or later
- npm 10 or later
- Pi coding agent 1.8.0 or later to load the extension

## Development

```sh
npm ci
npm run typecheck   # Type-check src and tests without emitting
npm test            # Run deterministic lifecycle tests and report provider E2E as skipped
```

In Pi, load the extension source directly (Pi compiles TypeScript itself; no build step):

```sh
pi --extension ./src/index.ts
```

Install directly from GitHub with Pi's package manager:

```sh
pi install git:github.com/codedealer/pi-tps@v0.1.1
```

This repository declares `src/index.ts` as its Pi extension entry point in `package.json`.
To try it for one invocation without saving the install:

```sh
pi -e git:github.com/codedealer/pi-tps
```

Turn time is measured from `agent_start` to `agent_end` (using the first assistant activity as a fallback if no start event was observed); it includes pre-request setup after agent start, provider waits, and tool execution.
The footer shows the current or most recently completed turn's TPS, turn duration, and
session work time. Lifecycle tests drive Pi extension events with a controlled clock;
no provider credentials or network access are required for the deterministic suite.

## Provider and local-model end-to-end checks

The opt-in E2E suite sends one short real prompt through Pi's RPC mode and checks the
extension's published status. It covers `github-copilot/gpt-6-luna` and
`local/qwen-3.8-27b`, without asserting live TPS or duration values. It checks non-negative
turn/session timing, confirms assistant output, and selects the expected status source
based on usage metadata actually present in Pi events: provider-derived TPS when usable
output usage was reported, otherwise a positive estimated TPS from streamed output.
This keeps provider assertions conditional while still requiring a valid estimate
whenever the route has no usable provider metadata.

Before running the checks:

1. Install/configure Pi and authenticate GitHub Copilot, for example with
   `pi auth login github-copilot`. Verify with
   `pi auth check --model github-copilot/gpt-6-luna`.
2. Make both exact models visible in Pi's model registry (`pi --list-models
   github-copilot/gpt-6-luna` and `pi --list-models local/qwen-3.8-27b`). Configure the
   `local/qwen-3.8-27b` endpoint in Pi's `models.json` to a reachable llama-swap OpenAI-
   compatible endpoint, and ensure llama-swap has the requested Qwen model loaded.
3. Run the opt-in suite:

   ```sh
   npm run test:e2e
   ```

The Copilot credential and model-registry checks fail early with actionable prerequisite
messages. The local llama-swap endpoint is exercised by an actual generation; if it is
unreachable or the model is unavailable, the test reports Pi's RPC diagnostics as a
prerequisite failure. The default `npm test` does not use credentials or contact models;
its two E2E cases are clearly marked skipped unless `PI_TPS_E2E=1` is set. Set `PI_BIN` to
use a non-default Pi executable or `PI_TPS_E2E_TIMEOUT_MS` to override the 180-second
per-turn timeout.
