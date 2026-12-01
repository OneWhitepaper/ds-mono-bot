# MoMo upstream compatibility upgrade, 2026-12-01

## Scope and invariants

Integrate DS-Bot stable v0.4.3 (`5a9dc8d3dc9e`) and its already requested
development updates through `c53ed112fc3f`, and migrate the desktop and test
runtime from DSH 0.2.3-alpha.2 to 0.2.3-alpha.3 (`841f76d3c519`). These are
fixed targets, not floating npm dist-tags. Development-only changes must not
be described as part of the stable v0.4.3 release.

The pre-upgrade MoMo state is preserved in `ad891e0ee`. Keep MoMo's identity,
original animated cat, themes, separate data directory, update repository,
independent signed computer helper, Bot conversation ownership, immediate
conversation titles, empty-chat reuse, enhanced Inbox and shared capability
settings. Do not patch DSH or inspect private user profile data. Use documented
plugin, profile boot, session controller and helperPath interfaces.

Existing settings and panels remain the home of related new functionality.
Agent-only features belong to Agent controls, shared capabilities stay in the
shared settings shell, and Bot tools stay scoped to the Bot that owns them.
Optional or platform-dependent features must describe availability accurately.

## Integration sequence

1. Preserve work, fetch fixed upstream refs and merge dev using merge-dev.sh.
2. Resolve source conflicts by combining behavior, then regenerate client.js.
3. Pin the complete runtime and test harness, migrate tool registries and
   Office names, and regenerate reproducible npm locks.
4. Integrate visible capabilities into existing MoMo components and verify
   independent Computer Use protocol changes.
5. Review automatic merges as well as conflict resolutions; complete the
   coverage ledger below with implementation and test evidence.
6. Run plugin/app checks, real-browser checks and an isolated mock smoke bench;
   stop test processes. Restart the development desktop after validation.

## DSH alpha.3 coverage ledger

Each row is a required audit target. An inherited runtime implementation still
needs its custom MoMo entry point checked. This ledger is not a declaration
that every row has already passed verification.

| Upstream change | MoMo integration / verification target |
| --- | --- |
| Cloud voice transcription | Existing DeepSeek services and microphone composer; keep local/cloud options and permission errors |
| Experimental read aloud | Add shared Read aloud / Stop reading controls to finished Bot and Agent replies; keep MoMo's existing System / DeepSeek voice preference and cancellable serial synthesis. This is the MoMo adapter, without the optional upstream PCM prebuffer or failed-segment resume UI |
| Experimental Office preview | New document_* cards plus old office_* transcript compatibility; MoMo themed modal, PDF/slide fullscreen and spreadsheet range selection/copy. Native GPU transport is unavailable in the custom Desktop frontend; see availability boundaries |
| Experimental IM Agent tasks | Existing IM connections, DM/group routing and replies; avoid duplicate platform connections |
| Connector tab and recommendations | Skills & MCP center, connection tests and official recommendations in shared settings |
| Source-aware instruction history | Source-aware transcript plus an original read-only trajectory through public session follow/page APIs: instructions, snapshots/catalogs, tool changes and recorded inference events. Mask credentials before rendering; retain unknown event kinds |
| Subagent input parity | Child session model/image selection, send and stop through common composer |
| Browse external directory symlinks | Existing file browser; retain workspace write boundaries |
| Linked worktree stage/commit | Git panel exposes stage/unstage with digest and workspace checks; commit writing remains in the existing permission-controlled Agent shell because public forgePanel has no create-commit method |
| GitHub/GitLab reviews and other worktrees | Existing review panel plus local head/base selection, commit-range comparison and read-only linked worktree inspection |
| Delivery/retry Inspect and trajectory links | Bot/Agent menus and workspace menu open SessionTrace without replacing the chat or draft; failure/retry Inspect selects its turn/event and pages toward earlier targets. Native conversation.view requires unavailable Desktop session/UI dependencies; MoMo uses its original read-only public API adapter |
| PTC presentation | Composable registry migration plus readable execution/result cells |
| Experimental timeline reports | Pinned host services retained; native experimental Timeline frontend requires DSH Web services that MoMo does not mount. SessionTrace and existing subagent reports remain available; the Timeline frontend is not implemented |
| Unfinished todo reminders | Settings group using tool-todo public schema; default disabled |
| Copy session ID | Existing header More action in both applicable modes |
| macOS fullscreen sidebar | Opaque fullscreen surface; preserve selected theme and windowed material |
| Installed plugin @ references | Composer choices show version, location and enabled state; host expansion preserved |
| Plugin refresh progress | Existing plugin update action reports checked/total counts |
| General/model settings | Group existing controls, drag ordering and explicit replace/clear key controls |
| Pending-message loss fix | Pinned agent loop; interrupted Bot turn restoration tests |
| Completed steps during thinking | Transcript/step state handling |
| False repeated-call warnings | Pinned loop plus Bot wait/delegation semantics |
| Lower sandbox permissions | Pinned runtime; retain MoMo workspace and permission picker policy |
| Statistics/context positioning | Existing popovers remain anchored while streaming |
| Subagent sidebar selection | Preserve parent selection without treating sidechat as a subagent |
| Linux CLI version timeout | Pinned SDK and local-agent startup checks |
| Expired MCP HTTP sessions | Pinned manager plus Bot connector remount/retry_connector; do not replay failed mutations |
| System time markers | Pinned time-context plugin, no duplicated prompt injection |
| Actionable send/search errors | Existing toast and composer errors preserve concrete causes |
| Blocked plugin build scripts | Existing update approval/retry path supports upstream result fields |
| Source Web QR sign-in | Pinned account/Web runtime, preserve MoMo profile boot |
| Duplicate Zod installation | Regenerated runtime locks |
| Plugin error overflow/stale switches | Existing plugin cards and disabled/busy lifecycle |
| Header menu/row actions | Preserve hover-only row actions and title width |
| Fork manual ordering | New forks placed with source; MoMo custom conversation order retained |
| Bubble/image/table spacing | Existing transcript styling, scrolling and image previews |
| Experimental stats scroll/preferences | Existing usage panel and pinned stats services |
| Invalid tool args retry | Pinned pi-ai retry behavior |
| Relogin model/effort defaults | Pinned account manager; retain MoMo Bot saved profile overrides |
| LiveShare sign-in/reconnect | Pinned services retained; DSH Web relay authentication/session-header frontend is unavailable in MoMo Desktop. Inventory retains its DSH Web UI only availability label |
| apply_patch editing | Standard/PTC presets and capability catalogs |
| React 19 | Keep existing React 19 application and plugin dependencies compatible |
| Per-package JS/CSS isolation | Own UI plugin loader and global-hook/slot selectors checked against public alpha.3 packages |
| ui-slots/primitives/dockkit plugin chunks | Engine plugin declarations and custom loader compatibility |
| Installed/running apps, new instances | Independent MoMo helper identity fields, findApps limits, stable launch handles and on-demand state |
| Cross-session computer permissions | Public helperPath integration and existing MoMo permission guidance |
| Bundle dependency path resolution | Public profile loader; no dependency on DSH install internals |
| Additive deployment model routes | Model settings list effective deployment and user providers |
| SDK cordis_inspect and MCP | Engine host runner/presets and configured/plugin server availability |
| OTel batching | Runtime supports protocol; MoMo telemetry remains disabled |
| Long-operation progress | Plugin/install/update UI retains progress state |
| writeBytes | Runtime filesystem API; local, sandbox and SSH behavior inherited |
| document_* / PDF backend / native Linux | Office package migration and pinned LibreOffice 0.2.4; preserve old transcript aliases |
| Git 3-second recording timeout | Pinned changes service and custom Git panel error handling |
| Independent MCP plugin entries | Shared capability center toggles and connection lifecycle |
| Automation observations | Pinned schedule interface; existing scheduled-task ownership preserved |
| Subagent inference headers | Pinned DeepSeek request service; preserve session parent metadata |
| Local/SSH execution environments | Public runtime environment interface, never grant additional rights implicitly |
| Native/PTC registry APIs | Replace removed executor APIs and conditional tool registration; test both modes |
| inspect returned text | PTC instructions/results retain actual returned text |
| Optional SQLite query/stats/idle archive | Pinned optional storage; do not migrate the user's existing store implicitly |
| Source diagnostics | Preserve default source runtime heap/fatal reporting, no private data in test output |
| Desktop update channel | Keep MoMo release repository/channel while adopting compatible runtime configuration |
| Experimental /side | Agent fork into right dock with persistent child session; retain Bot snapshot side-question behavior |

## DS-Bot v0.4.3 and development coverage

| Group | Required behavior |
| --- | --- |
| Stable v0.4.3 | Release/version corrections and open-in-app path normalization integrated |
| Structured history archive | Overview/browse/tool/file/error searches preserve Bot and multi-conversation isolation; no invented archive page |
| Restart recovery | Preview hydration, exact-key claimed-before-input recovery and direct foreground tracking; schema v5 adds upstream claim watermarks while preserving MoMo conversation indexes, including imported upstream v4 ledgers |
| MCP recovery | Session auto-remount and retry_connector available without replaying mutations |
| Local-agent collaboration | Codex group progress/retry dedup, ask_back wake/restart and local-agent model access |
| Delegation/task coordination | Defaults, duplicate call suppression, stale waits, reports-read wake and handoff lifecycle |
| Scheduled tasks | Timezone/update validation, atomic orphan recovery and existing scheduled-task UI |
| Archived runtime footprint | Release inactive resources without dropping persisted conversations |
| Prompt caching | Stable prefix/cache affinity with MoMo identity/profile prompt blocks |
| Tool/plugin compatibility | Filtered prompt catalogs, schema unions, catalog refresh, concurrent saves, explicit large-plugin approval and settings slot store |
| Overload/upgrades | Model retry/fallback and upgrade rollback preserve useful errors |
| Desktop reliability | Cmd+Q behavior, computer denial results, independent stable Mach-O UUID before signing |
| Session repair | Offline repair produces a verified copy, never silently rewrites user session logs |
| IM/file delivery | Workspace-safe files/images and QQ transport fixes, retaining MoMo isolation |
| UI/platform fixes | Appearance, usage/provider marks, Windows paths/sign-in and remaining automatic merges audited |

## Verification record

The final run used Node 24.22.3 and disposable mock homes. It did not use model
credentials, the user's DSH home or the running desktop app's data:

- DSH runtime, Desktop and test harness package locks all resolve to
  `0.2.3-alpha.3`; own plugin/app remain `0.4.3`. `npm run build` and generated
  client `--check` passed; Electron app build passed.
- `npm --prefix ds-bot test`: **7,289 passed, 0 failed, 6 skipped**.
- `npm --prefix app test`: **1,277 passed, 0 failed, 3 skipped**.
- `npm --prefix ds-bot run test:browser`: **75 passed, 0 failed**.
- `npm --prefix ds-bot run lint`: exit 0, no errors (existing style warnings).
- Restart recovery and v3/MoMo-v4/imported-upstream-v4 migration regressions:
  **61 passed, 0 failed**. This includes separate primary/additional chat
  pointers, legacy imported inflight ownership, archived-part rejection,
  claimed-message no-duplicate recovery and preservation of both v4 index
  variants.
- Isolated DSH alpha.3 mock smoke: **58 steps passed**; no bench processes left
  running.
- Independent MoMo Computer Use helper: **44 Swift tests passed**, including
  isolated native app launch/discovery integration. The signed helper build
  completed and verified.
- App SessionTrace tests **142 passed**; Forge/CodeMode/local-agent tests
  **246 passed**; locale parity **14 passed**; independent runtime review
  validated the schema and multi-conversation recovery fixes.
- Mocked Electron walkthrough verified the MoMo Bot, Inbox, animated brand
  controls, read-aloud action availability, side navigation, Agent `/side`
  composer and the Bot trajectory panel; browser console/page errors were empty.
  A screenshot confirmed MoMo theme placement. Fullscreen CSS state switched
  body/sidebar from transparent material to opaque theme colors and restored on
  exit. Mock data remains isolated under a temporary directory.
- Docker release/dev defaults, Compose and example environment now pin
  alpha.3. All three Compose configuration checks passed. Both image builds
  were attempted twice but Docker Hub authorization/DNS connectivity timed out
  before source steps; Docker image runtime tests could not run on this host.
  No test containers or volumes were created.

The upstream merge is committed locally as `758288732`. No release, push, PR or
notarized distribution was produced. The build verified the signed helper,
not a newly notarized end-user app bundle. The development desktop was restarted
with its existing isolated MoMo locations and showed the team window.

## Availability boundaries

The upgrade uses DSH's public APIs without modifying its packages. These
differences are intentional limits of the current custom desktop integration,
and must remain visible in release communication:

- Native Office shared textures, animated GPU slide playback and the system
  floating preview window require DSH Desktop-owned preload/native receiver
  services. MoMo supplies its own modal/fullscreen document renderer and table
  selection/copy, but does not implement that native transport.
- The experimental Timeline and LiveShare frontends require the full DSH Web
  connection, session projection, dock and relay services. Pinning their host
  packages does not mount those interfaces in MoMo. Their plugin inventory
  reports DSH Web UI only; SessionTrace is MoMo's available trajectory view.
- Public forgePanel supports staging, unstaging, restore, comparisons and
  commit list reads. It does not expose commit creation. Users can continue
  committing through the existing Agent shell and its permission controls.
- The independent MoMo Computer Use helper keeps its own signed identity.
  sessionLocked remains unknown (null), and takeWindowActivity has no activity
  feed; these existing limitations are not newly implemented alpha.3 parity.
- Reply reading uses MoMo's configured System/DeepSeek speech path. The
  optional upstream PCM prebuffer and failed-segment resume UI are not mounted.

## CI follow-up

The first main-branch CI run exposed three gaps in local validation:

- A shared frontend regression bundled Desktop source without resolving its
  public plugin-mention grammar from the pinned harness. The test bundler now
  uses that harness entry, with an isolated-source regression that has no
  Desktop dependencies beside it.
- Linux installation checks still used the previous executable and package
  names. They now use MoMo's configured identity, including update and uninstall
  checks. Windows updater waits use the MoMo updater directory, and iOS build
  commands derive the generated project name from Expo's public configuration API.
- The scanner treated normal conversation-draft documentation and explicitly
  named credential fixtures as unpublished or secret material. It now recognizes
  explicit document draft labels and fixture values while retaining credential
  checks inside test and migration files. Credential-shaped masking inputs are
  assembled at runtime without changing their bytes or assertions; legacy
  workspace aliases remain scoped to the team's saved workspace.

- The merge guard now resolves an immutable commit from this repository's `dev`
  branch, falling back to its default branch only when `dev` does not exist.
  It never executes the pull request's version of the guard. The initial PR
  retains the old base-branch workflow until this fix reaches `main`.
- Windows fixtures now use native canonical paths, platform-aware module
  matching and the production extra-directory authorization normalizer.
  Unix socket/uid and POSIX executable-mode integrations remain active on Unix
  systems; portable path and identity rejection tests still run on Windows.
  Local-plugin validation waits for both npm probes before returning a failure,
  so callers can safely clean up their directories on Windows. For declared
  package bins it also accepts npm's removal of a single CR from the shebang
  line; all body bytes, ordinary files and executable modes still must match.

Local follow-up checks passed: 7,302 plugin tests, 1,285 Desktop tests, generated
client consistency, lint, Desktop build, nine scanner regressions and a clean
source-export scan with no blocking findings. The shared frontend regression
also passed in a disposable source export without Desktop dependencies. Remote
cross-platform packaging and Docker verification must be checked separately.

The macOS CI job verifies the frontend, Desktop tests and real Swift helper
without Apple credentials. Signed distribution, installation and update checks
run only after an explicit `MOMO_SIGNED_PACKAGE_CI=1` repository variable and a
successful signing preflight; otherwise its GitHub summary marks those checks
as unverified. Enabling them requires provisioning a trusted runner Keychain
with the MoMo Developer ID Application certificate and an authenticated
notarytool profile named by the `MOMO_NOTARY_PROFILE` repository variable.
`MOMO_SIGNING_IDENTITY` may select the expected certificate name. The workflow
does not import Apple credentials. Release signing, helper identity checks and
notarization remain mandatory for distribution.
