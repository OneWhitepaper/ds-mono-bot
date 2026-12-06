# MoMo cloud account

Accepted by the requester on 2026-12-04. New API is the only account, model authorization, wallet and financial ledger authority. The desktop is a native public client. The requester subsequently authorized deployment, public registration and real-environment acceptance. Commits, pushes, merges and releases remain outside the current authorization.

## Constraints

- Preserve existing local reply/UI and New API pricing edits.
- Use public DSH settings/credentials/profile boot interfaces; never patch Harness.
- Hosted system-browser login preserves existing registration, MFA, Passkey and verification requirements. Do not copy the website's AGPL frontend into the desktop.
- Native PKCE S256 authorization codes are short-lived and single-use. Use an ephemeral IPv4 loopback callback, state and issuer checks; no embedded client secret.
- Cloud tokens remain in Electron main and encrypted system storage. Renderer receives safe account data only; DSH receives a random local proxy credential.
- Device session revocation invalidates both identity and inference grants. Wallet-only billing is server-enforced per device, independent of the website's global billing preference.
- Cloud identity does not imply cloud history sync. Local account data is isolated by issuer and stable user ID, with no implicit migration of guest data.
- BYOK and local CLI routes retain their own credentials and billing source. Automated tests use synthetic credentials and disposable data, never the user's DSH or desktop profile. Authorized live acceptance uses a dedicated account and isolated desktop directories; credentials must remain outside logs and source files.

## Interfaces

New API exposes `/api/desktop/authorize/start`, website-authenticated `/authorize/request` and `/authorize/approve`, native `/token` and `/revoke`, and scoped `/account`, `/models`, `/usage`. The hosted page is `/desktop/authorize?request_id=…`.

Code exchange accepts `client_id=momo-desktop`, `code`, `code_verifier`, exact `redirect_uri` and `grant_type=authorization_code`. Refresh uses `grant_type=refresh_token`. Tokens include separate native access, refresh, and session-bound relay credentials, expiry, issuer, user and session ID. Responses use the site's `{success,data}` envelope. The browser callback returns `code`, `state`, `iss`, or a cancellation error.

Main/host IPC uses `ds-bot:momo-account` and `ds-bot:momo-account-response`. Allowlisted methods: status, configure, sign-in, cancel, sign-out, models, usage, refresh, open, route (all prefixed `momo-account:`). Route credentials never pass through a renderer API. `momo-account:changed` carries safe status.

## Tasks

1. New API native device authentication, session/relay binding, scoped catalog/usage and wallet-only funding; focused security and database verification.
2. Hosted authorization screen using existing website login, explicit consent, safe return handling and locale support.
3. Electron native account store, browser PKCE callback, refresh/revoke, local streaming proxy, account profile isolation and lifecycle integration.
4. Shared Bot/Agent account settings, balance and bill display, managed provider synchronization and model selection.
5. Contract integration, mock end-to-end flows, source review, relevant project checks and disposable database matrix. Record missing environment requirements explicitly.

## Acceptance

Sign-in/register returns from website to desktop; refreshed grants and authorized models are automatic. Both modes use the same cloud wallet. Logout/revoke/expiry prevent further relay requests; account switches never bill or expose another account. Streaming/cancel works through the proxy without replay. Billing display reads the server ledger. Invalid redirects, PKCE/state/issuer mismatches, reuse, absent MFA, malicious local origins and refresh replay are denied. No secrets reach renderer, logs or URLs. Fresh/upgrade database migrations preserve existing data and remain repeatable.

## Implementation and compatibility

Bot and Agent use the same reasoning slider for MoMo Cloud. Each authorized model and protocol gets the levels New API can preserve across its candidate routes. New API resolves each route by channel, exact upstream model ID after alias mapping, and upstream wire protocol, using an administrator rule, valid model-list discovery, or a matching built-in capability in that order. An explicit empty rule keeps the route at Default. When no common level is confirmed, the model remains selectable and its picker shows Default without a slider. Resetting to Default omits the explicit effort override.

The account page can refresh the model catalog on demand. The desktop also rechecks from its normal state reads, including when the catalog is already populated, and backs off after failures. A catalog refresh updates both pickers when only reasoning levels change and keeps the existing model reference. When a cloud model has multiple protocols, a new selection prefers an available protocol with confirmed levels. The same preference applies when the Create Bot form or host chooses a catalog fallback, or when a Chief creates a Bot on its own model without a saved team default. Explicit Bot models and defaults keep their exact route. Existing conversations keep their selected protocol and can switch to an adjustable alternative from the model menu. The compact menu distinguishes a lookup in progress, a failed lookup, and an available route with no declared levels. If a saved level is no longer supported, MoMo resets the affected session selection before the next queued message uses it and keeps the model. When a refresh shows that the same slot now sends a different upstream level, MoMo resets active sessions and clears the saved Bot preference for that slot. A level that is only withdrawn remains saved on the Bot and applies again if it becomes available. Older inactive Agent sessions recorded only the slot, so they can validate whether the slot still exists but cannot distinguish a past mapping.

For native Anthropic Messages, the managed model applies `compat.forceAdaptiveThinking` only when the catalog declares it. This sends adaptive thinking and `output_config.effort` for the selected level. OpenAI Chat and Responses use their respective effort fields. The pinned DSH exposes one highest level slot: after intersecting the provider capabilities across fallback routes, the catalog prefers Ultra if it is common to all routes, otherwise it may still offer Max. MoMo uses the `max` slot to show and send whichever top level was advertised.

The Bot and Agent desktop account menus both open the existing MoMo account page for login, registration, balance, billing, and sign-out. Desktop model setup opens the same page. Settings has one account entry, and old desktop account links redirect there. The standalone Harness plugin keeps the upstream account slot and sign-in. Desktop users can still configure their existing providers and DeepSeek services. The model website address remains configurable; the confirmed production issuer is `https://39.107.37.149`.

The Bot welcome card distinguishes the desktop login from the model catalog: it offers sign-in only after signed-out or expired status is confirmed. A connected account can refresh an empty or failed catalog from the card, and the first Chief still waits for the user's model choice. The existing desktop state check retries failed or empty cloud catalogs with backoff. The account menus read the current local status without requesting it from the website.

Three managed connections expose the authorized OpenAI chat, OpenAI Responses and Anthropic Messages protocols. Media-only models and protocols without a Harness model-service route are outside this catalog. Unknown model limits and thinking levels are not guessed. Website passwords and cloud grants stay out of the renderer and DSH; DSH receives a random loopback relay credential. Billed requests have automatic retries disabled.

Managed routes have persisted provenance that binds their connection fields and local credential hash. Same-name existing providers or keys cause an explicit conflict before writes. A route or key replaced outside the account manager loses managed ownership and is preserved, including during sign-out. Website API Key management excludes device grants; Login sessions remains their revocation entry point.

First sign-in and sign-out restart the desktop into separate local account and guest spaces. Data, browser partitions and local ChatGPT credentials are isolated by canonical issuer and stable user ID. Existing guest data is retained without migration. Account workspaces are under the data root, outside the restored guest workspace.

## Desktop model visibility

New API can optionally restrict the desktop catalog to exact model IDs chosen in system model settings. The restriction is applied together with the existing account group and token rules, and checked by the relay before forwarding or charging. The default keeps the existing group rules. An enabled rule with no models allows no desktop model calls. Ordinary API keys have their own rules.

The account page offers one checkbox per authorized cloud model. The saved list is local to the connected issuer and user. “Show all models” also shows newly authorized models; a saved shortlist requires users to select new entries themselves. These preferences affect menus and settings search in both desktop modes without changing existing model references, explicit defaults, or billing. The desktop checks a ready cloud catalog about once a minute while active polling continues, and also supports a manual refresh.

The pickers group verified cloud routes under “MoMo Cloud” and show a model once even when multiple protocols support it. Users’ API connections are labeled “Custom API” with the provider name. Equal model IDs across those sources remain separate Harness routes. If a collapsed cloud model is current or the default, its existing protocol reference is kept when displaying its option. The first Bot can open the cloud checklist if every cloud model is hidden.

Settings → Models → Providers also shows one MoMo Cloud connection, with its own mark and one count per authorized model ID. Its summary and the account checklist identify model families from model metadata, independently of the transport. Unrecognized models stay visible under Other models. The row opens the account checklist; marking a model there only changes its visibility in the Agent and Bot pickers. Independent API connections retain their own rows, appearance and controls.

The 2026-12-05 follow-up passed 7,955 plugin tests, 1,381 desktop tests, all 58 pinned Harness mock smoke steps, and 136 tests for the New API model settings and desktop account frontend. New API backend tests, both frontend builds, the local server build, and isolated browser checks passed. Production was only read for catalog verification; the model visibility changes were not deployed.

## Verification record — 2026-12-04

The initial local verification below used synthetic network credentials and controlled model replies. Live deployment and acceptance are recorded separately below; local test success does not prove production model or billing behavior.

| Check | Command or scope | Result |
| --- | --- | --- |
| Desktop, latest rerun after live-integration fixes | `cd app && npm test` | 1,371 passed, 3 platform skips, 0 failures |
| Plugin, latest rerun after live-integration fixes | `cd ds-bot && npm test` | 7,931 passed, 7 platform skips, 0 failures |
| Plugin build and checks | `npm run build`; `node scripts/build-client.mjs --check`; `npm run lint` | Passed; existing lint warnings remain |
| Desktop build | `cd app && npm run build` | Passed; existing bundle warnings remain |
| New API web auth | `cd web && bun run test src/features/desktop-account src/features/auth src/lib/__tests__/api-auth-session.test.ts` | 14 files, 101 tests passed |
| New API web build | `cd web && bun x tsc -b && bun run build` | Passed; installed Bun 1.3.9 does not provide the project's `bun check -b`, so TypeScript's project build was used directly |
| New API web lint | `cd web && bun run lint`; scoped `oxlint -c .oxlintrc.json` on the account/auth/route changes | Account changes passed. Whole-site lint reports 147 existing errors in 87 untouched files; no error file is modified or new in the current working tree |
| New API backend | `go test ./controller ./service ./middleware ./model` with the optional native-client contract enabled | All four packages passed |
| Database matrix | `TEST_MYSQL_DSN=… TEST_POSTGRES_DSN=… go test ./controller -run '^TestDesktop' -count=1 -v` | SQLite 3.50.4, MySQL 8.4.13, PostgreSQL 16.16: fresh and upgrade, repeated migration, six cases passed |
| Cross-project contract | `MOMO_NATIVE_CLIENT_SCRIPT=<MoMo checkout>/app/test/helpers/momo-account-contract.mjs go test ./controller -run '^TestDesktopNativeClientContract$' -count=1 -v` | Passed |
| Current account group routing and billing | `TestDesktopAccountRoutingUsesCurrentPermittedGroupsAndSelectedGroupBilling`, followed by a fresh `go test ./controller ./service ./middleware ./model -count=1` with the native-client contract enabled | Passed; permitted named-group models, real routing/settlement helpers, selected-group multipliers, immediate ACL changes and ordinary-token isolation verified |
| Production request-ID compatibility | Native relay regressions and the cross-project contract using `common.RequestIdKey` | Eight header regression cases passed; `X-Oneapi-Request-Id` is exposed as normalized `x-request-id` for ledger reconciliation |
| Harness mock smoke | `CONTEXT_WINDOW=100000 CHECK_RATIO=0.45 DSH_HARNESS=<temporary pinned CLI launcher> dev/bench.sh momo-account-smoke 3198 8898 reset`, then `node dev/smoke.mjs momo-account-smoke 3198` | All 58 steps passed on packaged DSH 0.2.3-alpha.3 |
| Browser visual and interaction check | Isolated MoMo component with production settings CSS; built New API with synthetic auth/API replies | Desktop and 390px layouts passed; long labels, bill pagination, register redirect, explicit approve and cancel verified |
| Independent scoped review | Native lifecycle, profile isolation, managed-token boundaries, provider provenance | No remaining blocking findings |

The cross-project contract runs the actual Node native client against temporary Go HTTP endpoints. It covers browser callback and PKCE, refresh, model/account/usage queries, incremental relay output, one wallet debit and ledger row even with repeated settlement, unchanged global subscription preference, and logout rejection. The model handler is controlled; this contract alone does not verify production channel selection or protocol conversion. The separate live results follow below.

Real OS keychain storage, production channel/protocol behavior, wallet settlement and device revocation require separate live acceptance; they are not claimed by the synthetic tests.

Temporary database containers, smoke processes and fixture servers were stopped after verification. No user data, existing guest locations or unrelated pricing/reply changes were removed. Browser screenshots are outside the repository in the task's `momo-account-qa` visualization folder.

## Live deployment and acceptance — 2026-12-04

The website backend and frontend were deployed at the trusted HTTPS issuer `https://39.107.37.149`, initially with deployment build metadata `v1.0.0-rc.52+momo-account.20261204`. The later backend-only routing correction is active as `v1.0.0-rc.52+momo-account.20261204.r2`; the frontend and nginx configuration are unchanged by that correction. nginx serves the hosted authorization page through an exact `/desktop/authorize` SPA route. Artifact checksums, an isolated fresh-data candidate, public backend health, TLS validation and the authorization page's deployed frontend content passed. The r2 backend version and public TLS checks passed after activation.

The initial predeployment online SQLite backup is `/opt/new-api/backups/20261204T124731Z`; its integrity check passed. The backend-only r2 rollout has the additional backup `/opt/new-api/backups/20261204T131943Z`. The previous Docker image, frontend release and configuration are retained for rollback. An initial frontend readiness mismatch triggered automatic rollback, verified the old backend's recovery, and was corrected by waiting for nginx's new workers before retrying. The subsequent activation passed. Rollback does not automatically restore the database, so transactions created after deployment are preserved.

Public registration and password registration are enabled as requested. Existing email verification and Turnstile settings remain disabled. Browser acceptance created the dedicated account `momoqa261204a`, logged in through the ordinary website flow, and returned to the correct desktop consent page. The native driver subsequently obtained a connected device session. Its original access credential expired naturally at 2026-12-04 13:15:33 UTC; at 13:15:37 UTC the expired credential was rejected with 401 and refresh rotated successfully, restoring the connected state for the same user. The account still had 25,000 quota units and zero usage at that checkpoint.

Live catalog acceptance exposed a routing gap: a fresh account's own `default` group had no models, while another group that the account was permitted to use had models. The desktop grant retained an empty persisted group and therefore searched only `default`. The r2 backend correction marks only validated desktop device grants as account-scoped routing requests and derives the current eligible groups at each request: configured Auto priority, the account's own group, then sorted remaining permitted groups. Every group must still pass the current selectable-group ACL and group-ratio checks. The native and relay catalogs use this same routing context. Ordinary API tokens, their explicit Auto permission and limits, global Auto configuration, selected-channel pricing and settlement retain their existing behavior. The production catalog returned seven authorized OpenAI chat model entries after r2 activation.

The focused routing test reproduced the original empty-catalog and inference-denial failures before the marker was enabled, then passed with the correction. The real middleware, distributor, relay metadata, price helper, wallet preconsumption and settlement path charged controlled usage at group multipliers 3, 1 and 2: debits of 36, 12 and 24 quota units and matching ledger groups, totalling 72. It also verified that removing a permitted group or its ratio immediately removes catalog visibility and routing access, and that a forged desktop header cannot broaden an ordinary API token. The fresh four-package backend suite passed; a separate verbose native contract run explicitly passed PKCE, loopback callback, refresh, catalog, incremental streaming, one wallet debit/log and logout. Those calls used controlled upstream replies and do not establish production model behavior.

Isolated macOS development runs can explicitly select native encrypted credential storage with `DS_BOT_NATIVE_KEYCHAIN=1`; ordinary disposable runs still default to the mock keychain. Native encrypted grant storage was verified with mode `0600`. In the actual isolated desktop, successful browser sign-in automatically relaunched MoMo into the same account, retaining that account's Bot and Agent history. A fresh desktop account manager uses the confirmed production issuer in memory when secure storage is empty; saved issuers are retained and unavailable or corrupt storage is not silently replaced.

| Live check | Observed result |
| --- | --- |
| Bot and Agent cloud use | The Bot's first greeting and an ordinary Bot message passed, including a direct-network retest; two short Agent answers passed using the cloud account route |
| Incremental native relay | A real `gpt-6.1-terra` request limited to 64 output tokens produced 10 SSE events, 6 text deltas and 3 read chunks; first event at 1,892 ms and last at 2,046 ms, with 8 quota units settled |
| Wallet and ledger reconciliation | At the final billing checkpoint, seven settled records including automatic conversation titles totalled 3,442 quota units ($0.006884). Wallet debit, used-quota increase and the sum of ledger charges matched exactly; remaining balance was 21,558 units ($0.043116) |
| Website and desktop display | The website wallet and usage pages and the desktop MoMo account page were inspected and showed the same account balance and settled usage |
| Insufficient balance | A temporary zero balance caused a 403 while account identity remained signed in. Restoring the exact then-remaining 21,793 units, after 3,207 units had been spent, preserved the original total test budget |
| Active sign-out | Native sign-out confirmed remote revocation; the captured access, relay and refresh credentials were all subsequently rejected |
| Website device revocation | A newly valid device session was first captured, then revoked through the website; the device disappeared from the website list. All three credentials were subsequently rejected, refresh required sign-in and native status became expired |

The incremental request's non-secret ledger reference is `202612041337109792969838268d9d6FGvufXvb`. The seven-record reconciliation includes background title calls; it must not be described as seven manually sent chat messages. The temporary acceptance driver initially allowed a refresh probe before revocation, making that first attempt unsuitable as revocation evidence. Its guard was corrected, a new valid grant was obtained, and the complete capture → website revocation → rejection sequence above was repeated successfully.

Two environment limitations remain explicit. A real `gpt-6-luna` attempt received an upstream channel 1 error (502) with no debit; the supplier-side cause was not established, and the seven catalog entries have not all been exercised successfully. Separately, the local system proxy reproduced `ECONNRESET` after approximately 15 idle seconds even for an unauthenticated GET. The isolated test app was switched to a direct connection, after which the Bot, Agent and website-revocation flows passed. The user's proxy configuration and existing data were not changed.

Online recharge is not enabled and redemption-code access has a pre-existing compliance gate, so payment and redemption acceptance were not performed. UI follow-ups make bill-loading and bill-error states mutually exclusive and show the default thinking state for cloud models whose authorized metadata does not define configurable efforts. The final desktop and plugin suites, both builds, generated-client check, lint and all 58 smoke steps passed as recorded above.

A final recovery-state correction preserves `expired` after credentials are cleared but account identity remains and the native client is reconstructed; it previously displayed `signed-out`. The red-then-green regression covers a real 401 response, persisted state and reconstruction, local rejection of relay/model access without a network request, and explicit sign-out returning to guest mode. The focused suite passed 30 tests, independent read-only review passed, and the subsequent full desktop suite passed 1,371 tests with 3 platform skips and no failures. Model catalogs and authorization boundaries are unchanged; acceptance cleanup remains complete.

Acceptance cleanup is complete. The administrator returned the dedicated account's remaining quota to zero and revoked the temporary administrative diagnostic session in its cleanup handler. The recovered 21,558 units are an administrative withdrawal of unused test credit, not model consumption; historical used quota remains 3,442 units across seven settled records. The website security page was checked with only the current Chrome session remaining, then signed out to the visible sign-in page; revocation of the older Edge password session also showed a success confirmation.

The native acceptance driver finished signed out with `remoteRevocationConfirmed: true`, and closing it reported `retainedEncryptedGrant: false`. The isolated acceptance driver and direct-network test browser both exited with code 0. The user's original desktop, listening at `127.0.0.1:55365`, remains running; its proxy configuration and existing data were left untouched. No commit, push, merge or release was performed.
