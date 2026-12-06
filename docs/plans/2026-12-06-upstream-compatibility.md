# MoMo upstream compatibility, 2026-12-06

Upgrade the current MoMo work in two independently checkable stages:

1. Pin the published DeepSeek Harness `0.2.3-alpha.4` packages (`da0d9842537f4ce472691d53ad9467eaa5a0b0a8`) in the desktop, engine, test install and containers. Use only public plugin and profile boot APIs. Check session creation, reopening, restart recovery, native Agent replies, model selection and the Computer Use helper configuration. Run the app and Bot suites, builds, generated bundle check, lint and isolated mock smoke on the new engine before merging the Bot release.
2. Integrate the official DS-Bot `v0.4.7` tag (`75ad7f7bd45573c1ed2c9b58dcd41f790c9eb104`). Retain the alpha.4 lock and review the complete source delta from the previously integrated `v0.4.3` plus development changes through `c53ed112fc3f`. Keep MoMo account and billing, two modes, the native Agent transcript, the Bot multi-conversation sidebar, the team Inbox, scheduled and background work, independent branded helper, appearance and workflow learning. Resolve behavior conflicts by reconciling the design and tests; rebuild generated assets from the merged source. Re-run both suites and the smoke bench; add browser coverage if the browser host changed.

Use an isolated checkout and disposable profiles with the scripted model. Keep the original development checkout and app data intact. The Bot tag's bundled `0.2.2-rc.5` is not the MoMo engine target. No deployment, release or GitHub push is required for these stages.

## Harness API compatibility

- Start new side conversations from their main conversation; leave already-saved nested side conversations readable. DSH alpha.4 rejects new side-to-side forks.
- Keep the Classic message feedback result stable when DSH rejects a missing Session through its public Remote error instead of returning it in the result.
- The desktop keeps DSH's default block on explicit system-wide keyboard and mouse. The signed MoMo helper and per-Bot application and foreground rules are unchanged.

## Verification

Before the upgrade the captured MoMo work passed 7,983 Bot tests (7 skipped) and 1,389 desktop tests (3 skipped), with no failures. Its local checkpoint is `c06b9e050` on the upgrade branch, based on MoMo main `8c0114352`.

### Stage 1 acceptance

- The pinned alpha.4 packages installed from the regenerated desktop, plugin, and test lockfiles. The packaged runtime version uses the same pin.
- Bot suite: 7,985 passed, 6 skipped, zero failures. Desktop suite: 1,389 passed, 3 skipped, zero failures. Both builds, the generated client check, and Bot lint passed.
- The published alpha.4 CLI completed all 58 mock smoke steps. The native MoMo Electron window started using a separate temporary profile and loopback mock, loaded the Bot view, and quit cleanly.
- Coverage includes public Session APIs for new and restored sessions, Classic feedback and side sessions, and the existing independent Computer Use helper configuration. No live model, permissions prompt, or personal profile was used.
