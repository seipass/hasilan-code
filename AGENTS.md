# Development Rules (Hasilan Code / hCode)

Hasilan Code (`hCode`) is a Web and Electron desktop AI coding workbench (`packages/web-harness`, `apps/desktop`) built on the bundled Pi SDK packages (`packages/ai`, `packages/agent`, `packages/coding-agent`, `packages/tui`, etc.).

Key reference documents:
- UI terminology: [SHARED_VOCABULARY.md](SHARED_VOCABULARY.md)
- Plugin architecture: [docs/plugin-architecture.md](docs/plugin-architecture.md)
- Local development: [docs/local-development.md](docs/local-development.md)
- Desktop app: [docs/desktop.md](docs/desktop.md)

## Conversational Style

- Keep answers short and concise.
- No emojis in commits, issues, PR comments, or code.
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!").
- Technical prose only; be direct.
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.
- When referring to UI components, panels, or features in conversation, use the shared Japanese names defined in [SHARED_VOCABULARY.md](SHARED_VOCABULARY.md). Update `SHARED_VOCABULARY.md` when adding new user-facing views or features.

## hCode Architecture: Everything Is a Plugin

In `packages/web-harness` and `apps/desktop`, every optional capability (tools, execution runtimes, storage backends, HTTP/WS endpoints, agent hooks, context providers, themes, workspace panels, overlays, composer docks, corner actions, settings tabs, detail tabs/views, slash commands, keybindings, tool/surface renderers, home widgets) MUST be implemented as a first-class `apiVersion: 2` plugin rather than hardcoded into core shells (`server/main.ts`, `server/team-manager.ts`, `server/session-registry.ts`, `client/App.tsx`, `client/SettingsDialog.tsx`).

Required checklist when adding or refactoring any feature:

1. **Shared Plugin ID**:
   - Export a constant in `packages/web-harness/src/shared/plugin-profile.ts`. Do not scatter raw plugin ID string literals across server, client, or desktop code.
2. **Server Microkernel (`apiVersion: 2`) & Lazy Loading**:
   - Implement server behavior with `defineServerPlugin({ apiVersion: 2, meta, requires, hotReloadable, activate(ctx) { ... } })` under `packages/web-harness/src/server/plugins/` (public SDK: `packages/web-harness/src/sdk/server.ts`).
   - Register built-in server plugins lazily in `packages/web-harness/src/server/plugins/builtin-catalog.ts` (loaded on demand via `importBuiltinPluginModule` in `server-profile.ts`). **Never add static feature plugin imports to `packages/web-harness/src/server/main.ts`.**
   - Declare Japanese `label`, `description`, and `category` in `meta` / `builtin-catalog.ts` — never duplicate metadata tables in `client/plugins/manager.tsx`.
   - Bind all side effects inside `activate(ctx)` (`registerTools`, `registerContext`, `registerProviders`, `registerApi`, `registerWebSocket`, `registerPanel`, `registerClientModule`, `registerTheme`, `registerSessionStorage`, `registerHooks`, `registerConfigHandler`, `provideService`, `onServiceAvailable`, `onSessionClose`) so `EffectScope` automatically rolls back partial activation on failure and disposes resources in reverse order on disable.
   - Purely client-side workbench features MUST still register in `builtin-catalog.ts` with `clientFeature: true` (and `requires: [WORKSPACE_UI_ID]` when tied to the built-in workbench) so they appear in `/api/plugin-profile` and Plugin Manager.
   - Mark stateless API plugins `hotReloadable: true` so they can be toggled live without restarting the server.
   - Use typed DI (`CORE_SERVICES` in `packages/web-harness/src/server/plugins/core-services.ts`), `ctx.config` (`/api/plugin-config/:pluginId`), and `ctx.secrets` (`PluginSecretStore`). Do not recreate a monolithic settings service.
3. **Keep Core Server Engines Slim**:
   - `server/main.ts`: Pure host bootstrap and core session/workspace wiring. Never add feature-specific HTTP/WS routes directly to `main.ts`; handle them in `ctx.registerApi` / `ctx.registerWebSocket` so disabling the plugin returns 404.
   - `server/team-manager.ts`: Core run admission, permits, waits, cancellation, and worktrees only. Autonomous orchestration or board features (like `GoalEngine`, `HyakkiEngine`) MUST attach via `TeamLifecycleExtension` / `TeamToolExtension`.
   - `server/session-registry.ts`: Core session lifecycle, state persistence, and projections only. Features like search, archive, import, split, and usage analytics belong in their own plugin modules.
   - `server/surface-manager.ts`: Generic surface bus + `plugin_custom` surfaces; register feature surface actions via `surfaces.registerHandler(...)`.
   - `server/plugins/execution-runtime.ts`: New execution backends implement `ExecutionRuntimePlugin`.
4. **Client Registry, Extension Slots & Zero-Builtins Isolation**:
   - Register built-in UI contributions declaratively in `BUILTIN_CLIENT_PLUGINS` (`packages/web-harness/src/client/plugins/registry.tsx`; external plugins register via `window.__HCODE_PLUGIN_HOST__.registerClientPlugin` / `packages/web-harness/src/sdk/client.ts`):
     - `workspacePanel`, `slots` (`sidebarActions`, `sidebarSearch`, `cornerActions`, `composerHeader`, `composerDock`, `composerControls`, `conversationHeader`, `messageActions`, `homeWidgets`, `goalControl`, `swarmControl`, `overlays`)
     - `settingsTabs`, `detailTabs`, `detailViews`, `slashCommands`, `keybindings`, `toolRenderers`, `surfaceRenderers`, `homeWidgets`
   - Do not hardcode feature tabs into `client/SettingsDialog.tsx` or feature panels, docks, overlays, or corner buttons into `client/App.tsx`. Render through `<PluginSlot />`, `usePluginSlot(...)`, and `resolveActive*` helpers wrapped in `PluginErrorBoundary`.
   - Keep overlay state in `client/plugins/host.ts` (`PluginOverlayStack`) and cross-plugin UI events on `ClientEventBus`.
   - **Zero-Builtins Invariant**: Keep `client/main.tsx` free of standard workbench CSS/JS imports (standard CSS stays in `client/app-styles.ts`, imported inside lazy-loaded `App.tsx`) so custom `scope: "application"` plugins load zero built-in App chunks.
   - **Client CSS Cascade Layers & CSS Modules**: All client stylesheets declare `@layer base, components, theme, motion-reset, motion-allow, overrides;` (`client/layers.css`). Existing workbench/appearance/component stylesheets share `@layer components` to preserve their specificity and color hierarchy, while `NoMotion.css` uses `@layer motion-reset` and `@layer motion-allow` above them (eliminating motion `!important` overrides). Prefer CSS Modules (`*.module.css` wrapped in `@layer components`) for new client components, and avoid `!important` except when overriding inline styles, third-party unlayered stylesheets, or critical interaction/accessibility guards.
   - **Desktop (`apps/desktop`)**: Gate optional host capabilities (updater, tray actions, etc.) on `/api/plugin-profile` active IDs.
5. **Plugin Verification**:
   - Whenever adding or modifying built-in plugins, slots, or kernel behavior, update and run `test/server-profile.test.ts`, `test/plugin-microkernel.test.ts`, `test/plugin-registry.test.tsx`, `test/plugin-spatiotemporal.test.ts`, and `test/dsh-zero-builtins.test.ts`.
   - When touching server startup or plugin loading paths, verify footprint with `node packages/web-harness/scripts/bench-plugin-footprint.mjs`.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- Before recommending a fix design, check how sibling implementations (other plugins, adapters, providers, commands) handle the same concern, and follow that pattern. If you deviate, say why.
- No `any` unless absolutely necessary.
- Never tell members of a typed union apart with `in` (`"report" in entry`): make it a tagged union (a `kind` field) and switch on the tag. `in` is only for values of unknown type at a trust boundary (wire input, files, Node errors), feature detection, or frozen wire formats (say so in a comment).
- No runtime checks of values whose types TypeScript already guarantees (`typeof`/`instanceof`/`Array.isArray`/shape guards on typed parameters, callback results, or declarations). Validate only at trust boundaries (wire input, schema-checked arguments and params).
- Never compare values by serializing them (`JSON.stringify`, canonical JSON, joined text keys). Compare by identity where shared, else field by field. Where a text key is unavoidable (`Map` key), build it once and keep it.
- Inline single-line helpers that have only one call site.
- Check `node_modules` for external API types; do not guess.
- **Top-level imports only** (no inline `await import()`, `import("pkg").Type`, or dynamic type imports). The only exceptions are the centralized dynamic plugin loaders in `packages/web-harness/src/server/plugins/server-profile.ts` and `packages/web-harness/src/client/plugins/registry.tsx`.
- Use only erasable TypeScript syntax (Node strip-only mode) in `packages/*/src`, `packages/*/test`, and `packages/coding-agent/examples`: no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Register defaults in `ClientPlugin.keybindings` / `client/app-keybindings.ts` (`packages/web-harness`), `TUI_KEYBINDINGS` (`packages/tui`), or `APP_KEYBINDINGS` (`packages/coding-agent`).
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts` (never `__dirname` directly).
- Never modify `packages/ai/src/models.generated.ts` directly; update `packages/ai/catalog/` and regenerate. Never stage gitignored `packages/ai/src/providers/data/`.

## Reviews

- When reviewers (subagents or other sessions) report while others are still reviewing, do not summarize or relay findings piecemeal. Wait until every report is in, then deliver one consolidated report.

## Commands

- After code changes (not docs): run `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing. `npm run check` runs Biome, dep/import/entry-graph/install-lock checks, TypeScript typecheck across root, `packages/web-harness`, and `apps/desktop`, and `check:browser-smoke`. It does not run tests.
- Never run `npm run build` or `npm test` unless requested by the user.
- Never run the full vitest suite directly (e2e tests activate when auth/endpoint env vars are set). Use targeted runs instead:
  - `packages/web-harness` / `apps/desktop` / `packages/*` (Vitest, from the package root):
    `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
  - Offline hCode suite: `npm run test:hasilan`
  - All non-e2e monorepo package tests (isolated, no API keys): `./test.sh`
- Local development servers (when requested):
  - Web dev: `npm run web:dev` (see [docs/local-development.md](docs/local-development.md))
  - Desktop dev: `npm run desktop:dev` (see [docs/desktop.md](docs/desktop.md))
- If you create or modify a test file, run it and iterate until it passes.
- Tests must use offline fixtures / the faux provider (`@hasilan-code/pi-ai` `fauxProvider` or `packages/coding-agent/test/suite/harness.ts`) — never real provider APIs, keys, or paid tokens.
- For regression tests fixing a GitHub issue, add a comment with the issue number next to the test.
- For ad-hoc scripts, write them to `/tmp`, run, edit if needed, and remove when done. Do not embed multi-line scripts in bash commands.

## Dependency and Install Security

- Treat npm dep and lockfile changes as reviewed code. Direct registry deps, including internal workspace deps, stay pinned to exact versions.
- When updating `undici`, read its changelog/release notes for the target version and evaluate impact before applying.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Do not run lifecycle scripts unless the user asks.
- Refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/coding-agent/install-lock/` needs regeneration, run `node scripts/generate-coding-agent-install-lock.mjs` (verify with `--check` or `npm run check`). New deps with lifecycle scripts require review and an explicit allowlist entry.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`. Do not bypass unless the user wants the lockfile change committed.

## Git and Committing

Multiple sessions may run in this repository at the same time, each modifying different files. Never touch unstaged, staged, or untracked files outside your own changes.

Committing:
- **Commit after completing each task or milestone** once `npm run check` and relevant tests pass (作業が終わるたびにコミットする).
- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` or `git add .`.
- Run `git status` before committing to verify only your files are staged.
- `packages/ai/src/models.generated.ts` may always be included alongside your files when regenerated.
- Message format: `{feat,fix,refactor,test,docs}[(web-harness,desktop,ai,tui,agent,coding-agent)]: <concise message>` (optionally multi-line).

Never run:
- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`, or force push.

Rebase conflicts:
- Resolve conflicts only in files you modified. If a conflict occurs in a file you did not modify, abort and ask the user.

## Issues, PRs, and Skills

- When reviewing PRs, do not run `gh pr checkout`, `git switch`, or switch the worktree branch unless explicitly asked. Inspect with `gh pr view`, `gh pr diff`, `gh api`, and `git show <ref>:<path>`.
- When posting issue/PR comments, write the body to a temp file and pass `--body-file` (never multi-line markdown via `--body`).
- When closing issues via commit, repeat the keyword per issue (`closes #1, closes #2`).
- Available repository skills under `.pi/skills/`:
  - Adding an LLM provider: [.pi/skills/add-llm-provider.md](.pi/skills/add-llm-provider.md)
  - Testing Pi interactive mode with tmux: [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md)
  - GitHub issue/PR workflow: [.pi/skills/github-work.md](.pi/skills/github-work.md)
  - Release preparation and publishing: [.pi/skills/release.md](.pi/skills/release.md)

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.
