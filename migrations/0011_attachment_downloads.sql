-- Mailbox files staged for a client download (ADR 0007).
-- `prepare_attachment_download` copies one file of a mailbox message into the
-- S3-compatible staging bucket and returns a short-lived signed GET URL. This
-- ledger exists so that every staged object is deleted after `expires_at`,
-- also when the call that staged it never returned.
-- The file name and the message ids stay out of this table: the audit event of
-- the call carries the ids, and the file name is written by the sender.

CREATE TABLE attachment_downloads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mcp_client_id text NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  mailbox_id text NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  -- Opaque object key inside the staging bucket (never embeds the file name).
  storage_key text NOT NULL UNIQUE,
  size_bytes integer NOT NULL CHECK (size_bytes >= 0),
  -- The signed URL stops working and the object becomes deletable at this time.
  expires_at timestamptz NOT NULL,
  -- Set once the staged object has been deleted from storage (or confirmed absent).
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX attachment_downloads_mailbox_active_idx
  ON attachment_downloads (mailbox_id, expires_at)
  WHERE deleted_at IS NULL;

CREATE INDEX attachment_downloads_expired_idx
  ON attachment_downloads (expires_at)
  WHERE deleted_at IS NULL;

CREATE INDEX attachment_downloads_deleted_idx
  ON attachment_downloads (deleted_at)
  WHERE deleted_at IS NOT NULL;
