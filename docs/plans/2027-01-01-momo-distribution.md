# MoMo distribution

## Desktop and components

The desktop installer ships the Bot and Agent interfaces and the complete
MoMo Flow runtime. Flow is enabled by default per account and starts locally
when opened. The plugin center can disable, enable, uninstall and reinstall
Flow. A disabled or uninstalled profile keeps that preference after a desktop
update. A registered profile without a bundled or downloaded runtime can fetch
one when opened. The built-in runtime completes a pending first install without
resuming that download. The first visit to MoMo Go starts an install on Windows
x64 (Windows 10 build 19041 or later, WebView2).

Settings → Downloads and components uses the same main-process jobs as both
entry points. Pages subscribe to snapshots. Navigation detaches views. Only
an explicit cancel discards an unfinished transfer. A paused job waits for
the user. An interrupted job resumes at startup after rechecking the catalog.
Each component has a single transfer and separate activation history.
Independent components can run concurrently.

## Trust and updates

The release build embeds the HTTPS origin and a P-256 SPKI public key.
The single `/manifests/catalog.json` envelope binds the desktop and component
records to one snapshot. Its `signature` is base64 ECDSA P-256/SHA-256 in
IEEE P1363 format over the exact UTF-8 `payload` string. The payload holds
`schema: 1` and `artifacts`. A record identifies `id`, `version`, `build`,
`channel`, `platform`, `arch`, `minDesktop`, `path`, `size`, `sha256`,
`publishedAt` and `notes`. Runtime archives add `unpacked` and a `tree`
digest over sorted paths, sizes and file hashes. Go adds `goExecutable`.
Desktop installers add base64 SHA-512 for electron-updater.

The same catalog supplies the website, desktop rollback list, desktop update
check, manual download links and component manager. Stable clients see
stable versions. The alpha track accepts stable and prerelease versions.
Nightly clients receive their own builds and compatible stable assets.
A same-version component rebuild with a different tree and higher build
number is eligible for an update. The desktop carries the Flow archive's tree
digest and build number for comparison with the signed catalog. Windows and AppImage use the existing
installer flow with the signed whole-file checksum. macOS keeps its zip
verification, native signature check and staged swap. Debian packages use
the signed download URL.

## Disk layout and recovery

Only the main process resolves the catalog and asset paths. It uses the desktop
proxy settings and rejects redirects. A completed archive is reusable across
profiles of the same OS user after checking its hash. The main process checks
free space, resumes partial bytes by hash, validates Content-Range, and starts
at zero on a full response. Timeouts and transient failures have bounded retries.

Under the account's shell directory, `components/<id>/current.json` stores
the signed receipt for the active and last working directories. The installer
unpacks regular files and directories into an empty staging folder, checks
the file tree, moves the folder into place and atomically replaces the receipt.
A launch confirms the new runtime. A failed trial restores its predecessor.
A damaged confirmed runtime can also fall back to a verified predecessor
when offline. `pending.json` stores the interrupted action and byte identity.

Flow's projects, permissions, data and custom tools remain under their existing
account paths. Go provisions its known program files alongside existing settings.
Uninstall removes the account's managed runtime and matching legacy Go files.
The shared Flow files travel with the desktop installer and support offline
reinstallation. Downloads can also be reinstalled from the verified cache.
The host keeps the wake preference
and suppresses automatic startup of an explicitly removed Go installation.

The release builder applies the Flow adaptations to a disposable checkout.
The host supplies the distribution origin to FFmpeg, FFprobe and the built-in
local model catalog. The Flow package pins the digests used for these optional
assets. User-configured providers, imported extensions and the separate
multi-tenant site administrator's update channel follow their own settings.

See the [deployment and rollback guide](../../deploy/distribution/README.md).

## Local acceptance on 2027-01-01

The Windows x64 0.4.7 preview installer measured 378,462,885 bytes. A comparison
build using the previous embedded layout measured 605,787,169 bytes. This
compares two local packaging layouts. The separate Go 0.2.0 package measured
23,269,760 bytes. Flow 2.2.0 measured 227,576,827 bytes for Windows x64 and
227,740,555 bytes for Linux x64.

- An isolated Windows Electron window downloaded and embedded the native
  Go settings page, then reopened it with the download service offline.
  The test used the verified, previously compiled MoMo Go build. A migration
  check reused the old program directory and preserved audio preferences on
  uninstall.
- The plugin center and settings page shared a real Flow transfer across
  navigation, pause, resume, uninstall and reinstall. Chromium drove the
  Flow web interface against the actual service with an isolated folder picker.
  A new project saved a canvas with one text node. The server installed the
  Windows FFmpeg, FFprobe, ONNX Runtime and DirectML files from loopback.
- Windows and a Linux x64 container launched the downloaded Flow service
  and repeated the launch offline. The Linux distribution and host suites
  passed 19 checks. macOS and Debian feed selection ran against fixtures.
- A browser downloaded the Windows installer and matched SHA-256. An Electron
  updater with a simulated 0.4.6 host verified the 0.4.7 installer. The local
  packaging smoke check covered startup, mock chat, hide, restore and exit.
  Platform signing, the actual installer swap and native macOS and ARM64
  execution still need release-environment verification.
- Desktop tests passed 2,360 with 23 platform skips. All 69 browser tests
  passed. The plugin suite first reported 15,761 passes, 135 skips and 11
  failures. The workflow, phone and local-agent suites passed 324 tests
  with one skip when rerun with Git Bash. An interrupted full retry produced
  no final total. Lint and generated-client consistency passed.
- The Linux activation check exercised two releases, inherited assets,
  rejection of a stale catalog and a corrupted upload, and rollback. Caddy
  validated the sample site. Nginx syntax ran with a local HTTP listener in
  place of the production certificate paths.
