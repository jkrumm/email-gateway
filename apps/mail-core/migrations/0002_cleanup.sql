-- Mail cleanup (row mail-cleanup): what the owner decided per sender or mailing list, and the batches that carry it out.
-- Every statement runs with search_path = mail (the client sets it).

-- One decision per account and sender (key = lower-cased address) or mailing list (key = the lower-cased List-Id
-- between its angle brackets). A trash or unsubscribe rule tiers new mail from that sender as noise; archive moves it
-- out of the inbox on arrival and stays off until the owner turns it on. 'keep' ends the question for that sender.
CREATE TABLE cleanup_rules (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('sender', 'list')),
  key text NOT NULL,
  action text NOT NULL CHECK (action IN ('trash', 'unsubscribe', 'trash_unsubscribe', 'keep')),
  archive boolean NOT NULL DEFAULT false,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, kind, key)
);

-- A proposal and its execution. message_ids is the frozen preview: execution moves exactly these, never a fresh query.
-- unsubscribe_message is the message whose https List-Unsubscribe URL the unsubscribe uses (the newest one that has
-- it); the URL itself is read from that message when the batch runs and is never copied here.
CREATE TABLE cleanup_batches (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('sender', 'list')),
  key text NOT NULL,
  action text NOT NULL CHECK (action IN ('trash', 'unsubscribe', 'trash_unsubscribe')),
  status text NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'running', 'executed', 'failed', 'dismissed')),
  message_ids integer[] NOT NULL DEFAULT '{}',
  unsubscribe_message integer,
  proposed_by text NOT NULL,
  executed_by text,
  trashed integer NOT NULL DEFAULT 0,
  failed integer NOT NULL DEFAULT 0,
  unsubscribe_status text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  executed_at timestamptz
);
CREATE INDEX cleanup_batches_status ON cleanup_batches (status, created_at DESC);

CREATE INDEX audit_message_action ON audit (message_id, action) WHERE message_id IS NOT NULL;
