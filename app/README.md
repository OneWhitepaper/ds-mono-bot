# MoMo bot desktop app

The Electron app for Windows, macOS and Linux. It installs a pinned DeepSeek Harness (DSH 0.2.3-alpha.4 prerelease) and the `ds-bot` plugin of this repository, boots its own DSH profile `ds-bot` through `@deepseek-ai/dsh/profile-boot`, and keeps its data in its own `DSH_HOME`. It never writes to `~/.dsh`. Its window loads MoMo bot's own frontend (`ui/dist`), served same-origin by the pure-host `dsbot-engine` bundle (`engine/`) without DSH Web's front end. The design is in [docs/plans/2026-10-16-desktop-app.md](../docs/plans/2026-10-16-desktop-app.md) and [docs/plans/2026-11-21-own-frontend.md](../docs/plans/2026-11-21-own-frontend.md).

## Run

Source runs need Node.js 24.22.3 or newer 24.x, or Node.js 26.13.1 or later. Packaged apps include their own runtime.

```sh
npm ci
node node_modules/electron/install.js   # when npm did not download Electron (no node_modules/electron/dist)
npm start                               # builds and synchronizes the plugin, builds ui/dist and starts the app
```

When GitHub downloads are slow, set `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` before the Electron download. Unset `ELECTRON_RUN_AS_NODE` before `npm start` if your terminal has it (terminals inside some Electron-based editors do): with it, Electron runs as plain Node and the app does not start. On macOS, unpackaged source runs with an isolated `DS_BOT_SHELL_DATA` directory automatically enable Chromium's mock keychain (`--use-mock-keychain`) so they neither prompt against nor overwrite an installed `MoMo bot.app`'s login keychain entry; ChatGPT sign-in fails closed while the mock keychain is active so credentials are never saved under the mock key. Packaged builds and default shell directories keep the real login keychain unless `--use-mock-keychain` is passed explicitly (as in the automated check scripts).

`npm run runtime` downloads the runtime payload (Python with the document libraries, a standalone Node, the Office skill assets) into `build/runtime`. On Linux, run it before `npm start`: the Host uses this plain Node to keep sharp's libvips out of Electron's process. On macOS and Windows the payload is optional for source runs; without it only the Office skills are unavailable. `beforePack` prepares the payload for every package.

npm installs `ds-bot` from `../ds-bot` as a copy of its package files (`install-links` in `.npmrc`), preserving the app's DSH dependency resolution. `npm start` builds the plugin and verifies this copy against the checkout before building the frontend. When stale, it packs the current source offline with lifecycle scripts disabled, verifies the staged package, and replaces only the app's plugin copy, preserving its installed dependencies. A failed verification restores the previous copy and stops startup. This leaves other packages, the app manifest and both npm lockfiles unchanged. Run `npm ci` after changing package dependencies or CLI entries; those changes cannot use the source-only refresh. Packaging also verifies source parity. The app's direct dependencies pin DSH packages to 0.2.3-alpha.4, and its `overrides` pins Cordis to 4.2.0-alpha.3; the committed lockfile keeps transitive prerelease versions reproducible.

| Variable | What it sets | Default |
|---|---|---|
| `DS_BOT_HOME` | The data location: the `DSH_HOME` of the app. When it is set, the app asks nothing at its first start and imports nothing | The folder chosen at the first start |
| `DS_BOT_WORKSPACE` | With `DS_BOT_HOME`: the team workspace | `bot/workspace` in the data location |
| `DS_BOT_SHELL_DATA` | The app's own data (window, Chromium storage, the Bot browsers' logins, `locations.json`) | Electron's `userData` (Windows: `%APPDATA%\MoMo bot`; macOS: `~/Library/Application Support/MoMo bot`) |
| `DS_BOT_UPDATE_URL` | Windows and a Linux AppImage: a folder URL with `latest.yml` / `latest-linux.yml` and the installer. macOS and a Linux deb: a URL returning a JSON list like GitHub's `releases` API; a release counts only when this machine's package is attached (macOS in-place updates also require `SHA256SUMS.txt`). Prereleases count only for prerelease installs (see [Updates](#updates)). With `DS_BOT_HOME`, the app checks only when this is set | The newest GitHub release |

Existing installations keep their shell data, browser logins and saved locations in place. New installations use the MoMo bot directory. A saved team workspace keeps its path; only a new workspace defaults to `~/MoMo bot`.

## Run from source (Windows)

From the repository root, run in PowerShell (Node.js 24.22.3 or newer 24.x, or Node.js 26.13.1 or later, and npm required):

```powershell
.\start.ps1
```

The launcher builds the plugin, installs dependencies when they change, refreshes the app's copy of the plugin when its source changes, and starts the desktop app. The first run downloads dependencies and Electron; later runs reuse them. Configure real model providers in the app's Settings.

Data persists across starts under the gitignored `.ds-bot-local/` in the repository: `data/` holds profiles, model settings, credentials, Bots and chats; `workspace` holds the Bots' files; `shell/` holds window and browser storage. The launcher does not clear these folders or import another team's data. Back up this directory before removing the checkout. Close the app before updating dependencies or launching changed source.

Use `.\start.ps1 -DataRoot <folder>` for a different data root (relative paths are resolved against the repository root). The launcher always uses `data/`, `workspace` and `shell/` inside that root. It does not use the installed app's data or the user's `~/.dsh`. `-PrepareOnly` installs and builds without opening a window. If script execution is blocked, use `pwsh -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`; this applies only to that process.

## First start and import

At its first start the app uses the default data location (`~/.momo-bot`) and team workspace (`~/MoMo bot`) without asking, and keeps them in `locations.json` in its own data. The start window says where the data goes and how much room the drive has, with 「换个位置…」: the system folder picker opens only on that click, and the one folder picked gives the root (`src/place.mjs`, the rule of the Windows onboarding note): the folder itself when it is new or empty, otherwise `MoMo bot` inside it, as inside a drive; the data goes to `<root>/data` and the Bots' files to `<root>/workspace`. A root the app added is confirmed on a card; a place without write access, inside OneDrive, inside the user's DSH data or inside the program folder is refused with the reason. The start then begins again in the new folder, and the folders this start made at the default place go away. Once a team has been copied in, the line goes, and the data moves through Settings. The offer to copy a team is still a dialog. Neither folder may be inside the other or inside the user's DSH data.

Both change later in MoMo bot's Settings > General > Locations. The plugin moves the team workspace and tells the app, which writes it into `locations.json`. The app names the user's DSH data to the plugin (`DS_BOT_USER_DSH_HOME`), so that neither the team workspace nor a Bot's folder can be set there. The data location moves through the app (`src/move-data.mjs`): the new folder must be empty or new and apart from the old data, the team workspace, the user's DSH data and the program folder. The app stops the Host, copies the data (without the team's lock) into a staging folder beside the new one, renames it to the new folder once it is whole, writes `locations.json` and starts again. A failed or interrupted copy leaves the old location in use and removes the staging folder; the old folder always stays. A run on throwaway folders (`DS_BOT_HOME`) keeps its data location.

When the user's DSH (`DSH_HOME`, else `~/.dsh`) has a Bot team, the app offers to copy it (`src/import.mjs`). It only reads there. Before the copy it checks that no running DSH holds the team and that no chat is in a newer session format than the pinned DSH reads. Then the pinned DSH reads each chat once: a newer DSH can write records that the pinned one refuses in the same format. It reads a throwaway copy in the data location, with a profile of its own (`import-check`: `dsh-base` and `dsh-web-app`, without `ds-bot`), and removes the copy afterwards. A chat that a newer DSH wrote stops the copy as a newer format does; a damaged one does not, since the user's DSH cannot read it either. Then the app starts the Host once on the new data location, so that DSH does not register the copied Sessions' folders as projects. The copy takes `bot/` (without its lock, turns in flight and workspace), every Session the team names, the attachments, `.credentials.yaml`, `.env`, the model rows of one profile's `cordis.patch.yml`, and the old team workspace's files, which go into the new folder without replacing a file there. `bot/imported.json` records it. At its next turn, each Bot and group moves on to a fresh part in the new folder.

The Sessions checked and copied include the current Session and saved parts of each Bot's background tasks. On startup, the app can also restore Sessions an earlier import missed if they are still in the original DSH home and their format is not newer than the app's pinned DSH. It does not overwrite existing Sessions.

The Host reads model settings and API keys the way DSH does: environment variables such as `DEEPSEEK_API_KEY`, and `.env` and `.credentials.yaml` in the data location. DSH keeps model provider settings in the profile's `cordis.patch.yml` and saved API keys in `.credentials.yaml`. [ChatGPT plan sign-in](../ds-bot/README.md#models) is separate: the desktop app encrypts the sign-in with OS-backed secure storage.

## The profile

The Host's profile `ds-bot` is in `profiles/ds-bot` in the data location. A new profile starts with these bundles:

| Bundle | What it adds |
|---|---|
| `@deepseek-ai/dsh-base` | DSH's shared core: models, Sessions, tools, settings, plugin management |
| `dsbot-engine` | Loopback transport, pure-host services, built-in agent presets, and the static server for `ui/dist` (no DSH Web front end) |
| `ds-bot` | The Bot team |
| `@deepseek-ai/dsh-experimental-voice-input-bundle` | Local SenseVoice / speech-to-text host service |

At every start the Host keeps the three core bundles (`dsh-base`, `dsbot-engine`, and `ds-bot`) at the head of the list. Voice input stays off when the user disables it. The other experimental bundles ship with the app and can be enabled in MoMo agent under **Plugins**. Machine settings go into the profile's `cordis.patch.yml`. A profile from an earlier build that lists `@deepseek-ai/dsh-web-app` is migrated automatically to `dsbot-engine`.

The desktop app draws the **MoMo agent** workspace alongside the Bot team. **Settings → General → Mode** switches between them. Both use the same pinned DeepSeek Harness engine.

## Check a change

`npm test` checks the composition of the profile, the import on throwaway folders, the first-run check on a chat with a record that the pinned DSH does not know, and that every package the app runs on is a dependency (see [Package](#package)). It also checks the window and the tray: the close hides the window, the tray opens it again, a window that is gone is built anew against the Host that runs, the application menu of macOS keeps its standard Quit (⌘Q), the launch URL of the Host is used once, and the update waits for a window that is hidden. The main process runs there with the Electron parts as test doubles (`test/helpers/`), so that no display, no DSH and no data of the user are needed.

`scripts/shot.mjs` starts the app on throwaway folders, saves a screenshot of its window, prints the page text, closes the window the way a user does (it hides, and the app goes on) and ends the app the way the tray's Quit ends it. Use the mock model of the plugin, `../ds-bot/dev/mock-llm.mjs` (`MOCK_PORT=<port> node ../ds-bot/dev/mock-llm.mjs`).

```sh
DS_BOT_HOME=<tmp>/home DS_BOT_SHELL_DATA=<tmp>/shell \
DEEPSEEK_BASE_URL=http://127.0.0.1:<port>/v1 DEEPSEEK_API_KEY=mock-key \
node scripts/shot.mjs <tmp>/shot.png 20
```

Never point `DS_BOT_HOME` at `~/.dsh` or at the data of an app that you use.

## Package

[electron-builder](https://www.electron.build/) packages the app with the settings in `electron-builder.yml`. Build on the platform that you package for: the native modules (`node-pty`, `sharp`, `koffi`) are taken from `node_modules` as npm installed them, not rebuilt. The LibreOffice engine packages that file previews start (`@deepseek-ai/libreoffice-kit-*`) ship as plain files in `resources/node_modules`, beside the asar: Electron cannot start a program from inside the asar, even an unpacked one (#679), and Node's lookup from the kit inside the asar finds them there.

```sh
npm run pack           # the app without an installer: dist-pack/win-unpacked/ (Windows), dist-pack/mac*/ (macOS), dist-pack/linux-unpacked/ (Linux)
npm run dist           # the installer: dist-pack/MoMo-Bot-<version>-win-x64.exe (Windows), a .zip (macOS), an .AppImage and a .deb (Linux)
npm run check-packed   # copies files that end in .asar, converts an image and a Word document with the packaged sharp and LibreOffice engine, starts the packaged app on throwaway folders with the mock model, chats once, closes it
```

macOS produces one zip per architecture. Build arm64 on an Apple chip Mac and x64 on an Intel Mac, or under Rosetta with an x64 Node that also ran `npm ci`. Do not cross-build: it packages native modules from `node_modules`; a combined build put 12 arm64-only native modules in its x64 app. `scripts/before-pack.mjs` stops a build whose architecture is not the one of the Node that runs it. The distribution uses Developer ID signatures and requires notarization before publication; an ad-hoc signature is insufficient for the independent computer-use helper. It ships as a zip. Move MoMo bot to Applications after extracting it. Local signed builds without a completed notarization ticket may still need **System Settings → Privacy & Security → Open Anyway**; do not disable Gatekeeper.

For a local signed package that is explicitly not for distribution, run `MOMO_SKIP_NOTARIZATION=1 npm run pack`. This warning-bearing opt-out skips notarization for both the helper and desktop app. For a release, create a **Team** App Store Connect API key and save a named Keychain profile, then build with that profile:

```sh
xcrun notarytool store-credentials momo-notary --key "$ASC_KEY_PATH" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" --team-id 7H3BA9HTRK
xcrun notarytool history --keychain-profile momo-notary --team-id 7H3BA9HTRK --output-format json
MOMO_NOTARY_PROFILE=momo-notary npm run dist
```

Use a Team API key for the MoMo developer team; `notarytool` requires its Issuer ID. Its local help says to omit `--issuer` for an Individual key. Keep the `.p8` file private, and do not put its contents in shell history, project files or chat. `notarytool history` is the safe check that the named profile can authenticate before starting a build.

### macOS computer-use helper

The standalone macOS desktop app ships **MoMo Computer Use.app**, built from `native/momo-computer-use/` by `scripts/build-computer-helper.mjs`. Its cat icon comes from `assets/icon.png`, its executable is `momo-computer-use`, and its bundle ID is `io.github.onewhitepaper.momocomputeruse`. The helper uses public AppKit, Accessibility, CoreGraphics and ScreenCaptureKit APIs and does not modify DSH. The desktop provider registers through DSH's public `installCua` API and receives its executable through the public `helperPath` configuration. DSH Desktop/Web plugin environments continue using their DSH provider.

The build requires a valid **Developer ID Application** identity. When more than one identity is available, select the MoMo distribution identity with `CSC_NAME`. The signed bundle is packaged at `Contents/Resources/momo-computer-use/MoMo Computer Use.app`, outside the asar, with its own signature. At runtime MoMo verifies its bundle identity, Developer ID signature, signing team and file contents before copying it into a private `computer-use/<content-hash>/MoMo Computer Use.app` directory outside the Electron bundle. Launch Services starts that independent application; the helper owns its macOS permission identity.

In **Settings → Tools → Computer use**, open the permission guide and manually add or enable **MoMo Computer Use** in macOS **Accessibility** and **Screen & System Audio Recording**. The program only opens settings and explains the steps; it cannot grant itself access. Missing permissions return a clear failure, and uncertain actions are not replayed automatically. Keep the same signing team, bundle ID and compatible signing requirement across releases. These are prerequisites for permission continuity, not evidence that every macOS update will retain authorization: test an upgrade between two signed, notarized versions and repeat screenshot, window/AX reading, key and mouse input, and permission-denial checks.

The native socket authenticates the live peer with macOS audit tokens and Security.framework. It admits only the same signed MoMo executable when it is the direct Host child of the running, signed MoMo GUI. Standalone socket clients and the ad-hoc Electron app started by `npm start` fail closed; test permission-dependent computer use from a signed packaged MoMo app. This protects the helper from unrelated local processes, while code running inside MoMo or an approved DSH plugin remains trusted application code.

Native coordinate mouse input requires the observed window to remain at the same position and size and to be the foreground target. Background accessibility actions and process-directed keyboard operations remain available where the target app supports them; unsupported background pointer routes are refused. Screenshots use the selected window's point-to-pixel scale, omit window shadows, and reject a changed window. AX reads replace the app's current element snapshot; screenshots keep an independent coordinate observation. Cancellation and disconnect release held inputs, subject to ordinary process-kill limits.

`npm run check-packed` verifies the packaged helper identity, icon and Developer ID signature, tests preparation failure/retry, and queries its permission status from a throwaway runtime copy. Unit tests do not grant permissions or prove real input worked. The arm64 0.3.10 desktop app and helper completed Apple notarization on November 29, 2026. Both passed `stapler validate`, strict signature verification and Gatekeeper assessment as `Notarized Developer ID`; the signed package also passed `check-packed`. Manual permission-dependent and upgrade validation remain pending.

`check-packed` takes another executable as its first argument, and a file for a screenshot of the window as its second. It runs an app that lies inside this checkout from a copy in its throwaway folder: from inside the checkout, Node would find a module that the package left out in the checkout's own `node_modules`.

electron-builder packs only the packages that it finds through `dependencies` and `optionalDependencies`. The DSH packages ask for many packages as peers, which npm installs but electron-builder would leave out, so `package.json` lists them as dependencies. `npm test` fails when one is missing and names it.

The Windows installer installs for the current user only, without administrator rights, by default into `%LOCALAPPDATA%\Programs\MoMo bot` (`build/installer.nsh` skips the page that asks for all users or only for the current one). The uninstaller removes the program and keeps the data location and the app's own data. CI builds the Windows installer on every pull request, checks the packaged app, then installs it, checks the installed app and uninstalls it. For a change to `app/` or the workflows, it also updates the installed app before the uninstall (see [Updates](#updates)).

Linux gets one AppImage for every distribution with glibc 2.28 or newer — it updates itself and needs no per-distribution packages — and a deb for Debian/Ubuntu, built in the same `npm run dist`. Hosts with an older glibc (CentOS 7, glibc 2.17) fail to load DSH's `libghostty-vt.so`; [`docker/`](../docker/) is the fallback there. An AppImage mounts through FUSE 2 (`libfuse2t64` on Ubuntu 24.04+/Debian 13+, `libfuse2` on Ubuntu 22.04, `fuse-libs` on Fedora, `fuse2` on Arch; `--appimage-extract-and-run` works without it). Ubuntu 24.04 and later restrict the unprivileged user namespaces that Chromium's sandbox needs, so an AppImage can refuse to start there ("The SUID sandbox helper binary was found, but is not configured correctly"): the deb does not have this problem, since its post-install sets `chrome-sandbox` up (electron-builder 26 also writes an AppArmor profile). The binary and the deb's menu entry are `momobot` (`executableName`); the deb installs into `/opt/MoMo bot`. CI builds the Linux packages on every pull request, checks the AppImage's self-update on a throwaway copy, and installs, checks, update-checks and removes the deb.

## Updates

The installed app on Windows updates itself with electron-updater (`src/updates.mjs`), and so does an AppImage on Linux (`APPIMAGE` is set then). At its start and every 4 hours it reads `latest.yml` (Windows) or `latest-linux.yml` (AppImage) of the newest GitHub release, which names the installer and its sha512. It downloads that installer in the background and checks its sha512. When the download is done, a dialog on the team window asks whether to restart now (a download that is done during the start waits for the team window): then the app stops its Host and runs the installer, which opens the app again. Otherwise the installer runs when the app quits.

Before a Windows silent update replaces the program files, the installer tries to save the previous copy under `%LOCALAPPDATA%\dsbot-updater\rollback`. If it cannot save the copy (for example, if disk space is low), the update continues without it. If Windows restarts during the update and DS Bot no longer opens, rerun the installer from the [official release page](https://github.com/Fei-Craft/DS-Bot/releases). To revert instead when a rollback copy is available, wait until no installer is running, move the incomplete program folder aside, and copy the contents of `rollback` into the former program folder (normally `%LOCALAPPDATA%\Programs\DS Bot`). Do not overwrite your data or workspace folders. The installer removes the rollback copy once installation completes.

The checks start before the Host (after a first start's import), so that a version whose Host does not start can still update. When the start fails, the start window shows its failure page, and the app waits up to 15 seconds for the newest check. When it found a newer version, a box on the failure page says so; after the box the app waits for the download, then installs it and opens again, unless the user has tried again meanwhile. For a read-only/translocated macOS install or a Linux deb, the release page opens after the box instead.

On macOS, a packaged app running from a writable, non-translocated `.app` bundle updates itself (`src/mac-updater.mjs`) through the same `watchUpdates()` flow as Windows and Linux AppImage: at start and every 4 hours it checks GitHub's releases, downloads the matching-architecture zip over HTTPS, verifies its SHA-256 against `SHA256SUMS.txt`, extracts with `/usr/bin/ditto -x -k --noqtn`, verifies `Info.plist` and `codesign --verify --deep --strict`, and atomically swaps the bundle on restart or quit via `NSFileManager.replaceItemAtURL`. When the bundle is read-only or running under App Translocation, macOS falls back to opening the release page. A Linux deb also opens the release page, waiting for the `linux-amd64` deb (Debian's name for x64). Stable installs ignore prereleases; prerelease installs can see them. `DS_BOT_UPDATE_URL` on macOS and for a deb points to a JSON list like the `releases` API response (HTTPS or loopback HTTP only for macOS self-updates).

On Windows and for an AppImage, `app-update.yml` tells the app where its releases are; `npm run dist` writes it from `publish` in `electron-builder.yml`, together with `latest.yml` / `latest-linux.yml` beside the installer (`npm run pack` writes neither). Neither command publishes. The release workflow (`.github/workflows/release.yml`) builds the packages when a release is published and attaches the Windows installer with its `.blockmap` and `latest.yml`, the AppImage with its `.blockmap`, the deb and `latest-linux.yml` to the release. The release tag is the version of `ds-bot`, and `npm test` checks that the app has the same version. The macOS release job builds each zip on a matching-architecture runner and attaches the zip alongside `SHA256SUMS.txt`.

On throwaway folders (`DS_BOT_HOME`) the app checks for updates only from `DS_BOT_UPDATE_URL`, and it never asks: the update waits until the app quits. `scripts/check-update.mjs` checks the update of a packaged app with such a feed:

```sh
npx electron-builder --publish never -c.extraMetadata.version=<next version> -c.directories.output=dist-next   # the feed
node scripts/check-update.mjs "dist-pack/win-unpacked/MoMo bot.exe" dist-next --kill   # Windows
node scripts/check-update.mjs "/Applications/MoMo bot.app/Contents/MacOS/MoMo bot" dist-next --kill   # macOS
node scripts/check-update.mjs ./dsbot.AppImage dist-next --kill                     # a Linux AppImage (latest-linux.yml)
```

It serves the feed folder, starts the app on throwaway folders and waits until the app has downloaded and verified the update. Then it ends the app the way the tray's Quit ends it, so that the app installs the update as it quits; with `--kill` it ends the app, so that nothing is installed. On your own machine use `--kill`: the installer would install into `%LOCALAPPDATA%\Programs\MoMo bot`, and macOS / AppImage replace themselves in place. CI runs it without `--kill` on its installed app, then checks that the installed version is the new one and that the updated app passes `check-packed` (and `codesign --verify --deep --strict` on macOS); for an AppImage it checks that the file is the new one.

For a Linux deb, pass the app executable and a version to mock a newer release:

```sh
node scripts/check-update.mjs "<app executable>" 99.0.0
```

The script serves a releases list with one release of that version that has this machine's package (the Mac's zip, or the `linux-amd64` deb), starts the app on throwaway folders with it, waits until the app logs the new version, and ends the app the way the tray's Quit ends it. It does not open a browser.

## The tray and quitting

The app builds a system tray icon on Windows, macOS and Linux (`src/shell.mjs`, `src/tray.mjs`); the icon is the MoMo cat (`assets/tray.*`, generated by `npm run icon`), with a monochrome version for the macOS menu bar. The menu holds "Open MoMo bot" and "Quit MoMo bot". Whether the icon is visible belongs to the desktop: on Linux, GNOME and KDE draw it only with a tray extension.

Closing the window hides it: the Host and the Bots go on working, and the Bot browsers' tabs stay. Starting the app again brings the window back, because the second copy hands itself to the one that runs. When the window is gone for good, the tray's Open builds a new one that talks to the Host that runs: it loads the Host's plain address, and the cookie of the first load still carries the session, so neither the launch token nor a second Host is needed.

No window closed ends the app once the team window is up; quitting uses the tray's Quit (or the macOS application menu's Quit / ⌘Q). Before the hand-off there is only the start window, and closing it quits. The first close asks once, because the app stays in the tray; the answer is kept in the app's own data (the `tray-close-acknowledged` file in its user data folder). A close during the first start's import or during a data move cancels that work, as it did before. An update that restarts the app, a data move that restarts it and the end of the operating system's session close the window for good; a failed start keeps the start window up as the recovery page.

The application menu of macOS keeps its standard Quit (`⌘Q`) alongside the tray's Quit, whether or not the tray is available, so both keyboard and menu-bar exit paths work as expected on macOS.

Without a tray (some Linux desktops have none), closing the window asks whether the app should end, and minimizes it when the answer is no: the window stays reachable, and the app does not vanish. This is the one exceptional path, and it is the only place where the app asks before it ends.

The launch URL of the Host is good for one use only. When the first load never came through (the window died while it loaded), no window carries the token again: the new window loads the Host's plain address, and the Host refuses it when the cookie is not there. Starting the app again then gives a new token.

`scripts/check-lifecycle.mjs` (`npm run check-lifecycle`) checks this in a real Electron with a fake Host: no DSH, no model, no data of the user. It keeps its data in `app/.dsh-test-tray-lifecycle` and removes it afterwards. It needs a desktop; the unit tests cover the same rules without one.

## Layout

| File | What it does |
|---|---|
| `src/main.mjs` | Main process: one instance, the start window and the team window, which loads the Host's loopback address as DSH Web does, and the sign-in page DSH opens, which goes to the system browser |
| `src/start/`, `src/start-window.mjs`, `src/start-frame.mjs`, `scripts/start-assets.mjs` | The start window (720 × 540, Mica on Windows 11, the vibrancy on macOS): the MoMo cat reacts as the real startup phases finish, cards morph in place, and the window grows to the team window's rectangle on hand-off |
| `src/shell.mjs`, `src/tray.mjs`, `src/background-notice.mjs` | The window and the tray: the window hides instead of closing, the tray opens it again and quits the app, and the one-time confirmation before the window hides |
| `src/update-prompt.mjs` | An update prompt that waits for the window to be shown again |
| `src/host-port.mjs` | The Host's port, kept between starts, since the page keeps its storage per address |
| `src/logs.mjs`, `src/downloads.mjs` | Rotating `main.log` (2 MB × 3 in userData) with key, token and home-path redaction; downloads folder lookup that falls back cleanly when the OS Downloads path is missing |
| `src/preload.cjs` | Hands the start page `dsBotStart`, MoMo bot's settings the data location and its move, and MoMo bot's Bot browsers their webview leases and cookie imports. On Windows and macOS it marks the page for the frameless window; on Windows it also sends the caption buttons the colors of the surface under them |
| `src/bot-browser.mjs`, `src/bot-views.mjs` | The Bot browsers' webviews and native views: only a leased one attaches, with fixed preferences; each Bot's logins stay on disk until the Bot is deleted; pages cannot reach the Host |
| `src/cookie-parse.mjs`, `src/cookie-import.mjs`, `src/browser-sources.mjs` | Browser login imports: parser (Cookie-Editor JSON, Netscape, Playwright storageState with `localStorage`, DevTools Copy as cURL, URL-scoped Cookie header), partition write with site filtering, session persistence, zero-network `localStorage` seeding, read-back and flush, and multi-browser profile discovery (live `DevToolsActivePort` CDP for Chrome/Edge 144+ Windows `v20`, macOS Keychain direct SQLite decryption, cloned `--profile-directory` CDP pipe, and Firefox/Zen SQLite); values never leave the main process |
| `src/window-frame.mjs`, `src/material.css`, `src/macos.css`, `src/windows.css`, `src/fonts.css` | The frameless window on Windows and macOS: the caption band with the system window controls over it; the stylesheet that lets the system material (Mica on Windows 11 22H2 and later, the sidebar vibrancy on macOS) through the sidebar; on macOS the room for the traffic lights; on Windows the opaque glass surfaces that keep ClearType text; and the font sheet that leaves CJK fallback to the OS |
| `src/host-process.mjs` | Starts the Host in the bundled plain Node on Linux, Electron's Node mode elsewhere, and owns its exit |
| `src/host.mjs` | The Host: boots the profile with `runProfile()` and reports the launch URL and the page injections; for the first-run check (`DS_BOT_CHECK`), the chats it cannot read |
| `src/profile.mjs`, `src/legacy.mjs` | The profiles: the app's own and the first-run check's, their bundles, creation and update, and the migration / encryption identity compatibility with earlier installs |
| `src/app-patch.mjs`, `src/office-patch.mjs`, `src/goal-patch.mjs`, `src/search-patch.mjs` | The app's profile overlays (passed through `patchFiles`): removes the legacy Web onboarding and goal overlays, wires the bundled Office runtime when present, and restores a working search provider when `web-search-auto` was disabled |
| `src/session-check.mjs` | Which chats the pinned DSH refuses because a newer DSH wrote them |
| `src/first-run.mjs` | The first start's places (the defaults, the saved ones, the folder picker of 「换个位置…」), its offer to import, and the texts of the data move |
| `src/place.mjs` | The place line of the start page (drive, free space) and the root rule of a picked folder |
| `src/import.mjs` | The import of a Bot team from the user's DSH |
| `src/move-data.mjs` | The move of the data location: which folders can take it, and the copy through a staging folder |
| `src/updates.mjs` | The self-updates (Windows installer, Linux AppImage) and the release-page checks (macOS, Linux deb) |
| `engine/` | The pure-host bundle `dsbot-engine`: loopback webserver, host services, built-in agent presets, host-only directory picker, and the static UI server for `ui/dist` |
| `test/` | `npm test`: the composition of the profile, the dependencies that the package needs, and the window and the tray (the main process runs there with the Electron parts as test doubles, in `test/helpers/`) |
| `ui/` | The desktop app's own frontend. React, built with Vite (`vite.config.js`) into `ui/dist` (automatically via `prestart` / `prepack` / `predist`). It draws the plugin's own Bot views from `../ds-bot/src/client/` and talks exclusively to `api/bot` and `api/bot/feed` |
| `assets/`, `scripts/assets/momo-cat-source.png` | `npm run icon` generates the desktop icon, installer icons, tray marks and legacy image fallback from the supplied purple cat tile. The startup and desktop interface use the shared complete animated cat; `node scripts/start-assets.mjs` generates the startup page's local image layers. |
| `electron-builder.yml`, `build/` | The package and the installers: app identity, files, icons, the Windows installer, the macOS zip and the Linux AppImage and deb |
| `scripts/check-packed.mjs` | `npm run check-packed`: the check of a packaged app |
| `scripts/check-update.mjs` | The check of a packaged app's update from a feed folder (Windows, AppImage) or a mocked release (macOS, deb) |
| `scripts/release-notes.mjs` | The release's `Download / 下载` table, `SHA256SUMS.txt` and the version-less package copies, run by the release workflow after every package is attached |
| `scripts/check-lifecycle.mjs` | `npm run check-lifecycle`: the check of the window and the tray in a real Electron, with a fake Host |

The Host installs plugins with the app's own pnpm (`node_modules/pnpm`).

Some files adapt code from DSH Desktop (MIT); see [NOTICE](../NOTICE).
