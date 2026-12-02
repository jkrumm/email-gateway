-- Google OAuth and the Gmail API (row mail-gmail-api). The refresh token is stored encrypted (src/google/crypto.ts); a
-- credential the provider refused (invalid_grant) keeps its row with invalid_at set, so /accounts shows reauth_required
-- until a new consent replaces it.

CREATE TABLE google_credentials (
  account_id text PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  refresh_token text NOT NULL,
  scopes text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_refresh_at timestamptz,
  invalid_at timestamptz
);

-- The Gmail history cursor: where the next incremental pass starts. Null means a full listing comes first.
ALTER TABLE accounts ADD COLUMN gmail_history_id text;

-- Message ids the Gmail API named and this core has not stored yet ('new': fetch the source) or only needs the labels
-- of ('labels'). A pass drains it newest first (prio 0 = named by history, 1 = by a listing, then seq), so a restart or
-- a very large mailbox costs one listing, not one per pass.
CREATE TABLE gmail_backlog (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  provider_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('new', 'labels')),
  prio smallint NOT NULL,
  -- A message whose fetch or ingest keeps failing is set aside after a few attempts, so it cannot block the rest.
  attempts smallint NOT NULL DEFAULT 0,
  last_error text,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY (account_id, provider_id)
);
-- Set once an IMAP sync has placed the message in a folder. markGone only marks such rows: a message the Gmail API stored
-- never had a location and must not be marked gone by an IMAP fallback pass that has not reached it yet.
ALTER TABLE messages ADD COLUMN imap_seen boolean NOT NULL DEFAULT false;
UPDATE messages m SET imap_seen = true WHERE EXISTS (SELECT 1 FROM locations l WHERE l.message_id = m.id);

CREATE INDEX gmail_backlog_order ON gmail_backlog (account_id, prio, seq);
