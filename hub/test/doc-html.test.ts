import assert from 'node:assert/strict';
import test from 'node:test';
import { docTabsToMarkdown, docToParagraphs, docToPlainText, docToStructuredSections, extractEmbeddedBlocks, hasDocTabs, htmlToMarkdown, isRichHtml, markdownToEditorHtml, parseDocTabs, preserveEmbeddedBlocks, renderMarkdown, sanitizeDocHtml, serializeDocTabs, toEditorHtml } from '../src/lib/doc-html.ts';

test('sanitizeDocHtml keeps safe TipTap HTML and strips scripts/handlers/javascript links', () => {
	const dirty =
		'<p>Hello <strong>world</strong> <a href="https://agenticaiuw.com/teams/" onclick="alert(1)">Teams</a></p>' +
		'<img src="/files/abc?inline=1" alt="whiteboard" onerror="alert(1)">' +
		'<img src="javascript:evil()" alt="bad">' +
		'<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Done</p></li></ul>' +
		'<script>alert(1)</script><a href="javascript:evil()">Bad</a>';
	const clean = sanitizeDocHtml(dirty);
	assert.match(clean, /<strong>world<\/strong>/);
	assert.match(clean, /<a href="https:\/\/agenticaiuw\.com\/teams\/" target="_blank" rel="noopener noreferrer">Teams<\/a>/);
	assert.match(clean, /<img src="\/files\/abc\?inline=1" alt="whiteboard" loading="lazy">/);
	assert.match(clean, /<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Done<\/p><\/li><\/ul>/);
	assert.doesNotMatch(clean, /<script|onclick|onerror|javascript:/i);
});

test('markdownToEditorHtml converts legacy checklist, nested bullets, links, and quotes to TipTap HTML', () => {
	const md = [
		'- [ ] Confirm Team Documents:',
		'  [Cloud Team Document](/handbook/cloud)',
		'  - [Hardware Team Document](/handbook/hardware)',
		'> Decided to ship tonight'
	].join('\n');
	const html = markdownToEditorHtml(md);
	assert.equal(isRichHtml(html), true);
	assert.match(html, /<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Confirm Team Documents:<br><a href="\/handbook\/cloud"/);
	assert.match(html, /<ul><li><p><a href="\/handbook\/hardware"/);
	assert.match(html, /<blockquote><p>Decided to ship tonight<\/p><\/blockquote>/);
});

test('toEditorHtml preserves existing HTML and docToPlainText formats readable email text', () => {
	const html = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Confirm docs</p></li></ul><ul><li><p>Cloud &amp; Hardware</p></li></ul>';
	assert.equal(toEditorHtml(html), html);
	const plain = docToPlainText(html);
	assert.match(plain, /☐ Confirm docs/);
	assert.match(plain, /• Cloud & Hardware/);
});

test('preserveEmbeddedBlocks keeps concurrent Ask/Decision blocks right under their bullet when another editor saves stale HTML', () => {
	const dbHtml =
		'<ul><li><p>API credits?</p><div data-hub-block="ask" data-id="5"></div></li>' +
		'<li><p>Other events we could host?</p><div data-hub-block="ask" data-id="7"></div></li></ul>';
	const staleCollabSave =
		'<ul><li><p>API credits?</p><div data-hub-block="ask" data-id="5"></div></li>' +
		'<li><p>Other events we could host?</p></li>' +
		'<li><p>Added by Bala - funding proposal</p></li></ul>';
	const merged = preserveEmbeddedBlocks(dbHtml, staleCollabSave, new Set(['ask:7']));
	assert.equal(extractEmbeddedBlocks(merged).map((b) => b.key).join(','), 'ask:5,ask:7');
	assert.match(merged, /Other events we could host\?<\/p><div data-hub-block="ask" data-id="7"><\/div>/);
	assert.match(merged, /Added by Bala - funding proposal/);
});

test('renderMarkdown preserves continuation lines inside checklist items and notes', () => {
	const html = renderMarkdown('- [ ] Confirm:\n  [Cloud](/handbook/cloud)\n> First note\n  Second note', { checklistBullets: true });
	assert.match(html, /Confirm:<br><a href="\/handbook\/cloud"/);
	assert.match(html, /First note<br>Second note/);
});

test('parseDocTabs, serializeDocTabs, and docTabsToMarkdown round-trip multi-tab documents cleanly', () => {
	assert.equal(hasDocTabs('Plain single doc'), false);
	assert.deepEqual(parseDocTabs('Plain single doc'), [{ id: 'main', title: 'Main', body: 'Plain single doc' }]);
	assert.equal(serializeDocTabs([{ id: 'main', title: 'Main', body: 'Hello' }]), 'Hello');

	const raw = '<!-- tab: Priorities -->\nItem 1\n\n<!-- tab: Subteams -->\n<p><strong>Lead:</strong> Yuliia</p>';
	assert.equal(hasDocTabs(raw), true);
	const tabs = parseDocTabs(raw);
	assert.deepEqual(tabs.map((t) => [t.id, t.title]), [['priorities', 'Priorities'], ['subteams', 'Subteams']]);
	assert.equal(serializeDocTabs(tabs), raw);
	const md = docTabsToMarkdown(raw);
	assert.match(md, /## Priorities\n\nItem 1/);
	assert.match(md, /## Subteams\n\nLead: Yuliia/);
});

test('htmlToMarkdown, docToStructuredSections, and docToParagraphs convert rich TipTap HTML with zero raw tags', () => {
	const rich =
		'<p>Agentic AI UW is a project-based club &amp; community.</p>' +
		'<p>Second intro paragraph with &mdash; dash.</p>' +
		'<h2>We&#39;re Curious</h2>' +
		'<p>First principle with <a href="https://agenticaiuw.com">our site</a>.</p>' +
		'<p>&ldquo;Quote&rdquo; &mdash; Evan</p>' +
		'<h2>We Build Useful Things</h2>' +
		'<p>Real engineering work.</p>';

	const md = htmlToMarkdown(rich);
	assert.doesNotMatch(md, /<\/?(?:p|h2|a)\b/i);
	assert.match(md, /Agentic AI UW is a project-based club & community\./);
	assert.match(md, /## We're Curious/);
	assert.match(md, /\[our site\]\(https:\/\/agenticaiuw\.com\)/);

	const structured = docToStructuredSections(rich);
	assert.deepEqual(structured.intro, [
		'Agentic AI UW is a project-based club & community.',
		'Second intro paragraph with — dash.'
	]);
	assert.deepEqual(structured.sections, [
		{
			heading: "We're Curious",
			paragraphs: ['First principle with our site.', '“Quote” — Evan']
		},
		{
			heading: 'We Build Useful Things',
			paragraphs: ['Real engineering work.']
		}
	]);

	const paras = docToParagraphs('<p>First hive paragraph.</p><p>Second hive paragraph.</p>');
	assert.deepEqual(paras, ['First hive paragraph.', 'Second hive paragraph.']);
});
