-- MCP Events: the `email.received` event (ADR 0004). A cron tick reads each
-- mailbox's Inbox changes since a stored cursor, appends one ledger row per
-- received message, then pushes pending rows to every subscription as signed
-- webhooks.

-- Change cursor of every mailbox. A table rather than a column on mailboxes:
-- it is written on every tick by the cron only, so registry rows (and their
-- updated_at, which the dashboard shows) stay untouched, and it carries its
-- own claim lease. `provider` pins the cursor to the adapter that issued it:
-- a cursor read back for another provider is discarded, never replayed.
CREATE TABLE mailbox_change_cursors (
  mailbox_id text PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE,
  provider mailbox_provider NOT NULL,
  -- NULL until the first run stored a baseline.
  cursor text,
  -- Claim of one tick on this mailbox. A tick that dies leaves the lease to
  -- expire; settling a claim checks the token, so a late writer is a no-op.
  lease_token uuid,
  lease_until timestamptz,
  -- End of the last read, successful or not. Ticks start with the least
  -- recently polled mailbox, so a slow one cannot starve the rest.
  polled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The event ledger. `seq` is the global delivery order and the subscription
-- cursor. One row per received message: overlapping reads cannot duplicate
-- an event. `payload` is the event `data` exactly as delivered (no body, no
-- attachment). Rows are kept 7 days.
CREATE TABLE mail_events (
  seq bigserial PRIMARY KEY,
  mailbox_id text NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  provider_message_id text NOT NULL,
  thread_id text,
  received_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_events_mailbox_message_unique UNIQUE (mailbox_id, provider_message_id)
);

CREATE INDEX mail_events_created_at_idx ON mail_events (created_at);

-- Highest seq of a committed ledger row, raised in the same transaction as
-- the append. Readers take the head from here: the sequence also counts values
-- issued to appends not committed yet, and max(seq) forgets the head once
-- retention empties the ledger. Exactly one row.
CREATE TABLE mail_event_ledger (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  high_water_seq bigint NOT NULL DEFAULT 0 CHECK (high_water_seq >= 0)
);
INSERT INTO mail_event_ledger DEFAULT VALUES;

CREATE TABLE mcp_event_subscriptions (
  -- Derived from (MCP client, callback URL, event name, canonical arguments):
  -- a repeated subscribe lands on the same row.
  id text PRIMARY KEY,
  mcp_client_id text NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  -- How the client authenticated when it subscribed. Delivery applies the
  -- same client checks MCP authorization applies to that method: Basic (and
  -- legacy header) credentials must also be in MCP_CLIENT_ALLOWLIST.
  auth_method text NOT NULL CHECK (auth_method IN ('bearer', 'basic')),
  name text NOT NULL,
  -- Canonical JSON of the subscription arguments ({"mailboxIds": [...]} or {}).
  arguments jsonb NOT NULL,
  callback_url text NOT NULL CHECK (callback_url LIKE 'https://%'),
  -- Webhook secret (whsec_...), encrypted with the token keyring.
  secret_ciphertext text NOT NULL,
  secret_nonce text NOT NULL,
  secret_auth_tag text NOT NULL,
  secret_key_version integer NOT NULL CHECK (secret_key_version > 0),
  -- Keyed hash of the secret (HMAC with the current token key), so a refresh
  -- can tell in the same statement whether the secret changed.
  secret_fingerprint text NOT NULL,
  -- The secret a refresh replaced. Deliveries are signed with both until
  -- previous_secret_until, so a receiver mid-rotation still verifies.
  previous_secret_ciphertext text,
  previous_secret_nonce text,
  previous_secret_auth_tag text,
  previous_secret_key_version integer CHECK (previous_secret_key_version > 0),
  previous_secret_until timestamptz,
  -- Raised whenever a refresh changes the secret. A delivery pass carries
  -- the version it claimed: one that predates the current secret may neither
  -- sign with it nor end the subscription (gone, quarantined).
  grant_version integer NOT NULL DEFAULT 1 CHECK (grant_version > 0),
  -- Delivery stops at this instant unless the client subscribes again.
  refresh_before timestamptz NOT NULL,
  last_delivered_seq bigint NOT NULL DEFAULT 0 CHECK (last_delivered_seq >= 0),
  -- Failed attempts on the next pending event; reset by every advance.
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  -- 'gone': the receiver answered 410. 'quarantined': the secret cannot be
  -- decrypted (retired key). Only a new subscribe revives the row.
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'gone', 'quarantined')),
  -- Last successful callback verification (cached per client and URL).
  verified_at timestamptz NOT NULL,
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX mcp_event_subscriptions_due_idx
  ON mcp_event_subscriptions (next_attempt_at)
  WHERE status = 'active';
CREATE INDEX mcp_event_subscriptions_client_url_idx
  ON mcp_event_subscriptions (mcp_client_id, callback_url);
