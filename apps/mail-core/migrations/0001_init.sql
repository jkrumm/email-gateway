-- The mail core's schema (docs/architecture.md, Decisions 2026-12-02). The provider stays the source of truth: every
-- table here can be rebuilt by a sync, except classifications, topics and audit, which cost model calls or record
-- who did what. Every statement runs with search_path = mail (the client sets it).

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA mail;

-- One mailbox owner: a Proton address (one Bridge credential in split mode) or a Gmail account.
CREATE TABLE accounts (
  id text PRIMARY KEY, -- '<provider>:<address>'
  provider text NOT NULL CHECK (provider IN ('proton', 'gmail')),
  address text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'syncing', 'ok', 'error')),
  -- An error class name, never a message: a server's message can carry an address.
  last_error text,
  last_sync_started_at timestamptz,
  last_sync_at timestamptz,
  last_success_at timestamptz,
  backfill_started_at timestamptz,
  headers_complete_at timestamptz,
  bodies_complete_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A synced folder (Proton folders and Labels/*, Gmail's All Mail, Spam and Trash) and its cursor: the UIDVALIDITY the
-- stored UIDs belong to, the server's message count at the last tick, and the CONDSTORE bookmark where there is one.
CREATE TABLE mailboxes (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  path text NOT NULL,
  special_use text,
  uid_validity bigint,
  highest_modseq text,
  provider_count integer,
  pending_headers integer NOT NULL DEFAULT 0,
  last_synced_at timestamptz,
  PRIMARY KEY (account_id, path)
);

CREATE TABLE threads (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  -- Gmail's X-GM-THRID; null for a thread derived from Message-ID, In-Reply-To and References.
  provider_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, provider_key)
);

-- Every message id a message names (its own, In-Reply-To, References) points at its thread, so a reply that arrives
-- before its parent still lands in the same thread, and a message that connects two threads merges them.
CREATE TABLE thread_refs (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  ref text NOT NULL,
  thread_id integer NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
  PRIMARY KEY (account_id, ref)
);
CREATE INDEX thread_refs_thread ON thread_refs (thread_id);

-- One matter across threads, senders and accounts.
CREATE TABLE topics (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL,
  summary text,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  importance integer NOT NULL DEFAULT 1,
  first_date timestamptz,
  last_date timestamptz,
  organisation text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per message per account, keyed on the provider's identity: 'gm:<X-GM-MSGID>' for Gmail,
-- 'mid:<Message-ID>' for Proton, 'hash:<sha256>' when a message has no Message-ID. A move or a label is a change in
-- locations and message_labels, never a new row.
CREATE TABLE messages (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  identity text NOT NULL,
  message_id text,
  in_reply_to text,
  refs text[] NOT NULL DEFAULT '{}',
  thread_id integer REFERENCES threads (id) ON DELETE SET NULL,
  topic_id integer REFERENCES topics (id) ON DELETE SET NULL,
  subject text NOT NULL DEFAULT '',
  from_addr text NOT NULL DEFAULT '',
  from_name text,
  to_addrs text[] NOT NULL DEFAULT '{}',
  cc_addrs text[] NOT NULL DEFAULT '{}',
  -- from, to and cc in one string: the search vector's address part (array_to_string is not immutable).
  addresses text NOT NULL DEFAULT '',
  date timestamptz,
  size integer,
  has_attachments boolean NOT NULL DEFAULT false,
  flags text[] NOT NULL DEFAULT '{}',
  -- Gmail's X-GM-LABELS as the server reported them; message_labels is derived from this and the locations.
  provider_labels text[] NOT NULL DEFAULT '{}',
  list_id text,
  list_unsubscribe text,
  list_unsubscribe_post boolean NOT NULL DEFAULT false,
  body_text text,
  body_html text,
  body_fetched_at timestamptz,
  body_attempts integer NOT NULL DEFAULT 0,
  body_error text,
  -- Set when no synced folder holds the message any more; a re-sight clears it. Hidden from reads.
  gone_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- 'simple': German and English mail in one index, words matched as written (case-folded).
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', subject), 'A')
    || setweight(to_tsvector('simple', addresses), 'B')
    || setweight(to_tsvector('simple', left(coalesce(body_text, ''), 100000)), 'C')
  ) STORED,
  UNIQUE (account_id, identity)
);
CREATE INDEX messages_search ON messages USING gin (search);
CREATE INDEX messages_from_trgm ON messages USING gin (from_addr gin_trgm_ops);
CREATE INDEX messages_subject_trgm ON messages USING gin (subject gin_trgm_ops);
CREATE INDEX messages_account_date ON messages (account_id, date DESC);
CREATE INDEX messages_date ON messages (date DESC);
CREATE INDEX messages_thread ON messages (thread_id);
CREATE INDEX messages_topic ON messages (topic_id);
CREATE INDEX messages_message_id ON messages (account_id, message_id);
CREATE INDEX messages_body_pending ON messages (date DESC) WHERE body_fetched_at IS NULL;

-- Where a message sits on the provider: one row per (mailbox, UID). The stored UIDs belong to mailboxes.uid_validity.
CREATE TABLE locations (
  account_id text NOT NULL,
  mailbox text NOT NULL,
  uid bigint NOT NULL,
  message_id integer NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  PRIMARY KEY (account_id, mailbox, uid),
  FOREIGN KEY (account_id, mailbox) REFERENCES mailboxes (account_id, path) ON DELETE CASCADE
);
CREATE INDEX locations_message ON locations (message_id);

-- The set of folders and labels a message is in: Proton folders and Labels/* from its locations, Gmail's X-GM-LABELS
-- plus its Spam or Trash folder.
CREATE TABLE message_labels (
  message_id integer NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  label text NOT NULL,
  PRIMARY KEY (message_id, label)
);
CREATE INDEX message_labels_label ON message_labels (label);

-- Attachment metadata from the body structure; the content is fetched from the provider on demand.
CREATE TABLE attachments (
  message_id integer NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  part text NOT NULL,
  filename text,
  content_type text NOT NULL,
  size integer,
  inline boolean NOT NULL DEFAULT false,
  PRIMARY KEY (message_id, ordinal)
);

-- What the model said about a message, and where it is in the queue (pending, done, failed).
CREATE TABLE classifications (
  message_id integer PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  category text,
  priority text,
  action_required boolean,
  summary text,
  suggested_action text,
  language text,
  facts jsonb,
  tier text CHECK (tier IN ('needs_me', 'worth_reading', 'records', 'noise')),
  model text,
  topic_status text NOT NULL DEFAULT 'pending' CHECK (topic_status IN ('pending', 'done', 'skipped', 'failed')),
  classified_at timestamptz,
  last_error text
);
CREATE INDEX classifications_queue ON classifications (next_attempt_at) WHERE status = 'pending';
CREATE INDEX classifications_tier ON classifications (tier);

-- Every write the core makes on a provider (row mail-writes and later): who, what, which message, the answer.
CREATE TABLE audit (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  account_id text,
  message_id integer,
  detail jsonb
);

-- Read-only SQL for agents and notebooks: role mail_read sees these two views and nothing else.
CREATE VIEW messages_v AS
SELECT
  m.id,
  a.provider,
  a.address AS account,
  m.subject,
  m.from_addr,
  m.from_name,
  m.to_addrs,
  m.cc_addrs,
  m.date,
  m.size,
  m.has_attachments,
  m.flags,
  m.list_id,
  m.thread_id,
  m.topic_id,
  ARRAY(SELECT l.label FROM message_labels l WHERE l.message_id = m.id ORDER BY l.label) AS labels,
  c.category,
  c.tier,
  c.priority,
  c.action_required,
  c.summary,
  m.body_text
FROM messages m
JOIN accounts a ON a.id = m.account_id
LEFT JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
WHERE m.gone_at IS NULL;

CREATE VIEW attachments_v AS
SELECT
  t.message_id,
  a.address AS account,
  m.subject,
  m.date,
  t.ordinal,
  t.filename,
  t.content_type,
  t.size,
  t.inline
FROM attachments t
JOIN messages m ON m.id = t.message_id
JOIN accounts a ON a.id = m.account_id
WHERE m.gone_at IS NULL;

-- The role exists on the host (dotfiles config/postgres/cluster.yaml), not in a test database.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mail_read') THEN
    GRANT SELECT ON messages_v, attachments_v TO mail_read;
  END IF;
END
$$;
