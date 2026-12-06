-- A third reason an attachment is not exported: its file name (or a hash seen under such a name) marks it as a supplier's
-- terms, cancellation notice or privacy page. 'skipped_boilerplate' keeps the hash, so the same bytes attached to a later
-- mail are skipped without the name check.
ALTER TABLE attachment_exports DROP CONSTRAINT attachment_exports_status_check;
ALTER TABLE attachment_exports
  ADD CONSTRAINT attachment_exports_status_check
  CHECK (status IN ('exported', 'duplicate', 'failed', 'skipped_boilerplate'));
