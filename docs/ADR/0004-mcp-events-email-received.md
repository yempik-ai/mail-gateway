# ADR 0004: Wake AI clients on new mail with MCP Events

Status: accepted.

## Context

The gateway answers only when a client calls it. An agent that must react to new mail has to poll
`search_emails` on a schedule. ChatGPT can wake a Work chat or a dot directly from Gmail, because
Gmail is a first-party trigger. For any other source, ChatGPT supports
[MCP Events](https://developers.openai.com/plugins/build/mcp-events): the MCP server lists events,
ChatGPT subscribes with a callback URL and a secret, and the server pushes each event as a signed
webhook. The protocol follows the webhook mode of the MCP Triggers and Events draft (SEP-3415).

A gateway can serve many mailboxes across Gmail, Microsoft 365 and Zoho. One event for all of them
makes every connected mailbox a trigger, with the same filters and the same guarantees.

## Decision

### The event

Publish one event, `email.received`, from the existing `/mcp` endpoint. Declare `"events": {}` in
the server capabilities and serve `events/list`, `events/subscribe` and `events/unsubscribe`.

- **Who:** OAuth clients only (ChatGPT connects that way). A client id and secret can be rotated
  without the gateway knowing which subscriptions the old secret made, so Basic and legacy
  credentials get no `events` capability and a clear error from `events/list` and
  `events/subscribe`. Delivery is checked against the client's MCP access before every POST: the
  client checks MCP authorization applies (enabled, allowlisted, this environment, not revoked) and
  a live OAuth grant (an access or refresh token neither consumed nor expired). Revoking the client
  or its grants stops delivery.
- **Arguments:** `mailboxIds` (optional, enabled mailboxes only; absent means every enabled
  mailbox).
- **Payload (`data`):** `mailboxId`, `messageId`, `threadId`, `receivedAt`, `from`, `subject`. No
  body, no attachments. The client reads the message with `get_email`. Sender and subject are
  enough for triage and match what the Gmail trigger exposes. They are user-authored text and are
  delivered as data only.
- **Scope:** messages that arrive in the Inbox. Messages from one of the mailbox's own identities
  are skipped, so a send never wakes the agent that made it.

### Detection

A Vercel Cron job calls an internal route every 30 minutes, authenticated with `CRON_SECRET`. For each
enabled, connected mailbox it asks the provider what changed since a stored cursor:

| Provider        | Change source                                     | Cursor              |
| --------------- | ------------------------------------------------- | ------------------- |
| Gmail           | `users.history.list` with `labelId=INBOX`         | `historyId`         |
| Microsoft Graph | delta query on `mailFolders/inbox/messages/delta` | `@odata.deltaLink`  |
| Zoho Mail       | Inbox listing sorted by received time             | last `receivedTime` |

The first run of a mailbox stores a cursor and emits nothing: no backfill. An expired cursor
(Gmail 404, Graph `syncStateNotFound`) resets to now and is logged. Provider push (Graph
subscriptions, Gmail Pub/Sub watch, Zoho webhooks) is rejected for now: three renewal and
validation mechanisms to save minutes of latency that the use case does not need. The ledger below does not change if
push is added later.

On Microsoft 365 an event's `messageId` is an immutable id, so it still resolves after the user
files the message. Only the Inbox delta that produces events, and `get_email` or
`get_email_thread` called with `idType: "immutable"`, send `Prefer: IdType="ImmutableId"`. Every
other request (search, drafts, send, delete, adoption, reconciliation) is unchanged and keeps the
regular ids the gateway has always stored. Microsoft documents that immutable ids survive moves
within the mailbox (not a move to an archive mailbox, nor an export and re-import) and that delta
links work with both id forms.

### Ledger and delivery

- `mail_events`: one row per received message, `seq` as a global sequence, unique on
  `(mailbox_id, provider_message_id)`. Duplicates from overlapping polls are impossible by
  construction. Rows are kept 7 days.
- `mcp_event_subscriptions`: id derived from the MCP client, callback URL, event name and canonical
  arguments, so a repeated subscribe updates the same row. The secret is encrypted with the token
  keyring. Each row keeps `last_delivered_seq`, `refresh_before`, and the attempt counters.
- After detection, the same tick delivers pending events to each subscription in `seq` order, one
  POST per event, signed with Standard Webhooks (`{eventId}.{timestamp}.{body}`, HMAC-SHA256,
  `v1,<base64>`). `eventId` is stable across retries. Failures back off per subscription, `410`
  ends the subscription, `413` skips the event.
- The subscription `cursor` is the last delivered `seq`. A cursor older than the retention window
  answers `truncated: true`.
- Subscribing verifies the callback with a signed challenge before it stores anything. Every
  outbound call is HTTPS only, resolves and pins a public IP, refuses private ranges and never
  follows redirects.
- Default grant is 24 hours, refreshed by the client before `refreshBefore`.

The whole feature is behind the `MAIL_EVENTS` flag, off by default.

## Consequences

ChatGPT Work chats and dots can be woken by mail in any connected mailbox, within about 30 minutes,
without polling on their side. The gateway gains four tables, one cron route, a provider change
method per adapter and outbound HTTP, which is new for this service. Vercel Cron more often than daily needs
the Pro plan; the interval is one line in `vercel.json`. Each tick is bounded by the 60-second function limit and works through mailboxes and
subscriptions with a time budget, leaving the rest for the next tick.

Missed ticks lose nothing: cursors and `last_delivered_seq` resume where they stopped.

## Rollout

1. Ship behind `MAIL_EVENTS=false`, then enable it.
2. Subscribe one ChatGPT dot to `email.received` for one mailbox only.
3. Pass when one test email wakes the dot once, the dot reads that exact message, and a replayed
   delivery of the same `eventId` does not start a second run.
4. Widen to every mailbox.
