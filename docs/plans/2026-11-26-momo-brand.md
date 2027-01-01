# MoMo bot brand and private distribution

The repository owner requested a complete MoMo bot brand conversion on November 26, 2026. This authorizes changing the inherited DS Bot product design for this distribution. The upstream Apache-2.0 license, NOTICE, third-party product names and DSH plugin/runtime contracts remain intact.

## Product decisions

- Display name: **MoMo bot** in every locale. Repository: `OneWhitepaper/ds-mono-bot`.
- The dedicated session mode is **MoMo agent**, spelled the same in every locale. Use the shared MoMo mark and violet styling in the desktop mode, team entry points and native mobile UI. This is the product-facing name; DeepSeek Harness remains the engine. Keep existing session IDs, titles, workspaces, and storage/protocol keys. A saved default name of `DSH Agent` displays as `MoMo agent`.
- The desktop interface uses the complete animated plush cat; its native app and installer icon keep the owner-supplied purple tile. The standalone plugin and mobile retain the original two-arch MoMo mark. Product marks stay separate from custom Bot identities.
- Disable inherited collection and upstream-feedback paths for this distribution, including previously enabled usage/error flags. Do not show a consent card soliciting permission to help another product. Keep a clear local privacy explanation; no fabricated MoMo collection service.
- Point updates, issue reporting and product links to the owner repository. Optional services requiring deployment must fail closed or be explicitly configured; retain required third-party model/auth endpoints and licensed attributions.
- Use a separate MoMo desktop app/package identity for new installs, with compatibility reads of legacy DS Bot app locations so existing teams stay available. Never change `~/.dsh`. Existing development data paths and saved Bot settings remain intact.
- Retain technical identifiers (`ds-bot` package/plugin/profile, storage keys, IPC and environment variables) where renaming would break interoperability or saved data. User-visible names and new install destinations use MoMo bot.
- On November 29, 2026, the owner approved an independent **MoMo Computer Use.app** for the standalone macOS desktop, using the supplied cat icon and bundle ID `io.github.onewhitepaper.momocomputeruse`. Its original Swift implementation uses public macOS APIs and DSH's public `installCua` provider registration and `helperPath`; never rename, re-sign or patch DSH's helper. DSH Desktop/Web plugin installations retain their DSH provider.
- The desktop separates Bot and Agent navigation: the Bot sidebar lists Bots and groups; ordinary Agent sessions live in MoMo agent mode, reached through the footer switch or session navigation. Keep the Agent entry in the standalone DSH plugin. In the Agent sidebar, display the team's default workspace as **MoMo default workspace** (**MoMo默认工作区** in Simplified Chinese), including legacy saved defaults named `DS Bot` or `DeepSeek Bot`. Apply this display alias only to the team's workspace ID; preserve custom workspace names, paths, IDs and session histories.
- The owner repository has no dev branch yet; initialize its local dev from the upgraded owner main, then implement on `chore/momo-brand`. Do not incorporate unrelated upstream changes.

## Desktop plush-cat refresh

- Use the provided artwork for the app, installer, start window and desktop interface. Derive a small monochrome cat for the macOS menu bar. Keep the original artwork in `app/scripts/assets/` so every variant can be rebuilt.
- The desktop default theme remains named MoMo. Give light mode a warm white canvas and a lavender sidebar; give dark mode plum surfaces and a lighter violet accent. Use the same theme tokens in MoMo bot, MoMo agent, the appearance picker, and the startup window. Other themes, accents, backgrounds, and motion preferences keep their existing controls.
- In an empty MoMo agent session, let the cat mark welcome the user above the workspace control. The mark gives a brief wave on hover when motion is enabled. Standard Bot conversations and custom Bot avatars retain their own presentation.
- The desktop keeps navigation in a fixed icon strip beside the independently collapsible conversation list. MoMo agent offers Conversations, Scheduled tasks, and Library. MoMo bot offers Conversations, Inbox, and Library. Both modes put the settings gear at the bottom of the strip and keep the cat pill for switching modes in the conversation footer. The gear menu includes Plugins.

## Animated MoMo cat Bot character

- Add **MoMo cat** (`momo-cat`) as the first selectable Bot character. Use the complete front view from the owner-supplied MoMo bot IP model sheet, retaining its actual plush perimeter, rounded cheeks, full lower body and violet face. Keep the complete sheet in `ds-bot/dev/assets/momo-cat-model-sheet.png`, the earlier app artwork in `ds-bot/dev/assets/momo-cat-source.png`, and the generated, self-contained artwork in `ds-bot/src/client/momo-cat-art.js` so the plugin and desktop share it. Do not stretch the app tile’s clipped left/bottom edges to approximate the missing body.
- Use the existing avatar state and CSS motion system for thinking, working, blinking and pointer feedback. The cat’s completion movement lifts and nods without nonuniform squashing, preserving its full body throughout the animation. Respect the quiet and lively motion settings and the operating system's reduced-motion preference; transcript avatars stay still.
- Give the rounder plush body a separate, overlapping fur tail layer that pivots at its attachment point. Tail motion follows activity states, with a gentle idle sway only for live avatars in lively mode; reduced effects stop continuous tail motion, and effects off or the operating system's reduced-motion preference stop it entirely.
- Use this same layered cat for the desktop product headings, MoMo agent team entry, both mode-return pills, About page and empty Agent welcome mark through the shared artwork provider. Normal and lively brand icons blink and gently sway only the tail at rest; quiet, reduced effects and the operating system's reduced-motion preference stop idle motion. Agent work changes its entry mark to the working state. Preserve image-URL artwork providers and the standalone plugin's original vector fallback.
- The loading and failure startup views use this same complete layered cat, with blinking and independent tail motion. Generate local image layers and SVG markup from the shared cat without relaxing the startup page's CSP. Preserve progress arcs, retry controls, and startup handoff; the handoff must not switch back to the purple app tile.
- At the owner's November 29 request, new teams use the animated MoMo cat (`momo-cat`, `violet`) for the default Chief. The existing setup-look backfill uses the same default only where a saved look is missing. Preserve explicitly saved character choices and uploaded photos; update the current Chief through the normal Bot avatar settings, without a blanket migration or editing DSH data files. Sidebar, header and chat marks share the stored Bot look.

## MoMo companions: bunny, bear and star

- At the owner's January 2 request, the plush companions from the MoMo website are Bot characters too: **MoMo bunny** (`momo-bunny`), **MoMo bear** (`momo-bear`) and **MoMo star** (`momo-star`), right after the cat in the character picker. The website shows each as one still picture, so `ds-bot/dev/momo-companions.py` cuts it into body, eyes and mouth and lays fur from the same picture over the places they come from. The sources stay in `ds-bot/dev/assets/`, the generated artwork in `ds-bot/src/shared/momo-companions-art.js`. The plugin is one file and carries the pictures as data URLs; the desktop build (`plushPictureFiles` in `app/vite.config.js`) writes each picture, the cat's too, to a file of its own, so they do not count as start code.
- The cat and the companions share one builder (`ds-bot/src/shared/plush.js`) and one set of motion rules. A mark with layered artwork carries `data-plush`, and the stylesheet moves every such mark the way it moved the cat; the tail rules simply find no tail on a companion. The live 3D layer stays with the flat characters, which have a model.
- A companion's mouth moves with its eyes. Its face is small and the mouth sits close between the eyes, so eyes that moved alone would run over it.
- Like the cat, a companion keeps the colors of its fur. The Bot color still sets its name, bubbles and the other places that use the ink.
- The form for a new Bot starts on a companion that the team does not have yet, then on any character but the cat, which stays with the Main Bot; Shuffle draws from the same characters. The form opens at its top, with the characters in view: the cursor waits in Name without scrolling to it. A Bot created without a choice (by a Main Bot, for example) still gets its character from its id, and no existing Bot changes its look.
- Mobile shares the character data, so the picker there offers the companions as well. Without a model, a character moves as a whole on the phone.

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
- [x] Build the earlier macOS arm64 development app and verify its identity, bundled licenses, ad-hoc signature and isolated packaged runtime. This historical check is not approval for formal distribution; the independent helper requires Developer ID signing and notarization.
- [x] Launch the actual development desktop on its existing explicit directories and check the MoMo title, icon, UI and privacy notice state. No model requests or tests against user data. Retaining a legacy team does not authorize running both products against that team at the same time.

### 5. Independent macOS computer-use identity

- [x] Implement original native application/window discovery, AX snapshots/actions/text selection, window screenshots, keyboard/mouse dispatch, cancellation and held-input cleanup with public macOS APIs. Add MoMo permission guidance and cat icon identity. Background coordinate mouse input may be refused; AX actions and keyboard support depend on the target app.
- [x] Add independent helper build/signature checks and a desktop provider connected through public DSH APIs. Verify the separately signed helper before copying it to a private content-hash directory outside the Electron app; never alter the user's DSH installation or its data.
- [x] Run native unit tests: 35 passed, 0 failed on November 29, 2026, including peer-identity rejection, kernel process-lifetime checks when `NSRunningApplication.launchDate` is absent, SIGTERM/SIGINT cleanup, optional response fields, AX snapshots and capture geometry. This does not prove permission-dependent real interaction.
- [x] Authenticate helper socket clients using the macOS audit token, signed peer and direct signed MoMo GUI parent; reject unsigned development Electron and unrelated processes before creating native operation context.
- [ ] Complete Developer ID signing verification of the final packaged build and notarization with confirmed Apple credentials. Notarization is not completed as of November 29, 2026.
- [ ] Have the user manually grant Accessibility and Screen Recording to MoMo Computer Use, then verify screenshots, AX/window reads, keyboard/mouse operation, denial/cancellation and reconnection.
- [ ] Verify authorization across an update between two signed, notarized helper versions. Keep the same Apple Developer signing team, bundle ID and compatible code requirement; do not promise permission persistence before this QA.
