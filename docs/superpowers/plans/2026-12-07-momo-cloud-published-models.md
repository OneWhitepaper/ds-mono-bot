# MoMo Cloud Published Models Implementation Plan

> **For agentic workers:** Implement and review each working slice independently. Start with a failing behavior test.

**Goal:** Let the New API administrator publish route-specific models for both MoMo desktop modes and ensure requests use the selected group, protocol, abilities and existing wallet settlement.

**Architecture:** New API stores an atomic published catalog alongside an independent draft. Catalog lookup and admission both use the account's existing group access and route capabilities. The desktop asks for the versioned view, registers stable managed model identifiers with the installed Harness's public settings API, and forwards the selected identity through its existing loopback and image bridges.

**Tech stack:** Go/Gin/GORM and React/Bun in `DS-MoMo-NewApi`; Electron/Node, MoMo's shared plugin and public Harness interfaces in this repo.

**Spec:** The design approved in this thread on 2026-12-07; existing boundaries in [MoMo Cloud account](../../plans/2026-12-04-momo-cloud-account.md) and [image generation](../../plans/2026-12-06-image-generation.md).

## Constraints and contract

- Keep the current New API account, device authorization, wallet, and ledger. Only the previously authenticated desktop relay takes the catalog path. A published option cannot grant groups or capabilities. Build on public Harness settings/session APIs, with no Harness patch or access to real profile data.
- `GET /api/desktop/models?catalog=2` advertises `catalog_version: 2` when curated, with `revision`, `models`, `image_models`, optional `default_model_id` and `default_image_model_id`. Without an active curated publication this request keeps the current v1 contract. V2 rows carry stable `id` and wire `model`, `name`, `api`, and optional safe `group` presentation plus existing capabilities. Image rows carry `supports_edits`. A successful empty catalog is authoritative.
- Scoped relay calls pass `X-MoMo-Catalog-ID`, `momo_catalog=2`, and the real wire model. The gateway removes its query marker before forwarding and rejects any marker-bearing request whose identity is lost. The typed request API names are `openai-completions`, `openai-responses`, `anthropic-messages`, `image-generation`, and `image-edit`; one image entry can allow both image operations. No automatic fallback from an unavailable, forbidden, or ambiguous selection. Legacy desktop requests only get an explicit compatibility match when a curated catalog is active.
- Root publishing API: GET/PATCH `/api/option/desktop_catalog`; POST `/api/option/desktop_catalog/{preview,publish,rollback}`. Protected by existing root browser-session authorization. Use revisions to prevent conflicting writes. Preview must not invoke a paid upstream. Publishing must validate route and capability identity against current configuration.
- Keep all existing uncommitted work. Verify locally with synthetic providers and isolated accounts; no live mutation, GitHub push, or release is part of the development pass.

---

### Task 1: Authoritative New API catalog and operations

**Files:** New `model/desktop_catalog.go`, `service/desktop_catalog.go`, `controller/desktop_catalog.go` and focused tests; extend `controller/desktop_auth.go` and `router/api-router.go`.

- [x] Test immutable IDs, draft versus live state, revision conflict, rollback, group visibility, exact capabilities, and disabled or removed entries.
- [x] Add validated catalog types and atomic option storage. Keep an empty published catalog distinct from no publication. Derive effective capabilities from current group routes. Wire catalog query and protected draft/preview/publish/rollback operations.
- [x] Run `go test ./model ./service ./controller ./router`; exercise fresh and existing option storage across supported database engines if available.

### Task 2: Bind relay admission before selecting or charging

**Files:** `middleware/desktop_auth.go` or a new catalog middleware, common HTTP/task-plugin/WS entry points, existing request channel constraints, and desktop relay integration tests.

- [x] Test same upstream model with two group prices; selected route must use the expected ledger group. Test missing/retired identity, endpoint mismatch, revocations, stale lists, and equivalent legacy candidates.
- [x] Apply the live resolver before model rate limits, affinity and plugin selection. Constrain initial selection and retries to verified candidates in the selected group. Make unsupported transports fail closed while curated. Cover JSON generation and multipart editing.
- [x] Run `go test ./controller ./middleware ./service ./router`. Verify ordinary API tokens keep their existing rules.

### Task 3: Connect desktop model identity without replacing the account bridge

**Files:** `app/src/momo-account.mjs`, `app/src/momo-account-relay.mjs`, plugin managed catalog, model picker and image settings, and corresponding Node tests.

- [x] Test legacy and v2 catalog parsing, same model under distinct routes, account switch, true empty catalog, retired references, JSON streaming, image fields and multipart requests.
- [x] Accept the new version, register stable local IDs through public Harness settings, resolve alias to wire model in the existing loopback proxy, and retain current image tools with route-aware forwarding. Preserve saved choices; require reselection when the previous route cannot be identified safely.
- [x] Build the generated client and run plugin unit tests, lint, asset freshness check, desktop tests, and the isolated Harness smoke bench.

### Task 4: Add the admin publishing workspace and run acceptance

**Files:** New API settings feature and its existing route/section registry, localization, and feature tests.

- [x] Test draft and published state, selection by purpose, defaults, permission preview and revision conflict.
- [x] Reuse New API form, table and dialog components. Implement import/edit, static validation and explicit publishing and rollback. Reuse existing channel evidence and test controls; keep local synthetic acceptance separate from paid upstream probes.
- [x] Run focused web tests, the TypeScript project check, both builds, and the native-to-server contract for both catalog versions. Test both modes' shared model code and run the isolated Harness smoke suite.

## Local verification — 2026-12-07

| Check | Result |
| --- | --- |
| New API backend | Model, service, middleware, controller, router, i18n and relay packages passed. Mock requests verified the selected group and wallet settlement, constrained retries, stale-route rejection, image generation and multipart editing, and rejected Responses WebSocket access once curated. |
| Storage | Catalog lifecycle and funded route tests passed on SQLite 3.50.4, MySQL 5.7.44, and PostgreSQL 9.6.24. Existing desktop account fresh and upgrade tests passed on all three engines. The catalog uses the existing options table. |
| Native desktop to New API | Legacy and published device authorization, catalog reads, stream deltas, single wallet settlement and sign-out passed against a local Go server with a synthetic upstream. |
| Desktop and plugin | 1,607 desktop and 9,392 plugin tests passed, with 4 and 11 skips respectively. The desktop build, generated client freshness check, plugin lint and all 58 pinned Harness smoke steps passed. |
| Website | 16 focused settings tests passed. The TypeScript project check and production frontend build passed. |

The settings interactions were covered by component tests. A full browser-to-Electron walkthrough with real provider accounts is pending. Text streaming and tool compatibility are administrator attestations backed by the current channel configuration; publishing does not run a paid probe. No production environment, account or GitHub branch was changed in this pass.

## Test-group rollout

The first live check must not switch production desktop users to a partial catalog. **Publish to pilot group** uses a separate snapshot of the saved draft. It applies only to authenticated devices whose account's primary group matches the selected group exactly. The route's billing group remains an independent permission and pricing check. The regular published catalog, or the legacy model list when none is published, remains active for everyone else. **End pilot** restores the regular source for the test accounts as well. Pause public publication and rollback while a pilot is active.

Prepare the candidate from the exact deployed backend and frontend source, preserving existing vision, image editing, and billing changes. Test the native flow with both catalog generations and the pilot; check that a non-participating account's model catalog and permissions remain the same before, during and after the pilot. Do not assign any regular account to the pilot group. Use the dedicated test account and short synthetic prompts or generated test images. Capture the settled ledger request ID, model, route group, capabilities observed and quota delta per attempted call; compare the sum of settled ledger rows with the wallet change and check that the regular account's wallet did not change. End the pilot and verify the test account cannot make calls through a pilot-only catalog ID.

Start with one small streaming/tool conversation plus one generation and one edit of the same synthetic image. Precheck the live price, limit the request and output counts, and keep automatic title, retry and fallback calls out of the paid acceptance runner. Only enable or record vision and reasoning after their specific routes pass capability verification. Use declared or measured capabilities per eligible route rather than marking a whole provider as supported.

Preflight on 2026-12-07 found no production pilot group or catalog publication. The isolated release candidate is `momo-catalog-pilot-20261207-cbcab53a1f`, built from the exact live image-edit source revision plus only the catalog change. The source patch was replayed on a clean export and reproduced the staged files. The composed source passed six public/legacy lifecycle cases across SQLite 3.50.4, MySQL 5.7.44, and PostgreSQL 9.6.24. Native sign-in and streaming passed under legacy, published, and pilot catalogs. The release scripts pin the current backend and frontend hashes and keep a read-only SQLite backup separate from application rollback. The production price for the selected `gpt-image-2` route was US$0.09 per result at preflight; recheck before any paid acceptance.

On 2026-12-07, the isolated candidate became the running New API release (`v1.0.0-rc.52+momo-catalog-pilot.20261207.cbcab53a1f`). The activation verified the online SQLite backup, container health, HTTPS, access controls, frontend, pricing, payment settings and callback. It did not publish a catalog.

The real `deepseek-v4.1-flash` preflight on `default` (channel 5) returned SSE with a function call and a completion marker. New API request `202612071000155606135538268d9d6ENCCjVAI` used 277 input and 34 output tokens; settlement was 577 units (US$0.001154), matching the wallet's decrease from 125,000 to 124,423 units before the unused credit was removed.

Production pilot revision 2 was published only to `momo-desktop-catalog-qa`. The QA device received one text and one image model with both intended defaults, while a separate zero-balance account returned the same legacy text/protocol and image entries before, during, and after the pilot. The server logs confirm these three requests used catalog revision 2:

| Operation | Route and channel | Request ID | Wallet units |
| --- | --- | --- | ---: |
| DeepSeek streaming tool call | `default`, 5 | `202612071024287251726788268d9d6ttbjKiUP` | 325 |
| GPT image generation | `GPT-生图`, 4 | `202612071024431085169838268d9d6ktkAib1j` | 45,000 |
| GPT reference image edit | `GPT-生图`, 4 | `202612071025399686189338268d9d6tzBVoiNq` | 45,000 |

Both PNGs decoded at 1536×1024. The generated cube was blue; the reference edit changed it to green and preserved the background and composition. The three pilot ledger entries matched the device wallet's exact drop from 124,423 to 34,098 units. With the preflight, the total was 90,902 units (US$0.181804), within the approved US$0.25 budget. The control account incurred no charges.

After ending the pilot, the device returned to the legacy catalog and both the local relay and New API returned HTTP 403 for the stale catalog route, with no additional charge. Restored the empty draft and original group ratios, recovered 34,098 residual pilot units as well as 124,423 unused preflight units, and verified all three QA accounts were back in the default group with zero balances and no active sessions. Consumption records remain. The live service and rollback database backup were verified again. The live calls ran through the native MoMo account and relay code without a full Bot or Agent UI walkthrough, and did not exercise vision or reasoning controls.
