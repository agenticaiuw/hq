import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { handbookPagePdf, meetingAgendaPdf, richHtmlToPdfMarkdown, safePdfFilename, slideDeckPdf } from '../src/lib/server/pdf.ts';
import type { DeckSlide } from '../src/lib/meet.ts';

// Minimal valid 1x1 red PNG
const TINY_PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64'
);

function fakeR2(files: Record<string, Uint8Array>): R2Bucket {
	return {
		async get(key: string) {
			const buf = files[key];
			if (!buf) return null;
			return {
				key,
				size: buf.byteLength,
				async arrayBuffer() {
					return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
				}
			} as unknown as R2ObjectBody;
		}
	} as unknown as R2Bucket;
}

test('safePdfFilename produces clean ASCII filenames', () => {
	assert.equal(safePdfFilename('Weekly AI Chit Chat', '2026-12-27-Agenda'), 'Weekly-AI-Chit-Chat-2026-12-27-Agenda.pdf');
	assert.equal(safePdfFilename('  Café & Slides! 🚀 ', 'Slides'), 'Cafe-Slides-Slides.pdf');
});

test('richHtmlToPdfMarkdown preserves sequential ordered lists across TipTap splits and formats embedded blocks', () => {
	const html =
		'<p>Discussion Points</p>' +
		'<ol><li><p><strong>OpenAI Skydive</strong></p></li></ol>' +
		'<ul><li><p>Demo video</p></li></ul>' +
		'<ol><li><p><strong>Interactive HTML UIs</strong></p></li></ol>' +
		'<div data-hub-block="ask" data-id="7"></div>' +
		'<div data-hub-block="decision" data-id="11"></div>';

	const md = richHtmlToPdfMarkdown(html, {
		roundsById: {
			7: {
				id: 7,
				kind: 'vote',
				prompt: 'Keep weekly Sunday cadence?',
				revealed: true,
				closed: true,
				createdAt: '2026-12-20T19:30:00Z',
				submittedCount: 5,
				myEntry: null,
				entries: [],
				counts: { up: 4, sideways: 1, down: 0 }
			}
		},
		decisionsById: {
			11: {
				id: 11,
				title: 'Use built-in Hub Meet for online calls',
				rule: 'All online meetings use /meet/[id].',
				scope: 'club',
				teamId: null,
				scopeLabel: 'Club',
				status: 'active',
				decidedHow: 'vote',
				ownerName: 'Evan Liu',
				stats: { agree: 8, tweak: 0, disagree: 0, total: 8, hasMajority: true, summary: '8 agree' },
				myVote: null,
				votes: [],
				canVote: true,
				canManage: true,
				isPresident: true
			}
		}
	});

	assert.match(md, /1\. \*\*OpenAI Skydive\*\*/);
	assert.match(md, /2\. \*\*Interactive HTML UIs\*\*/);
	assert.match(md, /Vote:\*\* Keep weekly Sunday cadence\?/);
	assert.match(md, /4 agree/);
	assert.match(md, /Decision \(Yes\):\*\* Use built-in Hub Meet/);
});

test('meetingAgendaPdf generates a valid multi-section PDF with unicode and clickable links', async () => {
	const bytes = await meetingAgendaPdf({
		meeting: {
			id: 122,
			title: 'Weekly AI Chit Chat — Winter Edition 🚀',
			date: '2026-12-27',
			time: '13:30',
			end_time: '15:00',
			location: 'https://hub.agenticaiuw.com/meet/122',
			kind: 'event',
			all_leads: 0,
			team_id: 1,
			team_name: 'Exec Board',
			team_kind: 'exec',
			host_name: 'Evan Liu',
			agenda:
				'<p>Discussion Points</p><ol><li><p><strong>OpenAI Skydive</strong></p></li></ol><ul><li><p>Read <a href="https://openai.com/index/meet-skydive/">launch post</a></p></li></ul><ol><li><p><strong>GPT-Live-1.2</strong></p></li></ol>',
			notes: 'Legacy note line',
			summary: '<p>Great turnout and strong ideas for spring.</p>'
		},
		zone: 'America/Chicago',
		updates: [{ name: 'Alex', body: '<p>Finished PCB layout.</p>' }],
		actions: [{ title: 'Ship PDF export', status: 'open', assignee_name: 'Evan Liu', due_date: '2026-12-27' }],
		decisions: [{ id: 1, title: 'Sunday 1:30 PM cadence', rule: 'Every Sunday over winter.', status: 'active', statsSummary: '10 agree' }],
		slidesCount: 20
	});

	assert.equal(Buffer.from(bytes.slice(0, 5)).toString('ascii'), '%PDF-');
	const parsed = await PDFDocument.load(bytes);
	assert.ok(parsed.getPageCount() >= 1);
});

test('handbookPagePdf exports multi-tab documents cleanly', async () => {
	const bytes = await handbookPagePdf({
		title: 'Hardware Architecture',
		area: 'Hardware',
		audience: 'members',
		body: '<!-- tab: Overview -->\n<p>Silent mouthing wearable overview.</p>\n<!-- tab: Firmware -->\n<p>nRF5340 BLE pipeline.</p>',
		zone: 'America/Chicago'
	});

	assert.equal(Buffer.from(bytes.slice(0, 5)).toString('ascii'), '%PDF-');
	const parsed = await PDFDocument.load(bytes);
	assert.ok(parsed.getPageCount() >= 1);
});

test('slideDeckPdf renders all 5 slide kinds, embeds PNG images, and paginates long articles', async () => {
	const longParagraphs = Array.from({ length: 28 }, (_, i) => `<p>Paragraph ${i + 1}: OpenAI Skydive demonstrates low-latency computer use across local applications with synchronized multimodal context.</p>`).join('');
	const slides: DeckSlide[] = [
		{
			id: 's1',
			meeting_id: 122,
			position: 0,
			kind: 'title',
			title: 'Weekly AI Chit Chat',
			subtitle: 'Dec 27, 2026',
			body_html: '',
			source_url: '',
			source_label: '',
			media_key: '',
			media_type: '',
			poster_key: '',
			meta_json: JSON.stringify({ eyebrow: 'Club Event', bullets: ['Skydive', 'Intelligent UI', 'GPT-Live-1.2'] }),
			created_by: 1,
			created_at: '',
			updated_at: ''
		},
		{
			id: 's2',
			meeting_id: 122,
			position: 1,
			kind: 'image',
			title: 'Discord · Skydive vs. Dots',
			subtitle: '',
			body_html: '',
			source_url: 'https://discord.com/channels/1/2/3',
			source_label: 'Discord',
			media_key: 'meet-media/122/discord-01.png',
			media_type: 'image/png',
			poster_key: '',
			meta_json: JSON.stringify({ xUrls: ['https://x.com/covacut/status/2133974058295497006'] }),
			created_by: 1,
			created_at: '',
			updated_at: ''
		},
		{
			id: 's3',
			meeting_id: 122,
			position: 2,
			kind: 'video',
			title: 'OpenAI Skydive — Launch Demo',
			subtitle: 'Desktop action demo',
			body_html: '',
			source_url: 'https://openai.com/index/meet-skydive/',
			source_label: 'OpenAI',
			media_key: 'meet-media/122/hero.mp4',
			media_type: 'video/mp4',
			poster_key: '',
			meta_json: '{}',
			created_by: 1,
			created_at: '',
			updated_at: ''
		},
		{
			id: 's4',
			meeting_id: 122,
			position: 3,
			kind: 'article',
			title: 'Meet Skydive',
			subtitle: 'Use your computer at the speed of thought.',
			body_html: `<h2>Overview</h2>${longParagraphs}`,
			source_url: 'https://openai.com/index/meet-skydive/',
			source_label: 'openai.com',
			media_key: '',
			media_type: '',
			poster_key: '',
			meta_json: JSON.stringify({ publishedAt: 'Dec 14, 2026' }),
			created_by: 1,
			created_at: '',
			updated_at: ''
		},
		{
			id: 's5',
			meeting_id: 122,
			position: 4,
			kind: 'embed',
			title: 'X · @NVIDIAAI',
			subtitle: '',
			body_html: '',
			source_url: 'https://x.com/NVIDIAAI/status/2134458337437864235',
			source_label: 'x.com',
			media_key: '',
			media_type: '',
			poster_key: '',
			meta_json: '{}',
			created_by: 1,
			created_at: '',
			updated_at: ''
		}
	];

	const bytes = await slideDeckPdf({
		title: 'Weekly AI Chit Chat',
		slides,
		files: fakeR2({ 'meet-media/122/discord-01.png': TINY_PNG }),
		hubUrl: 'https://hub.agenticaiuw.com/meetings/122?view=slides'
	});

	assert.equal(Buffer.from(bytes.slice(0, 5)).toString('ascii'), '%PDF-');
	const parsed = await PDFDocument.load(bytes);
	// 5 slides + at least 1 continuation page for the long article
	assert.ok(parsed.getPageCount() >= 6, `expected >= 6 pages, got ${parsed.getPageCount()}`);
	const firstPage = parsed.getPage(0);
	assert.equal(firstPage.getWidth(), 960);
	assert.equal(firstPage.getHeight(), 540);
});

test('slideDeckPdf handles an empty slide deck gracefully', async () => {
	const bytes = await slideDeckPdf({ title: 'Empty Deck', slides: [] });
	const parsed = await PDFDocument.load(bytes);
	assert.equal(parsed.getPageCount(), 1);
});
