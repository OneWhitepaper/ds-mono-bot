# Upstream compatibility, December 23, 2026

MoMo's original Harness pin was `0.2.3-alpha.4`. The target is
[DeepSeek Harness `dsh-v0.4.0-alpha.1`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-alpha.1)
(`e018ed8b99eca2bef24dcd5299146e4e9ab002c4`). The DS-Bot target is
[`v0.4.16-alpha.7`](https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.16-alpha.7)
(release build source `faae47904cc7a8d60d7d8023d83df8793dd7cd14`).
Both prereleases were published on December 23, 2026 UTC. DS-Bot's latest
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

## Open upstream differences

| Area | Work still open |
| --- | --- |
| Events and scheduling | DS-Bot Watch sources, polling, dispatch and decision ledger. The separate Code Mode script-check scheduler and silent results also need integration with MoMo's workflow and task storage. |
| Browser and document workspace | Default isolated Playwright worker, upstream browser proxy backend, localhost preview integration, Canvas/Reader, corrupt-session repair cards, and rebindable mouse-side-button conversation history. MoMo has file preview tabs and its own browser and transcript layers. |
| Phone and remote access | iOS Live Activities and Android ongoing notifications, native mobile verification, alternative Tailscale/SSH/LAN transports, and remote device setup. |
| Models and operations | Upstream provider presets and subscriptions, local account quota failover, and global default MCP loading and tool discovery. Preserve MoMo account, billing, provider policies, model routing, and its per-server MCP loading option during adaptation. |
| Harness front ends | DSH Web, native app and plugin UI improvements that depend on the upstream shell, including LiveShare, Web device pairing, plugin navigation, alternate document preview, app-cast, Inspector, DeepSeek Chat account import, and CUA status UI. Windows ARM64 native build and signing and Linux menu CLI installation are also pending. See the [DSH settings inventory](../design/dsh-settings-parity.json). |

The integration branch was based on MoMo's default branch at `0a69119c`. The
fork had no `dev` branch at that point. Verification uses isolated model and data
fixtures.

## Verification

- Windows Electron starts from source. Native caption controls and the Bot details, Start page, and Files buttons worked at desktop size and at 640 px wide. Electron exited normally.
- Isolated Harness Host tests exercised normal model replies, Session branching, multi-folder workspaces, auxiliary settings, ordered resumption of two queued inputs, and an interrupted Agent continued after a Host restart.
- Plugin build, generated bundle check and lint passed. The final cold compaction, context, delivery, usage and registration regression passed all 98 tests. The broader compaction and group regression passed all 446 tests. The corrected ledger fixtures passed all seven reported Windows coordination and crash recovery cases in a targeted rerun.
- The desktop suite passed 1,888 tests, with 23 skipped and five failures also present on the original checkout. Three are Chromium auxiliary pipe tests and two need symlink support. The browser suite also has a symlink-dependent test on this Windows setup.
- Mobile TypeScript and Expo Web export succeeded. A real Chromium file picker verified size rejection, removing an attachment, file-only sending, and saving the original bytes in the demo. Android and iOS device builds, macOS signing and in-place upgrades, and a Linux AppImage upgrade remain to be verified on those platforms.
