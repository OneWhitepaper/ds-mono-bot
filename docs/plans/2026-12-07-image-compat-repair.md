# Image compatibility repair — December 7, 2026

The reported desktop showed two MoMo Cloud rows, declined two independent outputs, and rejected an attached-image edit. These had distinct causes, plus a development deployment mismatch that prevented recent fixes from loading.

## Current runtime

The desktop resolves its Bot bundle through its own package manifest using the public Harness profile boot. `app/.npmrc` requires copied file dependencies for peer resolution, so `app/node_modules/ds-bot` can remain older than the workspace. The frontend imports workspace source directly. The installed backend still contained the previous single-output refusal even though the workspace budget had been expanded.

Development `npm start` now builds the plugin, checks every published file against the local dependency, refreshes that own dependency offline when stale, verifies parity, then builds the interface and starts Electron. Packaging retains its existing freshness guard. No Harness package is changed. A fixture actually boots `runProfile` with a changed, added, and removed plugin file to verify the loaded revision.

## Multiple independent images

The exact request “一次性生成两张跑车图，每张单独” did not pass the workspace intent parser because the prefix accepted “一次” but not “一次性”. The tool was absent for that request, leaving the model to repeat obsolete refusal text from history. Batch wording and product-image series are now admitted conservatively. Current system capability text states the requested ceiling, one provider call per independent image, and takes precedence over obsolete historical limits. Explicit narrowing such as “只要两张” reduces the ceiling. Counting cars or horses does not count separate output files.

The provider contract remains one image per invocation. Completed attachments are separate, persisted, and reusable. A failed or interrupted paid call is not silently retried; already completed outputs are retained. Questions, instructions about code, and capability checks cannot authorize image calls.

## Cloud provider ownership

A rotation checkpoint used to persist a new connection marker before updating the encrypted credential and provider profile. Interruption could leave the marker pointing to the new endpoint while the profile still held the previous endpoint. Later refresh removed the ownership proof and showed the former internal route as a second custom provider.

Rotation now retains bounded previous connection and credential-hash lineage until the update is complete. Existing orphans require the explicit account-page Reconnect action. The review dialog identifies only reserved loopback-shaped candidates. The previous profile and a secure credential reference are retained for Restore previous connection. Current credentials and revision are checked at mutation boundaries so external changes are preserved. Real custom providers remain separate and are labelled as custom APIs. Saved secrets never enter state or UI.

The actual development desktop completed this reversible reconnect and catalog refresh. Settings now shows one MoMo Cloud entry with 24 available models, alongside the existing custom DeepSeek API. The saved model selection and current Agent model were retained, and Restore previous connection remains available.

## Cloud image editing

The selected image model is `gpt-image-2.6-sunburst`. The Cloud catalog did not advertise edits for any of its six image models. Desktop capability parsing was accurate; the server intentionally restricted automatic edit support to official direct channels and explicit native Advanced Custom routes. A third-party OpenAI-compatible image gateway therefore had no way to declare verified editing support on an ordinary OpenAI channel.

New API now accepts exact upstream model IDs in `desktop_image_edit_models` on the existing channel settings. Its channel form reuses the shared MultiSelect and form controls. Alias resolution, the authorized image catalog, and edit routing use the same capability. Unknown gateways, passthrough bodies, and incompatible overrides remain excluded. The edit request forwards original reference bytes to `/v1/images/edits` and never substitutes text-to-image. The desktop message now distinguishes a Cloud route that has not enabled editing from a model that cannot edit.

The server repair was deployed with user approval as `v1.0.0-rc.52+momo-image-edit.20261207.5efc56fe9d`, using a 19-file patch on the existing production base `50e6caaace648e3f8cc3daa13ae693f67915bf31`. Unrelated local New API changes were excluded. A fresh database backup and independent application/configuration rollback were retained. Live health, HTTPS, protected endpoint authentication, and unchanged pricing were checked.

The existing image channel now declares the six exact upstream GPT Image model IDs listed in its official generation/edit documentation. Other channel settings and routing were preserved. The actual desktop refreshed the catalog and shows all six with editing support, including the selected `gpt-image-2.6-sunburst`. Documentation establishes declared support; paid acceptance of the selected route is tracked separately. No production paid image call is part of the mock acceptance.

An actual isolated Electron run also exposed a multipart runtime mismatch: its built-in FormData was treated as plain text by the proxy fetch implementation. The desktop now serializes the form with its own Response implementation, then forwards the resulting bytes and boundary header. The real proxy-transport regression verifies the original reference bytes, multipart fields, cancellation and absence of replay.

## Verification

Focused regressions cover Bot and Agent with native and program tool dispatch, old refusal history, independent outputs, product-image counts, original reference bytes, provider ownership interruption, reconnect/restore, and concurrent credential changes. New API integration exercises aliases, multipart, inline images, wallet settlement, and denial of unsupported routes on SQLite, MySQL, and PostgreSQL. Full desktop/plugin verification and isolated visual acceptance are recorded in the task handoff.

The full plugin suite passed 9,315 tests with 10 skips, and the app suite passed 1,604 tests with 4 skips. Build, lint, generated-client freshness, installed-plugin parity and the isolated 58-step smoke test passed. All smoke services were stopped.

Isolated Electron acceptance used mock chat and image endpoints with separate data. Bot and Agent each produced two independent persisted image cards; Agent also produced six independent outputs. Bot reused a generated image as an edit reference, preserving the source bytes. Reloading history made no image requests, capability questions made no image requests, and a generation-only Cloud model displayed an editing-route error without calling upstream. The isolated app and mock services were stopped; the real development desktop remains running.

## Real Cloud acceptance

The user approved a maximum of US$0.50 for two generated images and one reference edit. Through the existing signed-in desktop UI, a new Agent conversation used the configured `gpt-6.1-sol` chat route and the default `gpt-image-2.6-sunburst` image route. The exact Chinese batch wording produced two independent results: a red toy car in a white studio and a blue toy car on a night racetrack. Selecting **Use as reference** on the second result and requesting a morning background produced one edited image, preserving the car and view. All three results were distinct 1672×941 PNGs and were exported through the app's Save flow. Refreshing the renderer retained all three cards without resuming generation.

The account ledger recorded three image charges of US$0.09 and US$0.020272 for the actual chat/title/tool-selection calls. Wallet and cumulative usage changes both reconciled to US$0.290272, below the approved limit. No image request was retried. These calls exercised the real Agent model's tool selection and production Cloud route; the broader Bot/Agent and six-output matrix above used isolated mock services. Other Cloud image models were enabled according to the upstream's exact documented IDs and were not each billed for a real test.

## Parallel independent images

The image tools previously omitted the public `isConcurrencySafe` classifier. Harness therefore executed calls serially even when the model submitted multiple calls in one native step or concurrently through a program. Both existing tools now declare independent invocations safe to overlap. Current capability and tool guidance ask the model to submit independent prompts together, using `Promise.allSettled` in programs. No tool name, provider route, image API count, attachment format or billing integration changes. The ceiling remains the user-requested count, at most ten per message, with Harness's configured concurrency limit.

The execution service records live call identities before asynchronous validation. Reconstruction distinguishes another live call in this session/request from an unfinished historical attempt. Repeated-start, failed and unknown historical records continue to block paid work. A stable reread verifies the current user message while harmless sibling events arrive; new user input, turn completion, ownership changes and cancellation still revoke stale work. Reservations remain synchronous before provider dispatch.

Already dispatched successful siblings can finish after one fails, preserving their own attachments; failures stop new dispatch and never trigger replacement calls. Cancellation propagates to pending provider requests. These changes reuse native Harness and PTC scheduling and do not patch Harness.

Fresh integration fixtures hold every provider response until all 2, 6 or 10 requests have started, across native/PTC and Bot/Agent. Service coverage also exercises custom APIs, original-reference edit variants, overflow, duplicate identities, older interrupted calls, partial failure, cancellation and message changes during validation. These checks use isolated synthetic providers and incur no Cloud charges.

Parallel-image acceptance completed with 78 focused tests, including a delayed second-call permission/pre-execution check. Independent review reran 57 scheduler/service tests successfully. The final full plugin run passed 9,338 tests with 10 skips and zero failures; build, lint, generated-client freshness, installed-plugin parity and the 58-step smoke test passed. One earlier full run timed out in an unrelated filesystem-watch SSE test; its 26-test file and the subsequent full run both passed without source changes.

The smoke launcher first encountered an older local Harness source checkout, whose tools package lacked the pinned API. The successful isolated run used the already-installed, pinned official dsh CLI with its own test home instead. All smoke processes were stopped. No additional real Cloud image calls were made, and no GitHub commits, pushes or releases were created.
