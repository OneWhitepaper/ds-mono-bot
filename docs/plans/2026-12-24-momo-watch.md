# MoMo Watch rules

This implementation adapts the Watch behavior documented in [DS-Bot's event watch design at faae479](https://github.com/Fei-Craft/DS-Bot/blob/faae47904cc7a8d60d7d8023d83df8793dd7cd14/docs/plans/2026-12-11-events-watch-engine.md) to MoMo's store lock, conversation addresses, coordination inbox, and settings UI.

Settings → Team → Watches lets the local user create, edit, pause, check, and delete watch rules. Each rule checks one source on a 30-second to one-day cadence, with the first successful check establishing a silent baseline. Pausing and editing also start a new baseline. The state store persists observations and decisions. A stopped or read-only instance skips polling and a takeover reloads the persisted state.

| Source | Observation |
| --- | --- |
| Bot conversation | A cursor change in the active primary chat through the DSH Session API |
| Bot work | Changes to recent coordination work state. Private and API work is excluded. |
| Group chat | Changes to the group ledger sequence |
| Stalled Bot turn | A currently running primary chat turn reaches the configured duration |
| Workspace folder | Metadata changes for entries in a folder inside the shared workspace. File contents are never read. |
| API push event | An event with an ID, exact source and type, and an explicit Bot target, sent using the selected token |
| Public HTTPS page | HTTP status, bounded document changes, both together, or new RSS and Atom items |
| GitHub repository | Changes in recent issues, pull requests, workflow runs, reviews, or repository events |
| Incoming mail | New matching messages in a connected IMAP or Gmail mailbox, with an unread-only filter |

Bot conversation rules can select a completed, idle, waiting, error, or reply event, or an active chat part switch. Work rules can select a shared work reference and check when it completes, is blocked, fails, or exceeds the stale threshold. The watchdog can also follow that specific work. Group rules can detect messages, completed member work, goal transitions, or work status changes. These filters project event positions and work or goal state without retaining the conversation or task content.

Folder polls check up to 1,000 entries and eight nested levels. Rules can lower either limit and filter by comma-separated file extensions or ignored entry names. An ignored name ending in an asterisk matches a prefix. Every poll skips dot entries, symbolic links, and protected paths. The folder itself must be reachable inside the team workspace. Only the observation hash is stored, and notices omit file names and contents. Missing, guarded, or inaccessible sources surface in the decision history.

The local user selects up to four destinations for an Inbox notice, zero-wake context, or a queued Bot turn. Context and wake target a shared model Bot's main or selected secondary conversation through its stable address. A group-derived context or wake targets a Bot that already belongs to the group. Prompts include a fixed observation label and distinguish it from authorization. A rule cannot wake its own watched Bot and can queue at most four wakes per hour. The host commits all pending decisions together before dispatch. Each destination has its own durable deduplication key and up to three attempts.

Push matches only the selected API key when it has the `event:ingest` scope and can access the explicitly targeted Bot. A rule can additionally require an exact thread key and at least one of its comma-separated keywords in the event title or summary. Event dry runs remain ledger-only. Matches do not pass request payloads to Inbox or Bot context. A retried admissible event reuses the ledger identity and the same delivery key. A paused or revoked token cannot deliver pending events.

Network polls run at intervals of at least five minutes. HTTPS connections validate DNS and pin only public addresses. These watches reject URL credentials, private addresses, and redirect navigation. Document checks receive at most 512 KiB of text, JSON, or XML and save a fingerprint instead of the response. Feed checks parse RSS or Atom and compare hashed item identities. GitHub checks project recent changes to metadata before fingerprinting. For pull state, checks, or reviews, enter a pull request number to follow it specifically. An explicit signed-in setting reads through the configured GitHub account, confined to the official API and the delivery Bot’s connector access. Content and GitHub watches reuse valid ETags when a single request can validate the entire observation.

Mailbox rules require a connected account and honor the selected Bot's mailbox permission. Checks request message identifiers only, save a bounded fingerprint list, and alert only on additions. The selected folder and optional unread, sender, and subject filters narrow the match. Mail content, message headers, and attachments stay in the mailbox.

Quiet hours can span midnight. They default to the host's local time and accept an explicit IANA time zone. A rule can defer or skip delivery during quiet hours. An optional combination window postpones delivery for up to an hour from the first observation. Further observations for the same entity combine for each waiting destination. A one-shot rule completes after its first successful observation has settled at all destinations. A wake rule can lower its default hourly limit of four. Hitting the limit pauses the rule and records the excess event. The local user can replay dead letters for an active rule with the same destination and configuration, retaining the original idempotency key. Retry, quiet-hour and combination-window delivery are checked independently of a rule's regular polling interval.

Watch event history records observations in monthly ledger books and tracks the destination delivery plan. The local user can list events and inspect details. Structured API details are bounded and redact sensitive fields. Viewing a private API shard requires selecting its private Bot. Event details stay out of Bot prompts and Inbox notices.

The local user can select a DS-Bot Watch or subscription JSON file up to 128 KiB. Imports validate against the current MoMo team's access, create paused rules, and report how many rules were imported, duplicated, or skipped. Rules targeting the group as a whole or a private Bot are skipped. The group can be watched as a source with delivery to individual shared Bots. Push imports need an existing authorized token and an exact API source and event type.

The local user can enable Watch management for individual shared Bots. In its main chat an enabled Bot can use `watch`, `unwatch`, `list_watches`, and `read_event` for its own conversation, its shared work, and groups it belongs to. Bot-created rules can notify the Inbox or add zero-wake context to the Bot’s own chat. Revoking access pauses the Bot’s rules and cancels their pending deliveries. Re-enabling access allows the user to resume existing rules.
