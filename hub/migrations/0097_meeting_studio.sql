-- Dedicated Google Meet studio: embedded presentation slides & multi-track ISO recordings in Cloudflare R2.

CREATE TABLE IF NOT EXISTS meeting_slides (
	id TEXT PRIMARY KEY,
	meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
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
	updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_meeting_slides_meeting ON meeting_slides(meeting_id, position, id);

-- One recording session spans all simultaneous ISO tracks (each speaker's camera+mic, presentation, master audio mix)
-- plus the millisecond-accurate speaker/slide/scroll timeline JSON for post-production editing agents.
CREATE TABLE IF NOT EXISTS meeting_recording_sessions (
	id TEXT PRIMARY KEY,
	meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
	title TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'recording' CHECK (status IN ('recording', 'ready', 'failed')),
	started_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
	starter_name TEXT NOT NULL DEFAULT '',
	started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	started_epoch_ms INTEGER NOT NULL DEFAULT 0,
	ended_at TEXT,
	duration_sec INTEGER NOT NULL DEFAULT 0,
	timeline_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_meeting_rec_sessions_meeting ON meeting_recording_sessions(meeting_id, started_at DESC);

CREATE TABLE IF NOT EXISTS meeting_recording_tracks (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL REFERENCES meeting_recording_sessions(id) ON DELETE CASCADE,
	meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
	kind TEXT NOT NULL CHECK (kind IN ('camera', 'presentation', 'mix_audio', 'composite')),
	label TEXT NOT NULL DEFAULT '',
	peer_id TEXT NOT NULL DEFAULT '',
	member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
	r2_key TEXT NOT NULL,
	upload_id TEXT NOT NULL DEFAULT '',
	parts_json TEXT NOT NULL DEFAULT '[]',
	media_type TEXT NOT NULL DEFAULT 'video/webm',
	width INTEGER NOT NULL DEFAULT 0,
	height INTEGER NOT NULL DEFAULT 0,
	offset_ms INTEGER NOT NULL DEFAULT 0,
	duration_sec INTEGER NOT NULL DEFAULT 0,
	size INTEGER NOT NULL DEFAULT 0,
	status TEXT NOT NULL DEFAULT 'recording' CHECK (status IN ('recording', 'ready', 'failed')),
	created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_meeting_rec_tracks_session ON meeting_recording_tracks(session_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_meeting_rec_tracks_meeting ON meeting_recording_tracks(meeting_id, created_at DESC);
