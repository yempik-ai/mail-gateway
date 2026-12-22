# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- People in copy (cc) on gateway drafts. `create_outreach_drafts` takes an optional `cc` list per
  entry, and `update_outreach_draft` replaces it (`[]` removes it; leaving it out keeps the current
  cc). A draft still has exactly one `to`, which stays its identity for deduplication, routing,
  limits and reply matching. Up to 10 cc addresses per draft pass the same check as `to`; reply
  drafts get cc through `update_outreach_draft` after `create_reply_draft`. Create, update and
  `get_draft_status` results report `cc`. There is no bcc, and nothing new is stored: the provider
  draft holds it.

- Attachment downloads through signed storage URLs
  ([ADR 0007](docs/ADR/0007-attachment-downloads.md)). `prepare_attachment_download` copies one
  message file (up to 25 MiB) into attachment storage and returns a 10-minute SigV4 presigned `GET`
  URL with the file's size and SHA-256. The agent saves the file with one HTTP `GET`, so file bytes
  never pass through MCP or the model. Off by default: requires `DOWNLOAD_ATTACHMENTS=true` (no
  longer a prohibited flag), `READ_EMAILS` and `ATTACHMENT_STORAGE_*`; the gateway refuses to start
  with the flag on and no storage. Every call is audited without the file name or URL. Migration
  `0011` adds `attachment_downloads` to delete each staged copy after expiry.

- Local draft attachment uploads via presigned S3-compatible storage
  ([ADR 0006](docs/ADR/0006-local-draft-attachment-uploads.md)). When `ATTACHMENT_STORAGE_*`
  environment variables are configured (Cloudflare R2 recommended; also AWS S3, Supabase Storage S3
  and MinIO), the new `prepare_attachment_upload` tool mints a 15-minute SigV4 presigned `PUT` URL
  pinned to the declared `Content-Type` and `Content-Length` (up to 25 MiB). Agents upload file
  bytes directly from the operator machine without putting base64 in MCP arguments or hitting
  Vercel's 4.5 MB request body limit, then pass `{ uploadId }` in `update_outreach_draft`
  (`addAttachments`) or `create_reply_draft` (`attachments`) for Gmail, Microsoft 365 and Zoho.
  Uploads are scoped to `(mcpClientId, mailboxId)`, reusable across multiple drafts for 30 minutes,
  and cleaned up automatically after expiry. Migration `0010` adds `draft_attachment_uploads`; new
  error codes `ATTACHMENT_UPLOAD_EXPIRED` and `ATTACHMENT_UPLOAD_INCOMPLETE`.

- Draft attachments by reference ([ADR 0005](docs/ADR/0005-draft-attachments-by-reference.md)).
  `get_email` lists a message's files on a body read. `create_reply_draft` takes `attachments` and
  `update_outreach_draft` takes `addAttachments`: up to 10 files of the same mailbox per call,
  25 MiB per draft, copied from the provider to the provider for Gmail, Microsoft 365 and Zoho. A
  draft keeps its files when its body is replaced, and a Zoho send carries them. New error codes
  `ATTACHMENT_NOT_FOUND` and `ATTACHMENT_TOO_LARGE`, and a new flag `DRAFT_ATTACHMENTS` (default
  `true`). Gmail saves drafts of 1 MiB or more through the upload URI.

- MCP Events: the optional `email.received` event, behind the new `MAIL_EVENTS` flag (off by
  default). The server declares the `events` capability and serves `events/list`,
  `events/subscribe` and `events/unsubscribe` on `/mcp`. A Vercel Cron job calls
  `/internal/cron/mail-events` every 30 minutes with `CRON_SECRET`; it reads each connected
  mailbox's Inbox changes (Gmail history, a Microsoft Graph delta round, the Zoho Inbox listing) and
  delivers one Standard Webhooks signed POST per new message, with the mailbox, message and thread
  ids, the arrival time, the sender and the subject. No body and no attachment. Callbacks are
  verified with a signed challenge, and every callback request is HTTPS only, refuses private
  addresses and never follows redirects. Migration `0009` adds the event ledger (kept 7 days), the
  change cursors and the subscriptions.
- `vercel.json` now schedules that cron job every 30 minutes. Vercel accepts a cron that runs more
  often than once a day only on the Pro plan, so a Hobby deployment is rejected even with
  `MAIL_EVENTS=false`. On Hobby, delete the `crons` entry from `vercel.json` before you deploy.

### Fixed

- Local and native MCP clients (such as Claude Code, T3 Code, and `mcp-remote`) can complete OAuth
  registration over loopback callbacks (`localhost` or `127.0.0.1`, `/callback` or
  `/oauth/callback`) on any unprivileged ephemeral port (`1024` to `65535`, RFC 8252 section 7.3) whenever
  `MCP_OAUTH_REDIRECT_ALLOWLIST` includes a loopback callback entry.
- Grok can connect as a remote MCP client: its OAuth callback
  `https://grok.com/connectors-oauth-exchange-code/` is on the default
  `MCP_OAUTH_REDIRECT_ALLOWLIST`.
- The extended HTML sanitizer used for signatures and quoted replies now preserves `style` on `<a>`
  (`color`, `text-decoration: none|underline`, `font-weight`), `font-weight` (keywords and `100` to `900`)
  and `vertical-align` keywords on styleable elements, `border-radius`, `display: block|inline-block`
  and `border: 0|none` on `<img>`, `border-collapse` on `<table>`, and validated `tel:` links
  (optional leading `+`, digits, spaces and hyphens). Markdown and HTML draft bodies remain on the
  stricter base profile.

- `GET /mcp` answers 405 instead of opening a standalone SSE stream. The stateless server never
  sent anything on it, but each stream held a Vercel function for its full `maxDuration` and
  clients reopened it at once.
- Microsoft 365 search with structured filters (`from`, `to`, `subject`, `unreadOnly`,
  `hasAttachment`, dates) no longer fails with `INVALID_QUERY`. Microsoft Graph requires
  `receivedDateTime` to lead a filter that is ordered by it. The date bounds now come first, with an
  open lower bound when no date is given. Recipient (`to`) searches use Graph KQL search, because
  Graph has no working recipient filter.
- Microsoft 365 searches that combine text with a sender, recipient, date or read state no longer
  fail with `INVALID_QUERY`: the KQL expression is now sent as one quoted `$search` value.
- The admin dashboard keeps the mailbox actions visible with many mailboxes: actions come right
  after the ID, the last read, draft and send times share one column with minute precision, and
  each sending identity has its own line.

### Changed

- A rejected dynamic client registration records the offered redirect URIs in the
  `mcp_oauth_register` audit event.

- Recipient addresses in `to` and `cc` that contain a comma, a quote, an angle bracket, another
  RFC 5322 delimiter or a control character are refused with `INVALID_RECIPIENT`, because they can
  split or hide adjacent addresses in a `To:` or `Cc:` header.

- The `send_draft` description and new MCP server instructions state that sending works for every
  provider and that a user's request to send is the approval, so models stop telling the user to
  send by hand. Draft tools mention `send_draft` only while `SEND_EMAILS` is on, and
  `delete_outreach_drafts` no longer mentions it.

## [0.1.0] - 2026-11-06

First public release. The gateway has run in production at Yempik before this release.

### Email through MCP

- One MCP server over Streamable HTTP for Gmail, Microsoft 365 and Zoho Mail, with 16 tools for
  reading, searching, drafting, sending and reconciling.
- Authentication with HTTP Basic client credentials, or OAuth 2.0 Authorization Code with PKCE so
  that Claude and ChatGPT connectors can connect. The operator approves each client on a consent
  page. Authorization codes and refresh tokens are single use.
- Delegated OAuth per mailbox for Google, Microsoft (multi-tenant, with per-mailbox tenant pinning)
  and Zoho, with address verification. Refresh tokens are encrypted with AES-256-GCM under a
  versioned keyring that supports rotation.
- Cross-provider search, message and thread reads, with bodies loaded only on request and never
  stored.
- Reply correlation for outreach campaigns, with an explicit confidence level per match method.

### Safe delivery

- Draft-first delivery. `send_draft` accepts only a gateway draft id. An atomic claim, persistent
  send states and a ban on automatic retry after an ambiguous result prevent duplicate sends.
- `reconcile_draft_send` resolves an unknown send from the Sent and Drafts folders.
- Idempotent draft creation, stable prospect-to-mailbox assignment, and distributed or explicit
  routing across mailboxes.
- Daily draft and send limits per mailbox and per sending identity (primary address or alias), with
  per-run draft limits and a conservative warm-up default for new mailboxes.
- A 45-second time budget for batch operations. Entries that cannot finish in time come back with
  the retryable `BATCH_TIME_BUDGET_EXCEEDED` and an `errorMessage`.
- Received mail stays read-only: no forwarding, moving, archiving or deleting of messages the
  gateway did not create.

### Real emails

- Markdown draft bodies, rendered into a plain-text part and an email-safe HTML part. `textBody`
  and `htmlBody` remain available.
- Stored signatures per sending identity, imported from Gmail or entered in the dashboard, appended
  to every draft unless `includeSignature` is `false`. The signature's display name is set in the
  From header.
- Quoted replies: reply drafts quote the original message below the signature, and updating a
  reply keeps the quote. Outlook keeps the conversation that Microsoft Graph composes.

### Configuration and operations

- Mailbox registry from a JSON file (`MAILBOXES_FILE`, template `mailboxes.example.json`) read by
  `pnpm db:seed`, or mailbox management from the admin dashboard. The seed refuses changes that
  would break a connected mailbox and writes all or nothing.
- Admin dashboard: mailbox status and capacity, connect and reconnect, signatures, pending
  migrations, kill switch and recent audit events.
- Health endpoints `/health/live` and `/health/ready`, with the wiring of each provider adapter.
- Structured logs with secret and body redaction, correlation ids, a persistent audit trail and
  optional Sentry reporting with a strict data policy (`SENTRY_DSN`).
- `pnpm verify:deployment <url>` for post-deploy checks.
- Deployment on Vercel with Neon PostgreSQL, and a Dockerfile for self-hosting (`TRUST_PROXY` for
  deployments behind a proxy).

### Security

- Same-origin check (CSRF protection) on state-changing admin requests and on `POST /authorize`.
- Security headers: a strict `Content-Security-Policy`, `X-Frame-Options: DENY`,
  `Referrer-Policy: same-origin`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
- Admin login throttling per client network (IPv6 by /64), a rate limit on `/mcp` keyed by client
  network, and a warning for an admin password shorter than 16 characters.
- Client allowlist and revocation, and a global kill switch.

### Development

- Continuous integration: typecheck and lint of sources and tests, build, a boot smoke test that
  reproduces Vercel's function loader, the whole test suite against PostgreSQL 16, and a format
  check.
- Contributing guide, security policy, code of conduct, issue and pull request templates, citation
  metadata and `llms.txt`.

[Unreleased]: https://github.com/yempik-ai/mail-gateway/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/yempik-ai/mail-gateway/releases/tag/v0.1.0
