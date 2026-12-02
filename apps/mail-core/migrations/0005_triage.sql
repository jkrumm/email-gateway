-- Triage v2 (row mail-triage): two more header signals for the rules, and the bookkeeping of the rules pass, the label
-- write-back and the model's token use. Every statement runs with search_path = mail (the client sets it).

-- Precedence (bulk, list, junk) and Auto-Submitted (auto-generated, auto-replied), stored from now on. Mail synced
-- before this migration has them null: the rules fall back on the other signals for it.
ALTER TABLE messages ADD COLUMN precedence text;
ALTER TABLE messages ADD COLUMN auto_submitted text;

-- Sender history: the earlier mail of one sender, by equality.
CREATE INDEX messages_from_addr ON messages (from_addr);

-- Who the owner has written to: the reply lookup (to_addrs && an own address) runs once per pending message.
CREATE INDEX messages_to_addrs ON messages USING gin (to_addrs);

-- rules_checked_at: the rules looked at this pending row (a row they could not decide waits for the model).
-- labeled_tier: the tier whose gw/ label the core last put on the message; the write-back changes it when the tier does.
-- input_tokens, output_tokens: what the model reported for this message, so a backfill's cost is a sum, not a guess.
ALTER TABLE classifications
  ADD COLUMN rules_checked_at timestamptz,
  ADD COLUMN labeled_tier text CHECK (labeled_tier IN ('needs_me', 'worth_reading', 'records', 'noise')),
  ADD COLUMN labeled_at timestamptz,
  ADD COLUMN label_error text,
  ADD COLUMN label_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN label_next_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN input_tokens integer,
  ADD COLUMN output_tokens integer;

-- A row the owner's cleanup rules tiered at ingest was decided without a model: the rules pass has seen it.
UPDATE classifications SET rules_checked_at = classified_at WHERE status = 'done';
-- The write-back's queue: done rows whose label is not yet what the tier says.
CREATE INDEX classifications_label_queue ON classifications (label_next_at)
  WHERE status = 'done' AND tier IS NOT NULL;
