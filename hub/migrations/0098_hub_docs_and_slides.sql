-- Hub documents & shared slide decks:
-- 1. Extend kb_pages with doc_kind ('doc' | 'slides') and non-unique owner_team_id
--    so any team can own multiple documents and slide decks while keeping team_id (UNIQUE)
--    strictly for each team's canonical Overview document.
-- 2. Generalize meeting_slides to support slides owned by either a meeting or a Hub slide deck (kb_page_id).
-- 3. Allow meetings to optionally link a Hub slide deck directly via slide_deck_page_id.

ALTER TABLE kb_pages ADD COLUMN doc_kind TEXT NOT NULL DEFAULT 'doc' CHECK (doc_kind IN ('doc', 'slides'));
ALTER TABLE kb_pages ADD COLUMN owner_team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_kb_pages_owner_team ON kb_pages(owner_team_id, removed_at, sort, title);

ALTER TABLE meetings ADD COLUMN slide_deck_page_id INTEGER REFERENCES kb_pages(id) ON DELETE SET NULL;

CREATE TABLE meeting_slides_v2 (
	id TEXT PRIMARY KEY,
	meeting_id INTEGER REFERENCES meetings(id) ON DELETE CASCADE,
	kb_page_id INTEGER REFERENCES kb_pages(id) ON DELETE CASCADE,
	position INTEGER NOT NULL DEFAULT 0,
	kind TEXT NOT NULL CHECK (kind IN ('title', 'article', 'video', 'image', 'embed')),
	title TEXT NOT NULL DEFAULT '',
	subtitle TEXT NOT NULL DEFAULT '',
	body_html TEXT NOT NULL DEFAULT '',
	source_url TEXT NOT NULL DEFAULT '',
	source_label TEXT NOT NULL DEFAULT '',
	media_key TEXT NOT NULL DEFAULT '',
	media_type TEXT NOT NULL DEFAULT '',
	poster_key TEXT NOT NULL DEFAULT '',
	meta_json TEXT NOT NULL DEFAULT '{}',
	created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
	created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	CHECK ((meeting_id IS NOT NULL AND kb_page_id IS NULL) OR (meeting_id IS NULL AND kb_page_id IS NOT NULL))
);

INSERT INTO meeting_slides_v2 (
	id, meeting_id, kb_page_id, position, kind, title, subtitle, body_html,
	source_url, source_label, media_key, media_type, poster_key, meta_json,
	created_by, created_at, updated_at
)
SELECT
	id, meeting_id, NULL, position, kind, title, subtitle, body_html,
	source_url, source_label, media_key, media_type, poster_key, meta_json,
	created_by, created_at, updated_at
FROM meeting_slides;

DROP TABLE meeting_slides;
ALTER TABLE meeting_slides_v2 RENAME TO meeting_slides;

CREATE INDEX IF NOT EXISTS idx_meeting_slides_meeting ON meeting_slides(meeting_id, position, id);
CREATE INDEX IF NOT EXISTS idx_meeting_slides_page ON meeting_slides(kb_page_id, position, id);
