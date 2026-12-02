-- Mail writes (row mail-writes): the drafts the core made, the calendar events it made, and an audit that cannot change.
-- Every statement runs with search_path = mail (the client sets it).

-- A draft this core created, with the key that made it. Only that key (or the owner's session) may update or discard it.
-- provider_ref names the current version on the provider: Proton the draft's Message-ID with its brackets (each version
-- carries a new one), Gmail the draft id (stable across updates). The content is never kept here.
CREATE TABLE drafts (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  created_by text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'discarded')),
  provider_ref text NOT NULL,
  -- The mirrored message a reply answers.
  reply_to_message integer REFERENCES messages (id) ON DELETE SET NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  discarded_at timestamptz
);
CREATE INDEX drafts_state ON drafts (state, created_at DESC);

-- A calendar event this core created: the only kind it may delete.
CREATE TABLE calendar_events (
  calendar_id text NOT NULL,
  event_id text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (calendar_id, event_id)
);

-- The audit records who did what; it is never edited and never pruned by the application.
CREATE FUNCTION audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit is append-only';
END
$$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();
