# Playwright worker lifecycle

The built-in interaction plugins use an isolated Playwright child per active Bot. The default browser provider remains read-only. Browser profiles, the desktop CDP bridge, approval and handoff cards, and the workspace roots used for file transfer stay with their existing MoMo owners.

The host mediates worker requests for approvals, current download and upload roots, and handoff. In desktop mode the worker attaches to the app's existing browser and the app retains its ownership of the pages. Outside desktop mode the worker runs the Bot's persistent Chromium context.

Closing or failure invalidates the worker's attached approval callbacks. The host waits for teardown before opening another worker for the Bot, then uses the existing browser endpoint or persistent profile. Worker logs include an error category and origin rather than raw Chromium output, page paths, or CDP addresses.

MoMo keeps its existing mount-managed idle and takeover behavior. Direct host handoff and resume remain synchronous, while script helpers forward the same operations to the host from the worker.
