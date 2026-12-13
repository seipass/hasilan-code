# Development Rules

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.
- When referring to UI components, panels, or features in conversation, use the shared Japanese names defined in [SHARED_VOCABULARY.md](SHARED_VOCABULARY.md). Update `SHARED_VOCABULARY.md` when adding new user-facing views or features.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- Before recommending a fix design, check how sibling implementations (other adapters, providers, commands) handle the same concern, and follow that pattern. If you deviate, say why.
- No `any` unless absolutely necessary.
- Never tell the members of a typed union apart with `in` (`"report" in entry`): make it a tagged union (a `kind` field) and switch on the tag. `in` is only for values of unknown type at a trust boundary (wire input, files, Node errors), for feature detection, and for stored or frozen wire formats that a version bump would have to change (say so in a comment).
- No runtime checks of values whose types TypeScript already guarantees (no `typeof`/`instanceof`/`Array.isArray`/shape guards on typed parameters, typed callback results or typed declarations). Validate only at decided trust boundaries (wire input, schema-checked arguments and params).
- Never compare values by serializing them (`JSON.stringify`, canonical JSON, a joined text key): it allocates on every comparison, also when nothing changed. Compare by identity where the value is shared, else field by field (a set of names: same size and each name in the other). Where a text key is unavoidable (a `Map` key), build it once and keep it.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts`. Do not use `__dirname` directly; the helpers account for source checkouts, npm installations, and standalone binaries.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add defaults to `TUI_KEYBINDINGS` (`packages/tui`) or `APP_KEYBINDINGS` (`packages/coding-agent`) so they stay configurable.
- Never modify `packages/ai/src/models.generated.ts` directly; update the catalog definitions in `packages/ai/catalog/` instead (see its README), then regenerate. Including the resulting `models.generated.ts` diff is always OK, even if regeneration includes unrelated upstream model metadata changes. The generated model data in `packages/ai/src/providers/data/` is gitignored: never stage it, and don't look for it in git history.

## Reviews

- When reviewers (subagents or other sessions) report while others are still reviewing, do not summarize or relay their findings piecemeal. Wait until every report is in, then give one report that covers all of them.

## Commands

- After code changes (not docs): `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing. Does not run tests.
- Never run `npm run build` or `npm test` unless requested by the user.
- Never run the full vitest suite directly: it includes e2e tests that activate when endpoint/auth env vars are present. For all non-e2e tests, run `./test.sh` from the repo root. It runs `packages/*` only. Otherwise run specific tests from the package root:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- When regressions tests for fixing a github issue, add a comment with the github issue number next to the test.
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- Never commit unless the user asks.

## Dependency and Install Security

- Treat npm dep and lockfile changes as reviewed code. Direct registry deps, including internal workspace deps, stay pinned to exact versions.
- When updating `undici`, you MUST read its changelog/release notes for the target version and evaluate whether any changes may affect functionality before applying the update.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Don't run lifecycle scripts unless the user asks.
- If dep metadata changes, refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/coding-agent/install-lock/` needs regen, run `node scripts/generate-coding-agent-install-lock.mjs` (verify with `--check` or `npm run check`). New deps with lifecycle scripts require review and an explicit allowlist entry in that script; never add one silently.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`. Don't bypass unless the user wants the lockfile change committed.

## Git

Multiple pi sessions may be running in this cwd at the same time, each modifying different files. Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp on other sessions' work. Follow these rules:

Committing:

- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- `packages/ai/src/models.generated.ts` may always be included alongside your files.
- Message format: `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <commit message> (optionally multiple lines)`. Message is informative and concise.

Never run (destroys other agents' work or bypasses checks):

- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.

If rebase conflicts occur:

- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

## Issues and PRs

See `CONTRIBUTING.md` for the contributor gate (auto-close workflows, `lgtm`/`lgtmi`, quality bar).

When reviewing PRs:

- Do not run `gh pr checkout`, `git switch`, or otherwise move the worktree to the PR branch unless the user explicitly asks.
- Use `gh pr view`, `gh pr diff`, `gh api`, and local `git show`/`git diff` against fetched refs to inspect PR metadata, commits, and patches without changing branches.
- If you need PR file contents, fetch/read them into temporary files or use `git show <ref>:<path>` without switching branches.

When creating issues:

- Add `pkg:*` labels for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`); use all that apply.

When posting issue/PR comments:

- Write the comment to a temp file and post with `gh issue/pr comment --body-file` (never multi-line markdown via `--body`).
- Keep comments concise, technical, in the user's tone.
- End every AI-posted comment with the AI-generated disclaimer line specified by the originating prompt (e.g. `This comment is AI-generated by `/wr``).

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

## Web Harness Architecture: Everything Is a Plugin

In `packages/web-harness`, every optional capability (agent tools, HTTP/WS endpoints, themes, workspace panels, overlays, composer docks, corner actions, settings tabs) MUST be implemented as a first-class plugin rather than hardcoded into core shells (`server/main.ts`, `client/App.tsx`, `client/SettingsDialog.tsx`).

Required checklist when adding or refactoring any feature in `packages/web-harness`:

1. **Shared Plugin ID**: Export a constant in `packages/web-harness/src/shared/plugin-profile.ts`. Do not scatter raw plugin ID string literals across server or client code.
2. **Server Registration**:
   - Implement server-side behavior as a `ServerPlugin` module under `packages/web-harness/src/server/plugins/` and register it in `loadServerProfile(...)` in `packages/web-harness/src/server/main.ts`.
   - Never add feature-specific HTTP routes directly to `main.ts` `handleApi`; handle them inside `ServerPlugin.handleApi` so disabling the plugin genuinely unloads its endpoints (404).
   - Purely client-side workbench features MUST still register in `loadServerProfile(...)` with `{ apiVersion: 1, clientFeature: true, requires: [WORKSPACE_UI_ID] }` so they appear in `/api/plugin-profile` and can be toggled in Plugin Manager.
3. **Client Registry & Extension Slots**:
   - Register UI contributions declaratively in `BUILTIN_CLIENT_PLUGINS` in `packages/web-harness/src/client/plugins/registry.tsx` using `workspacePanel` or typed `slots` (`composerDock`, `cornerActions`, `goalControl`, `swarmControl`, `overlays`). Extend `PluginSlotName` if a new host mount point is needed.
   - Do not import optional feature panels, docks, overlays, or corner buttons directly into `packages/web-harness/src/client/App.tsx`; render them via `<PluginSlot />`, `usePluginSlot(...)`, or `resolveActiveWorkspacePanels(...)`.
   - Gate feature-specific keyboard shortcuts and `SettingsDialog.tsx` tabs on `profile?.activeIds.includes(<PLUGIN_ID>)`.
4. **Server Manifests, Hooks, DI & Config Store**:
   - Declare Japanese `label`, `description`, and `category` in `ServerPlugin.meta` (or `BUILTIN_PLUGIN_MANIFESTS` in `packages/web-harness/src/server/plugins/builtin-manifests.ts`)—never duplicate metadata tables in `client/plugins/manager.tsx`.
   - Use `ServerPlugin.services` (`PluginServiceRegistry`) to publish/consume cross-plugin capabilities, `ServerPlugin.hooks` (`beforePrompt`, `afterPrompt`, `beforeToolCall`, `afterToolCall`, `onCompaction`) to intercept agent lifecycle events, and `configStore` (`/api/plugin-config/:pluginId`) for plugin-owned settings instead of bloating `settings.ts`.
   - Mark stateless API plugins with `hotReloadable: true` (and UI-only plugins with `clientFeature: true`) so they can be toggled live without restarting the server.
5. **Client Slots, Tabs, Commands, Keybindings & Tests**:
   - Declare `settingsTab`, `detailTab`, `commandPlugin`, and `keybindings` on `ClientPlugin` in `packages/web-harness/src/client/plugins/registry.tsx` (external client plugins register via `window.__HCODE_PLUGIN_HOST__.registerClientPlugin`). Keep overlay state inside `client/plugins/host.ts`, not `App.tsx`.
   - Update `packages/web-harness/test/server-profile.test.ts`, `packages/web-harness/test/plugin-microkernel.test.ts`, and `packages/web-harness/test/plugin-registry.test.tsx` whenever adding a built-in plugin or slot.

## Writing p2 plugin code

Before writing or reviewing plugin code in `apps/p2` (server and worker facets, contracts, stores), read [apps/p2/docs/plugin-practices.md](apps/p2/docs/plugin-practices.md) in full and follow it.

## Working on p4

Work on p4 (`apps/p4`: its base, its plugins, its docs) starts by reading [apps/p4/docs/README.md](apps/p4/docs/README.md), then the guides it lists, in its order, in full, and the target API it names. Follow them.

## Working on p3 (Pi Roam) packages

Work on a p3 (Pi Roam) package in `apps/p3` starts by reading [apps/p3/docs/README.md](apps/p3/docs/README.md), then the guides it lists, in its order, in full. Follow them. p3's guides moved to `apps/p4/docs/` with the target API; its README points there.

## Building p2's web UI

For building or changing p2's web UI (`apps/p2`), load and follow [.pi/skills/p2-ui.md](.pi/skills/p2-ui.md).

## Testing pi Interactive Mode with tmux

For testing pi's interactive mode, load and follow [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md).

## Changelog

Location: `packages/*/CHANGELOG.md` (one per package).

Sections under `## [Unreleased]`: `### Breaking Changes` (API changes requiring migration), `### Added`, `### Changed`, `### Fixed`, `### Removed`.

Rules:

- All new entries go under `## [Unreleased]`. Read the full section first and append to existing subsections; never duplicate them.
- Released version sections (e.g. `## [0.12.2]`) are immutable; never modify them.
- Do not create changelog entries when working on a branch other than `main` or pull request

Attribution:

- Internal (from issues): `Fixed foo bar ([#123](https://github.com/earendil-works/pi/issues/123))`
- External contributions: `Added feature X ([#456](https://github.com/earendil-works/pi/pull/456) by [@username](https://github.com/username))`

## Releasing

For release preparation, publishing, verification, or recovery, load and follow [.pi/skills/release.md](.pi/skills/release.md).

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.

作業が終わるたびにコミットしてください