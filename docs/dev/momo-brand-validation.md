# MoMo bot brand validation

Validation date: November 26, 2026. Branch: `chore/momo-brand`. These results describe the local MoMo brand conversion; this record does not establish that native installers have passed on every supported platform.

## Environment and scope

- macOS on Apple Silicon, Node.js 24.22.3, Electron 44.11.5, DeepSeek Harness 0.2.3-alpha.2.
- Automated host checks use the scripted mock model and isolated bench or temporary data directories. They do not target the development team's data or personal `~/.dsh`.
- Existing plugin/profile/IPC/storage contracts remain compatible. Product UI, installer identity, original graphics, privacy policy and release destinations use MoMo bot.

## Automated results

| Check | Command or entry point | Result | Evidence |
| --- | --- | --- | --- |
| Plugin unit/integration suite | `npm test` in `ds-bot/` | 5,043 passed, 4 skipped, 0 failed; 5,047 total | `/tmp/momo-plugin-final.log` |
| Generated client consistency | `node scripts/build-client.mjs --check` in `ds-bot/` | Exit 0; final lightweight check repeated successfully | `/tmp/momo-client-check-final.log` |
| Plugin lint | `npm run lint` in `ds-bot/` | Exit 0; existing warnings remain, no errors | `/tmp/momo-lint-final.log` |
| Browser integration suite | `npm run test:browser` in `ds-bot/` | 64 passed, 0 failed; real Chromium | `/tmp/momo-browser-tests.log` |
| Host mock smoke | Isolated bench and `dev/smoke.mjs` | All 58 steps passed; wrapper exited 0 and stopped its bench in cleanup | `/tmp/momo-smoke.log` |
| Desktop suite | `npm test` in `app/` | Final sequential run: 764 passed, 3 skipped, 0 failed; 767 total | `/tmp/momo-app-final-clean.log` |
| Mobile unit suite | `npm test` in `mobile/` | 153 passed, 0 failed | `/tmp/momo-mobile-tests-ready.log` |
| Mobile typecheck | `npm run typecheck` in `mobile/` | Exit 0 | `/tmp/momo-mobile-typecheck.log` |
| Link unit/integration suite | `npm test` in `link/` | 53 passed, 0 failed | `/tmp/momo-link-tests.log` |
| Runtime skill documentation | Maintenance skill tests after the final default-path updates | 9 passed, 0 failed | `/tmp/momo-maintenance-docs-final.log` |
| Release documentation | Release-note/README checks after the screenshot updates | 11 passed, 0 failed | `/tmp/momo-release-docs-final.log` |
| Plugin package manifest | npm pack dry run | 215 files; LICENSE, NOTICE and generated client/office/link bundles present | Integrator inspected the dry-run manifest; no npm publish |
| macOS arm64 package | `npm run pack -- --mac --arm64 --config.electronDist=<installed Electron dist>` in `app/` | Exit 0; bundle identity, source-matching LICENSE/NOTICE and strict deep ad-hoc signature verification passed | `/tmp/momo-pack-mac-final.log` |
| Packaged runtime | `node scripts/check-packed.mjs` in `app/`, with a temporary workspace | Exit 0; chat, sharp, Office, Playwright resolution, native helper preparation/retry, window hide/reopen and clean exit passed | `/tmp/momo-check-packed.log` |

An earlier desktop full run recorded one `BotViews` debounce persistence failure under concurrent load (763 passed, 3 skipped, 1 failed). Its independent file run passed 28/28, and the subsequent full sequential run passed with no failures. The final result above uses that complete rerun.

The first mobile run lacked the entire mobile dependency installation and failed seven test files during module resolution. After `npm ci --prefix mobile`, all 153 tests and TypeScript validation passed without a source workaround.

The temporary logs are local verification evidence and are not part of the repository or release artifacts.

## Branding and service review

- The desktop/web/mobile/tray graphics and Android notification vector use the same original MoMo double-arch and paired-eye geometry from `ds-bot/src/shared/brand.js`. Bot identities and saved custom avatars are retained.
- Both active READMEs use the current mock-team desktop screenshot at `docs/images/momo-desktop.png`; inherited DS Bot product screenshots are no longer embedded.
- The default theme displays MoMo and uses the MoMo violet palette while preserving saved `deepseek` theme/ink IDs. All eight interface locales retain the exact MoMo bot product name.
- The distribution supplies no telemetry collector endpoint, product tracking ID, daily collector timer or enableable upload preference. Saved consent and explicit legacy collection flags cannot restart reporting. The inherited consent prompt is absent. DSH session uploads are blocked through documented exclusions and telemetry hooks; the desktop Host also receives the disabling environment flags.
- Product updates, downloads, source links and manual issue reports refer to `OneWhitepaper/ds-mono-bot`. The private compatible `ds-bot` package is not published over the upstream npm package by the release workflow.
- Public relay, remote plugin catalog, OAuth client metadata and GitHub OAuth client defaults are empty. A saved inherited relay is blocked, and an old CIMD client is not silently reused. Optional service endpoints require explicit configuration. Required third-party model and authentication endpoints retain their own identities.
- `momobot:` pairing/chat links are generated; parsers retain legacy `dsbot:` compatibility. External mobile deep-link dispatch was corrected to recognize both pairing schemes, with tests rejecting unrelated or misleading hosts.
- Desktop/mobile application IDs use `io.github.onewhitepaper.momobot`. Installer names, Linux executable/desktop entries, Android native package imports and release artifact names are aligned. MoMo installers do not replace an installed DS Bot using its old package identity.

## Data continuity

New desktop installs use their own MoMo shell identity and default `.momo-bot` data location. When an old DS Bot `locations.json` identifies an existing team, the agreed migration behavior retains its original `dataDir` and `workspace`; it does not automatically duplicate that team. The original development team likewise continues using its explicitly configured data, workspace and shell directories.

A retained data directory remains one team. These checks do not establish that MoMo bot and the old product can run against that same team simultaneously; the existing team ownership/locking rules still apply.

## Final local checks

- [x] Confirm the app's local plugin copy after the final source refresh. All 215 packable plugin files match the current source byte for byte, including the final runtime skill documentation and NOTICE.
- [x] Finish packaged runtime acceptance. The macOS arm64 build has exited 0 at `app/dist-pack/mac-arm64/MoMo bot.app`. Its bundle name/executable are `MoMo bot`, its identifier is `io.github.onewhitepaper.momobot`, its LICENSE/NOTICE match the source, and strict deep ad-hoc signature verification passes. The full isolated packaged-runtime check also exits 0 and stops its mock app and model. After the final documentation refresh, all 213 shipped plugin files match source; package metadata matches after electron-builder's standard removal of development fields. The standalone archive's README is omitted from the desktop dependency bundle by the packager.
- [x] Open the final development desktop on its existing explicit data paths. The visible window reports the title `MoMo bot`, a complete document, a mounted root and MoMo branding; the old telemetry notice is absent. The Host's working directory remains the preserved development team profile. Validation inspected readiness and branding without printing chats or secrets or submitting test prompts to the actual team.

## Validation limits

- No native Android APK or iOS archive was built for this brand conversion, and no physical phone installation or native device pairing test was performed. Mobile results above are unit tests and TypeScript checks.
- Windows and Linux branded installers have not been built or run on real machines in this local validation. Their metadata/workflow consistency was reviewed; platform installation, upgrade, uninstall and OS permission behavior still require their release checks.
- The macOS arm64 package and its isolated runtime are verified. It is ad-hoc signed; no Developer ID signing or notarization was performed. The initial packaging command stalled downloading Electron; the successful build used the already installed matching Electron 44.11.5 distribution through electron-builder's `electronDist` option, without changing product source or build configuration.
- No MoMo-hosted relay, plugin catalog, OAuth registration or collection service was deployed. A deployment needing phone access or those optional OAuth/catalog flows must supply its own services and registrations.
- Product telemetry is disabled; requests intentionally sent to configured model providers, search/speech/OCR services, connectors, MCP servers or installed plugins still use those services. These local tests do not certify every third-party service.
- Source branding and local checks do not constitute a GitHub release, repository visibility change or npm publication.
