# MoMo Flow desktop plugin

The desktop installer includes MoMo Flow and enables its navigation button just
below Library by default. Opening the panel starts the local workspace, including
on an offline first launch. Switching panels detaches its view so the current
canvas and in-flight work survive a visit to chat. Disabling Flow stops its
service and hides its navigation entry. The plugin remains in Installed, where
the user can enable it again. Uninstall removes the registration and any
separately installed runtime while preserving projects and settings. Discover
can reinstall Flow from the desktop bundle. The disabled and uninstalled
choices are saved per MoMo account and carried across desktop upgrades.

## Distribution

Build the pinned MIT-licensed application from the `plugins/Toonflow-app` Git
submodule (fetch the exact commit if absent), using the matching
Bun executable on the target OS and architecture. Ship the web app, server,
nodes, tools, extensions, panels, MCP support and skills inside the installer
and in a platform-specific component archive. Include the upstream source archive, license and dependency
notices. Apply the patches and Vue components from `app/flow` to a disposable
checkout and use the same MoMo Flow icon as the desktop catalog. Fingerprint
the patches, components, logo, host and build script for reproducible rebuilds.
The [MoMo distribution service](2027-01-01-momo-distribution.md) publishes
compatible builds independently of the desktop installer. The plugin center
shows the package version and download size. The desktop settings page also
offers updates, repair and uninstall.

## Desktop account

The local home page opens directly, with the MoMo account in the sidebar and
settings. Only the local main frame can request the current display name,
username, wallet display value and connection state. The desktop account manager
owns authorization, refresh, logout and revocation. Match the issuer and user ID
before returning any details, including after asynchronous operations. Opening
the account action brings up the desktop account settings. A guest signing in
from Flow keeps the plugin enabled in a fresh account space. Projects, folder
grants, browser storage and provider settings stay scoped to each profile.

Ignore legacy channel credentials and provider scripts. Preserve them on disk
when saving unrelated settings. Custom providers use their own billing.
The local home page omits promotions, telemetry and the upstream login flow.
Public discovery and online provider catalogs load on request. Local plugin
management supports installation from files. Publishing and installing through
the upstream account require a separate service and are unavailable in Flow.

The desktop app owns installation, lifecycle and the native window on Windows,
macOS and Linux. The packaging hook prepares the native runtime for each build.
The server uses the desktop host mode for local CLI providers and browser tools.
An independent host entry imports Toonflow's exported application, platform,
MCP, browser, device connection, mobile-link and automation APIs. MoMo supplies the native desktop
runtime through an authenticated process bridge, including the folder picker,
file manager, save dialog and clipboard. Chromium handles
downloads, media, notifications and clipboard text and images. File copying
uses the upstream Windows and macOS implementation. Model services, optional
local assets and third-party integrations require their usual setup.

## Isolation and recovery

Keep the registration, port preference and project data under the account's
MoMo shell directory. Launch with a small environment and a loopback listener
for standalone mode. Prefer the previous port for origin storage, choosing a free port on
collision. Use a fresh in-memory session credential per launch, scoped to the
local service. Validate the service before attaching a sandboxed WebContentsView
in a dedicated Electron partition. Only the trusted MoMo window can request
lifecycle actions or supply the panel rectangle. The guest has its own origin,
storage and permissions. Credentials and child logs stay out of renderer state.
Folders chosen through the native picker retain their canonical paths per account.
The visible guest's main frame can invoke window controls.
On Windows the child also receives the machine-wide program folders, so canvas
import and browser tools can find an installed Edge or Chrome. Canvas import signs
in through a browser profile kept by Flow. It connects to the user's own Chrome or
Edge only when the user selects that option, accepts a warning about its scope and
allows the connection in the browser. For this the child receives the locations of
the two browser data folders, not the user's home folder. Flow skips closed browser
ports before requesting access. It opens and closes its own tab. If access fails,
Flow uses its own profile and says so.

Toonflow selects the startup mode from its own saved configuration. A confirmed
relaunch or device switch restarts the plugin process. Paired devices use
Toonflow's proxy on a fresh loopback origin with temporary browser storage.
Explicitly enabling multi-tenant hosting starts the upstream site on its selected
port. The plugin opens the administrator login in its own partition without a
native preload. Access to the site follows Toonflow's own authentication rules.

On navigation or reload discard stale placement requests. On service failure
close the view and present retry. On account change or exit close the view and
stop the process. Downloads are verified against the signed catalog before the
runtime is registered. The packaged runtime is checked for completeness.

An upgrade identifies bundled MoMo Flow 2.1.0 tools by file digest, including after
a restore or downgrade. Tools the user edited, removed or installed separately
stay as they are.

## Acceptance

Verify the first offline open, project creation, canvas editing, navigation
away and back, retry, stop, disable and re-enable, uninstall and offline
reinstall. Check that restart and upgrade preserve projects and user choices. Check zoomed
placement, hidden views, concurrent opens, closed windows and port collisions.
Run integration checks with disposable data and without provider credentials.
Check signed-out, connected, expired and offline states, balance refresh,
profile changes, and the account bridge boundary on device and site pages.
