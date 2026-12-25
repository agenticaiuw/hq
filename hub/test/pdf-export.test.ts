import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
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

function makeSyntheticPng(width: number, height: number, colorType: 2 | 6): Uint8Array {
	const bpp = colorType === 6 ? 4 : 3;
	const rowLen = 1 + width * bpp;
	const raw = new Uint8Array(rowLen * height);
	for (let y = 0; y < height; y++) {
		const rowStart = y * rowLen;
		raw[rowStart] = y % 2 === 0 ? 0 : 1; // mix None and Sub PNG filters
		for (let x = 0; x < width; x++) {
			const off = rowStart + 1 + x * bpp;
			raw[off] = (x * 7) & 0xff;
			raw[off + 1] = (y * 5) & 0xff;
			raw[off + 2] = 180;
			if (colorType === 6) raw[off + 3] = x % 2 === 0 ? 255 : 128;
		}
	}
	const idat = deflateSync(raw);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bitDepth
	ihdr[9] = colorType;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	const chunk = (type: string, data: Uint8Array) => {
		const out = Buffer.alloc(12 + data.byteLength);
		out.writeUInt32BE(data.byteLength, 0);
		out.write(type, 4, 4, 'ascii');
		out.set(data, 8);
		return out;
	};
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', idat),
		chunk('IEND', Buffer.alloc(0))
	]);
}

test('slideDeckPdf embeds high-res RGB PNGs via zero-copy FlateDecode and RGBA PNGs via streaming flatten', async () => {
	const bigRgb = makeSyntheticPng(2000, 1500, 2);
	const rgba = makeSyntheticPng(64, 48, 6);
	const slides: DeckSlide[] = [
		{
			id: 'big-rgb',
			meeting_id: 122,
			position: 0,
			kind: 'image',
			title: 'High-Res RGB Screenshot',
			subtitle: '',
			body_html: '',
			source_url: '',
			source_label: '',
			media_key: 'meet-media/122/big-rgb.png',
			media_type: 'image/png',
			poster_key: '',
			meta_json: '{}',
			created_by: 1,
			created_at: '',
			updated_at: ''
		},
		{
			id: 'alpha-rgba',
			meeting_id: 122,
			position: 1,
			kind: 'image',
			title: 'RGBA Transparent Screenshot',
			subtitle: '',
			body_html: '',
			source_url: '',
			source_label: '',
			media_key: 'meet-media/122/alpha-rgba.png',
			media_type: 'image/png',
			poster_key: '',
			meta_json: '{}',
			created_by: 1,
			created_at: '',
			updated_at: ''
		}
	];

	const start = performance.now();
	const bytes = await slideDeckPdf({
		title: 'Retina Deck',
		slides,
		files: fakeR2({
			'meet-media/122/big-rgb.png': bigRgb,
			'meet-media/122/alpha-rgba.png': rgba
		})
	});
	const elapsedMs = performance.now() - start;

	const parsed = await PDFDocument.load(bytes);
	assert.equal(parsed.getPageCount(), 2);
	const pdfText = Buffer.from(bytes).toString('latin1');
	assert.ok(pdfText.includes('/Predictor 15'), 'expected zero-copy FlateDecode Predictor 15 for RGB PNG');
	assert.ok(pdfText.includes('/Width 2000') && pdfText.includes('/Height 1500'), 'expected 2000x1500 RGB image XObject');
	assert.ok(pdfText.includes('/Width 64') && pdfText.includes('/Height 48'), 'expected 64x48 flattened RGBA image XObject');
	assert.ok(elapsedMs < 2000, `expected fast PNG embedding, took ${elapsedMs.toFixed(1)}ms`);
});

test('richHtmlToPdfMarkdown preserves sequential numbering for nested sub-bullets and explicit <ol start>', () => {
	const html =
		'<p>Discussion Points</p>' +
		'<ol>' +
		'<li><p><strong>OpenAI Skydive</strong></p><ul><li><p>Read <a href="https://openai.com/index/meet-skydive/">Meet Skydive</a></p></li><li><p>Security trade-offs</p></li></ul></li>' +
		'<li><p><strong>METR Report</strong></p><ul><li><p>Agent ensembles &amp; RIDs</p></li></ul></li>' +
		'</ol>' +
		'<p>Continued later:</p>' +
		'<ol start="5"><li><p><strong>OpenAI EIM-1</strong></p></li></ol>';

	const md = richHtmlToPdfMarkdown(html);
	assert.match(md, /1\. \*\*OpenAI Skydive\*\*/);
	assert.match(md, /  - Read \[Meet Skydive\]\(https:\/\/openai\.com\/index\/meet-skydive\/\)/);
	assert.match(md, /  - Security trade-offs/);
	assert.match(md, /2\. \*\*METR Report\*\*/);
	assert.match(md, /  - Agent ensembles & RIDs/);
	assert.match(md, /5\. \*\*OpenAI EIM-1\*\*/);
	assert.doesNotMatch(md, /^3\./m);
});
