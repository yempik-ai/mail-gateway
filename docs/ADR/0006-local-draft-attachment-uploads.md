# ADR 0006: Local draft attachment uploads via presigned S3 storage

Status: accepted. [ADR 0007](0007-attachment-downloads.md) supersedes the rule "No bytes out to
clients": with `DOWNLOAD_ATTACHMENTS=true` the gateway issues presigned `GET` URLs.

## Context

[ADR 0005](0005-draft-attachments-by-reference.md) added draft attachments by reference for files
already inside a mailbox. That leaves a common real-world case unsolved: attaching a file that
lives on the operator's computer (for example a 9.9 MB ZIP archive of print PDFs attached to three
outreach drafts for print shops).

Three constraints shape the design:

1. **Remote serverless gateway.** The gateway runs on Vercel (`api/index.ts`, 60 s `maxDuration`,
   4.5 MB HTTP request body cap). It cannot read the operator's local filesystem, and a single HTTP
   request through `/mcp` or a gateway route cannot carry a file of 10 to 25 MB.
2. **No base64 in MCP tool arguments.** Putting 10 to 25 MB of base64 into tool arguments bloats the
   model context window, wastes tokens and risks corruption.
3. **Provider asymmetry and multi-draft reuse.** Gmail has no standalone attachment upload endpoint
   (only full MIME drafts), Microsoft Graph's upload session is bound to a single existing draft,
   and Zoho's upload endpoint requires the mailbox OAuth token. None of them lets an agent upload
   one local file once and attach it to three drafts across providers uniformly.

## Decision

Use a two-step presigned upload backed by **S3-compatible object storage** (Cloudflare R2
recommended, also compatible with AWS S3, Supabase Storage S3, MinIO and Tigris):

1. **`prepare_attachment_upload`** validates the target `mailboxId` (exists, enabled, connected),
   `filename` (plain basename, 1 to 255 chars, no path separators or control chars), `mimeType`
   (valid RFC `type/subtype`, refusing `multipart/*` and `message/*`), exact `sizeBytes` (1 byte
   to 25 MiB), optional `sha256` and optional `idempotencyKey`. It records a row in
   `draft_attachment_uploads` (migration `0010`) bound to `(mcp_client_id, mailbox_id)` with a
   30-minute TTL (`expires_at`), and returns a **15-minute AWS SigV4 presigned `PUT` URL** signed
   over `host`, `content-type` and `content-length`.
2. **Direct client upload.** The agent uploads the raw bytes directly to object storage via HTTP
   `PUT` (for example `curl -fsS -X PUT -H "Content-Type: …" -H "Content-Length: …" --upload-file …`),
   bypassing Vercel's 4.5 MB limit and keeping bytes completely out of MCP and LLM context.
3. **Attach by `uploadId`.** `update_outreach_draft` (`addAttachments`) and `create_reply_draft`
   (`attachments`) accept `{ uploadId }` alongside existing `{ messageId, attachmentId }`
   references (up to 10 files per call, 25 MiB total per draft including existing files).
   - `create_outreach_drafts` intentionally stays free of attachments (same 60 s batch time-budget
     rule as ADR 0005, plus per-mailbox authorization when `routingMode` is `distributed`): create
     outreach drafts first, upload once per mailbox, then attach `{ uploadId }` to each draft with
     `update_outreach_draft`.
   - One `uploadId` can be reused across multiple drafts in the same mailbox until `expiresAt`.

### Security, verification and cleanup

- **Authorization.** Every upload is pinned to both `mcp_client_id` and `mailbox_id`. Another MCP
  client receives `ATTACHMENT_NOT_FOUND` (no existence leak); a draft in another mailbox receives
  `MAILBOX_MISMATCH` with instructions to prepare an upload for that mailbox.
- **Size and integrity.** Signing `content-length` in SigV4 prevents uploading a file whose size
  differs from `declared_size_bytes`. Before passing bytes to any mail adapter, the gateway reads
  the object with a strict byte bound, verifies exact length (else `ATTACHMENT_UPLOAD_INCOMPLETE`)
  and optional `sha256`, and enforces the 25 MiB draft budget.
- **Zero-dependency SigV4.** The S3 client uses Node's `node:crypto` with path-style URLs and
  omits optional `Content-MD5`, `x-amz-checksum-*` and SSE-C headers so plain `curl` uploads work
  identically on Cloudflare R2, AWS S3, Supabase Storage S3 and MinIO.
- **No bytes out to clients.** The gateway never issues presigned `GET` URLs; `DOWNLOAD_ATTACHMENTS`
  stays prohibited. Presigned `PUT` URLs, storage credentials, filenames and file bytes are never
  written to logs, Sentry or audit metadata.
- **Expiration and cleanup.** Expired uploads are rejected with `ATTACHMENT_UPLOAD_EXPIRED` and
  deleted on access, swept opportunistically during `prepare_attachment_upload`, swept by the
  cron tick when `MAIL_EVENTS` is active, and can be backed by a 24-hour bucket lifecycle rule on
  Cloudflare R2 / S3.
- **Optional at boot.** Storage configuration (`ATTACHMENT_STORAGE_ENDPOINT`,
  `ATTACHMENT_STORAGE_BUCKET`, `ATTACHMENT_STORAGE_REGION`, `ATTACHMENT_STORAGE_ACCESS_KEY_ID`,
  `ATTACHMENT_STORAGE_SECRET_ACCESS_KEY`) is optional: when unset, the gateway boots normally and
  exposes only mailbox-reference attachments; partial configuration fails fast at boot.

## Consequences

Agents can attach local files up to 25 MiB to Gmail, Microsoft 365 and Zoho drafts, and reuse a
single upload across multiple drafts in the same mailbox, without sending bytes through MCP or
opening a server-side URL fetch (SSRF) path. Operators who want local uploads provision a private
S3-compatible bucket (for example Cloudflare R2's free tier with a 24-hour lifecycle rule) and
configure five environment variables; operators who do not want local uploads leave those variables
unset or set `DRAFT_ATTACHMENTS=false`.
