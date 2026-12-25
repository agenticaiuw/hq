import { esc } from './ui.ts';

const URL_CHAR = String.raw`(?!&(?:quot|#39|lt|gt);)[^\s<]`;
const LINK = new RegExp(String.raw`\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|\/(?![\/\\])[^\s)]*)\)|(https?:\/\/(?:${URL_CHAR})*(?:(?!&(?:quot|#39|lt|gt);)[^\s<.,;:!?)\]]))`, 'g');
const emphasis = (s: string) => s.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

function inline(escaped: string) {
	let out = '', last = 0;
	for (const m of escaped.matchAll(LINK)) {
		out += emphasis(escaped.slice(last, m.index));
		const href = m[2] ?? m[3];
		out += `<a href="${href}" target="_blank" rel="noopener noreferrer">${m[1] ? emphasis(m[1]) : href}</a>`;
		last = m.index! + m[0].length;
	}
	return out + emphasis(escaped.slice(last));
}

export const renderInline = (src: string) => inline(esc(src));

export function renderMarkdown(src: string, options?: { checklistBullets?: boolean }): string {
	const check = options?.checklistBullets ?? false;
	const out: string[] = [];
	let list: 'ul' | 'ol' | null = null, para: string[] = [];
	const flush = () => { if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; };
	const closeList = () => { if (list) out.push(`</${list}>`); list = null; };
	const openList = (k: 'ul' | 'ol', start = 1) => { flush(); if (list !== k) { closeList(); out.push(k === 'ol' && start > 1 ? `<ol start="${start}">` : `<${k}>`); list = k; } };
	const lines = esc(src).split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trimEnd();
		let m: RegExpMatchArray | null;
		if (!line.trim()) { flush(); closeList(); }
		else if (/^\s*---+\s*$/.test(line)) { flush(); closeList(); out.push('<hr>'); }
		else if ((m = line.match(/^(#{1,3})\s+(.+)$/))) { flush(); closeList(); out.push(`<h${m[1].length + 2}>${inline(m[2])}</h${m[1].length + 2}>`); }
		else if ((m = line.match(/^\s*&gt;\s?(.*)$/))) { flush(); out.push(list ? `<li class="meeting-note">${inline(m[1])}</li>` : `<p class="meeting-note">${inline(m[1])}</p>`); }
		else if ((m = line.match(/^\s*[-*•]\s+\[( |x|X)\]\s+(.*)$/))) {
			openList('ul');
			const done = m[1].toLowerCase() === 'x';
			out.push(check ? `<li class="check agenda-check${done ? ' done' : ''}"><label class="agenda-check-row"><input type="checkbox" class="agenda-check-box" data-line-index="${i}"${done ? ' checked' : ''} /><span class="agenda-check-text">${inline(m[2])}</span></label></li>` : `<li class="check${done ? ' done' : ''}"><span aria-hidden="true">${done ? '☑' : '☐'}</span> ${inline(m[2])}</li>`);
		} else if ((m = line.match(/^( *)[-*•]\s+(.*)$/))) {
			if (m[1].length >= 2 && list && out.at(-1)?.endsWith('</li>')) {
				const li = `<li>${inline(m[2])}</li>`;
				out[out.length - 1] = out.at(-1)!.endsWith('</ul></li>') ? out.at(-1)!.replace(/<\/ul><\/li>$/, `${li}</ul></li>`) : out.at(-1)!.replace(/<\/li>$/, `<ul>${li}</ul></li>`);
			} else {
				openList('ul');
				out.push(check ? `<li class="check agenda-check"><label class="agenda-check-row"><input type="checkbox" class="agenda-check-box" data-line-index="${i}" /><span class="agenda-check-text">${inline(m[2])}</span></label></li>` : `<li>${inline(m[2])}</li>`);
			}
		} else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
			const start = Math.max(1, parseInt(m[1], 10) || 1);
			openList('ol', start);
			out.push(`<li>${inline(m[2])}</li>`);
		} else if (/^ {2,}/.test(line) && out.length && /(<\/span><\/label><\/li>|<\/li><\/ul><\/li>|<\/li>|<\/p>)$/.test(out.at(-1)!)) {
			out[out.length - 1] = out.at(-1)!.replace(/(<\/span><\/label><\/li>|<\/li><\/ul><\/li>|<\/li>|<\/p>)$/, `<br>${inline(line.replace(/^ {2}/, ''))}$1`);
		} else { closeList(); para.push(line); }
	}
	flush(); closeList();
	return out.join('\n');
}

const ALLOWED = new Set('p br strong b em i u s del code pre h1 h2 h3 ul ol li blockquote hr a img span div label input'.split(' '));
const VOID = new Set(['br', 'hr', 'input', 'img']);
const SAFE_HREF = /^(?:https?:\/\/|mailto:|\/(?![\/\\]))/i;

export type EmbeddedBlockRef = { kind: 'ask' | 'decision'; id: number; tag: string; key: string };

export function extractEmbeddedBlocks(html: string): EmbeddedBlockRef[] {
	const out: EmbeddedBlockRef[] = [];
	const re = /<div\b[^>]*data-hub-block="(ask|decision)"[^>]*data-id="(\d+)"[^>]*><\/div>/gi;
	for (let m; (m = re.exec(html)); ) {
		const kind = m[1].toLowerCase() === 'decision' ? 'decision' : 'ask', id = Number(m[2]);
		if (Number.isInteger(id) && id > 0) out.push({ kind, id, tag: `<div data-hub-block="${kind}" data-id="${id}"></div>`, key: `${kind}:${id}` });
	}
	return out;
}

export function preserveEmbeddedBlocks(prevHtml: string, incomingHtml: string, keepKeys: Set<string>): string {
	if (!prevHtml || !keepKeys.size) return incomingHtml;
	const existing = new Set(extractEmbeddedBlocks(incomingHtml).map((b) => b.key));
	let res = incomingHtml;
	for (const blk of extractEmbeddedBlocks(prevHtml)) {
		if (existing.has(blk.key) || !keepKeys.has(blk.key)) continue;
		const idx = prevHtml.indexOf(blk.tag);
		let inserted = false;
		if (idx > 0) {
			const ps = Array.from(prevHtml.slice(0, idx).matchAll(/<p>([\s\S]*?)<\/p>/gi));
			for (let i = ps.length - 1; i >= 0; i--) {
				const snippet = ps[i][0];
				if (snippet.replace(/<[^>]+>/g, '').trim().length < 6) continue;
				const pos = res.indexOf(snippet);
				if (pos !== -1) { res = `${res.slice(0, pos + snippet.length)}${blk.tag}${res.slice(pos + snippet.length)}`; inserted = true; break; }
			}
		}
		if (!inserted) res += blk.tag;
		existing.add(blk.key);
	}
	return res;
}

export const isRichHtml = (src: string) => /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:p|div|ul|ol|li|h[1-6]|blockquote|hr|pre)\b/i.test(src);

const NAMED_ENTITIES: Record<string, string> = {
	nbsp: ' ',
	quot: '"',
	apos: "'",
	lt: '<',
	gt: '>',
	mdash: '—',
	ndash: '–',
	lsquo: '‘',
	rsquo: '’',
	ldquo: '“',
	rdquo: '”',
	hellip: '…'
};

export const decodeHtmlEntities = (s: string) =>
	s
		.replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => {
			const cp = parseInt(h, 16);
			return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
		})
		.replace(/&#(\d+);?/g, (_, d: string) => {
			const cp = parseInt(d, 10);
			return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
		})
		.replace(/&([a-z]+);/gi, (m, name: string) => {
			const low = name.toLowerCase();
			return low === 'amp' ? m : (NAMED_ENTITIES[low] ?? m);
		})
		.replace(/&amp;/gi, '&');

const decodeBasicEntities = decodeHtmlEntities;

export const normalizeSafeUrl = (raw: string, pattern: RegExp = SAFE_HREF): string | null => {
	const decoded = decodeBasicEntities(raw).replace(/[\u0000-\u001f\u007f]+/g, '').trim();
	const schemeCheck = decoded.replace(/[\s\u0000-\u001f\u007f]+/g, '');
	return pattern.test(schemeCheck) && pattern.test(decoded) ? decoded : null;
};

const DROP_CONTENT_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'svg', 'math', 'noscript', 'template', 'title', 'textarea', 'xmp']);

/**
 * State-machine HTML5-safe sanitizer: every `<` in output is produced strictly by `emitStart`
 * or allowlisted closing tags; odd quotes in unquoted HTML5 attributes, nested tags, comments,
 * and dangling unclosed tags can never smuggle raw markup or event handlers.
 */
export function sanitizeHtmlTokens(
	html: string,
	opts: {
		allowed: Set<string>;
		voidTags: Set<string>;
		emitStart: (tag: string, attrs: Map<string, string>) => string;
	}
): string {
	if (!html) return '';
	const len = html.length;
	let out = '';
	let i = 0;
	let skipTag = '';
	let skipDepth = 0;

	while (i < len) {
		const lt = html.indexOf('<', i);
		if (lt === -1) {
			if (!skipTag) out += html.slice(i);
			break;
		}
		if (lt > i && !skipTag) out += html.slice(i, lt);
		i = lt;

		// HTML comment: <!-- ... -->
		if (html.startsWith('<!--', i)) {
			const end = html.indexOf('-->', i + 4);
			i = end === -1 ? len : end + 3;
			continue;
		}
		// Declarations / processing instructions: <! ... > or <? ... >
		const nextCh = html[i + 1] ?? '';
		if (nextCh === '!' || nextCh === '?') {
			const gt = html.indexOf('>', i + 2);
			i = gt === -1 ? len : gt + 1;
			continue;
		}
		// Closing tag: </name...> (HTML5 closes end tags at first `>`)
		if (nextCh === '/') {
			let p = i + 2;
			const nameStart = p;
			while (p < len && /[a-zA-Z0-9-]/.test(html[p])) p++;
			const tag = html.slice(nameStart, p).toLowerCase();
			const gt = html.indexOf('>', p);
			i = gt === -1 ? len : gt + 1;
			if (!tag) continue;
			if (skipTag) {
				if (tag === skipTag && --skipDepth <= 0) { skipTag = ''; skipDepth = 0; }
				continue;
			}
			if (opts.allowed.has(tag) && !opts.voidTags.has(tag)) out += `</${tag}>`;
			continue;
		}
		// Not a tag start (e.g. `< 5` or `<<`) — escape stray `<` so no browser can parse it as markup.
		if (!/[a-zA-Z]/.test(nextCh)) {
			if (!skipTag) out += '&lt;';
			i++;
			continue;
		}
		// Opening tag: parse tag name + HTML5 attributes (handles quoted and unquoted values with odd quotes!)
		let p = i + 1;
		const nameStart = p;
		while (p < len && /[a-zA-Z0-9-]/.test(html[p])) p++;
		const tag = html.slice(nameStart, p).toLowerCase();
		const attrs = new Map<string, string>();
		let selfClosing = false;
		let closed = false;

		while (p < len) {
			while (p < len && /[\s]/.test(html[p])) p++;
			if (p >= len) break;
			if (html[p] === '>') { closed = true; p++; break; }
			if (html[p] === '/') {
				p++;
				if (html[p] === '>') { selfClosing = true; closed = true; p++; break; }
				continue;
			}
			const aStart = p;
			while (p < len && !/[\s=/>]/.test(html[p])) p++;
			const aName = html.slice(aStart, p).toLowerCase();
			while (p < len && /[\s]/.test(html[p])) p++;
			let aVal = '';
			if (html[p] === '=') {
				p++;
				while (p < len && /[\s]/.test(html[p])) p++;
				const q = html[p];
				if (q === '"' || q === "'") {
					p++;
					const vStart = p;
					const qEnd = html.indexOf(q, p);
					if (qEnd === -1) { aVal = html.slice(vStart); p = len; break; }
					aVal = html.slice(vStart, qEnd);
					p = qEnd + 1;
				} else {
					// HTML5 unquoted attribute value terminates at whitespace or `>`, even if it contains `"` or `'`.
					const vStart = p;
					while (p < len && !/[\s>]/.test(html[p])) p++;
					aVal = html.slice(vStart, p);
				}
			}
			if (aName && !attrs.has(aName)) attrs.set(aName, aVal);
		}
		i = p;
		if (!closed) break;
		if (skipTag) {
			if (tag === skipTag && !selfClosing) skipDepth++;
			continue;
		}
		if (DROP_CONTENT_TAGS.has(tag)) {
			if (!selfClosing) { skipTag = tag; skipDepth = 1; }
			continue;
		}
		if (opts.allowed.has(tag)) out += opts.emitStart(tag, attrs);
	}
	return out;
}

export function sanitizeDocHtml(html: string): string {
	return sanitizeHtmlTokens(html, {
		allowed: ALLOWED,
		voidTags: VOID,
		emitStart(tag, rawAttrs) {
			const attrs: string[] = [];
			if (tag === 'a') {
				const href = normalizeSafeUrl(rawAttrs.get('href') ?? '');
				if (href) attrs.push(`href="${esc(href)}"`, 'target="_blank"', 'rel="noopener noreferrer"');
			} else if (tag === 'img') {
				const src = normalizeSafeUrl(rawAttrs.get('src') ?? '');
				if (!src) return '';
				const alt = decodeBasicEntities(rawAttrs.get('alt') ?? '').trim();
				attrs.push(`src="${esc(src)}"`, ...(alt ? [`alt="${esc(alt)}"`] : []), 'loading="lazy"');
			} else if (tag === 'ol') {
				const start = parseInt((rawAttrs.get('start') ?? '').trim(), 10);
				if (Number.isInteger(start) && start > 1 && start <= 10_000) attrs.push(`start="${start}"`);
			} else if (tag === 'ul' && rawAttrs.get('data-type') === 'taskList') {
				attrs.push('data-type="taskList"');
			} else if (tag === 'li' && rawAttrs.get('data-type') === 'taskItem') {
				attrs.push('data-type="taskItem"', `data-checked="${rawAttrs.get('data-checked') === 'true' ? 'true' : 'false'}"`);
			} else if (tag === 'input') {
				if ((rawAttrs.get('type') ?? '').toLowerCase() !== 'checkbox') return '';
				attrs.push('type="checkbox"');
				if (rawAttrs.has('checked')) attrs.push('checked="checked"');
			} else if (tag === 'div') {
				const k = (rawAttrs.get('data-hub-block') ?? '').trim(), id = (rawAttrs.get('data-id') ?? '').trim();
				if ((k === 'ask' || k === 'decision') && /^\d+$/.test(id)) attrs.push(`data-hub-block="${k}"`, `data-id="${id}"`);
			}
			return attrs.length ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`;
		}
	});
}

export function markdownToEditorHtml(src: string): string {
	const out: string[] = [];
	let listKind: 'taskList' | 'ul' | 'ol' | null = null, inQuote = false;
	const closeQuote = () => { if (inQuote) { out.push('</blockquote>'); inQuote = false; } };
	const closeList = () => { if (listKind) { out.push(listKind === 'ol' ? '</ol>' : '</ul>'); listKind = null; } };
	const openList = (k: 'taskList' | 'ul' | 'ol', start = 1) => {
		closeQuote();
		if (listKind !== k) {
			closeList();
			out.push(k === 'taskList' ? '<ul data-type="taskList">' : k === 'ol' && start > 1 ? `<ol start="${start}">` : `<${k}>`);
			listKind = k;
		}
	};
	for (const raw of src.replace(/\r\n?/g, '\n').split('\n')) {
		const line = raw.trimEnd();
		let m: RegExpMatchArray | null;
		if (!line.trim()) { closeQuote(); closeList(); }
		else if (/^\s*---+\s*$/.test(line)) { closeQuote(); closeList(); out.push('<hr>'); }
		else if ((m = line.match(/^(#{1,3})\s+(.*)$/))) { closeQuote(); closeList(); out.push(`<h${m[1].length}>${renderInline(m[2])}</h${m[1].length}>`); }
		else if ((m = line.match(/^\s*>\s?(.*)$/))) { closeList(); if (!inQuote) { out.push('<blockquote>'); inQuote = true; } out.push(`<p>${renderInline(m[1])}</p>`); }
		else if ((m = line.match(/^\s*[-*•]\s+\[( |x|X)\]\s*(.*)$/))) { openList('taskList'); out.push(`<li data-type="taskItem" data-checked="${m[1].toLowerCase() === 'x' ? 'true' : 'false'}"><p>${renderInline(m[2])}</p></li>`); }
		else if ((m = line.match(/^( *)[-*•]\s+(.*)$/))) {
			if (m[1].length >= 2 && listKind !== null && out.at(-1)?.endsWith('</li>')) {
				const li = `<li><p>${renderInline(m[2])}</p></li>`;
				out[out.length - 1] = out.at(-1)!.endsWith('</ul></li>') ? out.at(-1)!.replace(/<\/ul><\/li>$/, `${li}</ul></li>`) : out.at(-1)!.replace(/<\/li>$/, `<ul>${li}</ul></li>`);
			} else { openList('ul'); out.push(`<li><p>${renderInline(m[2])}</p></li>`); }
		} else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
			const start = Math.max(1, parseInt(m[1], 10) || 1);
			openList('ol', start);
			out.push(`<li><p>${renderInline(m[2])}</p></li>`);
		} else if (/^ {2,}/.test(line) && out.length && /(<\/p><\/li><\/ul><\/li>|<\/p><\/li>|<\/p>)$/.test(out.at(-1)!)) {
			out[out.length - 1] = out.at(-1)!.replace(/(<\/p><\/li><\/ul><\/li>|<\/p><\/li>|<\/p>)$/, `<br>${renderInline(line.replace(/^ {2,}/, ''))}$1`);
		} else { closeQuote(); closeList(); out.push(`<p>${renderInline(line)}</p>`); }
	}
	closeQuote(); closeList();
	return out.join('');
}

export const toEditorHtml = (src: string) => { const t = (src ?? '').trim(); return !t ? '' : isRichHtml(t) ? sanitizeDocHtml(t) : markdownToEditorHtml(t); };

export function docToPlainText(src: string): string {
	const t = (src ?? '').trim();
	if (!t) return '';
	if (hasDocTabs(t)) return parseDocTabs(t).map((tab) => `${tab.title}\n${docToPlainText(tab.body)}`).join('\n\n').trim();
	if (!isRichHtml(t)) return t;
	return decodeHtmlEntities(
		t
			.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
			.replace(/<li\b[^>]*data-checked="true"[^>]*>\s*(?:<p\b[^>]*>)?/gi, '\n☑ ')
			.replace(/<li\b[^>]*data-checked="false"[^>]*>\s*(?:<p\b[^>]*>)?/gi, '\n☐ ')
			.replace(/<li\b[^>]*>\s*(?:<p\b[^>]*>)?/gi, '\n• ')
			.replace(/<br\s*\/?>/gi, '\n')
			.replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
			.replace(/<\/p>\s*<\/li>/gi, '\n')
			.replace(/<\/(?:p|h[1-6]|blockquote|ul|ol)>/gi, '\n\n')
			.replace(/<\/(?:div|li)>/gi, '\n')
			.replace(/<[^>]+>/g, '')
	)
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n[ \t]+/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

export function htmlToMarkdown(src: string, options?: { plainLinks?: boolean }): string {
	const t = (src ?? '').trim();
	if (!t) return '';
	if (!isRichHtml(t)) return t;
	const plainLinks = options?.plainLinks ?? false;
	const inlineText = (raw: string) =>
		decodeHtmlEntities(
			raw
				.replace(/<a\b[^>]*href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_, h1: string, h2: string, inner: string) => {
					const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
					const href = normalizeSafeUrl(h1 ?? h2 ?? '');
					if (plainLinks || !href || !label || label === href) return label || href || '';
					return `[${label}](${href})`;
				})
				.replace(/<br\s*\/?>/gi, '\n')
				.replace(/<[^>]+>/g, '')
		)
			.replace(/[ \t]+/g, ' ')
			.trim();

	const converted = t
		.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl: string, inner: string) => {
			const heading = inlineText(inner);
			return heading ? `\n\n${'#'.repeat(Number(lvl))} ${heading}\n\n` : '\n\n';
		})
		.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner: string) => {
			const body = htmlToMarkdown(`<p>${inner}</p>`, options);
			return body ? `\n\n${body.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n')}\n\n` : '\n\n';
		})
		.replace(/<a\b[^>]*href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_, h1: string, h2: string, inner: string) => {
			const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
			const href = normalizeSafeUrl(h1 ?? h2 ?? '');
			if (plainLinks || !href || !label || label === href) return label || href || '';
			return `[${label}](${href})`;
		})
		.replace(/<li\b[^>]*data-checked="true"[^>]*>\s*(?:<p\b[^>]*>)?/gi, '\n- [x] ')
		.replace(/<li\b[^>]*data-checked="false"[^>]*>\s*(?:<p\b[^>]*>)?/gi, '\n- [ ] ')
		.replace(/<li\b[^>]*>\s*(?:<p\b[^>]*>)?/gi, '\n- ')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
		.replace(/<\/p>\s*<\/li>/gi, '\n')
		.replace(/<\/(?:p|ul|ol)>/gi, '\n\n')
		.replace(/<\/(?:div|li)>/gi, '\n')
		.replace(/<[^>]+>/g, '');

	return decodeHtmlEntities(converted)
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n[ \t]+/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

export type DocTab = { id: string; title: string; body: string };

const TAB_LINE = /^<!--\s*tab:\s*(.+?)\s*-->$/gm;
export const hasDocTabs = (raw: string) => /^<!--\s*tab:\s*.+?\s*-->$/m.test(raw ?? '');

function tabSlug(title: string, used: Set<string>, fallback: number): string {
	const base = title.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || `tab-${fallback}`;
	let id = base;
	for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
	used.add(id);
	return id;
}

export function parseDocTabs(raw: string): DocTab[] {
	const src = (raw ?? '').replace(/\r\n?/g, '\n');
	const matches = [...src.matchAll(TAB_LINE)];
	if (!matches.length) return [{ id: 'main', title: 'Main', body: src }];
	const used = new Set<string>(), tabs: DocTab[] = [];
	const pre = src.slice(0, matches[0].index ?? 0).trim();
	if (pre) tabs.push({ id: tabSlug('Overview', used, 1), title: 'Overview', body: pre });
	matches.forEach((m, i) => {
		const start = (m.index ?? 0) + m[0].length;
		const end = i + 1 < matches.length ? (matches[i + 1].index ?? src.length) : src.length;
		const title = m[1].trim() || `Tab ${tabs.length + 1}`;
		tabs.push({ id: tabSlug(title, used, tabs.length + 1), title, body: src.slice(start, end).trim() });
	});
	return tabs;
}

export function serializeDocTabs(tabs: DocTab[], forceTabs = false): string {
	const list = tabs.length ? tabs : [{ id: 'main', title: 'Main', body: '' }];
	if (!forceTabs && list.length === 1 && list[0].id === 'main') return list[0].body.trim();
	return list
		.map((t, i) => `<!-- tab: ${(t.title || `Tab ${i + 1}`).replace(/[\r\n]+/g, ' ').replace(/-->/g, '').trim() || `Tab ${i + 1}`} -->\n${t.body.trim()}`)
		.join('\n\n');
}

export function docTabsToMarkdown(raw: string, options?: { plainLinks?: boolean }): string {
	if (!hasDocTabs(raw)) return isRichHtml(raw) ? htmlToMarkdown(raw, options) : (raw ?? '');
	return parseDocTabs(raw)
		.map((t) => {
			const text = isRichHtml(t.body) ? htmlToMarkdown(t.body, options) : t.body.trim();
			return `## ${t.title}${text ? `\n\n${text}` : ''}`;
		})
		.join('\n\n');
}

export function docToStructuredSections(raw: string): { intro: string[]; sections: { heading: string; paragraphs: string[] }[] } {
	const normalized = docTabsToMarkdown(raw ?? '', { plainLinks: true }).replace(/\r\n?/g, '\n').trim();
	if (!normalized) return { intro: [], sections: [] };
	const intro: string[] = [];
	const sections: { heading: string; paragraphs: string[] }[] = [];
	let cur: { heading: string; paragraphs: string[] } | null = null;
	for (const block of normalized.split(/\n{2,}/)) {
		const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
		if (!lines.length) continue;
		if (/^#{1,6}\s+/.test(lines[0])) {
			cur = { heading: lines[0].replace(/^#{1,6}\s+/, '').trim(), paragraphs: [] };
			sections.push(cur);
			const rest = lines.slice(1).join(' ').trim();
			if (rest) cur.paragraphs.push(rest);
		} else {
			(cur ? cur.paragraphs : intro).push(lines.join(' ').trim());
		}
	}
	return { intro, sections };
}

export function docToParagraphs(raw: string): string[] {
	const normalized = docTabsToMarkdown(raw ?? '', { plainLinks: true }).replace(/\r\n?/g, '\n').trim();
	if (!normalized) return [];
	return normalized
		.split(/\n{2,}/)
		.map((b) =>
			b
				.split('\n')
				.map((l) => l.trim().replace(/^#{1,6}\s+/, ''))
				.filter(Boolean)
				.join(' ')
				.trim()
		)
		.filter(Boolean);
}
