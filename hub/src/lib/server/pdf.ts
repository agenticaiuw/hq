import {
	PDFDocument,
	PDFHexString,
	PDFName,
	PDFString,
	StandardFonts,
	concatTransformationMatrix,
	drawObject,
	popGraphicsState,
	pushGraphicsState,
	rgb,
	type PDFFont,
	type PDFPage,
	type PDFRef,
	type RGB
} from 'pdf-lib';
import { formatDate, formatTimeRange, todayIn } from '../dates.ts';
import { decodeHtmlEntities, htmlToMarkdown, isRichHtml, normalizeSafeUrl, parseDocTabs } from '../doc-html.ts';
import { fillLive, type Live } from '../site.ts';
import { parseSlideMeta, xTweetId, youtubeEmbedUrl, type DeckSlide } from '../meet.ts';
import { meetingTeams, teamNames, type Content, type LiveDecisionBlock, type LiveRoundState, type Revision } from '../meetings.ts';
import { statusLabel } from '../decisions.ts';
import { all, TASK_SELECT } from './db.ts';
import { decisionsFromMeeting, meetingDecisionBlocks } from './decisions.ts';
import { getMeetingLiveSnapshot, meetingContent, summaryRevisions } from './meetings.ts';
import { listSlides } from './meet-studio.ts';
import type { Env, MeetingRow, TaskRow, Viewer } from '../types.ts';

type Run = { text: string; bold: boolean; href?: string };

const REPLACE: Record<string, string> = {
	'\u2192': '->',
	'\u2190': '<-',
	'\u2264': '<=',
	'\u2265': '>=',
	'\u2248': '~',
	'\u00a0': ' ',
	'\u2015': '-',
	'\u2212': '-',
	'\u2026': '...',
	'\u2713': 'v',
	'\u2714': 'v',
	'\u2715': 'x',
	'\u00d7': 'x',
	'\u200b': '',
	'\ufeff': ''
};

export function safePdfFilename(title: string, suffix: string): string {
	const slug = (title || 'Document')
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^A-Za-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 64) || 'Document';
	return `${slug}-${suffix}.pdf`;
}

export function pdfResponse(bytes: Uint8Array, filename: string, download: boolean): Response {
	return new Response(bytes as BodyInit, {
		headers: {
			'Content-Type': 'application/pdf',
			'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
			'Cache-Control': 'no-store'
		}
	});
}

function cleanText(font: PDFFont, text: string, cache: Map<string, boolean>): string {
	let out = '';
	for (const ch of text.normalize('NFC')) {
		const mapped = REPLACE[ch] ?? ch;
		for (const c of mapped) {
			let ok = cache.get(c);
			if (ok === undefined) {
				try {
					font.encodeText(c);
					ok = true;
				} catch {
					ok = false;
				}
				cache.set(c, ok);
			}
			if (ok) out += c;
		}
	}
	return out;
}

function addUriAnnotation(doc: PDFDocument, page: PDFPage, rect: [number, number, number, number], url: string) {
	const safe = normalizeSafeUrl(url);
	if (!safe || !/^https?:\/\//i.test(safe)) return;
	const link = doc.context.obj({
		Type: PDFName.of('Annot'),
		Subtype: PDFName.of('Link'),
		Rect: rect,
		Border: [0, 0, 0],
		A: {
			Type: PDFName.of('Action'),
			S: PDFName.of('URI'),
			URI: PDFString.of(safe)
		}
	});
	const ref = doc.context.register(link);
	page.node.addAnnot(ref);
}

function inlineRuns(md: string): Run[] {
	const stripped = md
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => (alt.trim() ? `[Image: ${alt.trim()}]` : ''))
		.replace(/`([^`]+)`/g, '$1')
		.replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2');

	const runs: Run[] = [];
	const tokenRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*]+)\*\*/g;
	let last = 0;
	for (let m; (m = tokenRe.exec(stripped)); ) {
		if (m.index > last) {
			runs.push({ text: stripped.slice(last, m.index).replace(/\*([^*]+)\*/g, '$1'), bold: false });
		}
		if (m[1] && m[2]) {
			runs.push({ text: m[1].replace(/\*\*/g, ''), bold: false, href: m[2] });
		} else if (m[3]) {
			runs.push({ text: m[3], bold: true });
		}
		last = tokenRe.lastIndex;
	}
	if (last < stripped.length) {
		runs.push({ text: stripped.slice(last).replace(/\*([^*]+)\*/g, '$1'), bold: false });
	}
	return runs.filter((r) => r.text.length > 0);
}

function convertHtmlListsToMarkdown(html: string): string {
	const tagRe = /<(\/?)(ol|ul|li)\b([^>]*)>/gi;
	const tokens: { index: number; end: number; close: boolean; tag: 'ol' | 'ul' | 'li'; attrs: string }[] = [];
	for (let m; (m = tagRe.exec(html)); ) {
		tokens.push({
			index: m.index,
			end: m.index + m[0].length,
			close: m[1] === '/',
			tag: m[2].toLowerCase() as 'ol' | 'ul' | 'li',
			attrs: m[3] ?? ''
		});
	}
	if (!tokens.length) return htmlToMarkdown(html);

	// Count direct <li> children of a list starting at token index `startIdx`.
	const directLiCount = (startIdx: number): number => {
		let listDepth = 0, count = 0;
		for (let j = startIdx + 1; j < tokens.length; j++) {
			const tk = tokens[j];
			if (tk.tag === 'ol' || tk.tag === 'ul') {
				if (!tk.close) listDepth++;
				else if (listDepth === 0) break;
				else listDepth--;
			} else if (tk.tag === 'li' && !tk.close && listDepth === 0) {
				count++;
			}
		}
		return count;
	};

	const inlineListItem = (frag: string) =>
		htmlToMarkdown(frag)
			.replace(/^[-*]\s+/gm, '')
			.replace(/\n+/g, ' ')
			.trim();

	type ListFrame = { kind: 'ol' | 'ul' | 'taskList'; nextNum: number };
	const listStack: ListFrame[] = [];
	let topOlCounter = 0;
	let out = '';
	let cursor = 0;
	let activeLiBuf: string | null = null;
	let activeLiPrefix = '';
	let activeLiEmitted = false;

	const flushLiText = () => {
		if (activeLiBuf === null) return;
		const text = inlineListItem(activeLiBuf);
		activeLiBuf = '';
		if (text) {
			out += `${activeLiEmitted ? '\n' : ''}${activeLiPrefix}${text}\n`;
			activeLiEmitted = true;
		}
	};

	for (let i = 0; i < tokens.length; i++) {
		const tk = tokens[i];
		const chunk = html.slice(cursor, tk.index);
		cursor = tk.end;

		if (listStack.length === 0) {
			const mdChunk = htmlToMarkdown(chunk);
			if (mdChunk) out += `${out && !out.endsWith('\n\n') ? '\n\n' : ''}${mdChunk}\n\n`;
		} else if (activeLiBuf !== null) {
			activeLiBuf += chunk;
		}

		if (tk.tag === 'ol' || tk.tag === 'ul') {
			if (!tk.close) {
				if (listStack.length > 0) flushLiText();
				else out += '\n\n';

				if (tk.tag === 'ol') {
					const sm = /\bstart\s*=\s*["']?(\d+)/i.exec(tk.attrs);
					const explicitStart = sm ? parseInt(sm[1], 10) : NaN;
					const itemCount = directLiCount(i);
					let startNum = 1;
					if (Number.isInteger(explicitStart) && explicitStart >= 1) {
						startNum = explicitStart;
					} else if (listStack.length === 0 && itemCount === 1 && topOlCounter > 0) {
						// Legacy TipTap split: single-item <ol> following a previous top-level <ol>
						startNum = topOlCounter + 1;
					}
					listStack.push({ kind: 'ol', nextNum: startNum });
				} else {
					const isTask = /data-type\s*=\s*["']?taskList/i.test(tk.attrs);
					listStack.push({ kind: isTask ? 'taskList' : 'ul', nextNum: 1 });
				}
			} else if (listStack.length > 0) {
				flushLiText();
				activeLiBuf = null;
				listStack.pop();
				if (listStack.length === 0) out += '\n\n';
			}
		} else if (tk.tag === 'li') {
			if (!tk.close) {
				flushLiText();
				const frame = listStack.at(-1);
				const depth = Math.max(0, listStack.length - 1);
				const pad = '  '.repeat(depth);
				if (frame?.kind === 'ol') {
					const num = frame.nextNum++;
					if (listStack.length === 1) topOlCounter = num;
					activeLiPrefix = `${pad}${num}. `;
				} else if (frame?.kind === 'taskList' || /data-type\s*=\s*["']?taskItem/i.test(tk.attrs)) {
					const checked = /data-checked\s*=\s*["']?true/i.test(tk.attrs);
					activeLiPrefix = `${pad}- [${checked ? 'x' : ' '}] `;
				} else {
					activeLiPrefix = `${pad}- `;
				}
				activeLiBuf = '';
				activeLiEmitted = false;
			} else {
				flushLiText();
				activeLiBuf = null;
				activeLiEmitted = false;
			}
		}
	}

	if (cursor < html.length) {
		const mdTail = htmlToMarkdown(html.slice(cursor));
		if (mdTail) out += `${out && !out.endsWith('\n\n') ? '\n\n' : ''}${mdTail}`;
	}
	return out;
}

/** Convert rich HTML (TipTap / article HTML) to structured Markdown, preserving ordered lists and Hub embedded blocks. */
export function richHtmlToPdfMarkdown(
	src: string,
	blocks?: {
		roundsById?: Record<number, LiveRoundState>;
		decisionsById?: Record<number, LiveDecisionBlock>;
	}
): string {
	const raw = (src ?? '').trim();
	if (!raw) return '';
	if (!isRichHtml(raw) && !/<(?:p|div|ul|ol|li|h[1-6]|blockquote|hr|pre|table|figure|img)\b/i.test(raw)) {
		return raw;
	}

	let html = raw;

	// Replace embedded Hub Ask / Decision blocks with readable Markdown summaries.
	html = html.replace(/<div\b[^>]*data-hub-block="(ask|decision)"[^>]*data-id="(\d+)"[^>]*><\/div>/gi, (_, kindRaw: string, idRaw: string) => {
		const blockId = Number(idRaw);
		const kind = kindRaw.toLowerCase();
		if (kind === 'ask') {
			const round = blocks?.roundsById?.[blockId];
			if (!round) return '';
			const lines = [`> **${round.kind === 'vote' ? 'Vote' : 'Ask'}:** ${round.prompt}`];
			if (round.kind === 'vote' && round.counts && (round.revealed || round.closed)) {
				lines.push(`> Tally: ${round.counts.up} agree · ${round.counts.sideways} neutral · ${round.counts.down} disagree`);
			} else if (round.revealed || round.closed) {
				for (const e of round.entries ?? []) {
					const txt = (e.body || '').trim();
					if (txt) lines.push(`> - ${e.name}: ${txt}`);
				}
			} else if (round.submittedCount > 0) {
				lines.push(`> ${round.submittedCount} response${round.submittedCount === 1 ? '' : 's'} submitted`);
			}
			return `\n\n${lines.join('\n')}\n\n`;
		}
		const dec = blocks?.decisionsById?.[blockId];
		if (!dec) return '';
		const lines = [`> **Decision (${statusLabel(dec.status)}):** ${dec.title}`];
		if (dec.rule?.trim()) lines.push(`> ${dec.rule.trim()}`);
		if (dec.stats?.summary) lines.push(`> Votes: ${dec.stats.summary}`);
		return `\n\n${lines.join('\n')}\n\n`;
	});

	// Preserve bold inline spans so PDF renders emphasized headings/topics cleanly.
	html = html.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _tag: string, inner: string) => {
		const txt = inner.replace(/<[^>]+>/g, '').trim();
		return txt ? `**${txt}**` : '';
	});

	// Preserve ordered/unordered list hierarchy and numbering across nested lists, <ol start="N">, and legacy TipTap splits.
	const converted = convertHtmlListsToMarkdown(html);
	return decodeHtmlEntities(converted).replace(/\n{3,}/g, '\n\n').trim();
}

type EmbeddedImage = { ref: PDFRef; width: number; height: number };

const MAX_EMBED_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_FALLBACK_PNG_PIXELS = 2_000_000;
const MAX_STREAM_ALPHA_PNG_PIXELS = 16_000_000;
const SLIDE_BG_RGB: readonly [number, number, number] = [18, 18, 20];

function detectImageFormat(bytes: Uint8Array): 'png' | 'jpg' | null {
	if (bytes.byteLength < 8) return null;
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
	return null;
}

type ParsedPng = {
	width: number;
	height: number;
	bitDepth: number;
	colorType: number;
	compression: number;
	filter: number;
	interlace: number;
	idat: Uint8Array;
	plte: Uint8Array | null;
	hasTrns: boolean;
};

function parsePngChunks(bytes: Uint8Array): ParsedPng | null {
	if (
		bytes.byteLength < 33 ||
		bytes[0] !== 0x89 ||
		bytes[1] !== 0x50 ||
		bytes[2] !== 0x4e ||
		bytes[3] !== 0x47 ||
		bytes[4] !== 0x0d ||
		bytes[5] !== 0x0a ||
		bytes[6] !== 0x1a ||
		bytes[7] !== 0x0a
	) {
		return null;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 8;
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = -1;
	let compression = -1;
	let filter = -1;
	let interlace = -1;
	let plte: Uint8Array | null = null;
	let hasTrns = false;
	const idatChunks: Uint8Array[] = [];
	let idatTotal = 0;

	while (offset + 12 <= bytes.byteLength) {
		const len = view.getUint32(offset);
		if (offset + 12 + len > bytes.byteLength) break;
		const t0 = bytes[offset + 4];
		const t1 = bytes[offset + 5];
		const t2 = bytes[offset + 6];
		const t3 = bytes[offset + 7];
		const dataStart = offset + 8;

		if (t0 === 0x49 && t1 === 0x48 && t2 === 0x44 && t3 === 0x52 && len >= 13) {
			// IHDR
			width = view.getUint32(dataStart);
			height = view.getUint32(dataStart + 4);
			bitDepth = bytes[dataStart + 8];
			colorType = bytes[dataStart + 9];
			compression = bytes[dataStart + 10];
			filter = bytes[dataStart + 11];
			interlace = bytes[dataStart + 12];
		} else if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) {
			// IDAT
			idatChunks.push(bytes.subarray(dataStart, dataStart + len));
			idatTotal += len;
		} else if (t0 === 0x50 && t1 === 0x4c && t2 === 0x54 && t3 === 0x45) {
			// PLTE
			plte = bytes.subarray(dataStart, dataStart + len);
		} else if (t0 === 0x74 && t1 === 0x52 && t2 === 0x4e && t3 === 0x53) {
			// tRNS
			hasTrns = true;
		} else if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) {
			// IEND
			break;
		}
		offset += 12 + len;
	}

	if (width <= 0 || height <= 0 || idatTotal <= 0) return null;
	let idat: Uint8Array;
	if (idatChunks.length === 1) {
		idat = idatChunks[0];
	} else {
		idat = new Uint8Array(idatTotal);
		let pos = 0;
		for (const chunk of idatChunks) {
			idat.set(chunk, pos);
			pos += chunk.byteLength;
		}
	}

	return { width, height, bitDepth, colorType, compression, filter, interlace, idat, plte, hasTrns };
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Stream-unfilter an 8-bit non-interlaced RGBA or Gray+Alpha PNG using native C++ zlib streams
 * and flatten alpha onto SLIDE_BG_RGB, keeping peak Worker RAM to a few megabytes.
 */
async function embedAlphaPngStreaming(doc: PDFDocument, png: ParsedPng): Promise<EmbeddedImage | null> {
	if (typeof DecompressionStream === 'undefined' || typeof CompressionStream === 'undefined') return null;
	const isRgba = png.colorType === 6;
	const bpp = isRgba ? 4 : 2;
	const outBpp = isRgba ? 3 : 1;
	const rowBytes = png.width * bpp;
	const scanlineLen = rowBytes + 1;

	const idatCopy = new Uint8Array(png.idat.byteLength);
	idatCopy.set(png.idat);
	const decompReader = new Blob([idatCopy]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();

	const compressor = new CompressionStream('deflate');
	const compWriter = compressor.writable.getWriter();
	const compOutPromise = new Response(compressor.readable).arrayBuffer();

	const prev = new Uint8Array(rowBytes);
	const curr = new Uint8Array(rowBytes);
	const pending = new Uint8Array(scanlineLen);
	let pendingLen = 0;
	let rowsProcessed = 0;

	const BATCH_ROWS = 32;
	const outRowBytes = png.width * outBpp;
	let outBatch = new Uint8Array(outRowBytes * BATCH_ROWS);
	let batchCount = 0;

	const flushBatch = async () => {
		if (batchCount === 0) return;
		const slice = outBatch.slice(0, batchCount * outRowBytes);
		batchCount = 0;
		await compWriter.write(slice);
	};

	const processScanline = async (line: Uint8Array, start: number) => {
		const ftype = line[start];
		const srcOff = start + 1;
		for (let x = 0; x < rowBytes; x++) {
			const raw = line[srcOff + x];
			const a = x >= bpp ? curr[x - bpp] : 0;
			const b = prev[x];
			const c = x >= bpp ? prev[x - bpp] : 0;
			let val: number;
			if (ftype === 0) val = raw;
			else if (ftype === 1) val = (raw + a) & 0xff;
			else if (ftype === 2) val = (raw + b) & 0xff;
			else if (ftype === 3) val = (raw + ((a + b) >> 1)) & 0xff;
			else val = (raw + paethPredictor(a, b, c)) & 0xff;
			curr[x] = val;
		}
		prev.set(curr);

		const dstBase = batchCount * outRowBytes;
		if (isRgba) {
			const [bgR, bgG, bgB] = SLIDE_BG_RGB;
			for (let px = 0; px < png.width; px++) {
				const si = px * 4;
				const di = dstBase + px * 3;
				const alpha = curr[si + 3];
				if (alpha === 255) {
					outBatch[di] = curr[si];
					outBatch[di + 1] = curr[si + 1];
					outBatch[di + 2] = curr[si + 2];
				} else if (alpha === 0) {
					outBatch[di] = bgR;
					outBatch[di + 1] = bgG;
					outBatch[di + 2] = bgB;
				} else {
					const inv = 255 - alpha;
					outBatch[di] = ((curr[si] * alpha + bgR * inv + 127) / 255) | 0;
					outBatch[di + 1] = ((curr[si + 1] * alpha + bgG * inv + 127) / 255) | 0;
					outBatch[di + 2] = ((curr[si + 2] * alpha + bgB * inv + 127) / 255) | 0;
				}
			}
		} else {
			const bg = SLIDE_BG_RGB[0];
			for (let px = 0; px < png.width; px++) {
				const si = px * 2;
				const alpha = curr[si + 1];
				outBatch[dstBase + px] =
					alpha === 255 ? curr[si] : alpha === 0 ? bg : ((curr[si] * alpha + bg * (255 - alpha) + 127) / 255) | 0;
			}
		}
		batchCount++;
		rowsProcessed++;
		if (batchCount >= BATCH_ROWS) await flushBatch();
	};

	try {
		while (rowsProcessed < png.height) {
			const { value, done } = await decompReader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;

			let pos = 0;
			while (pos < value.byteLength && rowsProcessed < png.height) {
				if (pendingLen > 0) {
					const need = scanlineLen - pendingLen;
					const take = Math.min(need, value.byteLength - pos);
					pending.set(value.subarray(pos, pos + take), pendingLen);
					pendingLen += take;
					pos += take;
					if (pendingLen === scanlineLen) {
						pendingLen = 0;
						await processScanline(pending, 0);
					}
				} else if (value.byteLength - pos >= scanlineLen) {
					await processScanline(value, pos);
					pos += scanlineLen;
				} else {
					const rem = value.byteLength - pos;
					pending.set(value.subarray(pos), 0);
					pendingLen = rem;
					pos = value.byteLength;
				}
			}
		}
		await flushBatch();
		await compWriter.close();
		void decompReader.cancel().catch(() => {});
		if (rowsProcessed !== png.height) return null;

		const compressed = new Uint8Array(await compOutPromise);
		const xObject = doc.context.stream(compressed, {
			Type: 'XObject',
			Subtype: 'Image',
			Width: png.width,
			Height: png.height,
			ColorSpace: isRgba ? 'DeviceRGB' : 'DeviceGray',
			BitsPerComponent: 8,
			Filter: 'FlateDecode'
		});
		const ref = doc.context.register(xObject);
		return { ref, width: png.width, height: png.height };
	} catch {
		void decompReader.cancel().catch(() => {});
		void compWriter.abort().catch(() => {});
		return null;
	}
}

/**
 * Embed a PNG without pure-JS UPNG/pako pixel inflation on Workers:
 * 1. Non-interlaced RGB / Grayscale / Indexed PNGs without tRNS are passed straight through
 *    as a PDF /FlateDecode XObject with /Predictor 15 (zero decompression, ~0 ms CPU, ~0 extra RAM).
 * 2. Non-interlaced 8-bit RGBA / Gray+Alpha PNGs use native Web zlib streams to strip alpha.
 * 3. Small unusual PNGs (interlaced, tRNS, 16-bit alpha) fall back to pdf-lib's embedPng.
 */
async function embedPngFast(doc: PDFDocument, bytes: Uint8Array): Promise<EmbeddedImage | null> {
	const png = parsePngChunks(bytes);
	if (!png) return null;

	const pixels = png.width * png.height;
	if (png.compression === 0 && png.filter === 0 && png.interlace === 0 && !png.hasTrns) {
		let colorSpace: PDFName | ReturnType<PDFDocument['context']['obj']> | null = null;
		let colors = 0;
		if (png.colorType === 2 && (png.bitDepth === 8 || png.bitDepth === 16)) {
			colorSpace = PDFName.of('DeviceRGB');
			colors = 3;
		} else if (png.colorType === 0 && (png.bitDepth === 1 || png.bitDepth === 2 || png.bitDepth === 4 || png.bitDepth === 8 || png.bitDepth === 16)) {
			colorSpace = PDFName.of('DeviceGray');
			colors = 1;
		} else if (
			png.colorType === 3 &&
			(png.bitDepth === 1 || png.bitDepth === 2 || png.bitDepth === 4 || png.bitDepth === 8) &&
			png.plte &&
			png.plte.byteLength >= 3 &&
			png.plte.byteLength % 3 === 0
		) {
			let hex = '';
			for (let i = 0; i < png.plte.byteLength; i++) {
				hex += png.plte[i].toString(16).padStart(2, '0');
			}
			colorSpace = doc.context.obj([PDFName.of('Indexed'), PDFName.of('DeviceRGB'), png.plte.byteLength / 3 - 1, PDFHexString.of(hex)]);
			colors = 1;
		}

		if (colorSpace) {
			const xObject = doc.context.stream(png.idat, {
				Type: 'XObject',
				Subtype: 'Image',
				Width: png.width,
				Height: png.height,
				ColorSpace: colorSpace,
				BitsPerComponent: png.bitDepth,
				Filter: 'FlateDecode',
				DecodeParms: {
					Predictor: 15,
					Colors: colors,
					BitsPerComponent: png.bitDepth,
					Columns: png.width
				}
			});
			const ref = doc.context.register(xObject);
			return { ref, width: png.width, height: png.height };
		}

		if ((png.colorType === 6 || png.colorType === 4) && png.bitDepth === 8 && pixels <= MAX_STREAM_ALPHA_PNG_PIXELS) {
			const streamed = await embedAlphaPngStreaming(doc, png);
			if (streamed) return streamed;
		}
	}

	if (pixels <= MAX_FALLBACK_PNG_PIXELS) {
		const img = await doc.embedPng(bytes);
		return { ref: img.ref, width: img.width, height: img.height };
	}
	return null;
}

function drawEmbeddedImage(page: PDFPage, img: EmbeddedImage, x: number, y: number, width: number, height: number) {
	const xObjectKey = page.node.newXObject('Image', img.ref);
	page.pushOperators(pushGraphicsState(), concatTransformationMatrix(width, 0, 0, height, x, y), drawObject(xObjectKey), popGraphicsState());
}

async function embedR2Image(doc: PDFDocument, bucket: R2Bucket | undefined, key: string): Promise<EmbeddedImage | null> {
	if (!bucket || !key || /^https?:\/\//i.test(key)) return null;
	try {
		const obj = await bucket.get(key);
		if (!obj || obj.size <= 0 || obj.size > MAX_EMBED_IMAGE_BYTES) return null;
		const buf = new Uint8Array(await obj.arrayBuffer());
		const fmt = detectImageFormat(buf);
		if (fmt === 'png') return await embedPngFast(doc, buf);
		if (fmt === 'jpg') {
			const img = await doc.embedJpg(buf);
			return { ref: img.ref, width: img.width, height: img.height };
		}
		return null;
	} catch {
		return null;
	}
}

/* =========================== Document (Portrait) Writer =========================== */

const DOC_W = 612;
const DOC_H = 792;
const DOC_MX = 56;
const DOC_MTOP = 60;
const DOC_MBOT = 56;
const DOC_TEXT_W = DOC_W - DOC_MX * 2;

const DOC_INK = rgb(0.1, 0.1, 0.1);
const DOC_MUTED = rgb(0.42, 0.42, 0.42);
const DOC_ACCENT = rgb(0.82, 0.07, 0.11);
const DOC_LINK = rgb(0.11, 0.36, 0.72);
const DOC_RULE = rgb(0.84, 0.84, 0.84);

class DocWriter {
	doc: PDFDocument;
	regular: PDFFont;
	bold: PDFFont;
	footer: string;
	page!: PDFPage;
	y = 0;
	cache = [new Map<string, boolean>(), new Map<string, boolean>()];

	constructor(doc: PDFDocument, regular: PDFFont, bold: PDFFont, footer: string) {
		this.doc = doc;
		this.regular = regular;
		this.bold = bold;
		this.footer = footer;
	}

	newPage() {
		this.page = this.doc.addPage([DOC_W, DOC_H]);
		this.y = DOC_H - DOC_MTOP;
	}

	ensure(h: number) {
		if (!this.page || this.y - h < DOC_MBOT) this.newPage();
	}

	font(b: boolean) {
		return b ? this.bold : this.regular;
	}

	clean(text: string, bold: boolean) {
		return cleanText(this.font(bold), text, this.cache[bold ? 1 : 0]);
	}

	paragraph(
		runs: Run[],
		opts: { size?: number; color?: RGB; indent?: number; lead?: number; gapAfter?: number; prefix?: string } = {}
	) {
		const size = opts.size ?? 10.5;
		const lead = opts.lead ?? size * 1.45;
		const indent = opts.indent ?? 0;
		const baseColor = opts.color ?? DOC_INK;

		const words: { text: string; bold: boolean; href?: string; space: boolean }[] = [];
		for (const r of runs) {
			for (const p of this.clean(r.text, r.bold).split(/(\s+)/)) {
				if (!p) continue;
				if (/^\s+$/.test(p)) {
					if (words.length) words[words.length - 1].space = true;
				} else {
					words.push({ text: p, bold: r.bold, href: r.href, space: false });
				}
			}
		}
		if (!words.length) return;

		const maxW = DOC_TEXT_W - indent;
		const spaceW = this.regular.widthOfTextAtSize(' ', size);
		const lines: (typeof words)[] = [];
		let line: typeof words = [];
		let width = 0;

		for (const w of words) {
			const f = this.font(w.bold);
			const ww = f.widthOfTextAtSize(w.text, size);
			const add = (line.at(-1)?.space ? spaceW : 0) + ww;
			if (line.length && width + add > maxW) {
				lines.push(line);
				line = [];
				width = 0;
			}
			// Break extremely long unspaced tokens (like raw URLs) so they never overflow right margin.
			if (!line.length && ww > maxW) {
				let chunk = '';
				for (const ch of w.text) {
					if (chunk && f.widthOfTextAtSize(chunk + ch, size) > maxW) {
						lines.push([{ text: chunk, bold: w.bold, href: w.href, space: false }]);
						chunk = ch;
					} else {
						chunk += ch;
					}
				}
				if (chunk) {
					line.push({ text: chunk, bold: w.bold, href: w.href, space: w.space });
					width = f.widthOfTextAtSize(chunk, size);
				}
				continue;
			}
			width += line.length ? (line.at(-1)!.space ? spaceW : 0) + ww : ww;
			line.push(w);
		}
		if (line.length) lines.push(line);

		lines.forEach((ln, li) => {
			this.ensure(lead);
			this.y -= lead;
			if (li === 0 && opts.prefix) {
				const p = this.clean(opts.prefix, false);
				this.page.drawText(p, {
					x: DOC_MX + indent - this.regular.widthOfTextAtSize(p, size) - 5,
					y: this.y,
					size,
					font: this.regular,
					color: DOC_MUTED
				});
			}
			// Coalesce adjacent same-style tokens so PDF viewers lay out spaces natively without metric drift.
			const spans: { text: string; bold: boolean; href?: string; trailSpace: boolean }[] = [];
			ln.forEach((w, wi) => {
				const isLast = wi === ln.length - 1;
				const prev = spans.at(-1);
				if (prev && prev.bold === w.bold && prev.href === w.href) {
					prev.text += (prev.trailSpace ? ' ' : '') + w.text;
					prev.trailSpace = w.space && !isLast;
				} else {
					spans.push({ text: w.text, bold: w.bold, href: w.href, trailSpace: w.space && !isLast });
				}
			});
			let x = DOC_MX + indent;
			spans.forEach((sp, si) => {
				const f = this.font(sp.bold);
				const ww = f.widthOfTextAtSize(sp.text, size);
				this.page.drawText(sp.text, { x, y: this.y, size, font: f, color: sp.href ? DOC_LINK : baseColor });
				if (sp.href) {
					addUriAnnotation(this.doc, this.page, [x, this.y - 2, x + ww, this.y + size], sp.href);
				}
				x += ww + (sp.trailSpace && si < spans.length - 1 ? spaceW : 0);
			});
		});
		this.y -= opts.gapAfter ?? size * 0.55;
	}

	rule() {
		this.ensure(14);
		this.y -= 6;
		this.page.drawLine({ start: { x: DOC_MX, y: this.y }, end: { x: DOC_W - DOC_MX, y: this.y }, thickness: 0.6, color: DOC_RULE });
		this.y -= 10;
	}

	sectionHeading(title: string) {
		this.ensure(36);
		this.y -= 8;
		this.paragraph([{ text: title, bold: true }], { size: 13.5, color: DOC_INK, gapAfter: 4 });
	}

	markdown(md: string) {
		let para: string[] = [];
		const flush = () => {
			para.forEach((l, i) => this.paragraph(inlineRuns(l), { gapAfter: i < para.length - 1 ? 2.5 : undefined }));
			para = [];
		};
		for (const raw of md.replace(/\r\n?/g, '\n').split('\n')) {
			const line = raw.replace(/\t/g, '    ');
			const trimmed = line.trim();
			if (!trimmed) {
				flush();
				continue;
			}
			const h = /^(#{1,6})\s+(.*)$/.exec(trimmed);
			if (h) {
				flush();
				const lvl = h[1].length;
				const size = lvl === 1 ? 15 : lvl === 2 ? 13 : 11.5;
				this.ensure(size * 3);
				this.y -= lvl <= 2 ? 6 : 3;
				this.paragraph([{ text: h[2].replace(/\*\*/g, ''), bold: true }], { size, gapAfter: 4 });
				continue;
			}
			if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
				flush();
				this.rule();
				continue;
			}
			const b = /^(\s*)[-*+]\s+(?:\[( |x|X)\]\s+)?(.*)$/.exec(line);
			const n = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
			if (b || n) {
				flush();
				const indent = 16 + Math.min(4, Math.floor(((b ?? n)![1].length) / 2)) * 16;
				if (b) {
					this.paragraph(inlineRuns(b[3]), {
						indent,
						prefix: b[2] === undefined ? '\u2022' : b[2].trim() ? '[x]' : '[ ]',
						gapAfter: 2.5
					});
				} else {
					this.paragraph(inlineRuns(n![3]), { indent, prefix: `${n![2]}.`, gapAfter: 3 });
				}
				continue;
			}
			const q = /^>\s?(.*)$/.exec(trimmed);
			if (q) {
				flush();
				this.paragraph(inlineRuns(q[1]), { indent: 14, color: DOC_MUTED, gapAfter: 3 });
				continue;
			}
			para.push(trimmed);
		}
		flush();
	}

	footers() {
		const pages = this.doc.getPages();
		pages.forEach((p, i) => {
			const label = this.clean(`${this.footer}  ·  ${i + 1} / ${pages.length}`, false);
			p.drawText(label, {
				x: DOC_W - DOC_MX - this.regular.widthOfTextAtSize(label, 8.5),
				y: 30,
				size: 8.5,
				font: this.regular,
				color: DOC_MUTED
			});
		});
	}
}

export type MeetingAgendaPdfInput = {
	meeting: Pick<MeetingRow, 'id' | 'title' | 'date' | 'time' | 'end_time' | 'location' | 'kind' | 'all_leads' | 'team_id' | 'team_name' | 'team_kind' | 'teams_json' | 'host_name' | 'agenda' | 'notes' | 'summary'>;
	zone: string;
	content?: Content;
	revisions?: Revision[];
	updates?: Array<{ name: string; body: string }>;
	actions?: Array<Pick<TaskRow, 'title' | 'status' | 'assignee_name' | 'due_date'>>;
	decisions?: Array<{ id: number; title: string; rule: string; status: 'proposed' | 'active' | 'superseded' | 'retired' | 'rejected'; statsSummary?: string }>;
	roundsById?: Record<number, LiveRoundState>;
	decisionsById?: Record<number, LiveDecisionBlock>;
	slidesCount?: number;
};

export async function meetingAgendaPdf(input: MeetingAgendaPdfInput): Promise<Uint8Array> {
	const { meeting: m, zone } = input;
	const today = todayIn(zone || 'America/Chicago');
	const doc = await PDFDocument.create();
	doc.setTitle(`${m.title} — Agenda`);
	doc.setAuthor('Agentic AI UW');
	doc.setCreator('Agentic AI UW Hub');

	const regular = await doc.embedFont(StandardFonts.Helvetica);
	const bold = await doc.embedFont(StandardFonts.HelveticaBold);
	const w = new DocWriter(doc, regular, bold, `${m.title} (${m.date})`);
	w.newPage();

	const scopeLabel = m.all_leads ? 'All Leads' : m.kind === 'event' ? 'Club event' : teamNames(m);
	if (scopeLabel) {
		w.paragraph([{ text: scopeLabel.toUpperCase(), bold: true }], { size: 9, color: DOC_ACCENT, gapAfter: 3 });
	}
	w.paragraph([{ text: m.title, bold: true }], { size: 21, lead: 25, gapAfter: 6 });

	const metaRuns: Run[] = [];
	const pushSep = () => {
		if (metaRuns.length) metaRuns.push({ text: '  ·  ', bold: false });
	};
	if (m.date) {
		pushSep();
		metaRuns.push({ text: formatDate(m.date, today), bold: false });
	}
	if (m.time) {
		pushSep();
		metaRuns.push({ text: formatTimeRange(m.time, m.end_time), bold: false });
	}
	if (m.host_name) {
		pushSep();
		metaRuns.push({ text: `Host: ${m.host_name}`, bold: false });
	}
	if (m.location) {
		pushSep();
		const isUrl = /^https?:\/\//i.test(m.location.trim());
		metaRuns.push({ text: m.location.trim(), bold: false, href: isUrl ? m.location.trim() : undefined });
	}
	if (metaRuns.length) {
		w.paragraph(metaRuns, { size: 9.5, color: DOC_MUTED, gapAfter: 6 });
	}
	w.rule();

	// Assemble agenda + legacy items + legacy notes in the exact same order as MeetingAgenda.svelte.
	const blocks = { roundsById: input.roundsById, decisionsById: input.decisionsById };
	const parts: string[] = [];
	const mainAgenda = richHtmlToPdfMarkdown(m.agenda ?? '', blocks);
	if (mainAgenda) parts.push(mainAgenda);

	const legacyAgenda = (input.content?.agenda ?? []).filter((a) => !a.removed);
	if (legacyAgenda.length) {
		parts.push(
			legacyAgenda
				.map((a) => `- **${a.title}**${a.duration_minutes > 0 ? ` (~${a.duration_minutes} min)` : ''}${a.body?.trim() ? `\n  - ${a.body.trim().replace(/\n/g, '\n  ')}` : ''}`)
				.join('\n')
		);
	}

	const legacyNotes: string[] = [];
	if (m.notes?.trim()) legacyNotes.push(m.notes.trim());
	if (input.revisions?.length) {
		for (const r of new Map(input.revisions.map((rev) => [rev.entry_id, rev])).values()) {
			if (r.body.trim()) legacyNotes.push(r.body.trim());
		}
	}
	if (legacyNotes.length) {
		parts.push(
			legacyNotes
				.join('\n\n')
				.split(/\r?\n/)
				.map((l) => (l.trim() ? (l.trim().startsWith('>') ? l : `> ${l}`) : ''))
				.join('\n')
				.trim()
		);
	}

	const combinedAgenda = parts.filter(Boolean).join('\n\n');
	if (combinedAgenda) {
		w.markdown(combinedAgenda);
	} else {
		w.paragraph([{ text: 'No agenda notes yet.', bold: false }], { color: DOC_MUTED });
	}

	const summaryMd = richHtmlToPdfMarkdown(m.summary ?? '', blocks);
	if (summaryMd) {
		w.rule();
		w.sectionHeading('Summary');
		w.markdown(summaryMd);
	}

	const writtenUpdates = (input.updates ?? []).filter((u) => u.body.trim());
	if (writtenUpdates.length) {
		w.rule();
		w.sectionHeading('Written updates');
		for (const u of writtenUpdates) {
			w.paragraph([{ text: u.name, bold: true }], { size: 11, gapAfter: 2 });
			w.markdown(richHtmlToPdfMarkdown(u.body, blocks));
		}
	}

	if (input.actions?.length) {
		w.rule();
		w.sectionHeading('Action items');
		for (const t of input.actions) {
			const done = t.status === 'done';
			const details = [t.assignee_name, t.due_date ? `due ${t.due_date}` : ''].filter(Boolean).join(' · ');
			w.paragraph(
				[
					{ text: t.title, bold: !done },
					...(details ? [{ text: ` (${details})`, bold: false }] : [])
				],
				{ indent: 18, prefix: done ? '[x]' : '[ ]', gapAfter: 3 }
			);
		}
	}

	if (input.decisions?.length) {
		w.rule();
		w.sectionHeading('Decisions');
		for (const d of input.decisions) {
			w.paragraph(
				[
					{ text: d.title, bold: true },
					{ text: ` — ${statusLabel(d.status)}${d.statsSummary ? ` (${d.statsSummary})` : ''}`, bold: false }
				],
				{ indent: 14, prefix: '\u2022', gapAfter: d.rule?.trim() ? 2 : 4 }
			);
			if (d.rule?.trim()) {
				w.paragraph([{ text: d.rule.trim(), bold: false }], { indent: 20, size: 9.5, color: DOC_MUTED, gapAfter: 4 });
			}
		}
	}

	if (input.slidesCount && input.slidesCount > 0) {
		w.rule();
		w.paragraph(
			[{ text: `Slides: ${input.slidesCount} slide${input.slidesCount === 1 ? '' : 's'} attached to this meeting (exportable separately as a Slides PDF).`, bold: false }],
			{ size: 9, color: DOC_MUTED }
		);
	}

	w.footers();
	return doc.save();
}

export async function loadAndBuildMeetingAgendaPdf(env: Env, m: MeetingRow, viewer: Viewer | null): Promise<{ bytes: Uint8Array; filename: string }> {
	const db = env.DB;
	const zone = env.TIMEZONE || 'America/Chicago';
	const [content, revisions, updates, actions, slides, liveState, ratifiedDecisions] = await Promise.all([
		meetingContent(db, m.id),
		summaryRevisions(db, m.id),
		viewer
			? all<{ name: string; body: string }>(db, 'SELECT mb.name, u.body FROM meeting_updates u JOIN members mb ON mb.id = u.member_id WHERE u.meeting_id = ? ORDER BY u.updated_at', m.id).catch(() => [])
			: Promise.resolve([]),
		viewer
			? all<TaskRow>(db, `${TASK_SELECT} WHERE t.meeting_id = ? ORDER BY t.status = 'open' DESC, t.due_date, a.name`, m.id).catch(() => [])
			: Promise.resolve([]),
		listSlides(db, m.id),
		viewer ? getMeetingLiveSnapshot(db, m.id, viewer.id, false).catch(() => null) : Promise.resolve(null),
		viewer ? decisionsFromMeeting(db, viewer, m.id).catch(() => []) : Promise.resolve([])
	]);
	const decisionsById: Record<number, LiveDecisionBlock> = viewer
		? await meetingDecisionBlocks(db, viewer, m.id, `${m.agenda}\n${m.summary ?? ''}`, ratifiedDecisions).catch(() => ({} as Record<number, LiveDecisionBlock>))
		: {};

	const bytes = await meetingAgendaPdf({
		meeting: m,
		zone,
		content,
		revisions,
		updates,
		actions,
		decisions: ratifiedDecisions.map((d) => ({
			id: d.id,
			title: d.title,
			rule: d.rule,
			status: d.status,
			statsSummary: decisionsById[d.id]?.stats?.summary
		})),
		roundsById: liveState?.roundsById,
		decisionsById,
		slidesCount: slides.length
	});
	const suffix = m.date ? `${m.date}-Agenda` : 'Agenda';
	return { bytes, filename: safePdfFilename(m.title, suffix) };
}

export type HandbookPagePdfInput = {
	title: string;
	area?: string;
	audience?: string;
	body: string;
	live?: Live;
	teamId?: number | null;
	zone?: string;
};

export async function handbookPagePdf(input: HandbookPagePdfInput): Promise<Uint8Array> {
	const doc = await PDFDocument.create();
	doc.setTitle(input.title);
	doc.setAuthor('Agentic AI UW');
	doc.setCreator('Agentic AI UW Hub');

	const regular = await doc.embedFont(StandardFonts.Helvetica);
	const bold = await doc.embedFont(StandardFonts.HelveticaBold);
	const w = new DocWriter(doc, regular, bold, input.title);
	w.newPage();

	const eyebrow = [input.area, input.audience === 'execs' ? 'Execs only' : ''].filter(Boolean).join(' · ');
	if (eyebrow) {
		w.paragraph([{ text: eyebrow.toUpperCase(), bold: true }], { size: 9, color: DOC_ACCENT, gapAfter: 3 });
	}
	w.paragraph([{ text: input.title, bold: true }], { size: 21, lead: 25, gapAfter: 6 });
	const dateLine = new Intl.DateTimeFormat('en-US', {
		timeZone: input.zone || 'America/Chicago',
		dateStyle: 'long'
	}).format(new Date());
	w.paragraph([{ text: `Exported ${dateLine}`, bold: false }], { size: 9.5, color: DOC_MUTED, gapAfter: 6 });
	w.rule();

	const live = input.live ?? {};
	const raw = input.body ?? '';
	const tabs = parseDocTabs(raw);
	let renderedAny = false;
	if (input.teamId != null && !raw.includes(`{{team_overview:${input.teamId}}}`)) {
		const overview = String(live[`team_overview:${input.teamId}`] ?? '').trim();
		if (overview) {
			w.markdown(overview);
			renderedAny = true;
		}
	}
	for (let i = 0; i < tabs.length; i++) {
		const tab = tabs[i];
		const filled = tab.body.trim() ? fillLive(tab.body, live) : '';
		const md = richHtmlToPdfMarkdown(filled);
		if (!md) continue;
		if (tabs.length > 1) {
			if (renderedAny) w.rule();
			w.sectionHeading(tab.title);
		}
		w.markdown(md);
		renderedAny = true;
	}
	if (!renderedAny) {
		w.paragraph([{ text: 'Nothing here yet.', bold: false }], { color: DOC_MUTED });
	}

	w.footers();
	return doc.save();
}

/* =========================== Slide Deck (16:9 Dark) Renderer =========================== */

const SLIDE_W = 960;
const SLIDE_H = 540;
const SLIDE_MX = 52;
const SLIDE_TOP = 44;
const SLIDE_FOOTER_H = 38;
const SLIDE_BG = rgb(0.078, 0.071, 0.067); // #141210
const SLIDE_CARD = rgb(0.118, 0.11, 0.104); // #1e1c1b
const SLIDE_BORDER = rgb(0.22, 0.208, 0.2);
const SLIDE_FG = rgb(0.95, 0.94, 0.93);
const SLIDE_MUTED = rgb(0.64, 0.62, 0.6);
const SLIDE_ACCENT = rgb(0.86, 0.15, 0.19);
const SLIDE_LINK = rgb(0.56, 0.77, 1.0);

type WrappedLine = { words: { text: string; bold: boolean; href?: string; space: boolean }[] };

function wrapRuns(
	runs: Run[],
	maxW: number,
	size: number,
	regular: PDFFont,
	bold: PDFFont,
	caches: [Map<string, boolean>, Map<string, boolean>]
): WrappedLine[] {
	const fontOf = (b: boolean) => (b ? bold : regular);
	const clean = (text: string, b: boolean) => cleanText(fontOf(b), text, caches[b ? 1 : 0]);
	const words: { text: string; bold: boolean; href?: string; space: boolean }[] = [];
	for (const r of runs) {
		for (const p of clean(r.text, r.bold).split(/(\s+)/)) {
			if (!p) continue;
			if (/^\s+$/.test(p)) {
				if (words.length) words[words.length - 1].space = true;
			} else {
				words.push({ text: p, bold: r.bold, href: r.href, space: false });
			}
		}
	}
	if (!words.length) return [];
	const spaceW = regular.widthOfTextAtSize(' ', size);
	const lines: WrappedLine[] = [];
	let cur: typeof words = [];
	let width = 0;

	for (const w of words) {
		const f = fontOf(w.bold);
		const ww = f.widthOfTextAtSize(w.text, size);
		const add = (cur.at(-1)?.space ? spaceW : 0) + ww;
		if (cur.length && width + add > maxW) {
			lines.push({ words: cur });
			cur = [];
			width = 0;
		}
		if (!cur.length && ww > maxW) {
			let chunk = '';
			for (const ch of w.text) {
				if (chunk && f.widthOfTextAtSize(chunk + ch, size) > maxW) {
					lines.push({ words: [{ text: chunk, bold: w.bold, href: w.href, space: false }] });
					chunk = ch;
				} else {
					chunk += ch;
				}
			}
			if (chunk) {
				cur.push({ text: chunk, bold: w.bold, href: w.href, space: w.space });
				width = f.widthOfTextAtSize(chunk, size);
			}
			continue;
		}
		width += cur.length ? (cur.at(-1)!.space ? spaceW : 0) + ww : ww;
		cur.push(w);
	}
	if (cur.length) lines.push({ words: cur });
	return lines;
}

function drawWrappedLines(
	doc: PDFDocument,
	page: PDFPage,
	lines: WrappedLine[],
	x: number,
	startY: number,
	size: number,
	lead: number,
	color: RGB,
	regular: PDFFont,
	bold: PDFFont,
	opts: { align?: 'left' | 'center'; maxW?: number; prefix?: string } = {}
): number {
	const fontOf = (b: boolean) => (b ? bold : regular);
	const spaceW = regular.widthOfTextAtSize(' ', size);
	let y = startY;
	lines.forEach((ln, li) => {
		y -= lead;
		const spans: { text: string; bold: boolean; href?: string; trailSpace: boolean }[] = [];
		ln.words.forEach((w, wi) => {
			const isLast = wi === ln.words.length - 1;
			const prev = spans.at(-1);
			if (prev && prev.bold === w.bold && prev.href === w.href) {
				prev.text += (prev.trailSpace ? ' ' : '') + w.text;
				prev.trailSpace = w.space && !isLast;
			} else {
				spans.push({ text: w.text, bold: w.bold, href: w.href, trailSpace: w.space && !isLast });
			}
		});
		let lineW = 0;
		spans.forEach((sp, si) => {
			lineW += fontOf(sp.bold).widthOfTextAtSize(sp.text, size) + (sp.trailSpace && si < spans.length - 1 ? spaceW : 0);
		});
		let curX = opts.align === 'center' && opts.maxW ? x + Math.max(0, (opts.maxW - lineW) / 2) : x;
		if (li === 0 && opts.prefix) {
			const pw = regular.widthOfTextAtSize(opts.prefix, size);
			page.drawText(opts.prefix, { x: curX - pw - 6, y, size, font: regular, color: SLIDE_ACCENT });
		}
		spans.forEach((sp, si) => {
			const f = fontOf(sp.bold);
			const ww = f.widthOfTextAtSize(sp.text, size);
			page.drawText(sp.text, { x: curX, y, size, font: f, color: sp.href ? SLIDE_LINK : color });
			if (sp.href) {
				addUriAnnotation(doc, page, [curX, y - 2, curX + ww, y + size], sp.href);
			}
			curX += ww + (sp.trailSpace && si < spans.length - 1 ? spaceW : 0);
		});
	});
	return y;
}

export type SlideDeckPdfInput = {
	title: string;
	subtitle?: string;
	slides: DeckSlide[];
	files?: R2Bucket;
	hubUrl?: string;
};

export async function slideDeckPdf(input: SlideDeckPdfInput): Promise<Uint8Array> {
	const doc = await PDFDocument.create();
	doc.setTitle(`${input.title} — Slides`);
	doc.setAuthor('Agentic AI UW');
	doc.setCreator('Agentic AI UW Hub');

	const regular = await doc.embedFont(StandardFonts.Helvetica);
	const bold = await doc.embedFont(StandardFonts.HelveticaBold);
	const caches: [Map<string, boolean>, Map<string, boolean>] = [new Map(), new Map()];
	const clean = (text: string, isBold = false) => cleanText(isBold ? bold : regular, text, caches[isBold ? 1 : 0]);

	const makeSlidePage = (slideIdx: number, totalSlides: number, sourceUrl: string, contLabel = ''): PDFPage => {
		const page = doc.addPage([SLIDE_W, SLIDE_H]);
		page.drawRectangle({ x: 0, y: 0, width: SLIDE_W, height: SLIDE_H, color: SLIDE_BG });
		// Subtle footer divider + metadata bar
		page.drawLine({
			start: { x: SLIDE_MX, y: SLIDE_FOOTER_H },
			end: { x: SLIDE_W - SLIDE_MX, y: SLIDE_FOOTER_H },
			thickness: 0.6,
			color: SLIDE_BORDER
		});
		const leftText = clean(input.title, false).slice(0, 56);
		page.drawText(leftText, { x: SLIDE_MX, y: 15, size: 9, font: regular, color: SLIDE_MUTED });

		const counter = clean(
			totalSlides > 0 ? `${slideIdx + 1} / ${totalSlides}${contLabel ? ` (${contLabel})` : ''}` : '0 / 0',
			false
		);
		const counterW = regular.widthOfTextAtSize(counter, 9);
		page.drawText(counter, { x: SLIDE_W - SLIDE_MX - counterW, y: 15, size: 9, font: regular, color: SLIDE_MUTED });

		if (sourceUrl) {
			const safe = normalizeSafeUrl(sourceUrl);
			if (safe) {
				const maxUrlW = SLIDE_W - SLIDE_MX * 2 - regular.widthOfTextAtSize(leftText, 9) - counterW - 48;
				if (maxUrlW > 80) {
					let display = clean(safe.replace(/^https?:\/\//i, ''), false);
					while (display.length > 16 && regular.widthOfTextAtSize(display, 8.5) > maxUrlW) {
						display = display.slice(0, -4) + '...';
					}
					const dw = regular.widthOfTextAtSize(display, 8.5);
					const ux = Math.max(SLIDE_MX + regular.widthOfTextAtSize(leftText, 9) + 20, (SLIDE_W - dw) / 2);
					page.drawText(display, { x: ux, y: 15, size: 8.5, font: regular, color: SLIDE_LINK });
					addUriAnnotation(doc, page, [ux, 12, ux + dw, 26], safe);
				}
			}
		}
		return page;
	};

	const drawBadge = (page: PDFPage, label: string, x: number, y: number, accent = false) => {
		const txt = clean(label.toUpperCase(), true);
		const tw = bold.widthOfTextAtSize(txt, 8.5);
		const padX = 8;
		const h = 18;
		page.drawRectangle({
			x,
			y: y - h + 4,
			width: tw + padX * 2,
			height: h,
			color: accent ? rgb(0.28, 0.08, 0.09) : SLIDE_CARD,
			borderColor: accent ? SLIDE_ACCENT : SLIDE_BORDER,
			borderWidth: 0.8
		});
		page.drawText(txt, { x: x + padX, y: y - 9, size: 8.5, font: bold, color: accent ? rgb(1, 0.72, 0.74) : SLIDE_MUTED });
	};

	if (!input.slides.length) {
		const page = makeSlidePage(0, 0, input.hubUrl ?? '');
		const titleLines = wrapRuns([{ text: input.title, bold: true }], SLIDE_W - SLIDE_MX * 2, 34, regular, bold, caches);
		let y = 320;
		y = drawWrappedLines(doc, page, titleLines, SLIDE_MX, y, 34, 42, SLIDE_FG, regular, bold, { align: 'center', maxW: SLIDE_W - SLIDE_MX * 2 });
		const sub = input.subtitle || 'No slides in this deck yet.';
		const subLines = wrapRuns([{ text: sub, bold: false }], SLIDE_W - SLIDE_MX * 2, 15, regular, bold, caches);
		drawWrappedLines(doc, page, subLines, SLIDE_MX, y - 14, 15, 22, SLIDE_MUTED, regular, bold, { align: 'center', maxW: SLIDE_W - SLIDE_MX * 2 });
		return doc.save();
	}

	const total = input.slides.length;
	for (let idx = 0; idx < total; idx++) {
		const slide = input.slides[idx];
		const meta = parseSlideMeta(slide.meta_json);
		const xUrls = (meta.xUrls ?? []).filter((u) => /^https?:\/\//i.test(u));

		if (slide.kind === 'title') {
			const page = makeSlidePage(idx, total, slide.source_url);
			const contentW = SLIDE_W - SLIDE_MX * 2 - 40;
			const startX = SLIDE_MX + 20;
			const bullets = (meta.bullets ?? []).filter((b) => b.trim());
			const centered = bullets.length === 0;
			let y = centered ? 330 : SLIDE_H - 92;

			if (meta.eyebrow?.trim()) {
				const ey = wrapRuns([{ text: meta.eyebrow.trim().toUpperCase(), bold: true }], contentW, 11, regular, bold, caches);
				y = drawWrappedLines(doc, page, ey, startX, y, 11, 16, SLIDE_ACCENT, regular, bold, {
					align: centered ? 'center' : 'left',
					maxW: contentW
				}) - 8;
			}
			if (slide.title.trim()) {
				const tl = wrapRuns([{ text: slide.title.trim(), bold: true }], contentW, 34, regular, bold, caches);
				y = drawWrappedLines(doc, page, tl, startX, y, 34, 42, SLIDE_FG, regular, bold, {
					align: centered ? 'center' : 'left',
					maxW: contentW
				}) - 10;
			}
			if (slide.subtitle.trim()) {
				const sl = wrapRuns([{ text: slide.subtitle.trim(), bold: false }], contentW, 16, regular, bold, caches);
				y = drawWrappedLines(doc, page, sl, startX, y, 16, 23, SLIDE_MUTED, regular, bold, {
					align: centered ? 'center' : 'left',
					maxW: contentW
				}) - 16;
			}
			for (const b of bullets) {
				if (y < SLIDE_FOOTER_H + 36) break;
				const bl = wrapRuns(inlineRuns(b.trim()), contentW - 24, 15, regular, bold, caches);
				y = drawWrappedLines(doc, page, bl, startX + 20, y, 15, 22, SLIDE_FG, regular, bold, { prefix: '\u2022' }) - 6;
			}
			continue;
		}

		if (slide.kind === 'image') {
			const page = makeSlidePage(idx, total, slide.source_url);
			let topY = SLIDE_H - SLIDE_TOP;
			if (slide.title.trim()) {
				const tl = wrapRuns([{ text: slide.title.trim(), bold: true }], SLIDE_W - SLIDE_MX * 2, 16, regular, bold, caches).slice(0, 2);
				topY = drawWrappedLines(doc, page, tl, SLIDE_MX, topY, 16, 20, SLIDE_FG, regular, bold) - 10;
			}

			const hasSidebar = xUrls.length > 0;
			const gap = 18;
			const sideW = hasSidebar ? 236 : 0;
			const boxX = SLIDE_MX;
			const boxY = SLIDE_FOOTER_H + 14;
			const boxW = SLIDE_W - SLIDE_MX * 2 - (hasSidebar ? sideW + gap : 0);
			const boxH = Math.max(120, topY - boxY);

			const img = await embedR2Image(doc, input.files, slide.media_key);
			if (img) {
				const scale = Math.min(boxW / img.width, boxH / img.height);
				const drawW = img.width * scale;
				const drawH = img.height * scale;
				const drawX = boxX + (boxW - drawW) / 2;
				const drawY = boxY + (boxH - drawH) / 2;
				drawEmbeddedImage(page, img, drawX, drawY, drawW, drawH);
			} else {
				page.drawRectangle({ x: boxX, y: boxY, width: boxW, height: boxH, color: SLIDE_CARD, borderColor: SLIDE_BORDER, borderWidth: 1 });
				const fallbackText = slide.media_key ? `Image asset (${slide.media_key.split('/').pop()}) — open in Hub to view` : 'Image slide — open in Hub to view';
				const fl = wrapRuns([{ text: fallbackText, bold: false }], boxW - 40, 13, regular, bold, caches);
				drawWrappedLines(doc, page, fl, boxX + 20, boxY + boxH / 2 + 12, 13, 18, SLIDE_MUTED, regular, bold, { align: 'center', maxW: boxW - 40 });
			}

			if (hasSidebar) {
				const sx = boxX + boxW + gap;
				page.drawRectangle({ x: sx, y: boxY, width: sideW, height: boxH, color: SLIDE_CARD, borderColor: SLIDE_BORDER, borderWidth: 1 });
				let sy = boxY + boxH - 18;
				drawBadge(page, 'Linked X Posts', sx + 14, sy, true);
				sy -= 28;
				for (const xu of xUrls) {
					if (sy < boxY + 26) break;
					const handleMatch = /https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([^/]+)\/status\/(\d+)/i.exec(xu);
					const label = handleMatch ? `@${handleMatch[1]} · post ${handleMatch[2].slice(-6)}` : xu.replace(/^https?:\/\//i, '');
					const l1 = wrapRuns([{ text: label, bold: true, href: xu }], sideW - 28, 10.5, regular, bold, caches);
					sy = drawWrappedLines(doc, page, l1, sx + 14, sy, 10.5, 14, SLIDE_LINK, regular, bold) - 2;
					const l2 = wrapRuns([{ text: xu.replace(/^https?:\/\//i, ''), bold: false, href: xu }], sideW - 28, 8.5, regular, bold, caches).slice(0, 2);
					sy = drawWrappedLines(doc, page, l2, sx + 14, sy, 8.5, 11.5, SLIDE_MUTED, regular, bold) - 10;
				}
			}
			continue;
		}

		if (slide.kind === 'video') {
			const page = makeSlidePage(idx, total, slide.source_url || input.hubUrl || '');
			const cardX = SLIDE_MX;
			const cardY = SLIDE_FOOTER_H + 18;
			const cardW = SLIDE_W - SLIDE_MX * 2;
			const cardH = SLIDE_H - SLIDE_TOP - cardY;

			page.drawRectangle({ x: cardX, y: cardY, width: cardW, height: cardH, color: SLIDE_CARD, borderColor: SLIDE_BORDER, borderWidth: 1 });

			const poster = slide.poster_key ? await embedR2Image(doc, input.files, slide.poster_key) : null;
			if (poster) {
				const maxH = cardH - 110;
				const scale = Math.min((cardW - 40) / poster.width, maxH / poster.height);
				const dw = poster.width * scale;
				const dh = poster.height * scale;
				drawEmbeddedImage(page, poster, cardX + (cardW - dw) / 2, cardY + 92 + (maxH - dh) / 2, dw, dh);
			} else {
				// Clean vector play icon centered in upper half
				const cx = SLIDE_W / 2;
				const cy = cardY + cardH * 0.64;
				page.drawCircle({ x: cx, y: cy, size: 36, color: rgb(0.18, 0.16, 0.15), borderColor: SLIDE_ACCENT, borderWidth: 1.5 });
				page.drawSvgPath('M -10 -14 L 16 0 L -10 14 Z', { x: cx + 2, y: cy, color: SLIDE_FG });
			}

			drawBadge(page, 'Video Slide', cardX + 24, cardY + cardH - 22, true);

			let ty = poster ? cardY + 80 : cardY + cardH * 0.45;
			const titleLines = wrapRuns([{ text: slide.title.trim() || 'Video', bold: true }], cardW - 64, 24, regular, bold, caches).slice(0, 2);
			ty = drawWrappedLines(doc, page, titleLines, cardX + 32, ty, 24, 30, SLIDE_FG, regular, bold, { align: 'center', maxW: cardW - 64 }) - 8;

			if (slide.subtitle.trim()) {
				const sl = wrapRuns([{ text: slide.subtitle.trim(), bold: false }], cardW - 80, 13, regular, bold, caches).slice(0, 2);
				ty = drawWrappedLines(doc, page, sl, cardX + 40, ty, 13, 18, SLIDE_MUTED, regular, bold, { align: 'center', maxW: cardW - 80 }) - 10;
			}

			const targetUrl = slide.source_url || input.hubUrl || '';
			const note = targetUrl ? `Play video online: ${targetUrl}` : 'Embedded video — open in Hub to play';
			const nl = wrapRuns([{ text: note, bold: false, href: targetUrl || undefined }], cardW - 80, 11, regular, bold, caches).slice(0, 2);
			drawWrappedLines(doc, page, nl, cardX + 40, ty - 4, 11, 15, targetUrl ? SLIDE_LINK : SLIDE_MUTED, regular, bold, { align: 'center', maxW: cardW - 80 });
			continue;
		}

		if (slide.kind === 'embed') {
			const page = makeSlidePage(idx, total, slide.source_url);
			const cardX = SLIDE_MX + 48;
			const cardW = SLIDE_W - cardX * 2;
			const cardY = SLIDE_FOOTER_H + 46;
			const cardH = SLIDE_H - SLIDE_TOP - cardY - 24;

			page.drawRectangle({ x: cardX, y: cardY, width: cardW, height: cardH, color: SLIDE_CARD, borderColor: SLIDE_BORDER, borderWidth: 1 });
			const isX = !!xTweetId(slide.source_url);
			const isYt = !!youtubeEmbedUrl(slide.source_url);
			const badge = isX ? 'X Post Embed' : isYt ? 'YouTube Embed' : 'Interactive Embed';
			drawBadge(page, badge, cardX + 28, cardY + cardH - 26, true);

			let y = cardY + cardH - 76;
			const tl = wrapRuns([{ text: slide.title.trim() || badge, bold: true }], cardW - 56, 24, regular, bold, caches).slice(0, 3);
			y = drawWrappedLines(doc, page, tl, cardX + 28, y, 24, 30, SLIDE_FG, regular, bold) - 10;

			if (slide.subtitle.trim()) {
				const sl = wrapRuns([{ text: slide.subtitle.trim(), bold: false }], cardW - 56, 13.5, regular, bold, caches).slice(0, 3);
				y = drawWrappedLines(doc, page, sl, cardX + 28, y, 13.5, 19, SLIDE_MUTED, regular, bold) - 14;
			}

			if (slide.body_html.trim()) {
				const md = richHtmlToPdfMarkdown(slide.body_html);
				const bl = wrapRuns(inlineRuns(md.slice(0, 480)), cardW - 56, 12, regular, bold, caches).slice(0, 6);
				y = drawWrappedLines(doc, page, bl, cardX + 28, y, 12, 17, SLIDE_FG, regular, bold) - 14;
			}

			const urls = [slide.source_url, ...xUrls].filter((u, i, arr) => !!u && arr.indexOf(u) === i);
			for (const u of urls) {
				if (y < cardY + 34) break;
				const ul = wrapRuns([{ text: `Open source: ${u}`, bold: true, href: u }], cardW - 56, 11.5, regular, bold, caches).slice(0, 2);
				y = drawWrappedLines(doc, page, ul, cardX + 28, y, 11.5, 16, SLIDE_LINK, regular, bold) - 8;
			}
			continue;
		}

		// Article slide (multi-page continuation support so long articles are never truncated)
		const articleMd = richHtmlToPdfMarkdown(slide.body_html);
		type ArtBlock = { runs: Run[]; size: number; lead: number; color: RGB; indent: number; prefix?: string; gapAfter: number };
		const artBlocks: ArtBlock[] = [];
		if (articleMd) {
			for (const rawLine of articleMd.split('\n')) {
				const trimmed = rawLine.trim();
				if (!trimmed) continue;
				const h = /^(#{1,6})\s+(.*)$/.exec(trimmed);
				if (h) {
					artBlocks.push({
						runs: [{ text: h[2].replace(/\*\*/g, ''), bold: true }],
						size: h[1].length <= 2 ? 14 : 12.5,
						lead: 19,
						color: SLIDE_FG,
						indent: 0,
						gapAfter: 6
					});
					continue;
				}
				if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) continue;
				const b = /^(\s*)[-*+]\s+(.*)$/.exec(rawLine);
				const n = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(rawLine);
				if (b || n) {
					artBlocks.push({
						runs: inlineRuns((b ? b[2] : n![3]).trim()),
						size: 11.5,
						lead: 16.5,
						color: SLIDE_FG,
						indent: 18,
						prefix: b ? '\u2022' : `${n![2]}.`,
						gapAfter: 4
					});
					continue;
				}
				const q = /^>\s?(.*)$/.exec(trimmed);
				if (q) {
					artBlocks.push({ runs: inlineRuns(q[1]), size: 11.5, lead: 16.5, color: SLIDE_MUTED, indent: 16, gapAfter: 5 });
					continue;
				}
				artBlocks.push({ runs: inlineRuns(trimmed), size: 11.5, lead: 16.8, color: SLIDE_FG, indent: 0, gapAfter: 7 });
			}
		}

		const cardX = SLIDE_MX;
		const cardW = SLIDE_W - SLIDE_MX * 2;
		const cardY = SLIDE_FOOTER_H + 14;
		const cardH = SLIDE_H - SLIDE_TOP - cardY;
		const padX = 32;
		const textW = cardW - padX * 2;
		const bottomLimit = cardY + 20;

		let contPage = 1;
		let page = makeSlidePage(idx, total, slide.source_url);
		page.drawRectangle({ x: cardX, y: cardY, width: cardW, height: cardH, color: SLIDE_CARD, borderColor: SLIDE_BORDER, borderWidth: 1 });

		let y = cardY + cardH - 22;
		const metaTag = [slide.source_label || 'Article', meta.publishedAt].filter(Boolean).join(' · ');
		drawBadge(page, metaTag, cardX + padX, y, true);
		y -= 26;

		if (slide.title.trim()) {
			const tl = wrapRuns([{ text: slide.title.trim(), bold: true }], textW, 20, regular, bold, caches).slice(0, 2);
			y = drawWrappedLines(doc, page, tl, cardX + padX, y, 20, 25, SLIDE_FG, regular, bold) - 4;
		}
		if (slide.subtitle.trim()) {
			const sl = wrapRuns([{ text: slide.subtitle.trim(), bold: false }], textW, 12, regular, bold, caches).slice(0, 2);
			y = drawWrappedLines(doc, page, sl, cardX + padX, y, 12, 16.5, SLIDE_MUTED, regular, bold) - 12;
		}
		page.drawLine({ start: { x: cardX + padX, y }, end: { x: cardX + cardW - padX, y }, thickness: 0.6, color: SLIDE_BORDER });
		y -= 12;

		const openContinuationPage = () => {
			contPage++;
			page = makeSlidePage(idx, total, slide.source_url, `cont. ${contPage}`);
			page.drawRectangle({ x: cardX, y: cardY, width: cardW, height: cardH, color: SLIDE_CARD, borderColor: SLIDE_BORDER, borderWidth: 1 });
			y = cardY + cardH - 24;
			const hdr = clean(`${slide.title.trim() || 'Article'} (continued)`, true);
			page.drawText(hdr.slice(0, 84), { x: cardX + padX, y: y - 10, size: 11, font: bold, color: SLIDE_MUTED });
			y -= 20;
			page.drawLine({ start: { x: cardX + padX, y }, end: { x: cardX + cardW - padX, y }, thickness: 0.5, color: SLIDE_BORDER });
			y -= 10;
		};

		for (const blk of artBlocks) {
			const wrapped = wrapRuns(blk.runs, textW - blk.indent, blk.size, regular, bold, caches);
			if (!wrapped.length) continue;
			let lineCursor = 0;
			while (lineCursor < wrapped.length) {
				const availLines = Math.floor((y - bottomLimit) / blk.lead);
				if (availLines <= 0) {
					openContinuationPage();
					continue;
				}
				const slice = wrapped.slice(lineCursor, lineCursor + availLines);
				y = drawWrappedLines(doc, page, slice, cardX + padX + blk.indent, y, blk.size, blk.lead, blk.color, regular, bold, {
					prefix: lineCursor === 0 ? blk.prefix : undefined
				});
				lineCursor += slice.length;
				if (lineCursor < wrapped.length) {
					openContinuationPage();
				}
			}
			y -= blk.gapAfter;
		}
	}

	return doc.save();
}
