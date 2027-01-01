# SessionPool for MoMo

MoMo manages the sessions it creates for Bots, groups, and background work using
DSH's public Agent Registry and session query APIs. A Bot's logical conversation,
its persisted history, and its current DSH session identity remain separate. A
plugin reload adopts previously owned live handles through MoMo state tied to
the Cordis application root. The pool never replaces DSH service methods.

## Cold reads and model restoration

Read-only views use live-only lookups, session metadata, and cold observations.
They do not create an Agent just to render the roster, history, work statuses,
resources, or folder information. Explicit MoMo operations may resume an Agent.
Concurrent resumes coalesce. If a caller encounters a handle being closed after
archive, it waits for teardown before looking up or restoring the Agent.

Resume uses the persisted model selection and Agent preset. A fork starts from
the model selection in the copied prefix, falling back to the default when the
prefix has no selection. This keeps a historical fork independent of models
selected after that point. A missing or broken owned preset may use the same
explicit fallback as the rest of the Bot runtime.

## Archive and idle lifecycle

The pool can dispose a handle it owns after the corresponding session has been
archived and is idle. Flushing succeeds before disposal, and lightweight checks
prevent disposal during a concurrent MoMo operation. Work that restores an
archived part stays on the documented DSH unarchive and resume path.

The idle sweep keeps Sessions resident during active work and while a viewer
follows them. It releases idle handles after flushing their events to disk.
Harness publishes the cold catalog summary from storage, including available
cached projections. MoMo resumes an owned Session from that persisted history
when an explicit action needs its Agent again.
