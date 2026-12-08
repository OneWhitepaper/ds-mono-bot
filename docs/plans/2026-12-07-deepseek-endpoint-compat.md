# DeepSeek native endpoint compatibility

The reported Agent turn failed with HTTP 404 before returning output. The built-in `deepseek-official` route used `https://api.deepseek.com`, saved in the user's editable provider settings. Its current Harness adapter uses Messages, whose shipped base is `https://api.deepseek.com/anthropic`. The old OpenAI base therefore sent the current protocol to the wrong path. A saved API key and a visible model do not validate that path.

MoMo normalizes the official HTTPS root and `/v1` base to `/anthropic` when saving the built-in DeepSeek route. In MoMo Desktop only, existing user-layer values receive the same idempotent migration through the public, revisioned settings service before catalog reads. The standalone plugin does not automatically migrate its host's DeepSeek settings. It does not rewrite credentials, model IDs, model capabilities, gateway origins, custom paths, environment variables, inherited settings or read-only windows. Custom OpenAI-compatible providers retain their chosen protocol and URL. A failed or conflicting migration does not prevent independent custom-route compatibility repair. No Harness files or adapters are patched.

HTTP 404 should identify an endpoint or model configuration problem in both chat modes and offer the model settings entry. The provider's technical message remains available in the existing details disclosure. This is independent of vision support: a request to a missing URL cannot demonstrate that a model does or does not accept images.

Verification uses isolated mock settings and local HTTP/SSE providers with synthetic credentials, including text and image input through the pinned native adapter. The user's existing conversation is inspected only through the desktop's credential-redacted diagnostics. No real provider billing is used. The first draft of the native test omitted an explicit Files upload-index path and may have created a synthetic cache entry in the default DSH index. The final test explicitly places both attachments and the upload index in its disposable temporary directory and passes on repeated runs. The default index contents were not inspected or deleted.

Verification on December 7, 2026:

- Endpoint/provider/native-adapter checks: 70 passed, including text and Flash image upload followed by SSE text deltas. The old endpoint reproduces HTTP 404 against the local provider.
- Plugin suite: 9,309 tests, 9,299 passed and 10 skipped, zero failures on the full rerun with concurrency 4. The default-concurrency run had one unchanged file-watcher deadline failure; that file passed all 26 checks in isolation and passed in the full rerun.
- Desktop suite: 1,603 tests, 1,599 passed and 4 skipped, zero failures. Both builds, generated-client freshness and lint passed; lint retains existing warnings.
- Isolated smoke: all 58 steps passed; both bench processes were stopped.
- The running desktop's endpoint was corrected through its Models UI and remained saved after reopening and reloading. Its renderer now shows the localized 404 explanation, and its model-settings button opens Models. No live conversation was retried or sent as a test.
