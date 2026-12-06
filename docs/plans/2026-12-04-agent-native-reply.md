# Agent reply presentation aligned with DeepSeek Harness

## Request and cause

The user compared MoMo Agent screenshots with native DeepSeek Harness and asked
for the native reply presentation. MoMo uses the pinned Harness agent/runtime,
but its desktop owns the transcript UI. The desktop projected context events as
independent bordered cards and displayed every committed row in a flat list.
The previous waiting-feedback fix supplied a Bot-style activity indicator, which
also differed from the native Agent lifecycle.

The requested change concerns presentation of actual session events. It does not
change model prompts, output text, routing, event delivery, or the Harness install.
Bot conversations retain their existing presentation.

## Upstream reference and adaptation

Reviewed the official `dsh-v0.2.3-alpha.3` implementation, including ui-chat's
`ContextInjectionRow`, `SystemPromptRow`, `RunningStatus`, `TurnProcessNodeView`,
`process-groups`, `turn-process`, `turn-process-presentation`, disclosure state,
presentation policy, and their conversation-node regression tests.

The implementation follows these rules:

- Complete system prompts do not enter normal Chat, including initial prompts
  that carry source sections. Only identifiable appended section updates with
  retained prior system state remain visible in place. Raw events and diagnostic
  trace inspection retain the complete prompt.
- Context is a compact disclosure with its durable producer. Source forms,
  inspection, unknown producer fallback and credential masking remain available.
  Consecutive context rows share a second, independently collapsed "Injected
  context" disclosure. Replies, tool controls and input boundaries end each group.
  Diagnostic trace pages keep their original full cards.
- Each assistant's reasoning/activity belongs to process; each actual text/image
  reply remains outside process in event order. Intermediate replies are retained.
- The built-in reply toolbar waits for the recorded turn end and appears only
  under the closing answer. Saved progress messages and interrupted partials
  remain readable without gaining a reply toolbar.
- Successful complete turns default to collapsed process, with a completion and
  duration control above the content. All process children stay mounted so a
  disclosure does not reset tool components. All turn-tail actions, user messages,
  answers, retries and failures remain outside the hidden process.
- Running, stopped, failed, interleaved-input and incomplete-history turns stay
  open. Unknown end reasons use a neutral finished status. A missing real start
  never produces an invented duration.
- The footer displays the viewed session's actual running state and its genuine
  open-turn start. It continues below streaming text and tools, freezes its clock
  on disconnect, and announces status rather than elapsed ticks. MoMo retains its
  own cat artwork and theme.
- Turn/tool identities survive a live call becoming durable. Unattributed history
  and pagination boundaries remain in place. Existing custom assistant slots retain exclusive ownership of their complete
  rows; only the built-in presentation splits reasoning and replies. An evidenced
  opening input precedes its opening context in the presentation even when that
  context was recorded first. Actual mid-turn inputs, answers, history gaps and
  other boundaries are never moved. Context alone is not prior assistant work.

MIT source attribution is recorded in `NOTICE`. No third-party branding is copied.

## Verification approach

Regression fixtures cover success, stopped/error states, retries, tools, multiple
assistant steps, turn-tail controls, interleaved input, partial history, unknown
turns, true start/end timing, opening-context ordering and system-prompt visibility.
Initial prompts, section updates, prompt replacements and incomplete history
are covered separately. Existing
streaming performance tests drive incremental frames through the real Chat and
React reconciler, including session and child-view isolation.

Rendered verification uses the real SessionTranscript, context/tool/reply views,
MoMo artwork and production styles with isolated synthetic session events. It
covers light/dark, desktop/mobile, first-token wait, incremental text, tool work,
completion, keyboard process disclosure, context inspection and failure. Browser
plugin is not available in this session, so the UI skill's regular Playwright
fallback is used. Temporary screenshots/scripts remain outside the repository.

Desktop validation reloads the built renderer through the normal app UI; it does
not read the user's DSH data directory. No GitHub writes or pushes are authorized
for this task.

## Earlier verification and correction

The first iteration passed the checks below but missed two native presentation
rules: it left the complete initial system prompt above the user, and it lacked
the separate injected-context group. The regression expectations and implementation
are corrected together; passing the earlier checks alone did not establish native
ordering. New verification is recorded after this correction.

- Desktop tests: 1,327 passed, 3 skipped, no failures. Plugin tests: 7,910 passed,
  7 skipped, no failures. Generated-client check, lint and both builds passed;
  existing lint/build warnings remain.
- Four rendered scenarios passed: 1,100px/390px in light/dark themes, including
  incremental replies, tool work, successful collapse, keyboard expansion, context
  inspection, visible failure controls and no horizontal overflow/runtime errors.
- Reloaded the running desktop and verified one completion header in the user's
  existing greeting conversation. Expanding reveals all three injected context
  rows; collapsing retains the reply, copy/read-aloud/feedback actions and model
  controls. The desktop remains on that conversation, with process collapsed.
- Real desktop events exposed a system prompt recorded after turn/start but before
  the opening user message. The corrected regressions exclude the complete prompt
  from Chat, retain it in the trace, and avoid duplicate completion headers.
  Also verified custom assistant slots, including
  reasoning-only rows and dynamic registration/removal.
- No new real-model requests were made for this presentation change. Streaming
  verification used isolated events through the actual Chat/React path. No DSH
  installation or private data directory was patched, and nothing was pushed.

## Correction verified

- Desktop tests: 1,339 passed, 3 skipped; plugin tests: 7,910 passed, 7 skipped.
  The targeted projection, transcript, real-React streaming and navigation suite
  passed all 94 tests. Both builds, generated-client verification, lint and the
  whitespace check passed; existing build/lint warnings remain.
- All four isolated rendered scenarios (1,100px/390px, light/dark) passed with no
  page errors, horizontal overflow or framework overlay. Initial prompt text is
  absent; the secondary context disclosure defaults closed independently of the
  outer process. Opening both disclosures reveals the three context producers,
  and the individual context inspection remains available.
- Reloaded the running desktop through its normal UI. The existing greeting now
  begins with the user's message, followed by one completion header and the
  reply. Opening that header reveals "Injected context"; opening the secondary
  control reveals runtime-context, skill-catalog and time-context together below
  the user. Closing the outer process retains the answer and its actions.
- A separate read-only review checked the ordering boundaries and tool identity.
  Both disclosure levels use React instance IDs so simultaneous transcripts do
  not share accessibility control targets. This correction made no real-model
  requests, changed no private session data, and was not committed or pushed.
