# ADR 0005: Draft attachments by reference

Status: accepted. [ADR 0007](0007-attachment-downloads.md) supersedes the rule that file content is
never returned to the client and that `DOWNLOAD_ATTACHMENTS` is a prohibited flag.

## Context

Agents answer clients who ask for a document again: an invoice, an offer, a signed contract. The
file is already in the mailbox, attached to an earlier message. The gateway could read that
attachments exist (`hasAttachments`) but could not attach a file to a draft. Agents fell back to
copying figures into the body, which is not what the client asked for.

Three ways to give an agent files were possible:

1. **Inline bytes in the tool call** (base64 in the arguments). The model would have to emit the
   whole file as tokens: slow, expensive, and a corrupted byte breaks the document. MCP requests on
   Vercel are also capped at 4.5 MB.
2. **A URL the gateway downloads.** This opens a server-side request path (SSRF) and moves files
   the operator never put in a mailbox.
3. **A reference to a file already in the same mailbox.** The adapter copies the bytes from the
   provider to the provider. Nothing leaves the operator's mail system.

## Decision

Use option 3.

- `get_email` lists a message's files on a body read: `attachmentId`, `filename`, `mimeType`,
  `size`, `inline`. File content is never returned to the client. `DOWNLOAD_ATTACHMENTS` stays a
  prohibited flag.
- `create_reply_draft` accepts `attachments` and `update_outreach_draft` accepts
  `addAttachments`: up to 10 references `{messageId, attachmentId}` per call, in the draft's own
  mailbox. A new outreach email gets a file through an update after its creation. Batches of
  `create_outreach_drafts` do not take files: 15 drafts of 25 MB each do not fit a 60 s function.
- The files a draft carries, existing ones included, may total 25 MiB, the Gmail and Microsoft 365
  sending limit. Adapters check the size the provider reports before any download, and the real
  byte count before any write. A refused call (`ATTACHMENT_TOO_LARGE`) changes nothing.
- A draft keeps its files when its body is replaced, and Zoho delivery carries them into the sent
  message.
- A call that copies files, every Zoho send and every Zoho update runs under a 45 s provider bound
  instead of 20 s. Inside it, an adapter moves file bytes under one 35 s deadline, so it stops
  copying before the service stops waiting. A `sending` claim becomes reconcilable only after
  twice the longer bound.
- A send that fails before its delivery request (Zoho copying the draft's files) is a definitive
  failure: the adapter marks the error `deliveryNotAttempted`, and the draft returns to its
  previous state instead of `send_unknown`.
- `DRAFT_ATTACHMENTS` (default `true`) removes the attachment fields from the tool schemas.

Provider mechanics:

- **Gmail.** The attachment id is the MIME part id, which is stable for a message; Gmail's own
  `attachmentId` changes from one read to the next. The draft is rebuilt as `multipart/mixed`. A
  raw message of 1 MiB or more is saved through the upload URI (`uploadType=multipart`, up to
  35 MB), because the JSON `raw` field fails near 5 MB. Files added to a draft without a new body
  wrap the existing MIME body unchanged.
- **Microsoft Graph.** Files under 3 MiB are added with one `POST /attachments`; larger files with
  an upload session in 3.75 MiB chunks. Every file is downloaded and counted before the first
  write. A failed copy deletes a draft created in the same call, or the files an update already
  added.
- **Zoho Mail.** Files are downloaded and uploaded with the Upload Attachment API, and referenced
  as `{storeName, attachmentPath, attachmentName}` in the draft. Zoho has no way to reference a
  draft's stored files from a new message, so an update and a send copy the draft's files again.

No new OAuth scope is needed: `gmail.compose` + `gmail.readonly`, `Mail.ReadWrite` and the Zoho
`READ` + `CREATE` scopes cover reading and writing files.

## Consequences

An agent can resend the original document instead of a paraphrase, and the bytes never reach the
model. An agent with draft and send access can now also deliver any file of its mailboxes to a
recipient it chooses. This is the same trust the gateway already places in the body, but files can
be larger and more sensitive. Operators who do not want it set `DRAFT_ATTACHMENTS=false`.

Known limits:

- Embedded images of a draft written by hand are not carried when the gateway replaces its body,
  nor by a Zoho send or update; they belong to the old HTML.
- Two concurrent calls that add files to the same draft can each pass the size check.
- A provider that answers after the service bound can still leave a draft the gateway recorded as
  failed, as before this change.
- A Zoho update replaces the draft with a new message and deletes the old one. If the service stops
  waiting after the replacement was posted, the gateway keeps the old id, as before this change;
  copying files makes that window longer.
