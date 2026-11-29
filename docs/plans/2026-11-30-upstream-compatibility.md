# MoMo upstream compatibility upgrade

**Goal:** Integrate DS-Bot upstream development commit `f1539860652234a2553f8eb584a207325ed98938` (including stable v0.4.2) while retaining the owner's existing MoMo behavior, branding and interface. The owner authorized implementation and conflict resolution in this conversation on November 30, 2026.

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

- [ ] Checkpoint and merge: record original HEAD/branch, checkpoint all reviewed source changes, run `scripts/merge-dev.sh`, inventory every conflict and changed subsystem.
- [ ] Host integration: retain conversation-aware stable addresses and routing through the new coordination database, DSH adapter and context runtime; integrate retries/pause, API, tools, memory and persistence changes alongside MoMo capabilities.
- [ ] Frontend integration: port MoMo actions, conversations and drafts to shared `team-core`; retain sidebar/header/avatar/settings structure; expose Inbox, shortcuts, model/provider editing, proxy and diagnostics in suitable existing navigation.
- [ ] Desktop integration: merge proxy, isolated automatic web fetching, file/terminal/preview improvements and self-updating with MoMo identity, helper, signing and native permission handling.
- [ ] Dependencies and branding: union dependencies without engine downgrade, regenerate lockfiles, audit inherited service/update defaults, review mobile/link compatibility and source notices.
- [ ] Regression coverage: exercise both existing MoMo behavior and new upstream paths; add focused tests where the integration changes a service contract or lifecycle.
- [ ] Build and validation: plugin full tests, generated check and lint; app full tests and build; Swift helper tests; browser suite for browser host changes; isolated mock Host smoke and real Bot/Agent desktop checks.
- [ ] Independent review and completion: review feature checklist against actual entry points and runtime ownership, fix material findings, synchronize the local plugin distribution and report exact verified scope.

## Feature inventory

Upstream stable changes include unified Inbox, configurable shortcuts, pause guards for repeated failures/tool loops, auto web-fetch with isolated browser fallback, ChatGPT effort/cache fixes, macOS in-place updates, focus/layout/schedule fixes and improved persistence/cleanup.

The pinned development snapshot additionally includes provider-based model editing, settings parity and runtime diagnostics, right-panel file/Office/image/terminal tools, code/diff/ANSI presentation, system/PAC/SOCKS proxy support, permissions/local-agent fixes and shared frontend team-core. These require integration with MoMo rather than replacement of its established flows.

## Validation record

The immediately preceding MoMo baseline passed plugin tests (5,428 passed; 6 skipped), desktop tests (889 passed; 3 skipped), builds, generated check, lint and isolated Host smoke (58/58). The new merged tree must be verified independently; prior results are not acceptance for the upgrade.
