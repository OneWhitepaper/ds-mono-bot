# Unified capability installer implementation plan

> **For agentic workers:** Use subagent-driven-development to implement the tasks and review each deliverable. The owner approved the chat design and implementation on 2026-11-29.

**Goal:** Install complete skills, command/JSON/URL MCP definitions and compatible DSH plugins from either MoMo chat mode or the shared capability center.

**Architecture:** A shared MoMo host installer resolves input into a source-bound plan, applies it through public providers and plugin interfaces, and tracks progress and actual session availability. Complete skill directories and installation manifests live under the current MoMo team home. New installer-managed MCP definitions mount in each eligible agent context, preserving Bot, workspace and shared targets. Existing native MCP and Bot capability owners remain intact.

**Tech stack:** Existing Node filesystem/crypto/child-process APIs, GitHub APIs, Cordis/DSH public APIs, React, existing test harness. No new dependency.

**Spec:** The approved chat proposal: one input; resolve, inspect, install, configure and verify; common Bot/Agent ownership; full skill resources; exact source/version records; accurate status; explicit credential/build consent when needed.

## Global constraints

- Use public DSH APIs only. Never patch or depend on engine install internals.
- Preserve this existing linked worktree, dirty changes and development branch. No branch migration, auto commit, push, production deployment or public package install.
- Tests use fixture skills, fake public service boundaries, mock models and isolated homes. Never use user DSH or desktop data for tests.
- Skill repository content is data. Never execute its scripts during discovery/import. Reject unsafe paths, symlinks, submodules and oversized trees; preserve supported relative files.
- Recognized commands become structured arguments and never pass through a shell. Reject compound commands. First release supports npm/npx/pnpm MCP runners and compatible DSH packages; uv/Python/system software provisioning is deferred.
- Plans bind immutable source identity, selection, session and target. Applying an obsolete, changed or foreign plan fails. Repeated apply must not start duplicate work.
- Targets are `current` (Bot identity or Agent working folder) and `shared` (owned model Bot and Agent sessions). Local CLI Bot catalogs remain managed by their CLI.
- Model tools may request/inspect an installation. Host-issued local-user authorization is required for mutations. A direct local installation request can authorize that exact source; broader scope and package install scripts retain explicit local controls.
- Secrets travel only through authenticated secure fields and existing secret storage. Plans, model tool results, manifests, feeds and errors contain references or redacted summaries, never secret values.
- Installed MCP is configured, connected and checked against session executable tools separately. Skill discovery/reading is verified; public loader uncertainty stays visible.
- Copy is English with Chinese localization. Follow theme tokens and existing settings/chat card patterns.

## Shared interfaces

Host parser `parseInstallInput(input, {kind} = {})` returns a plain `{kind, sourceType, source, name?, repository?, ref?, path?, spec?, config?, requirements?}`. Kinds: `skill`, `mcp`, `plugin`. Config uses the public MCP client shape (`transport`, `command/args/env` or `url/headers`). It accepts direct sources and simple install-language wrappers. Raw credentials are refused; placeholders are collected as named requirements.

Skill preparation `prepareSkill(source, {root, skillPath?, signal} = {})` returns either `{candidates, source}` for a multi-skill repository, or `{directory, name, description, content, source, revision, digest, fileCount, cleanup}`. The caller owns staged-directory cleanup. GitHub tree/blob reads never check out repository content or run hooks/filters. Installation retains the complete selected skill directory.

`createCapabilityInstaller(rt, options = {})` returns `{endpoint, request, ensure, rows, read, dispose, captureIntent, clearIntent, revision}`. `install(rt)` exposes the instance as `rt.capabilityInstaller` and installs its public provider/hooks. Root integration owns HTTP routing and model tools.

Endpoint prefix `capability-install-`: `list`, `resolve`, `apply`, `status`, `cancel`, `remove`. Bodies carry `sessionId?`, `input?`, `kind?`, `scope?` (`current` or `shared`), `skillPath?`, `planId?`, `id?`, `credentials?`, `buildApproval?`. Local API provides authority; model wrappers cannot forge it.

Views: `{id, kind, name, source, revision?, scope, scopeLabel, sessionId?, status, stage?, message?, requirements?, candidates?, tools?, installedId?, buildApproval?, pendingBuilds?}`. Status includes `review`, `choose-skill`, `waiting-credentials`, `waiting-approval`, `installing`, `installed`, `connected`, `discovered`, `restart-required`, `failed`, `cancelled`. Raw configs and host-only staged paths are never included. Authenticated local review views also include bounded connection review rows with argument boundaries and named placeholders; model views omit these local details and script approval receipts. List returns `{operations, installed}`. Apply returns quickly with an operation; status/list are passive. Installer rows use owner `installed` and support source-aware removal.

## Task 1: Source resolution and complete skill preparation

Files: create `ds-bot/src/host/capability-install-input.js`, `capability-install-skills.js`, and focused tests.

- [x] Write and observe failing parsing tests for GitHub paths, exact package specs, quoted npx/pnpm commands, JSON single/multi server validation, placeholders, foreign CLI config commands, shell substitution and embedded credentials.
- [x] Implement bounded pure parsing. Multi-server JSON requires selection rather than silently taking the first.
- [x] Write and observe failing real-filesystem tests for complete resource preservation, metadata, duplicate skill candidates, source pinning, traversal, symlinks/submodules, oversize and cancellation.
- [x] Implement preparation from selected GitHub trees and explicit fixture/local folders using no shell, no checkout and bounded reads. Example acceptance:
  ```js
  const result = await prepareSkill(localSource, { root: isolatedHome })
  assert.equal(await readFile(join(result.directory, 'references', 'guide.md'), 'utf8'), 'fixture guide')
  assert.match(result.digest, /^[a-f0-9]{64}$/)
  await result.cleanup()
  ```
- [x] Run focused tests and self-review; report exported interfaces and verification.

## Task 2: Common installer, persistence and scoped runtime

Files: create `ds-bot/src/host/capability-installer.js`, focused provider/store modules as needed, and tests.

- [x] Write failing lifecycle tests before implementation: plan binding, duplicate apply, concurrent writes, current/shared scopes, read-only/foreign/local CLI exclusion, credentials redaction, failure cleanup, remove ownership, cancellation and restart status.
- [x] Implement atomic versioned manifests/staging under MoMo home, passive operation views and bounded job execution. Preserve an existing installation until its replacement is ready.
- [x] Publish complete skill resources via the existing public `skills.registerProvider` pattern with scoped list/get. Mount installer MCP clients via each eligible `agent.ctx.plugin` and track/clean owned tool registrations on replacement/removal/dispose.
- [x] Delegate compatible plugin installation to the existing `engineEndpoint('plugins-install', ...)` path, retaining target-bound script authorization. Record global scope for DSH package effects.
- [x] Verify skills with scoped catalog/get and MCP with executable definitions; never equate persisted configuration with a verified usable tool.
- [x] Expose owner-aware catalog rows/read/removal. Test that existing capability/native/plugin rows and policies remain unchanged.
- [x] Run focused tests and self-review; do not mutate integration files owned by Task 4.

## Task 3: Shared installation surface

Files: create `ds-bot/src/client/capability-install.js`, `capability-install-copy.js`, `capability-install.css.js`, tests; extend `capability-center.js` only for installer entry/installed rows.

- [x] Write failing UI tests for one-field input, type/scope choice, target/session changes, candidate selection, secure credential fields, script approval, progress, cancellation, failure, removal and request/unmount races.
- [x] Implement reusable `CapabilityInstaller({sessionId, readOnly, onInstalled})` and `CapabilityInstallDock({sessionId, readOnly})` using shared API endpoints. Dock passively lists operations belonging to the viewed session and hides with no operations.
- [x] Use existing settings/card styles and semantic theme variables. Keep the manual editors available.
- [x] Poll only active operations, cancel timers/requests on unmount/context switch, do not apply or probe from a passive read.
- [x] Add English/Chinese copy and precise status labels. Example UI acceptance:
  ```js
  assert.equal(byText(tree, 'Install capability').props.disabled, false)
  assert.equal(calls.some(call => call.endpoint === 'capability-install-apply'), false)
  ```
- [x] Run focused UI tests and self-review. Root Task 4 wires chat docks and stylesheet installation.

## Task 4: Conversation/API integration and acceptance

Files: `ds-bot/index.js`, `src/host/channel.js`, a new `capability-install-tools.js`, `src/client/index.js`/`cells.js`, app chat surface as needed, center owner integration, README pair and tests.

- [x] Add failing tests that HTTP endpoints require local authentication, model tools resolve only owned foreground contexts and cannot self-authorize, explicit local intent binds source/target, and background/room/remote/API-origin work cannot authorize installation.
- [x] Route installer API before generic capability operations. Register thin scoped installation tools for ordinary MoMo Agent and model Bot sessions, including safe request/status/list behavior.
- [x] Add host-side capture of direct local install intent where sender identity is known. Match only exact parsed sources and default current scope; ambiguous requests produce a review card. Script/scope escalation remains a separate local action.
- [x] Render the common installation dock in both desktop chat surfaces and the plugin Bot chat. It remains usable when the model turn ends while installation continues.
- [x] Build generated client; run full plugin tests, generated check, lint, full app tests/build, required isolated Host smoke and both-mode UI verification. Stop all test-owned processes and delete only their test data.
- [x] Independent final review of this feature's files, fix material findings, record exact validation and supported/deferred formats.

## Verification record

Completed on November 29, 2026. All material source, service and UI review findings were fixed and independently re-reviewed. Accepted scope is the first release above; automatic capability discovery by goal, managed uv/Python and external CLI synchronization remain subsequent work.

- Final full plugin suite: **5,434 total, 5,428 passed, 0 failed, 6 skipped** (`/tmp/momo-capability-plugin-tests-final-verified.log`). Final source includes synchronous plan supersession, prompt/turn-bound authorization and working-folder refresh regressions.
- Full desktop suite: **892 total, 889 passed, 0 failed, 3 skipped** (`/tmp/momo-capability-app-tests-local-final.log`).
- Plugin build, generated client check, full lint and desktop build passed. Existing repository lint warnings and optional primitive export build warnings remain unchanged.
- Isolated mock Host smoke: **58/58 steps passed** (`/tmp/momo-install-host-smoke-final.log`). The Host was then restarted with the final service sources for installer acceptance.
- Latest-source real public API acceptance: passive list/review/status/cancel made no fixture connection; a direct local install prompt authorized only its admitted DSH turn; the public DSH MCP client exposed executable tools; an actual model tool call reached the fixture; removal cleared availability (`/tmp/momo-installer-api-final.log`).
- Isolated Electron verified both Bot and Agent chat reviews, Settings source review/cancellation, credential fields, session switching and narrow layout, actual MCP connection/discovery/call, and removal; console had no errors. Screenshots are under the task visualization directory, `momo-qa/capability-installer/`.
- Final UI regressions cover cross-surface operation updates, stale list responses, and warning badge contrast across all built-in themes. Final service tests cover same-session folder switches and preserved replacements.
- All tests used task-owned homes and fixtures. Test processes and profiles were stopped/removed; no user DSH data or running desktop was used. No public package installation, commit or push was performed.

The desktop’s copied local `ds-bot` distribution was refreshed from an offline npm package and checked byte-for-byte with `checkLocalPlugin`. Existing nested dependencies and tracked package manifests were preserved. Final app tests/build were repeated after this synchronization. The running user desktop was not restarted.
