import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forall, genXssHtml } from './_prop.ts';
import { extractEmbeddedBlocks, parseDocTabs, preserveEmbeddedBlocks, renderMarkdown, sanitizeDocHtml, serializeDocTabs } from '../src/lib/doc-html.ts';
import { renderComposedBody, sanitizeComposedHtml } from '../src/lib/server/inbox.ts';
import { agendaDocument, parseAgendaDocument, planLines } from '../src/lib/meetings.ts';
import { diffHunks, diffLines } from '../src/lib/site.ts';

function assertSafeHtml(out: string) {
	assert.doesNotMatch(out, /<\s*(script|style|iframe|object|embed|form|svg|math)\b/i, `unsafe tag in: ${out}`);
	// Extract all opening tags and ensure no inline event handlers or unsafe URLs
	for (const tag of out.match(/<[^>]+>/g) ?? []) {
		assert.doesNotMatch(tag, /\son[a-z]+\s*=/i, `event handler in tag: ${tag}`);
		assert.doesNotMatch(tag, /\b(?:href|src)\s*=\s*["']?\s*(?:javascript|vbscript|data):/i, `unsafe scheme in tag: ${tag}`);
	}
}

test('P2.1 & P2.2 HTML sanitizer XSS safety (incl. HTML5 odd-quote attrs) and idempotence', async () => {
	await forall(
		'xss-and-idempotence',
		{ runs: 400 },
		(rng) => ({
			html: genXssHtml(rng),
			allowedCid: rng.bool(0.5) ? new Set(['cid-ok']) : new Set<string>(),
			extraCid: '<img src="cid:cid-ok"><img src="cid:cid-evil">'
		}),
		({ html, allowedCid, extraCid }) => {
			const doc1 = sanitizeDocHtml(html);
			assertSafeHtml(doc1);
			// Commit 6808189: strict idempotence (prevents 2s live-sync DOM rebuild/scroll jumps)
			assert.equal(sanitizeDocHtml(doc1), doc1);
			for (const b of extractEmbeddedBlocks(doc1)) {
				assert.ok(b.kind === 'ask' || b.kind === 'decision');
				assert.ok(b.id > 0);
			}

			const comp1 = sanitizeComposedHtml(extraCid + html, allowedCid);
			assertSafeHtml(comp1);
			assert.equal(sanitizeComposedHtml(comp1, allowedCid), comp1);
			assert.equal(comp1.includes('cid:cid-evil'), false);
			assert.equal(comp1.includes('cid:cid-ok'), allowedCid.has('cid-ok'));

			assertSafeHtml(renderMarkdown(html));
			assertSafeHtml(renderComposedBody(html, allowedCid.size ? [{ cid: 'cid-ok', name: 'ok.png' }] : []).bodyHtml);
		}
	);
});

test('P2.3 preserveEmbeddedBlocks concurrent-save invariants & idempotence', async () => {
	await forall(
		'preserve-embedded-blocks',
		{ runs: 250 },
		(rng) => {
			const paras = Array.from({ length: rng.int(1, 5) }, (_, i) => `<p>Item ${i}</p>`);
			const blocks = Array.from({ length: rng.int(0, 5) }, (_, i) => {
				const kind = rng.bool() ? 'ask' : 'decision';
				const id = i + 1;
				return { key: `${kind}:${id}`, tag: `<div data-hub-block="${kind}" data-id="${id}" contenteditable="false"></div>` };
			});
			const prevParts: string[] = [];
			for (let i = 0; i < paras.length; i++) {
				prevParts.push(paras[i]);
				if (blocks[i]) prevParts.push(blocks[i].tag);
			}
			for (let i = paras.length; i < blocks.length; i++) prevParts.push(blocks[i].tag);
			const prevHtml = prevParts.join('');
			const keptInIncoming = rng.subset(blocks, 0.5);
			const incomingHtml = [...paras.slice(0, rng.int(1, paras.length)), ...keptInIncoming.map((b) => b.tag)].join('');
			const keepKeys = new Set(rng.subset(blocks, 0.6).map((b) => b.key));
			return { prevHtml, incomingHtml, keepKeys, blocks };
		},
		({ prevHtml, incomingHtml, keepKeys, blocks }) => {
			const prevKeys = new Set(extractEmbeddedBlocks(prevHtml).map((b) => b.key));
			const inKeys = new Set(extractEmbeddedBlocks(incomingHtml).map((b) => b.key));
			const out = preserveEmbeddedBlocks(prevHtml, incomingHtml, keepKeys);
			const outBlocks = extractEmbeddedBlocks(out);
			const outKeys = new Set(outBlocks.map((b) => b.key));
			for (const k of keepKeys) if (prevKeys.has(k)) assert.ok(outKeys.has(k), `lost kept key ${k}`);
			for (const k of inKeys) assert.ok(outKeys.has(k), `lost incoming key ${k}`);
			for (const b of blocks) {
				if (!keepKeys.has(b.key) && !inKeys.has(b.key)) assert.equal(outKeys.has(b.key), false, `resurrected removed key ${b.key}`);
			}
			// No duplicate keys created
			assert.equal(outBlocks.length, outKeys.size);
			// Idempotence
			assert.equal(preserveEmbeddedBlocks(prevHtml, out, keepKeys), out);
		}
	);
});

test('P2.4 multi-tab doc round-trip & hostile title safety', async () => {
	const titles = ['Notes', 'Overview', 'Budget --> 2026', 'Notes', 'Line1\nLine2', '🚀 Launch', 'Tab A'];
	await forall(
		'doc-tabs-roundtrip',
		{ runs: 200 },
		(rng) =>
			Array.from({ length: rng.int(1, 6) }, (_, i) => ({
				id: `t${i}`,
				title: rng.pick(titles),
				body: `Paragraph ${rng.int(1, 999)}\nSecond line ${i}`
			})),
		(tabs) => {
			const serialized = serializeDocTabs(tabs, true);
			const parsed = parseDocTabs(serialized);
			assert.equal(parsed.length, tabs.length);
			assert.equal(new Set(parsed.map((t) => t.id)).size, parsed.length);
			for (let i = 0; i < tabs.length; i++) {
				assert.ok(parsed[i].id.length > 0);
				assert.equal(parsed[i].body.trim(), tabs[i].body.trim());
			}
			// Idempotent on normalized parsed output
			assert.equal(serializeDocTabs(parsed, true), serialized);
		}
	);
});

test('P2.5 agendaDocument round-trip & planLines minimal-diff bijection', async () => {
	const alpha = 'abcdefghij 01234';
	await forall(
		'agenda-and-plan-lines',
		{ runs: 200 },
		(rng) => {
			const agenda = `Intro ${rng.str(alpha, 3, 15).trim()}`;
			const checklist = Array.from({ length: rng.int(0, 4) }, (_, i) => ({ title: `Task ${i} ${rng.int(1, 9)}`, done: rng.bool() ? 1 : 0 }));
			const decisions = Array.from({ length: rng.int(0, 3) }, (_, i) => ({
				question: `Question ${i}`,
				summary: rng.bool(0.6) ? `Answer ${i}` : ''
			}));
			const before = Array.from({ length: rng.int(0, 6) }, (_, i) => ({ id: i + 1, text: rng.pick(['alpha', 'beta', 'gamma', `u${i}`]) }));
			const after = Array.from({ length: rng.int(0, 6) }, (_, i) => rng.pick(['alpha', 'beta', 'delta', `v${i}`]));
			return { agenda, checklist, decisions, before, after };
		},
		({ agenda, checklist, decisions, before, after }) => {
			const doc = agendaDocument(agenda, checklist, decisions);
			const parsed = parseAgendaDocument(doc);
			assert.equal(parsed.agenda, agenda);
			assert.deepEqual(parsed.checklist, checklist.map((c) => ({ title: c.title, done: Boolean(c.done) })));
			assert.deepEqual(parsed.decisions, decisions);

			const plan = planLines(before.map((b) => ({ id: b.id, line: b.text })), after, (a, b) => a === b, (x) => x);
			assert.equal(plan.order.length, after.length);
			const keptIds = plan.order.filter((id): id is number => id !== null);
			const nullCount = plan.order.filter((id) => id === null).length;
			assert.equal(nullCount, plan.added.length);
			// Disjoint cover of before IDs
			assert.equal(keptIds.length + plan.removed.length, before.length);
			assert.equal(new Set([...keptIds, ...plan.removed]).size, before.length);
			// Reconstruct exact after sequence
			const byId = new Map(before.map((b) => [b.id, b.text]));
			for (const e of plan.edits) byId.set(e.id, e.to);
			let addIdx = 0;
			const rebuilt = plan.order.map((id) => (id === null ? plan.added[addIdx++] : byId.get(id)!));
			assert.deepEqual(rebuilt, after);
		}
	);
});

test('P2.6 diffLines and diffHunks exact reconstruction', async () => {
	const pool = ['line a', 'line b', 'line c', 'line d', 'line e', ''];
	await forall(
		'diff-reconstruction',
		{ runs: 250 },
		(rng) => ({
			before: Array.from({ length: rng.int(0, 12) }, () => rng.pick(pool)).join('\n'),
			after: Array.from({ length: rng.int(0, 12) }, () => rng.pick(pool)).join('\n')
		}),
		({ before, after }) => {
			const res = diffLines(before, after);
			assert.equal(res.added, res.lines.filter((l) => l.kind === 'add').length);
			assert.equal(res.removed, res.lines.filter((l) => l.kind === 'del').length);
			const norm = (s: string) => (s === '' ? [] : s.replace(/\r\n?/g, '\n').split('\n'));
			assert.deepEqual(res.lines.filter((l) => l.kind !== 'add').map((l) => l.text), norm(before));
			assert.deepEqual(res.lines.filter((l) => l.kind !== 'del').map((l) => l.text), norm(after));
			if (before === after) {
				assert.equal(res.added, 0);
				assert.equal(res.removed, 0);
				assert.equal(diffHunks(res.lines).length, 0);
			}
		}
	);
});
