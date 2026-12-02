-- Attachment content, text and export (row mail-attachments). The bytes stay on the provider and in a content-addressed
-- cache on the host (never in this database); what is stored here is their hash, the extracted text that joins the
-- full-text index, and the record of what went into the documents inbox. Everything but attachment_exports can be
-- rebuilt from the provider.

ALTER TABLE attachments
  ADD COLUMN sha256 text,
  -- pending: to be read; done: text read (maybe empty); scan: pages without a text layer that OCR did not read;
  -- skipped: not a kind that carries text; failed: unreadable or gone from the provider.
  ADD COLUMN text_status text NOT NULL DEFAULT 'pending'
    CHECK (text_status IN ('pending', 'done', 'scan', 'skipped', 'failed')),
  ADD COLUMN text_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN text_next_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN text_pages integer,
  ADD COLUMN text_content text,
  ADD COLUMN text_extracted_at timestamptz,
  -- Filename and text in one vector, next to messages.search: a message matches by its body or by any attachment.
  ADD COLUMN search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(filename, '')), 'B')
    || setweight(to_tsvector('simple', left(coalesce(text_content, ''), 200000)), 'C')
  ) STORED;
CREATE INDEX attachments_search ON attachments USING gin (search);
CREATE INDEX attachments_text_pending ON attachments (text_next_at) WHERE text_status = 'pending';
CREATE INDEX attachments_sha256 ON attachments (sha256) WHERE sha256 IS NOT NULL;

-- Only PDFs and plain text carry text for now; the rest is skipped. The sync sets the same status on new rows
-- (src/attachments/kinds.ts).
UPDATE attachments SET text_status = 'skipped'
WHERE inline
  OR (size IS NOT NULL AND size > 26214400)
  OR NOT (
    content_type IN ('application/pdf', 'text/plain', 'text/csv')
    OR (content_type = 'application/octet-stream' AND lower(coalesce(filename, '')) LIKE '%.pdf')
  );

-- One row per attachment the core tried to hand to the documents inbox. 'exported': written there under `name`;
-- 'duplicate': the same bytes were exported before (another row has the same sha256), nothing was written;
-- 'failed': tried and failed, retried with a backoff until attempts run out.
CREATE TABLE attachment_exports (
  message_id integer NOT NULL,
  ordinal integer NOT NULL,
  sha256 text,
  status text NOT NULL CHECK (status IN ('exported', 'duplicate', 'failed')),
  reason text NOT NULL CHECK (reason IN ('triage', 'rule', 'request')),
  name text,
  attempts integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, ordinal),
  FOREIGN KEY (message_id, ordinal) REFERENCES attachments (message_id, ordinal) ON DELETE CASCADE
);
-- The dedup key: a hash is written once.
CREATE UNIQUE INDEX attachment_exports_written ON attachment_exports (sha256) WHERE status = 'exported';

-- The read-only views gain the hash and the export state (columns appended: CREATE OR REPLACE VIEW keeps the order).
CREATE OR REPLACE VIEW attachments_v AS
SELECT
  t.message_id,
  a.address AS account,
  m.subject,
  m.date,
  t.ordinal,
  t.filename,
  t.content_type,
  t.size,
  t.inline,
  t.sha256,
  e.status AS export_status
FROM attachments t
JOIN messages m ON m.id = t.message_id
JOIN accounts a ON a.id = m.account_id
LEFT JOIN attachment_exports e ON e.message_id = t.message_id AND e.ordinal = t.ordinal
WHERE m.gone_at IS NULL;
