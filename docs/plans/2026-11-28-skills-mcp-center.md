# Skills and MCP center implementation plan

> For agentic workers: execute with subagent-driven-development. User approved the five management improvements in this conversation on 2026-11-28.

**Goal:** Give both desktop modes one Skills & MCP settings page and let a conversation inspect its actual available extensions.

**Architecture:** A MoMo host adapter combines team capabilities, Bot plugin MCP entries, native managed MCP servers and the public skill catalog for a selected owned session. Each row retains its source owner and scope; mutations go through that owner's public interface. The shared React page handles three tabs, details and assignment, and remains usable when an optional engine service is absent.

**Tech stack:** Existing Cordis plugin APIs, Node.js, React and the repository's build/test scripts. No new dependency.

**Spec:** The user's approved table and the design below.

## Constraints and design

- Use public Harness services only; never edit engine package files or user DSH data.
- Preserve the existing dirty working tree and active development branch. This is an extension of the current approved desktop work; no branch migration, reset, auto commit or push.
- Settings gets a dedicated Skills & MCP group; Skills, MCP servers and Packs are separate tabs. Legacy capabilities routes remain valid.
- Rows show origin (user, learned, workspace, plugin or bundled), owner, intended assignments and actual availability for the selected session. An installed/configured item is not automatically ready.
- Query skills with the selected Agent's scope and working directory. No selected session means a library overview, not a claim about every session. Incomplete discovery stays visibly incomplete.
- Retain all three MCP owners (team capability, Bot plugin, native manager) using stable owner-prefixed ids. Only explicit probe/restart buttons connect/reconnect. Listing never probes a server.
- User-authored skills reuse capability CRUD; plugin/workspace/bundled skills are previewed and linked to their source management. Imported SKILL.md is imported as a new editable shared skill after review, without modifying its source.
- Bot assignment preserves always/catalog/off. Ordinary Agent sessions show their native catalog and global MCP configuration; this change does not silently attach Bot team capabilities to Agent sessions.
- Only locally authenticated pages can inspect the catalog or operate MCP diagnostics/configuration. Read-only mode forbids writes and active diagnostics. Never return raw secrets in configuration, errors or tools.
- New source text is English with localized Chinese and existing locale fallback.

## Shared interface

`capability-center-list({sessionId?})` returns `{items, contexts, currentContext, complete, warnings, nativeMcpAvailable}`. Contexts have `{sessionId,label,kind,botId?}`. Rows have `{id,kind,name,description,origin,owner,source?,scopeLabel?,botIds?,mode?,status,reason?,editable,removable}`. Owners are `capability`, `plugin`, `native-mcp`, `skill`; kinds are `skill`, `mcp`, `pack`.

`capability-center-read({id,sessionId?})` returns a row with optional `content,path,tools,config,revision,namespace`. Native MCP writes use `capability-center-mcp-save/toggle/delete`, diagnostics use `capability-center-mcp-probe/restart`; bodies carry `id/name,config?,enabled?,expectedRevision?`. Shared definitions and assignment continue using existing capability actions.

## Task 1: native MCP adapter

Files: new host `capability-center-mcp.js` and corresponding unit tests.

- [x] Write failing cases for list/probe/restart, revision-checked settings writes, inherited and plugin-owned restrictions, redaction and invalid input.
- [x] Implement `createMcpCenter(rt)` with `list(signal)`, `read(id,signal)`, `endpoint(action,body,signal)` using mcpManager/settings only.
- [x] Run focused tests and self-review; preserve unchanged siblings and reject stale settings writes.

## Task 2: catalog and current-session bridge

Files: new host `capability-center.js` and corresponding unit tests; root integrates index/channel.

- [x] Write failing cases for scoped catalog reads, Bot vs Agent ownership, unknown/archived/foreign sessions, source labels, same-name owners, capability readiness, CLI limitation and incomplete catalog.
- [x] Combine the four owners, retain stable ids, preview by validated id, and expose local-only bounded endpoints.
- [x] Run focused tests and self-review; listing must not send messages or make external probe calls.

## Task 3: shared settings page

Files: new client `capability-center.js`, `capability-center.css.js`, unit tests; export existing capability form for reuse.

- [x] Write UI tests for three tabs, context switching, source labels, read-only actions, request races, errors and owner-specific operations.
- [x] Build searchable catalog, detail preview, skill import/editor, Bot assignment and native MCP configuration/diagnostics using the shared interface.
- [x] Run focused tests and self-review; no secret-filled fields or misleading ready badges.

## Task 4: integration, localization and acceptance

Files: settings navigation/overview, header and desktop Agent header, styles, API routing, English/Chinese text, README pair and generated client.

- [x] Add Skills & MCP settings navigation, preserve old routes and add Current capabilities buttons opening the selected session.
- [x] Add regression tests for navigation/routing and ensure remote/phone gateways refuse new endpoints.
- [x] Build plugin; run full plugin tests, client check, lint, app tests/build and isolated mock smoke.
- [x] Independently review changes. Exercise the two desktop surfaces in an isolated mock profile, then update the local plugin copy and restart the development desktop with its original data arguments.
- [x] Stop new test processes and remove only this task's temporary artifacts. Record verified counts below.

## Verification record

2026-11-28: Completed implementation and an independent review; corrected all five review findings and the follow-up localization gap. Native MCP redaction also preserves masked values during edits and suppresses secret-containing identities. Skill availability stays conservative because the public registry cannot confirm model-loader identity and exclusions; configured/registered skills are not automatically reported ready.

- Plugin full suite: 5,271 tests, 5,266 passed, 5 skipped, zero failures.
- Desktop full suite: 830 tests, 827 passed, 3 skipped, zero failures.
- Generated client check, plugin lint, plugin build and desktop build passed.
- Isolated mock smoke: all 58 steps passed after the functional fixes.
- Isolated Electron UI verified both Current capabilities links, context switching, skill creation/preview/Bot assignment, native MCP configuration, tool list, explicit probe and restart. Confirmed no missing-plugin-catalog warning and no duplicate page title after correction.
- Local installed plugin copy was refreshed via npm pack/install and compared with source. Development desktop restarted with its original three DS_BOT data/workspace arguments.
- Bench processes and isolated desktop/mock stopped; task-created data/package artifacts removed. No commit or push performed.
