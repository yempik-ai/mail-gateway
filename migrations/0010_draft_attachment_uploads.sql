-- Staged local attachment uploads for drafts (ADR 0006).
-- Agents request a short-lived presigned PUT URL via `prepare_attachment_upload`,
-- upload file bytes directly to S3-compatible object storage (bypassing serverless
-- body limits and LLM context), and attach the returned `uploadId` to one or more
-- drafts in the same mailbox before `expires_at`.

CREATE TABLE draft_attachment_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mcp_client_id text NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  mailbox_id text NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  -- Optional caller-chosen key for idempotent retries of prepare_attachment_upload.
  idempotency_key text,
  -- Opaque object key inside the staging bucket (never embeds the user filename).
  storage_key text NOT NULL UNIQUE,
  filename text NOT NULL,
  mime_type text NOT NULL,
  declared_size_bytes integer NOT NULL CHECK (declared_size_bytes > 0),
  -- Optional lowercase hex SHA-256 verified before attaching bytes to a draft.
  sha256 text,
  expires_at timestamptz NOT NULL,
  upload_url_expires_at timestamptz NOT NULL,
  attached_count integer NOT NULL DEFAULT 0 CHECK (attached_count >= 0),
  last_attached_at timestamptz,
  -- Set once the staged object has been deleted from storage (or confirmed absent).
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX draft_attachment_uploads_idempotency_active_unique
  ON draft_attachment_uploads (mcp_client_id, mailbox_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX draft_attachment_uploads_mailbox_active_idx
  ON draft_attachment_uploads (mailbox_id, expires_at)
  WHERE deleted_at IS NULL;

CREATE INDEX draft_attachment_uploads_expired_idx
  ON draft_attachment_uploads (expires_at)
  WHERE deleted_at IS NULL;

CREATE INDEX draft_attachment_uploads_deleted_idx
  ON draft_attachment_uploads (deleted_at)
  WHERE deleted_at IS NOT NULL;
