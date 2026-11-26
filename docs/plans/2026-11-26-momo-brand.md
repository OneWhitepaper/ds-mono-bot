# MoMo bot brand and private distribution

The repository owner requested a complete MoMo bot brand conversion on November 26, 2026. This authorizes changing the inherited DS Bot product design for this distribution. The upstream Apache-2.0 license, NOTICE, third-party product names and DSH plugin/runtime contracts remain intact.

## Product decisions

- Display name: **MoMo bot** in every locale. Repository: `OneWhitepaper/ds-mono-bot`.
- The dedicated session mode is **MoMo agent**, spelled the same in every locale. Use the shared MoMo mark and violet styling in the desktop mode, team entry points and native mobile UI. This is the product-facing name; DeepSeek Harness remains the engine. Keep existing session IDs, titles, workspaces, and storage/protocol keys. A saved default name of `DSH Agent` displays as `MoMo agent`.
- Original MoMo mark: two rounded arches and paired eyes, with a violet accent; use the same mark for desktop, web and mobile assets. Keep the existing interface layout and custom Bot identities.
- Disable inherited collection and upstream-feedback paths for this distribution, including previously enabled usage/error flags. Do not show a consent card soliciting permission to help another product. Keep a clear local privacy explanation; no fabricated MoMo collection service.
- Point updates, issue reporting and product links to the owner repository. Optional services requiring deployment must fail closed or be explicitly configured; retain required third-party model/auth endpoints and licensed attributions.
- Use a separate MoMo desktop app/package identity for new installs, with compatibility reads of legacy DS Bot app locations so existing teams stay available. Never change `~/.dsh`. Existing development data paths and saved Bot settings remain intact.
- Retain technical identifiers (`ds-bot` package/plugin/profile, storage keys, IPC and environment variables) where renaming would break interoperability or saved data. User-visible names and new install destinations use MoMo bot.
- The owner repository has no dev branch yet; initialize its local dev from the upgraded owner main, then implement on `chore/momo-brand`. Do not incorporate unrelated upstream changes.

## Implementation plan

### 1. Desktop identity and distribution

- [x] Update app product/package metadata, app ID, installer identifiers, defaults, menus/startup copy and update repository.
- [x] Preserve legacy data discovery and verify it using temporary directories only. New installs use `.momo-bot`; an existing legacy `locations.json` retains its original `dataDir` and `workspace`, without automatically creating a second team.
- [x] Update desktop checks for renamed artifacts and identity; run the app suite (764 passed, 3 skipped, 0 failed in the final sequential run).

### 2. Plugin UI and privacy

- [x] Rebrand client copy, locales, about/feedback links and default theme label without changing storage identifiers.
- [x] Disable inherited telemetry transport and notices, and block inherited DSH upload options through documented plugin APIs.
- [x] Test no-network behavior, including saved enabled settings and explicit flags.

### 3. Original assets and repository surfaces

- [x] Generate original SVG/PNG/ICO/tray/mobile marks from the MoMo design, including the Android notification vector.
- [x] Rebrand mobile/link/web entry points, active docs, release automation and owner links. Preserve historical changelogs and license attribution.
- [x] Rebuild generated client/office/link/start assets and verify the generated client is current.
- [x] Confirm the final app local plugin copy matches the generated bundles and current branding, privacy and update modules.

### 4. Verification and delivery

- [x] Run plugin tests, generated checks, lint, host mock smoke, desktop tests, and link/mobile tests. See [the validation record](../dev/momo-brand-validation.md) for counts and limitations.
- [x] Independently review branding coverage and no inherited reporting/update destinations. Fix the external mobile pairing-link dispatcher to accept both `momobot:` and legacy `dsbot:` links.
- [x] Build the macOS arm64 app and verify its identity, bundled licenses, ad-hoc signature and full isolated packaged runtime.
- [x] Launch the actual development desktop on its existing explicit directories and check the MoMo title, icon, UI and privacy notice state. No model requests or tests against user data. Retaining a legacy team does not authorize running both products against that team at the same time.
