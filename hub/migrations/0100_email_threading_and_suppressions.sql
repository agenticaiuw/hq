-- Track per-batch RFC Message-IDs and recipients so multi-batch BCC broadcasts thread accurately
-- for every recipient (both outbound follow-ups and inbound replies from any batch).
CREATE TABLE inbox_message_batches (
	id INTEGER PRIMARY KEY,
	inbox_message_id INTEGER NOT NULL REFERENCES inbox_messages(id) ON DELETE CASCADE,
	rfc_message_id TEXT NOT NULL,
	recipients TEXT NOT NULL DEFAULT ''
);
CREATE INDEX inbox_message_batches_msg ON inbox_message_batches(inbox_message_id);
CREATE INDEX inbox_message_batches_rfc ON inbox_message_batches(rfc_message_id);

-- Cache addresses Cloudflare rejected with E_RECIPIENT_SUPPRESSED (isolated via binary split)
-- so future multi-recipient BCC broadcasts skip them cleanly without failing whole 50-person batches.
CREATE TABLE email_suppressions (
	email TEXT PRIMARY KEY,
	reason TEXT NOT NULL DEFAULT '',
	suppressed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Allow scheduled replies/forwards to preserve an edited subject override when set.
ALTER TABLE inbox_scheduled ADD COLUMN subject TEXT NOT NULL DEFAULT '';

-- Non-fatal delivery note (e.g. skipped suppressed addresses or partial delivery summary),
-- distinct from fatal `error` so delivered broadcasts are not labeled "Not sent".
ALTER TABLE inbox_messages ADD COLUMN delivery_note TEXT NOT NULL DEFAULT '';
