# AGENTS.md

Working notes for agents contributing to `pi-tps`.

## No build step

This repository has **no build step and no `dist/` output**. The extension is a
TypeScript module (`src/index.ts`) that Pi loads and compiles itself — see
`README.md` for loading it with `pi --extension ./src/index.ts`. Do not add a
build script, an emit `outDir`, or a `dist/` dependency. If you need a
type-correctness gate, use `typecheck` below.

## Routing: check vs. test

Pick the command that matches what you actually need. These are separate
concerns — do not run the live suite just to type-check, and do not type-check
as a substitute for a test.

| Need | Command | What it does |
|------|---------|--------------|
| Type-correctness check | `npm run typecheck` | `tsc --noEmit` over `src` and `test`. No emit, no runtime. |
| Deterministic tests | `npm test` | Vitest lifecycle suite (`test/extension.test.ts`). No credentials, no network, no live model. The provider E2E cases self-skip unless opted in. |
| Live provider E2E (opt-in) | `npm run test:e2e` | `PI_TPS_E2E=1 vitest run test/provider-e2e.test.ts`. Spawns real Pi RPC turns against `github-copilot/gpt-6-luna` and `local/qwen-3.8-27b`. Requires Copilot auth and a reachable llama-swap model; see README prerequisites. |

Typical flow after a change: `npm run typecheck` → `npm test`. Run
`npm run test:e2e` only when you specifically need to validate against live
models.

## Layout

- `src/index.ts` — the extension (single module). This is the entry point Pi
  loads and the only production artifact.
- `test/extension.test.ts` — deterministic lifecycle tests (the primary seam).
- `test/provider-e2e.test.ts` — opt-in live E2E; loads `src/index.ts` directly.
- `.scratch/` — spec/review/implementation reports and third-party reference
  material. Historical/readonly; do not edit.