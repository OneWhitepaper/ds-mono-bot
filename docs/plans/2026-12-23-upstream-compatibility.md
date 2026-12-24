# Upstream compatibility, December 23–24, 2026

MoMo's original Harness pin was `0.2.3-alpha.4`. The target is
[DeepSeek Harness `dsh-v0.4.0-alpha.1`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-alpha.1)
(`e018ed8b99eca2bef24dcd5299146e4e9ab002c4`). The DS-Bot target is
[`v0.4.16-alpha.8`](https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.16-alpha.8)
(release build source `96583b3b50d7af7ad86d5fecc7bca6ec2b627ad0`).
Harness was published on December 23, 2026 UTC. DS-Bot published alpha.8 on
December 24 with the schedule attach lifetime fix and CI changes after
[`v0.4.16-alpha.7`](https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.16-alpha.7). Its latest
stable release at that point was [`v0.4.15`](https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.15).
The previous MoMo sync is recorded in [the December 11 review](2026-12-11-upstream-compatibility.md).

## Integrated behavior

| Area | MoMo integration |
| --- | --- |
| Harness runtime | Pinned packages, locks, Cordis associations, presets, Docker and desktop profile boot. Adapted the public Session APIs for history pages, forks, retry, tools, workspaces and group history. |
| Agent workspaces and settings | Edit ordered folders on custom Agent workspaces. Configure a shared auxiliary model and per-task overrides for titles, translation, timeline and auto review through Harness settings. Retain MoMo's guard on protected folders and stale edits. |
| Agent execution | Keep pending Agent messages when stopping and expose Resume in the idle composer. Offer explicit Continue for an interrupted Agent after Host recovery. Keep the main chat's deferred inputs out of a new side conversation. Use descriptions in the background jobs roster and show attached commands once promoted. Adapt Computer Use coordinates and keep MoMo's workflow capture and replay guards. |
| MCP and connectors | Import Kimi Code, ZCode and Antigravity configurations without copying credential headers or environment values. Optional per-server loading through Harness. Added team call history, visible Bot attachments and connector availability, and Figma local setup guidance. Private Bot scopes and internal connector details remain protected. |
| IM | Feishu and WeChat file and image handling, bounded fragment and socket lifecycles, retry behavior, and local error visibility. |
| Chat and memory | Bounded group ledger tail catch-up and paging, cancellation of stale recovery, revision-checked phone previews, cold observation sharing, team memory deduplication and stale memory cleanup. |
| Cold prompt context | On confirmed cold wakeups, compact reloadable and redundant historical tool context while keeping the original records searchable. Track route-specific prompt cache retention and preserve warm prefixes. |
| Bot creation and side panel | Configure labels, instructions and working folders before creation. Open installed sidebar tools from the Start page. Main Bots can find and remove empty sidebar sections. |
| Desktop | Upload and session opening recovery, scroll and image layout, native selection and spellcheck, Windows caption controls carried forward, Windows updater and installer handoff, macOS runtime packaging, and AppImage relaunch. |
| Browser | Bound the desktop proxy's CONNECT handshake and early data. Cancel pending dials on disconnect and propagate a stopped turn or closed session to pending browser approvals. |
| Mobile | Start new conversation parts, pick `@` mentions and `/` commands, select models and thinking levels through MoMo's model routes, and send documents through MoMo's staged attachments and retry flow. |
| Source development | The cross-platform launcher shares MoMo's package refresh and provides optional renderer watching, host restart after tray quit, and signal cleanup. |
| Watch | Poll Bot sessions, work, rooms, folders, public HTTPS, RSS/Atom, GitHub and mail. Receive scoped API or MCP pushes. Send to Inbox, attach context or wake a Bot. Each destination has its own deduplication and retry. Watch has local raw-event history, explicit import of compatible legacy rules, entity-scoped coalescing, once-only rules and quiet hours with timezone and defer/drop settings. Bot-managed rules use the Bot's own inbox or context. Private GitHub access uses the configured connector. |
| Scheduled checks and Code Mode | Run bounded, read-only JS/TS checks outside the model loop. Test a script, suppress a routine result, request approval or wake the assigned Bot. Choose Code Mode per Bot via Harness PTC. Inspect saved script output and paginated, redacted subcall history using `read_own_chat` with `view: 'script_run'`. Ref the actively awaited schedule attach timer and clear it on attach, timeout or disposal. |
| Browser and files | Open loopback previews in the owning desktop browser from chat links or the `open_browser` tool. A local development page in the browser shows viewport, appearance, zoom, console errors and element picking. Picked elements can be copied or attached to the current conversation. Built-in interaction providers use isolated Playwright workers, with desktop CDP, user approvals and handoff retained. Desktop guests wait for the current proxy settings before sending requests and reconnect after a proxy change. Browser scripts run in a QuickJS-ng WASM child process. Files includes Markdown outlines, passage quotes and explicit sends, HTML viewport presets, same-document anchors and review against an in-memory snapshot. The `open_document` tool can open a requested workspace HTML or Markdown file in Files for the active Bot conversation on the local desktop. |
| Desktop recovery and input | Show diagnostic cards for damaged session logs. Keep their records and offer a fresh conversation. Rebind mouse side-button navigation across Bot, Agent, group and Inbox. Show paused Computer Use approvals, questions and plan review in existing indicators. |
| DeepSeek Chat | Import a ZIP or use the account export flow through Harness's published Chat Import service. Imported Sessions open in MoMo Agent in the selected workspace. Users can cancel while preserving completed imports. |
| Local model routes | Add provider presets using Harness model discovery and credential APIs. An authorized same-engine CLI backup can take a fresh Global-route request that runs out of quota before output or actions. Existing sessions and explicitly selected accounts retain their binding. MoMo-managed Codex CLI profiles support the official device sign-in flow, cancellation and confirmed sign-out. A verified profile change rechecks account status and invalidates old CLI bindings and backup authorization. |
| MCP discovery | Fold eligible MCP schemas in a tool step and expose `mcp_search` and `mcp_call`. Use current session scopes, permissions, redaction and the published execution pipeline. |
| Phone and packaging | Optional iOS Live Activities and Android task progress with preview privacy controls. Linux tray menu installs, repairs or removes `momo-dsh`. Windows ARM64 has pinned runtimes and a dedicated installer workflow. |

## Open upstream differences

| Area | Work still open |
| --- | --- |
| Events and scheduling | Watch forwarding to IM, whole-room wakes and delivery to private Bots remain open. Legacy rules for these destinations are skipped during import. A Push rule uses an authorized token and an exact source, event type and Bot. Independent Code Mode script waits, status and termination need a detachable per-run handle in the public Harness PTC API. |
| Browser and document workspace | The standalone Chromium proxy backend with DNS/IP pinning remains separate. The element picker recognizes DOM selectors and custom elements. React/Vue internal component metadata, Canvas multi-page sites and sibling resource loading, external Side App registration, and change baselines from a specific turn remain open. |
| Remote access | Direct Tailscale and SSH modes require a Host listener and enrollment through MoMo's link scopes. Existing user-operated WSS relays can be reached over a LAN, tailnet or tunnel. LiveShare requires a matching separate server. DSH Web pairing needs a trusted, reachable Web deployment with device hub and remote access services. |
| Models and operations | SpaceXSI subscription OAuth and the X connector are still open. Guided management is available for MoMo-managed Codex profiles. Global profiles and other CLIs still use the CLI's own sign-in commands. MCP loading preferences are per server in MoMo. |
| Harness front ends | App Cast needs a native capture helper and the desktop GPU texture receiver. Inspector requires a separate owner-only diagnostic surface. The upstream two-column plugin navigation and exact document preview use the DSH shell. MoMo has its own plugin management and Files/Reader. See the [DSH settings inventory](../design/dsh-settings-parity.json). |
| Distribution | Windows ARM64 native installer, signing and upgrades, Linux desktop packages and CLI menu, and iOS/Android notifications still need acceptance on their target platforms. |

The integration branch was based on MoMo's default branch at `0a69119c`. The
fork had no `dev` branch at that point. Verification uses isolated model and data
fixtures.

## Verification

- Windows Electron starts from source. Native caption controls and the Bot details, Start page, and Files buttons worked at desktop size and at 640 px wide. Electron exited normally. Isolated Electron and Chromium also exercised local preview picking, navigation between tabs, zoom, dark appearance, console errors and the first request through a delayed desktop proxy.
- Isolated Harness Host tests exercised normal model replies, Session branching, multi-folder workspaces, auxiliary settings, ordered resumption of two queued inputs, and an interrupted Agent continued after a Host restart.
- Plugin build, generated bundle check and lint passed. The final cold compaction, context, delivery, usage and registration regression passed all 98 tests. The broader compaction and group regression passed all 446 tests. The corrected ledger fixtures passed all seven reported Windows coordination and crash recovery cases in a targeted rerun.
- The previous full Windows desktop suite passed 1,899 tests, with 24 skipped and five baseline failures (three Chromium auxiliary pipe tests and two requiring symlink support). The Chromium suite passed 190 of 191 on Windows. The upload-containment test passed on a targeted rerun using an NTFS junction for the escaping path.
- Windows Host smokes exercised Watch baseline, one-shot Inbox delivery, a scoped REST Push replay and a wake reaching the mock model. They also verified manual and scheduled checks and setting or resetting a per-Bot Code Mode. The DeepSeek import smoke used a synthetic ZIP to verify owner scope, progress, transcript readback and cancellation. No live account export was requested.
- Real Chromium exercised Reader and Canvas passage selection, confirmed sending, outline focus, refresh, responsive previews and iframe disposal. An app-owned Chromium CDP smoke checked that a worker can detach and reattach without closing the page. The Windows x64 Electron shell reopened and resized to 640 px and exited normally.
- Mobile TypeScript, all 308 tests and Expo Web export passed. Android and iOS device builds, Linux desktop distribution and Windows ARM64 native signing and upgrades remain to be verified.
- The device sign-in regression used a mock Codex process to verify the code display, cancellation, profile isolation, sign-out and cache invalidation. No real account authorization was performed.
- The follow-up targeted plugin run passed all 107 tests. The desktop run passed 195 with one skipped. Local agent lifecycle, remote endpoint policy, scoped tool registration, and workspace feed suites passed after their respective retests. The generated client, both lint configurations, and all 21 CI workflow cases using Git Bash passed.
- The latest full plugin run reported 9,904 passed, 32 failed and 49 skipped before the last focused fixes. The failures included Windows symlink and process cleanup cases as well as stale route and tool fixtures subsequently corrected in focused suites. The full Windows suite has not passed.
