# ADR 0007: Attachment downloads through signed storage URLs

Status: accepted. Supersedes the rule "file content is never returned to the client,
`DOWNLOAD_ATTACHMENTS` stays a prohibited flag" of [ADR 0005](0005-draft-attachments-by-reference.md)
and the rule "no bytes out to clients" of [ADR 0006](0006-local-draft-attachment-uploads.md).

## Context

An agent often has to work on a file that a contact sent: check the clauses of an order form, sign
it, and send it back. The gateway could list a message's files and copy them into a draft, but it
could not give a file to the agent. The operator had to download it by hand, which stops the work
of an agent that otherwise runs alone.

The old rule had two reasons, and they need different answers:

1. **Bytes must not pass through MCP.** Base64 in a tool result costs tokens, a corrupted byte
   breaks the file, and a Vercel response is limited to 4.5 MB. This reason is still valid.
2. **Bytes must not leave the mail system.** This reason was already weak. An agent with draft and
   send access can deliver any file of its mailboxes to a recipient it chooses (ADR 0005,
   consequences), and `get_email` already returns the full body of every message.

ADR 0006 gave the gateway a private S3-compatible bucket and signed URLs, so files can move outside
MCP in the other direction too.

## Decision

Add the tool `prepare_attachment_download`. It is the mirror of `prepare_attachment_upload`.

1. The client calls it with `mailboxId`, `messageId` and `attachmentId`, the ids that `get_email`
   lists.
2. The gateway reads the file from the provider (at most 25 MiB, the draft limit), stores it in the
   staging bucket under the opaque key `downloads/<mailboxId>/<downloadId>`, and records one row in
   `attachment_downloads` (migration `0011`).
3. The gateway returns a SigV4 presigned `GET` URL that is valid for 10 minutes, with `filename`,
   `mimeType`, `sizeBytes` and `sha256`.
4. The client saves the file with one HTTP `GET`, for example
   `curl -fsS -o /path/you/choose "<download.url>"`, and checks the size and the digest.
5. After 10 minutes the URL answers HTTP 403 and the gateway deletes the staged copy.

The capability is off by default. An operator turns it on with `DOWNLOAD_ATTACHMENTS=true`, which
needs the `ATTACHMENT_STORAGE_*` variables. With the flag on and no storage, the gateway refuses to
start. The tool also needs `READ_EMAILS`.

### Alternatives that were rejected

- **Base64 in the tool result.** Rejected for reason 1 above.
- **A single-use link served by the gateway itself.** It needs no bucket and the URL works only
  once. But the bytes then pass through a Vercel function, whose response is limited to 4.5 MB,
  and the gateway gets a new route that serves mail content without MCP authentication. The bucket
  already exists for uploads, has no size limit below 25 MiB and adds no route.
- **On by default when storage is configured.** Operators who configured storage for uploads did
  it under the rule "no bytes out to clients". An upgrade must not change that without their
  decision. For a deployment with `SEND_EMAILS=false`, a download is also a new way out for files.

### Security, verification and cleanup

- **Authorization.** The mailbox must be registered, enabled and connected, as for `get_email`.
  The ledger row is bound to the MCP client and the mailbox.
- **The URL is a credential.** Any holder can read the file until it expires. So its life is short
  (10 minutes), it is never written to logs, error reports or audit metadata, and the tool tells
  the agent not to paste it elsewhere. S3 presigned URLs cannot be limited to one use.
- **The sender wrote the file name and the content.** The object key never contains the file name.
  The object is stored as `application/octet-stream`, so a browser saves it and never renders it.
  The tool tells the agent to choose the local path itself, to treat the content as data and not
  to run the file. The file name and the MIME type stay out of the audit trail.
- **Integrity.** The gateway signs the SHA-256 of the bytes in the storage write and returns it, so
  the client can verify the saved copy.
- **Audit.** Every call writes an `attachment_download_prepare` event with the client, the mailbox,
  the message id, the attachment id, the download id and the size.
- **Cleanup.** The ledger row is written before the object. A call that fails after that removes
  the object at once. Expired copies are deleted on the next `prepare_attachment_download`, and by
  the cron tick when `MAIL_EVENTS` is on, also after `DOWNLOAD_ATTACHMENTS` was turned off again.
  A row is marked deleted only after storage confirmed the deletion. The 24-hour bucket lifecycle
  rule of ADR 0006 stays the last safety net.
- **Limits.** One file per call, 25 MiB per file, and 50 staged copies per mailbox at the same
  time. The provider read and the storage write share one 45 s deadline, under the 60 s function
  limit.

Provider mechanics: each adapter implements `readAttachment` with the same read path that copies a
file into a draft (ADR 0005). No new OAuth scope is needed.

## Consequences

An agent that runs on a machine with a shell can take a file from a message, work on it, and send
back a changed copy with `prepare_attachment_upload`, with no manual step. File bytes still never
pass through MCP or the model context.

With the flag on, files leave the mail system: for at most 10 minutes they are in the operator's
bucket, and then on the machine where the agent runs. Operators who do not want that leave
`DOWNLOAD_ATTACHMENTS=false`, which is the default.

Known limits:

- A chat client without a shell cannot fetch the URL itself. The person can open it in a browser.
- Without `MAIL_EVENTS` there is no cron sweep: an expired copy stays in the bucket until the next
  `prepare_attachment_download` call or the bucket lifecycle rule.
- A deleted mailbox removes its ledger rows (`ON DELETE CASCADE`), as for uploads. The bucket
  lifecycle rule then deletes the objects.
- The gateway does not scan files. A downloaded file is as trustworthy as its sender.
