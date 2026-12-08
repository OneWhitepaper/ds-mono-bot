# Empty model responses after successful image tools

## Observed failure

The reported Agent conversations requested two independent images and explicitly asked for images only. A serial batch generated the images in steps 1 and 2, then the chat model failed with `EMPTY_RESPONSE` in step 3. The later parallel batch generated both images in step 1; the chat model returned an empty response and spent its one retry in step 2. The attachments remained present. The earlier completion rule missed numbered image descriptions, and a running tool body could not reliably observe the committed results of its siblings.

The pinned Harness adapter rejects a completed model response with no content. The desktop account relay forwards SSE bytes without interpreting them. New API's native Responses relay also forwards SSE, and its cross-protocol conversion tests cover terminal output recovery. These facts do not identify which supplier or protocol produced the particular empty response; no raw upstream response or supplier request ID was captured. Do not claim that the model lacks image support or that MoMo dropped its text.

MoMo Cloud previously set every managed provider's retry budget to zero to avoid automatic billed request replay. That also disabled the public Harness recovery for `EMPTY_RESPONSE`, making each such failure visible immediately.

## Adaptation

- A conservatively recognized exclusive image request can finish at the next public `llm/stream` boundary with a normal stop and no extra text. This applies only to the exact Harness loop request for the claimed foreground message. Inspect the committed journal for the full requested count, matched successful image tool results with valid stored attachment references, and a successful enclosing program for PTC. Never wait for siblings inside a tool body. A bounded re-read handles an intervening journal write; changed input or ownership, cancellation, unfinished or failed tools, and unrelated work retain normal Harness handling.
- A Chinese numbered visual list such as “第一张是…；第二张是…” is eligible only when an explicit count introduces the list, the descriptions cover each index in order, and the request explicitly asks for pictures alone or no accompanying text. Unknown instructions, possible mixed work, and the spending-cap count (which can represent a longer request) are left to the normal model continuation.
- Managed Cloud chat providers use the public Harness normal retry policy with at most one retry per failed model step for `EMPTY_RESPONSE` only. A failed model step is reconstructed from durable history. Already committed successful tools are not rerun. Authentication, quota, invalid requests, transport failures and other error classes retain the previous no-retry behavior. Auxiliary calls outside the agent loop remain single-attempt.
- Image provider requests remain single-attempt, including partial failures and interrupted paid calls. There is no automatic replacement image, fallback model or API switch. One empty chat recovery may incur another chat request's input-token charge; it does not authorize another image charge. Exhausted recovery still exposes the real error, and cancellation stops pending recovery.

All changes stay in the plugin and its public provider/tool configuration. Harness is not patched. Verification uses disposable sessions and local mock endpoints; this task makes no paid Cloud requests and does not change the website or push GitHub changes.

## Verification

The pinned Harness integration supplies an `EMPTY_RESPONSE` if an unnecessary closing model request gets through. Native and PTC runs in Bot and Agent cover serial and parallel images, the numbered prompt, mixed deliverables, steering, cancellation, rejected sibling results and a rejected enclosing program. Successful image-only turns retain their stored attachments and complete without a closing provider request. Ordinary chat afterward still reaches the model. Earlier failed turns remain in history; the local tests do not reproduce the original supplier-side response.
