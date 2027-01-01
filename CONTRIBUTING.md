# Contributing to BackLens

Thanks for contributing.

## Prerequisites

- Node.js 18+
- pnpm 10+

## Setup

1. Install dependencies from repo root:
   - pnpm install
2. Build all packages (in dependency order: ir, then parser and graph-store, and so on):
   - pnpm build

## Typical Local Workflow

1. Parse a target project:
   - pnpm --filter parser dev "../../examples/express-backend-demo"
2. Build graph JSON:
   - pnpm --filter graph-store dev -- build-ir ../parser/ir.json graph.json
3. Save SQLite DB:
   - pnpm --filter graph-store dev -- save-sqlite graph.json graph.db
4. Run API:
   - pnpm --filter @backlens/core-api dev
5. Run web UI:
   - pnpm --filter @backlens/web dev

## Extension Workflow

1. Build extension assets (rebuilds parser, graph-store and ir first):
   - pnpm --filter backlens compile
2. Launch Extension Host in VS Code
3. Run BackLens: Analyze Folder
4. Open BackLens: Show Graph

Packaging a VSIX (`vsce package`) runs `vscode:prepublish`, which rebuilds the workspace packages and the webview before bundling.

## Tests

Run from the repo root:

- pnpm test: runs all package tests (vitest)
- pnpm test:watch: re-runs tests on change
- pnpm test:update: accepts changed snapshots

Parser behaviour is covered by snapshot tests. Each folder in `packages/parser/fixtures/` (and each project in `examples/`) has a readable `.txt` snapshot of its resolved calls in `packages/parser/test/__snapshots__/`. When you change the parser:

1. Run pnpm test and review the snapshot diff: every changed line should be an intended improvement.
2. Accept it with pnpm test:update and commit the updated snapshots with your change.

To cover a new pattern, add a small fixture folder for it. See [docs/parser-design.md](docs/parser-design.md) for how the parser works, and its [Adding a language](docs/parser-design.md#adding-a-language) section to support a new one.

## Pull Requests

- Keep changes focused and small when possible.
- Add or update docs when behavior changes.
- Add or update tests for parser and graph behavior when relevant.
- Avoid unrelated refactors in the same PR.

## Legal

By submitting a contribution, you agree that your contribution is provided under the repository license (AGPL-3.0-only).