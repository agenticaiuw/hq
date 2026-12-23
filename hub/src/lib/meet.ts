import { normalizeSafeUrl, sanitizeHtmlTokens } from './doc-html.ts';
import { esc } from './ui.ts';

export type SlideKind = 'title' | 'article' | 'video' | 'image' | 'embed';

export type CallPeerSummary = {
	peerId: string;
	memberId: number;
	name: string;
	mic: boolean;
	cam: boolean;
	screen: boolean;
	hand: boolean;
	joinedAt?: string;
};

export type DeckSyncState = {
	active: boolean;
	slideIndex: number;
	scrollRatio: number;
	videoTime: number;
	videoPlaying: boolean;
	presenterPeerId: string | null;
	presenterName: string;
	updatedAt: number;
};

export type RecordingSyncState = {
	active: boolean;
	sessionId: string | null;
	startedAt: string;
	startedEpochMs: number;
	by: string;
	peerId: string | null;
};


export type MeetPollKind = 'vote' | 'poll' | 'question';

export type MeetPollResponse = {
	voterKey: string;
	name: string;
	choice: string;
	text?: string;
	upvotes?: string[];
	updatedAt: string;
};

export type MeetPoll = {
	id: string;
	d1RoundId?: number | null;
	kind: MeetPollKind;
	prompt: string;
	options: string[];
	status: 'open' | 'revealed' | 'closed';
	createdBy: string;
	createdAt: string;
	responses: Record<string, MeetPollResponse>;
};

export type ChatMsg = {
	id: string;
	peerId: string;
	name: string;
	text: string;
	at: string;
};

export type DeckSlide = {
	id: string;
	meeting_id: number | null;
	kb_page_id?: number | null;
	position: number;
	kind: SlideKind;
	title: string;
	subtitle: string;
	body_html: string;
	source_url: string;
	source_label: string;
	media_key: string;
	media_type: string;
	poster_key: string;
	meta_json: string;
	created_by: number | null;
	created_at: string;
	updated_at: string;
};

export type MeetingSlide = DeckSlide;

export type SlideMeta = {
	eyebrow?: string;
	bullets?: string[];
	caption?: string;
	author?: string;
	publishedAt?: string;
	layout?: 'center' | 'split';
	xUrls?: string[];
};

export type RecordingTrackKind = 'camera' | 'presentation' | 'mix_audio' | 'composite';

export type RecordingTrack = {
	id: string;
	session_id: string;
	meeting_id: number;
	kind: RecordingTrackKind;
	label: string;
	peer_id: string;
	member_id: number | null;
	r2_key: string;
	media_type: string;
	width: number;
	height: number;
	offset_ms: number;
	duration_sec: number;
	size: number;
	status: 'recording' | 'ready' | 'failed';
	created_at: string;
	completed_at: string | null;
};

export type RecordingTimelineEvent = {
	tMs: number;
	type: 'speaker' | 'slide' | 'scroll' | 'video' | 'screen' | 'peer' | 'agenda' | 'poll';
	peerId?: string;
	memberId?: number;
	name?: string;
	active?: boolean;
	slideIndex?: number;
	slideId?: string;
	title?: string;
	kind?: string;
	scrollRatio?: number;
	playing?: boolean;
	videoTime?: number;
	mic?: boolean;
	cam?: boolean;
	agenda?: string;
	pollId?: string;
	prompt?: string;
	status?: string;
	summary?: string;
};

export type RecordingSession = {
	id: string;
	meeting_id: number;
	title: string;
	status: 'recording' | 'ready' | 'failed';
	started_by: number | null;
	starter_name: string;
	started_at: string;
	started_epoch_ms: number;
	ended_at: string | null;
	duration_sec: number;
	timeline_json: string;
	tracks: RecordingTrack[];
};

export const EMPTY_DECK_STATE: DeckSyncState = {
	active: false,
	slideIndex: 0,
	scrollRatio: 0,
	videoTime: 0,
	videoPlaying: false,
	presenterPeerId: null,
	presenterName: '',
	updatedAt: 0
};

export const EMPTY_RECORDING_STATE: RecordingSyncState = {
	active: false,
	sessionId: null,
	startedAt: '',
	startedEpochMs: 0,
	by: '',
	peerId: null
};

export function parseSlideMeta(raw: string | null | undefined): SlideMeta {
	if (!raw) return {};
	try {
		const obj = JSON.parse(raw);
		return obj && typeof obj === 'object' ? (obj as SlideMeta) : {};
	} catch {
		return {};
	}
}

export function formatDuration(seconds: number): string {
	const s = Math.max(0, Math.floor(seconds || 0));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const rem = s % 60;
	const pad = (n: number) => String(n).padStart(2, '0');
	return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
	const units = ['B', 'KB', 'MB', 'GB'];
	let v = bytes, i = 0;
	while (v >= 1024 && i < units.length - 1) (v /= 1024), i++;
	return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function meetMediaUrl(meetingId: number, mediaKey: string, guestToken = ''): string {
	if (!mediaKey) return '';
	if (/^https?:\/\//i.test(mediaKey)) return mediaKey;
	const asset = encodeURIComponent(mediaKey.split('/').pop() ?? mediaKey);
	const q = guestToken ? `?k=${encodeURIComponent(guestToken)}` : '';
	return `/meet/${meetingId}/media/${asset}${q}`;
}

export function pageMediaUrl(slug: string, mediaKey: string): string {
	if (!mediaKey) return '';
	if (/^https?:\/\//i.test(mediaKey)) return mediaKey;
	const asset = encodeURIComponent(mediaKey.split('/').pop() ?? mediaKey);
	return `/handbook/${encodeURIComponent(slug)}/media/${asset}`;
}

export function youtubeEmbedUrl(raw: string): string | null {
	try {
		const u = new URL(raw.trim());
		let id = '';
		if (u.hostname === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
		else if (/^(www\.|m\.)?youtube(-nocookie)?\.com$/i.test(u.hostname)) {
			if (u.pathname === '/watch') id = u.searchParams.get('v') ?? '';
			else if (u.pathname.startsWith('/embed/')) id = u.pathname.split('/')[2] ?? '';
			else if (u.pathname.startsWith('/shorts/')) id = u.pathname.split('/')[2] ?? '';
		}
		if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) return null;
		return `https://www.youtube-nocookie.com/embed/${id}?rel=0&modestbranding=1`;
	} catch {
		return null;
	}
}

export function vimeoEmbedUrl(raw: string): string | null {
	try {
		const u = new URL(raw.trim());
		if (!/(^|\.)vimeo\.com$/i.test(u.hostname)) return null;
		const m = /\/(?:video\/)?(\d+)/.exec(u.pathname);
		if (!m) return null;
		const h = u.searchParams.get('h');
		return `https://player.vimeo.com/video/${m[1]}${h && /^[a-z0-9]+$/i.test(h) ? `?h=${h}` : ''}`;
	} catch {
		return null;
	}
}


export function xTweetId(raw: string): string | null {
	try {
		const u = new URL(raw.trim());
		if (!/^(www\.|mobile\.)?(x|twitter)\.com$/i.test(u.hostname)) return null;
		const m = /\/status(?:es)?\/(\d{5,25})/i.exec(u.pathname);
		return m ? m[1] : null;
	} catch {
		return null;
	}
}

export function xEmbedUrl(raw: string): string | null {
	const id = xTweetId(raw);
	if (!id) return null;
	return `https://platform.twitter.com/embed/Tweet.html?id=${id}&theme=dark&dnt=true`;
}

export function safeEmbedUrl(raw: string): string | null {
	const yt = youtubeEmbedUrl(raw);
	if (yt) return yt;
	const vm = vimeoEmbedUrl(raw);
	if (vm) return vm;
	const tw = xEmbedUrl(raw);
	if (tw) return tw;
	try {
		const u = new URL(raw.trim());
		if (u.protocol !== 'https:') return null;
		return u.toString();
	} catch {
		return null;
	}
}

const ARTICLE_TAGS = new Set(
	'h1 h2 h3 h4 p br strong b em i u s del mark code pre blockquote ul ol li hr a img figure figcaption table thead tbody tr th td div span section video source'.split(' ')
);
const ARTICLE_VOID = new Set(['br', 'hr', 'img', 'source']);
const SAFE_MEDIA_SRC = /^(?:https:\/\/|\/(?:meet\/\d+\/media|handbook\/[^/]+\/media)\/)/i;
const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;

/** Sanitizes rich scrollable article HTML for safe dark-mode rendering inside the Meet stage. */
export function sanitizeArticleHtml(html: string): string {
	return sanitizeHtmlTokens(html || '', {
		allowed: ARTICLE_TAGS,
		voidTags: ARTICLE_VOID,
		emitStart(tag, attrs) {
			if (tag === 'a') {
				const href = normalizeSafeUrl(attrs.get('href') ?? '', SAFE_LINK);
				return href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">` : '<span>';
			}
			if (tag === 'img') {
				const src = normalizeSafeUrl(attrs.get('src') ?? '', SAFE_MEDIA_SRC);
				if (!src) return '';
				const alt = esc((attrs.get('alt') ?? '').slice(0, 300));
				return `<img src="${esc(src)}" alt="${alt}" loading="lazy" />`;
			}
			if (tag === 'video') {
				const src = normalizeSafeUrl(attrs.get('src') ?? '', SAFE_MEDIA_SRC);
				const poster = normalizeSafeUrl(attrs.get('poster') ?? '', SAFE_MEDIA_SRC);
				const parts = ['controls', 'playsinline', 'preload="metadata"'];
				if (src) parts.push(`src="${esc(src)}"`);
				if (poster) parts.push(`poster="${esc(poster)}"`);
				return `<video ${parts.join(' ')}>`;
			}
			if (tag === 'source') {
				const src = normalizeSafeUrl(attrs.get('src') ?? '', SAFE_MEDIA_SRC);
				if (!src) return '';
				const type = (attrs.get('type') ?? '').replace(/[^a-zA-Z0-9/.;=+ -]/g, '').slice(0, 60);
				return `<source src="${esc(src)}"${type ? ` type="${esc(type)}"` : ''} />`;
			}
			if (tag === 'div' || tag === 'section' || tag === 'span' || tag === 'p' || tag === 'blockquote' || tag === 'figure') {
				const cls = (attrs.get('class') ?? '')
					.split(/\s+/)
					.filter((c) => /^(callout|lead|stat-grid|stat-card|quote|article-meta|tag-row|tag)$/.test(c))
					.join(' ');
				return cls ? `<${tag} class="${cls}">` : `<${tag}>`;
			}
			return `<${tag}>`;
		}
	});
}
