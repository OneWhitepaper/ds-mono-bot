# MoMo upstream compatibility upgrade

**Goal:** Integrate DS-Bot upstream development commit `f941904ae17a3f9210790728c1c531741e869152` (stable v0.4.2 plus the development model/settings, approvals/reaction and composer/file-preview fixes fetched by `scripts/merge-dev.sh`) while retaining the owner's existing MoMo behavior, branding and interface. The owner authorized implementation and conflict resolution in this conversation on November 30, 2026.

**Architecture:** Merge the upstream history into a recoverable local checkpoint of the current MoMo work. Resolve each conflict by carrying MoMo behavior into the upstream service and shared frontend boundaries. Keep the public DSH integration and the existing MoMo component and theme system. A clean textual merge alone is not acceptance.

**Tech stack:** Node.js, Electron, React, Cordis, public DeepSeek Harness plugin APIs and the existing Swift MoMo Computer Use helper.

## Constraints and acceptance

- Preserve the current working tree in a local recovery checkpoint before merging. Do not push, publish or change the running user's data as part of integration.
- Keep DSH `0.2.3-alpha.2` and the compatible Cordis packages; upstream's older pinned engine is not an upgrade for MoMo.
- Never edit installed DSH code or depend on its internal files. Resolve missing public API contracts explicitly.
- Preserve MoMo product names, application IDs, cat artwork and animation, default avatar, theme tokens, owned home paths, release destinations and private service defaults.
- Preserve MoMo Computer Use's public `helperPath` provider, native helper, signing/notarization and permission guidance.
- Preserve Bot identities with multiple independent conversations, direct new-chat creation, safe empty-chat reuse, automatic titles, independent drafts/folders, search, memory, approvals, schedules, background results, archive/restore and navigation.
- Preserve Agent workspaces/dialogs, native capabilities, scheduled tasks, title updates, archive styling and common Bot/Agent settings.
- Preserve the skills/MCP/capability center, one-input installation, complete skill resources, scoped installation, explicit local authorization, credential handling and executable availability checks.
- Add all upstream user-visible capabilities at suitable existing surfaces. Do not silently remove a button, tool, protocol, setting or behavior to make a conflict or test disappear.
- Use existing MoMo components, semantic colors, menu/dialog behavior and localized copy for new surfaces. Preserve the separate Bot and Agent experiences.
- Tests use mocks and isolated task-owned homes, never `~/.dsh` or the active desktop profile. Stop all task-owned processes after verification.
- `ds-bot/client.js` is generated only from source. Retain license notices and upstream attribution.

## Work packages

- [x] Checkpoint and merge: record original HEAD/branch, checkpoint all reviewed source changes, run `scripts/merge-dev.sh`, inventory every conflict and changed subsystem.
- [x] Host integration: retain conversation-aware stable addresses and routing through the new coordination database, DSH adapter and context runtime; integrate retries/pause, API, tools, memory and persistence changes alongside MoMo capabilities.
- [x] Frontend integration: port MoMo actions, conversations and drafts to shared `team-core`; retain sidebar/header/avatar/settings structure; expose Inbox, shortcuts, model/provider editing, proxy and diagnostics in suitable existing navigation.
- [x] Desktop integration: merge proxy, isolated automatic web fetching, file/terminal/preview improvements and self-updating with MoMo identity, helper, signing and native permission handling.
- [x] Dependencies and branding: union dependencies without engine downgrade, regenerate lockfiles, audit inherited service/update defaults, review mobile/link compatibility and source notices.
- [x] Regression coverage: exercise both existing MoMo behavior and new upstream paths; add focused tests where the integration changes a service contract or lifecycle.
- [x] Build and validation: plugin full tests, generated check and lint; app full tests and build; Swift helper tests; browser suite for browser host changes; isolated mock Host smoke and real Bot/Agent desktop checks.
- [x] Independent review and completion: review feature checklist against actual entry points and runtime ownership, fix material findings, synchronize the local plugin distribution and report exact verified scope.

## Feature inventory

Upstream stable changes include unified Inbox, configurable shortcuts, pause guards for repeated failures/tool loops, auto web-fetch with isolated browser fallback, ChatGPT effort/cache fixes, macOS in-place updates, focus/layout/schedule fixes and improved persistence/cleanup.

The pinned development snapshot additionally includes provider-based model editing, settings parity and runtime diagnostics, right-panel file/Office/image/terminal tools, code/diff/ANSI presentation, system/PAC/SOCKS proxy support, permissions/local-agent fixes and shared frontend team-core. These require integration with MoMo rather than replacement of its established flows.

## Validation record

The immediately preceding MoMo baseline passed plugin tests (5,428 passed; 6 skipped), desktop tests (889 passed; 3 skipped), builds, generated check, lint and isolated Host smoke (58/58). The new merged tree must be verified independently; prior results are not acceptance for the upgrade.

## Integration decisions

- Original MoMo HEAD: `c98655c5`; complete local recovery checkpoint: `0cc30e1c1013f48be9eeca6a7790826fce34552d`. Work is isolated on `codex/upstream-compat-20261130`. The merge script fetched `5c1b7398b05dca206f3c79c94d845afb0c1d67e8`, which includes the initially audited `f1539860` and subsequent reaction/question fixes.
- Runtime stays on DSH `0.2.3-alpha.2`, Cordis `4.2.0-alpha.1`, Electron `44.11.5`. Validation uses Node `24.22.3`, matching the retained DSH runtime floor. App/plugin version is `0.4.2`; no package is published.
- SQLite coordination schema v4 scopes foreground work uniqueness to stable logical addresses. Secondary Bot conversations retain their own work, result routing, folders, approvals, context and restart adoption. Existing v3 coordination state is migrated in the plugin layer.
- The current shared plugin hub keeps Installed / Discover / Bot extensions, local archive/folder selection, Creator and exact-package script approval. New window/profile-plugin states, version exemptions and diagnostics use the same MoMo controls. Palette diagnostic destinations and the Advanced section remain reachable from shared settings.
- New Inbox, shortcuts, model/provider editing, proxy, previews and update controls keep MoMo navigation, themes, cat artwork, identifiers and release destinations. The licensed CJK parser is a standalone local module with its notice, removing an upstream dependency on installed DSH source files.
- The retained PTC executor displays emitted output. Code mode therefore instructs the model to print final results with `console.log`; real-runtime tests check output and private-file policy rather than relying on ignored completion values.
- Subagent model allowlists use the staged form, retain unavailable routes, and require explicit repair and Save for malformed/duplicate legacy entries. Read-only and revision guards remain active.
- Independent review found that host-side blank-conversation reuse could override the client's unsent draft, quote or attachment protection. Creation requests now carry the locally protected conversation IDs; the host excludes them from reuse and scopes concurrent creation coalescing to the same exclusion set.
- Real Electron acceptance found that the first render after a Session switch could publish the previous transcript's turn facts under the new Session ID. `useSessionFollow` now scopes its visible state to the Session, parent, mode and enabled flag before effects reset the stream. Four regressions failed against the old implementation and pass with the fix; the real Bot sidebar stays at one secondary empty conversation across five clicks after leaving the populated main chat.
- `docs/design/dsh-settings-parity.json` records the actual alpha.2 public settings inventory. DSH Web-specific connection/sidebar preferences are explicitly documented beside their MoMo equivalents; inherited log-upload/telemetry controls stay disabled under the existing MoMo privacy policy.

## Verification completed during integration

- Root CI/release/branding checks: 44/44.
- Focused shared settings, parity, Markdown and localization checks: 73/73, plus the five staged-allowlist regressions.
- Public PTC and ChatGPT contract checks: 37/37, including a real Node PTC runtime and private-Bot file isolation.
- Mobile: 253/253, TypeScript check and web export. Phone link: 50/50.
- MoMo Computer Use native helper: 37/37. Desktop signing/update/helper checks: 64/64; package dependency closure: 14/14.
- Final full suites, final generated bundle checks, isolated smoke, desktop acceptance and process cleanup are recorded below once complete.

### Initial integration validation at `5c1b7398`

- Plugin: 6,594 passed, 6 skipped, zero failures; generated bundle build/check and lint passed. Browser: 75/75. Isolated mock Host smoke: 58/58; conversation routing smoke: 6/6; strict public-runtime Host fixture: 7/7.
- Desktop after transcript isolation repair: 1,219 passed, 3 skipped, zero failures; Vite build passed. The Session-follow suite passed 37/37, including the four new first-render isolation regressions.
- Conversation exclusion checks: 83/83; desktop conversation integration: 56/56. Live isolated Electron confirmed Bot and Agent draft preservation and empty-chat reuse; final acceptance is repeated after the additional upstream delta.
- Final upstream recheck found development head `f941904ae17a3f9210790728c1c531741e869152`. Integrate this additional composer/upload/file-preview and Host correctness delta before final completion; keep the previous validated integration as a local merge checkpoint.

### Final development delta compatibility decisions

- Local checkpoint `bac94e580` retains the first validated merge. The final merge includes `f941904a`, frozen at the final upstream recheck rather than following an advancing remote during acceptance.
- Composer attachments now retain upload progress, cancellation/retry and failed-send resources. File mentions, running Enter Queue/Steer preference, side-chat shortcuts and transcript keyboard scrolling use the existing MoMo controls and layout. Model selection remains in the header and current capabilities remain accessible.
- File previews restore the originating collapsed sidebar and preserve explicitly opened views. The file selector resolves a cold Bot conversation's own folder and rejects protected or unavailable roots before listing references.
- Covered-chat approvals notify correctly and close settings when opened. Bot notification clicks resolve the actual originating conversation before the Bot's main chat; a regression reproduces the former wrong destination.
- Host changes retain private-chat/group context policy, Main Bot tools for first-group creation, background memory batching, Codex handoff notes on folder changes and role-length validation. Native user-question actions recognize the active secondary Bot conversation while excluding archived and historical parts.

### Final acceptance at `f941904a`

- Plugin full suite: **6,614 total, 6,608 passed, 0 failed, 6 skipped**. Final build, generated check and lint passed. Lint retains existing non-blocking warnings.
- Desktop full suite: **1,230 total, 1,227 passed, 0 failed, 3 skipped**. Production build passed; existing ineffective dynamic-import warnings remain. Focused desktop integration: 85/85; Host compatibility: 344 passed, 1 skipped, zero failures.
- Final isolated public DSH `0.2.3-alpha.2` Host smoke: **58/58**. Final multi-conversation smoke: **6/6**, including background/scheduled delivery, foreground handoff and archive/restore isolation. The source-checkout bench lacked an existing built UI module; verification used the installed public CLI via a temporary caller without modifying DSH.
- The browser-host suite passed **75/75** during the initial integration; browser-host source did not change in the final development delta. Native helper, signing/update, package closure, mobile/link and root checks remain as recorded above; the final delta does not change those subsystems.
- Final real Electron acceptance used a separate temporary home, shell profile, workspace and mock provider. Five completed Bot New clicks retained exactly one secondary empty conversation; five Agent New clicks retained the same Session. Typing an unsent draft caused a separate conversation in both modes, and navigation restored each original draft. Direct folder-based creation also excluded the protected draft and restored it intact.
- The Agent workspace `@` menu listed and inserted an actual isolated test file; the attachment rail uploaded that file and showed its type/size. Current capabilities opened the shared skills/MCP view for the selected Session. MoMo cat artwork, purple theme, workspace and sidebar controls and header model selection remain present; no page errors or console warnings/errors were observed during these final interactions.
- Independent review of the final 47-file upstream delta found no blocking defect in attachment cancellation, conversation-aware Stop/approval routing, file mentions, Queue/Steer, preview/sidebar ownership or retained MoMo entry points. All material review and runtime findings were repaired with regression coverage.
- The copied `app/node_modules/ds-bot` distribution was refreshed after the last source changes, and `checkLocalPlugin` verified the exact packaged file set and contents against source. No installed DSH code was patched.
- All task-owned mock, Host and Electron QA processes were stopped. Ports `3196`, `8896`, `63268` and the final QA CDP port `53822` have no listeners. The user's active desktop profile/data and running app were left untouched. No push, publication, notarization or remote repository action was performed.

Final evidence logs are kept outside the repository: `/tmp/momo-delta-plugin-full-final.log`, `/tmp/momo-delta-plugin-generated.log`, `/tmp/momo-delta-plugin-lint-final.log`, `/tmp/momo-delta-app-test.log`, `/tmp/momo-delta-app-build.log`, `/tmp/momo-delta-host-smoke.log`, `/tmp/momo-delta-conversation-smoke.log`, `/tmp/momo-delta-plugin-copy-check.log`, `/tmp/momo-delta-independent-review.md` and `/tmp/momo-final-electron-acceptance.md`.
