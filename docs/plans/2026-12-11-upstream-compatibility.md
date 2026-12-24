# DS-Bot compatibility update, 2026-12-11

The review starts from DS-Bot v0.4.7, the last integrated release. It uses
[v0.4.9](https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.9) for stable fixes
and reviews the development branch through
[a9a8848f](https://github.com/Fei-Craft/DS-Bot/commit/a9a8848f7f1f25f9f956fdf6c032bd3355f46031).
The last adapted development merge is
[7230a6e0](https://github.com/Fei-Craft/DS-Bot/commit/7230a6e0e912bd39405210dcdb436ac2f1cc9003).
Changes are adapted in the fixed MoMo development worktree with the current
DSH alpha.4 pin and MoMo release configuration.

## Adapted behavior

| Area | Upstream source | MoMo integration |
| --- | --- | --- |
| Group scheduled messages | [#3048](https://github.com/Fei-Craft/DS-Bot/pull/3048) | A Bot acting in its current group can create a schedule for that group. The host checks current ownership, membership, vault state and schedule service availability. Private or mixed requests and workflow recapture cannot create group schedules. |
| Group activity | [#3056](https://github.com/Fei-Craft/DS-Bot/pull/3056) | The group member status opens a dialog bound to one verified group turn. The host bounds and redacts the preview, groups tool calls by their alpha.4 root call, and verifies the turn and group membership again before stop or approval actions. |
| Transcript history | [#3492](https://github.com/Fei-Craft/DS-Bot/pull/3492) | Empty pages and parts advance to earlier history. The desktop uses the current MoMo transcript and its own session identity and scroll state. |
| Foreground recovery | [#3533](https://github.com/Fei-Craft/DS-Bot/pull/3533) | User messages can release an ordinary paused foreground Bot turn. MoMo keeps manual verification, per-conversation routing, and its group and workflow controls. |
| Desktop startup and recovery | [#3178](https://github.com/Fei-Craft/DS-Bot/pull/3178), [#3209](https://github.com/Fei-Craft/DS-Bot/pull/3209), [#3282](https://github.com/Fei-Craft/DS-Bot/pull/3282), [#3372](https://github.com/Fei-Craft/DS-Bot/pull/3372), [#3552](https://github.com/Fei-Craft/DS-Bot/pull/3552) | macOS host PATH, bounded Host shutdown, renderer recovery, and updater proxy routing use MoMo's runtime, auth and feed configuration. |
| Desktop update requests | [#3650](https://github.com/Fei-Craft/DS-Bot/pull/3650) | macOS update and macOS/Linux DEB release requests have a 15-second response-header deadline. Slow response bodies can continue after headers arrive, and requests still use MoMo's proxy setting. |
| DSH and local runtime | [#2705](https://github.com/Fei-Craft/DS-Bot/pull/2705), [#3265](https://github.com/Fei-Craft/DS-Bot/pull/3265), [#3316](https://github.com/Fei-Craft/DS-Bot/pull/3316), [#3210](https://github.com/Fei-Craft/DS-Bot/pull/3210) | Public DeepSeek credential resolution, bounded invalid-argument handling, desktop dictation feedback, Agent context occupancy, and Codex CLI shutdown. |
| Local Agent sessions | [#3628](https://github.com/Fei-Craft/DS-Bot/pull/3628) | Resume persisted CLI state only within its matching route. Legacy state without a route can still resume on the default CLI. Named profiles use the base CLI version for fork capability and retain per-profile refusal state. |
| Lifecycle and state | [#3267](https://github.com/Fei-Craft/DS-Bot/pull/3267), [#3289](https://github.com/Fei-Craft/DS-Bot/pull/3289), [#3215](https://github.com/Fei-Craft/DS-Bot/pull/3215), [#3180](https://github.com/Fei-Craft/DS-Bot/pull/3180), [#3187](https://github.com/Fei-Craft/DS-Bot/pull/3187), [#3186](https://github.com/Fei-Craft/DS-Bot/pull/3186), [#3171](https://github.com/Fei-Craft/DS-Bot/pull/3171), [#3281](https://github.com/Fei-Craft/DS-Bot/pull/3281), [#3268](https://github.com/Fei-Craft/DS-Bot/pull/3268), [#3310](https://github.com/Fei-Craft/DS-Bot/pull/3310) | Group folders, plugin and browser cleanup, memory review, API lifecycle, and shared skill permissions. |
| Rendering | [#2582](https://github.com/Fei-Craft/DS-Bot/pull/2582), [#3174](https://github.com/Fei-Craft/DS-Bot/pull/3174), [#3160](https://github.com/Fei-Craft/DS-Bot/pull/3160) | Stable diff order and improvements to Markdown code-span and CJK URL handling. |

## Product boundaries

- The combined model picker, automatic quota probes, Local Agent Account Center,
  and Alpha provider catalog change the same routing and credential surfaces as
  MoMo API publishing, balance billing and local CLI profiles. Keep MoMo's model
  and sign-in interfaces. MoMo adapts the same-engine quota handling from #3628
  using its existing isolated CLI profiles. The owner can authorize a profile as a
  backup for the default account. Fresh conversations can use a signed-in backup
  when the default is cooling down or rejects the first request before starting
  work. The conversation then keeps that account for its part, including across
  restart. Explicit profiles remain fixed and a changed or removed backup uses
  the existing conversation recovery flow.
- The upstream Canvas/Reader workbench has its own document routes, file mounts
  and navigation lifecycle. Keep MoMo's preview and Library paths.
- Group `/new-part` changes part archiving, delivery locks and group read cursors.
  Keep the MoMo part lifecycle and existing per-conversation rotation.
- Cold delegated-work recovery in #3272 relies on a different scheduler and
  acknowledgment path. Keep MoMo’s existing handling of those deliveries.
- DS-Bot account sign-in, new remote transports, release channels, and the
  unified ViewCard touch MoMo's distribution, remote access, or product UI
  boundaries. The viewport and group dialog changes use existing MoMo carriers.
- Plugin-management tools in #3441 rework the plugin catalog, secret handling,
  and authorization bridge. Retain MoMo's plugin interface and existing checks.
- Mouse side-button navigation introduces separate history around workspace,
  mode and overlays. Retain MoMo's current navigation.
- Renderer changes in #3650 defer some components also used by MoMo's login,
  dictation and tool cards. MoMo's existing entry chunks are within the upstream
  first-load JavaScript budget and keep their current loading behavior.
- Android document attachments in #3330 depend on the mobile picker and its
  upload flow. The desktop integration does not change the mobile protocol.

## Verification

- The plugin suite passed 9,730 tests, with 10 skips. The desktop suite passed
  1,822 tests, with four skips. The Chromium suite passed 187 tests. The plugin
  and desktop builds and bundle freshness check passed, and lint reported
  warnings with no errors.
- The isolated DSH alpha.4 bench passed all 58 mock-model smoke steps. The
  macOS Electron smoke opened Bot and Agent modes, navigated from Library to
  the selected conversation, and opened the activity of a Bot replying in a
  group. It recorded zero renderer errors. These runs used temporary data.
- Updater regressions used loopback HTTP and HTTPS proxies for stalled headers,
  slow response bodies and caller cancellation. They did not install an update
  on a running desktop app.
