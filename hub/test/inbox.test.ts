import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Env, SendEmailBinding } from '../src/lib/types.ts';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { activeMemberEmails, baseSubject, cancelScheduled, htmlToText, frameHtml, messageIds, receiveEmail, recipientsOk, renderComposedBody, replyTargets, sanitizeComposedHtml, scheduledIn, scheduleMessage, scheduleNewMessage, sendDueScheduled, sendMessage, sendNewMessage, splitQuote, studentAudienceEmails, threadById, threadList, threadMessages } from '../src/lib/server/inbox.ts';
import { dayGroup, listDate } from '../src/lib/ui.ts';

function fakeEnv() {
	const sql = new DatabaseSync(':memory:');
	sql.exec('CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL);');
	sql.exec(readFileSync(new URL('../migrations/0037_inbox.sql', import.meta.url), 'utf8'));
	sql.exec(readFileSync(new URL('../migrations/0039_inbox_send.sql', import.meta.url), 'utf8'));
	sql.exec(readFileSync(new URL('../migrations/0045_inbox_original.sql', import.meta.url), 'utf8'));
	sql.exec(readFileSync(new URL('../migrations/0100_email_threading_and_suppressions.sql', import.meta.url), 'utf8'));
	sql.exec("CREATE TABLE email_log (id INTEGER PRIMARY KEY, to_email TEXT, subject TEXT, kind TEXT, status TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'logged')), error TEXT, html TEXT, bcc TEXT);");
	const fix = (p: unknown[]) => p.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x)) as never[];
	const prepare = (q: string) => {
		let params: unknown[] = [];
		const stmt = {
			bind: (...p: unknown[]) => ((params = p), stmt),
			all: async () => ({ results: sql.prepare(q).all(...fix(params)) }),
			first: async () => sql.prepare(q).get(...fix(params)) ?? null,
			run: async () => sql.prepare(q).run(...fix(params))
		};
		return stmt;
	};
	const db = { prepare, batch: async (stmts: { run: () => Promise<unknown> }[]) => Promise.all(stmts.map((s) => s.run())) };
	const objects = new Map<string, Uint8Array>();
	const mail = {
		put: async (key: string, bytes: ArrayBuffer | Uint8Array) => void objects.set(key, new Uint8Array(bytes)),
		get: async (key: string) => {
			const b = objects.get(key);
			return b ? { arrayBuffer: async () => b.slice().buffer } : null;
		},
		delete: async (key: string) => void objects.delete(key)
	};
	const env = { DB: db as unknown as D1Database, MAIL: mail as unknown as R2Bucket, MAIL_FROM: 'team@agenticaiuw.com', MAIL_FROM_NAME: 'Agentic AI UW', DEV_MODE: '1', TIMEZONE: 'America/Chicago' };
	return { env: env as typeof env & Env, objects, sql };
}

const eml = (lines: string[]) => new TextEncoder().encode(lines.join('\r\n')).buffer as ArrayBuffer;

const first = eml([
	'From: Jane Sponsor <jane@acme.com>',
	'To: team@agenticaiuw.com',
	'Cc: bob@acme.com, lee@example.edu',
	'Subject: Sponsoring your hackathon',
	'Message-ID: <abc123@acme.com>',
	'MIME-Version: 1.0',
	'Content-Type: multipart/mixed; boundary="b"',
	'',
	'--b',
	'Content-Type: multipart/related; boundary="r"',
	'',
	'--r',
	'Content-Type: text/html; charset=utf-8',
	'',
	'<p>Hi! <img src="cid:logo@acme"></p><script>alert(1)</script>',
	'--r',
	'Content-Type: image/png',
	'Content-ID: <logo@acme>',
	'Content-Disposition: inline',
	'Content-Transfer-Encoding: base64',
	'',
	'iVBORw0KGgo=',
	'--r--',
	'--b',
	'Content-Type: application/pdf; name="deck.pdf"',
	'Content-Disposition: attachment; filename="deck.pdf"',
	'Content-Transfer-Encoding: base64',
	'',
	'JVBERi0xLjQK',
	'--b--',
	''
]);

test('an email becomes a thread, with its attachments and inline image kept in R2', async () => {
	const { env, objects } = fakeEnv();
	const id = await receiveEmail(env, first);
	const [m] = await threadMessages(env.DB, id);
	assert.equal(m.from_email, 'jane@acme.com');
	assert.equal(m.from_name, 'Jane Sponsor');
	assert.equal(m.message_id, 'abc123@acme.com');
	assert.equal(m.cc_emails, 'bob@acme.com, lee@example.edu');
	assert.deepEqual(
		m.files.map((f) => [f.name, f.inline]),
		[
			['image', 1],
			['deck.pdf', 0]
		]
	);
	assert.equal(objects.size, 3); // raw + 2 files
	assert.equal(m.text, 'Hi!'); // from the HTML, without the script
	const html = frameHtml(m.html, m.files);
	assert.match(html, new RegExp(`src="/email/file/${m.files[0].id}"`));
	assert.match(html, /Content-Security-Policy/);
	const [t] = await threadList(env.DB, 'open');
	assert.equal(t.unread, 1);
	assert.equal(t.who, 'Jane Sponsor');
});

test('a reply joins its thread by In-Reply-To, by subject when the headers are gone, and a repeat is kept once', async () => {
	const { env, sql } = fakeEnv();
	const id = await receiveEmail(env, first);
	assert.equal(await receiveEmail(env, first), id);
	const byHeader = eml(['From: bob@acme.com', 'To: team@agenticaiuw.com', 'Subject: Re: Sponsoring your hackathon', 'Message-ID: <r1@acme.com>', 'In-Reply-To: <abc123@acme.com>', '', 'Yes']);
	assert.equal(await receiveEmail(env, byHeader), id);
	const bySubject = eml(['From: jane@acme.com', 'To: team@agenticaiuw.com', 'Subject: RE: Fwd: sponsoring your hackathon', 'Message-ID: <r2@acme.com>', '', 'Again']);
	assert.equal(await receiveEmail(env, bySubject), id);
	const stranger = eml(['From: x@else.com', 'To: team@agenticaiuw.com', 'Subject: Re: Sponsoring your hackathon', 'Message-ID: <r3@else.com>', '', 'Hm']);
	assert.notEqual(await receiveEmail(env, stranger), id);
	const fresh = eml(['From: jane@acme.com', 'To: team@agenticaiuw.com', 'Subject: Sponsoring your hackathon', 'Message-ID: <r4@acme.com>', '', 'New']);
	assert.notEqual(await receiveEmail(env, fresh), id);
	assert.equal((sql.prepare('SELECT COUNT(*) AS n FROM inbox_messages WHERE thread_id = ?').get(id) as { n: number }).n, 3);
});

test('a done thread opens again when they write back', async () => {
	const { env, sql } = fakeEnv();
	const id = await receiveEmail(env, first);
	sql.prepare("UPDATE inbox_threads SET status = 'done', unread = 0").run();
	await receiveEmail(env, eml(['From: jane@acme.com', 'To: team@agenticaiuw.com', 'Subject: Re: x', 'Message-ID: <z@acme.com>', 'References: <abc123@acme.com>', '', 'Hi']));
	assert.deepEqual({ ...(sql.prepare('SELECT status, unread FROM inbox_threads WHERE id = ?').get(id) as object) }, { status: 'open', unread: 1 });
});

test('replies go to the sender (or their Reply-To) and copy everyone else outside the club', () => {
	const base = { direction: 'in' as const, from_email: 'jane@acme.com', reply_to: '', to_emails: 'team@agenticaiuw.com, bob@acme.com', cc_emails: 'lee@example.edu' };
	assert.deepEqual(replyTargets([base], 'agenticaiuw.com'), { to: 'jane@acme.com', cc: 'bob@acme.com, lee@example.edu' });
	assert.deepEqual(replyTargets([{ ...base, reply_to: 'events@acme.com' }], 'agenticaiuw.com').to, 'events@acme.com');
});

test('subjects and message ids', () => {
	assert.equal(baseSubject('Re: RE: Fwd: Hello there'), 'hello there');
	assert.equal(baseSubject('Re[2]: Hi'), 'hi');
	assert.deepEqual(messageIds('<a@b> <c@d>'), ['a@b', 'c@d']);
	assert.deepEqual(messageIds('bare@id'), ['bare@id']);
	assert.deepEqual(messageIds(undefined), []);
});

test('text from HTML', () => {
	assert.equal(htmlToText('<style>p{}</style><p>Hi&nbsp;there,</p><p>A &amp; B<br>C &#8217;</p>'), 'Hi there,\n\nA & B\nC \u2019');
});

test('a long hidden list goes out in batches of at most 50 addresses', async () => {
	const { batches } = await import('../src/lib/server/mail.ts');
	const people = Array.from({ length: 120 }, (_, i) => ({ name: '', email: `p${i}@wisc.edu` }));
	const parts = batches({ to: { name: '', email: 'team@agenticaiuw.com' }, cc: [{ name: '', email: 'a@b.co' }], bcc: people, subject: 's', text: 't', html: 'h', kind: 'reminder' });
	assert.deepEqual(parts.map((p) => 2 + p.bcc!.length), [50, 50, 26]);
	assert.deepEqual(parts.flatMap((p) => p.bcc!.map((r) => r.email)), people.map((p) => p.email));
});

test('the earlier emails a reply quotes split off its own words, as Gmail and Outlook fold them', () => {
	assert.deepEqual(splitQuote('Sounds good!\n\nOn Mon, Nov 24, 2026 at 3:14 PM Jane <jane@acme.com> wrote:\n> Can we meet?\n> Thanks'), {
		text: 'Sounds good!',
		quote: 'On Mon, Nov 24, 2026 at 3:14 PM Jane <jane@acme.com> wrote:\n> Can we meet?\n> Thanks'
	});
	// Gmail wraps a long "On … wrote:" onto two lines.
	assert.equal(splitQuote('Yes\n\nOn Mon, Nov 24, 2026 at 3:14 PM Jane Sponsor <\njane@acme.com> wrote:\n> Hi').text, 'Yes');
	assert.equal(splitQuote('Thanks,\nBob\n\nFrom: Jane <jane@acme.com>\nSent: Monday, November 24, 2026 3:14 PM\nTo: team@agenticaiuw.com\nSubject: Hi\n\nOld').text, 'Thanks,\nBob');
	assert.equal(splitQuote('Ok\n-----Original Message-----\nFrom: x').text, 'Ok');
	assert.equal(splitQuote('Ok\n\n> a\n>\n> b').quote, '> a\n>\n> b');
	// Answers between quoted lines, forwards, and an email that is all quote stay whole.
	assert.equal(splitQuote('> a\nmy answer\n> b').quote, '');
	assert.equal(splitQuote('FYI\n\n---------- Forwarded message ---------\nFrom: Jane <jane@acme.com>\nDate: Mon\n\nOn Sun Bob wrote:\n> x').quote, '');
	assert.equal(splitQuote('On Mon Jane wrote:\n> hi').quote, '');
});

test('a forward carries the email it forwards and its files; Bcc stays hidden but kept', async () => {
	const { env, sql } = fakeEnv();
	const id = await receiveEmail(env, first);
	const [m] = await threadMessages(env.DB, id);
	const sent = await sendMessage(env, null, id, { mode: 'forward', of: m.id, to: ['sam@example.edu'], cc: [], bcc: ['lee@example.edu'], text: 'For you', files: [] }, 'America/Chicago');
	assert.equal(sent.ok, true);
	const out = (await threadMessages(env.DB, id)).at(-1)!;
	assert.equal(out.direction, 'out');
	assert.equal(out.subject, 'Fwd: Sponsoring your hackathon');
	assert.equal(out.in_reply_to, '');
	assert.equal(out.bcc_emails, 'lee@example.edu');
	assert.match(out.text, /^For you\n\n---------- Forwarded message ---------\nFrom: Jane Sponsor <jane@acme.com>/);
	assert.deepEqual(out.files.map((f) => f.name), ['deck.pdf']);
	const log = sql.prepare('SELECT to_email, bcc FROM email_log').get() as { to_email: string; bcc: string };
	assert.deepEqual({ ...log }, { to_email: 'sam@example.edu (bcc 1 person)', bcc: 'lee@example.edu' });

	await sendMessage(env, null, id, { mode: 'reply', of: m.id, to: ['jane@acme.com'], cc: [], bcc: [], text: 'Thanks!', files: [] }, 'America/Chicago');
	const reply = (await threadMessages(env.DB, id)).at(-1)!;
	assert.equal(reply.subject, 'Re: Sponsoring your hackathon');
	assert.equal(reply.in_reply_to, 'abc123@acme.com');
});

test('a scheduled email waits with its files, then the cron sends it into the thread', async () => {
	const { env, objects, sql } = fakeEnv();
	sql.exec("INSERT INTO members (id, name) VALUES (1, 'Evan Liu')");
	const id = await receiveEmail(env, first);
	const file = { name: 'notes.txt', type: 'text/plain', bytes: new TextEncoder().encode('hi').buffer as ArrayBuffer };
	const at = Date.parse('2026-11-26T14:00:00Z');
	await scheduleMessage(env, 1, id, { mode: 'reply', of: null, to: ['jane@acme.com'], cc: [], bcc: [], text: 'Later', files: [file] }, at);
	const [waiting] = await scheduledIn(env.DB, id);
	assert.equal(waiting.send_at, '2026-11-26T14:00:00.000Z');
	assert.deepEqual(waiting.files, [{ name: 'notes.txt', size: 2 }]);
	assert.equal([...objects.keys()].filter((k) => k.startsWith('sched/')).length, 1);

	assert.deepEqual(await sendDueScheduled(env, new Date(at - 60_000)), { sent: 0, failed: 0 });
	assert.deepEqual(await sendDueScheduled(env, new Date(at)), { sent: 1, failed: 0 });
	assert.deepEqual(await scheduledIn(env.DB, id), []);
	const out = (await threadMessages(env.DB, id)).at(-1)!;
	assert.equal(out.text, 'Later');
	assert.deepEqual(out.files.map((f) => f.name), ['notes.txt']);
	assert.equal([...objects.keys()].filter((k) => k.startsWith('sched/')).length, 0);
});

test('the message list dates and groups conversations the way Outlook does', () => {
	const now = new Date('2026-11-25T18:00:00Z'); // Wednesday, noon in Chicago
	const zone = 'America/Chicago';
	assert.equal(listDate('2026-11-25T15:30:00Z', zone, now), '9:30 AM');
	assert.equal(listDate('2026-11-23T15:30:00Z', zone, now), 'Mon 9:30 AM');
	assert.equal(listDate('2026-10-02T15:30:00Z', zone, now), 'Fri 10/2');
	assert.equal(listDate('2025-10-02T15:30:00Z', zone, now), '10/2/2025');
	assert.deepEqual(
		['2026-11-25T15:00:00Z', '2026-11-24T15:00:00Z', '2026-11-23T15:00:00Z', '2026-11-18T15:00:00Z', '2026-11-12T15:00:00Z', '2026-11-03T15:00:00Z', '2026-10-20T15:00:00Z', '2026-08-01T15:00:00Z'].map((d) => dayGroup(d, zone, now)),
		['Today', 'Yesterday', 'This week', 'Last week', 'Two weeks ago', 'Three weeks ago', 'Last month', 'Older']
	);
});

test('meeting reminders reach only the attendees by BCC and skip the club mailbox', async () => {
	const { sendMeetingMail } = await import('../src/lib/server/mail.ts');
	const { env, sql } = fakeEnv();
	const deliveries: Parameters<SendEmailBinding['send']>[0][] = [];
	env.DEV_MODE = '';
	env.EMAIL = { send: async (msg) => {
		deliveries.push(msg);
		return { messageId: 'fixture@example.test' };
	} };
	const club = { name: 'Club', email: env.MAIL_FROM.toUpperCase() };
	const people = Array.from({ length: 54 }, (_, i) => ({ name: '', email: `member${i}@example.test` }));
	const content = { subject: 'Tomorrow', text: 'Meeting reminder', html: '<p>Meeting reminder</p>' };
	assert.equal((await sendMeetingMail(env, [club], 'meeting', content)).sent, 0);
	assert.equal((await sendMeetingMail(env, [club, ...people], 'meeting', content)).sent, 54);
	assert.deepEqual(deliveries.map((m) => [m.to, m.cc, (m.bcc as string[]).length]), [[undefined, undefined, 50], [undefined, undefined, 4]]);
	assert.deepEqual(deliveries.flatMap((m) => m.bcc ?? []), people.map((p) => p.email));
	assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM email_log').get()?.n, 1);
});

test('a late original joins the reply by Message-ID and sorts before it even when the subject changed', async () => {
	const { env } = fakeEnv();
	const id = await receiveEmail(env, eml(['From: support@example.com', 'Subject: RE: Partnership ticket 123',
		'Message-ID: <reply@example.com>', 'In-Reply-To: <original@example.edu>', '', 'Our reply']));
	assert.equal(await receiveEmail(env, eml(['From: member@example.edu', 'Subject: Partnership',
		'Message-ID: <original@example.edu>', '', 'Our original message'])), id);
	assert.deepEqual((await threadMessages(env.DB, id)).map(m => m.text.trim()), ['Our original message','Our reply']);
	assert.equal((await threadList(env.DB,'open'))[0].preview, 'Our reply');
});

test('a new email starts a done thread with its exact subject and files, and reopens when a recipient replies', async () => {
	const { env, sql } = fakeEnv();
	sql.exec("INSERT INTO members (id, name) VALUES (1, 'Evan Liu')");
	const file = { name: 'deck.pdf', type: 'application/pdf', bytes: new TextEncoder().encode('pdf').buffer as ArrayBuffer };
	const sent = await sendNewMessage(
		env,
		1,
		'Partnership opportunity',
		{ to: ['jane@acme.com', 'bob@acme.com'], cc: ['lee@example.edu'], bcc: ['hidden@example.org'], text: 'Hello there,\n\nWould love to chat.', files: [file] },
		'America/Chicago'
	);
	assert.equal(sent.ok, true);
	assert.ok(sent.threadId);

	assert.deepEqual(await threadList(env.DB, 'open'), []);
	const [doneThread] = await threadList(env.DB, 'done');
	assert.equal(doneThread.id, sent.threadId);
	assert.equal(doneThread.subject, 'Partnership opportunity');
	assert.equal(doneThread.who, 'Evan Liu sent');
	assert.equal(doneThread.files, 1);
	assert.equal(doneThread.unread, 0);

	const [out] = await threadMessages(env.DB, sent.threadId);
	assert.equal(out.direction, 'out');
	assert.equal(out.subject, 'Partnership opportunity');
	assert.equal(out.in_reply_to, '');
	assert.equal(out.to_emails, 'jane@acme.com, bob@acme.com');
	assert.equal(out.cc_emails, 'lee@example.edu');
	assert.equal(out.bcc_emails, 'hidden@example.org');
	assert.deepEqual(out.files.map((f) => f.name), ['deck.pdf']);

	// A reply from the second To recipient even without In-Reply-To joins this thread and reopens it.
	const replyId = await receiveEmail(env, eml([
		'From: Bob <bob@acme.com>',
		'To: team@agenticaiuw.com',
		'Subject: Re: Partnership opportunity',
		'Message-ID: <bob-reply@acme.com>',
		'',
		'Sounds great!'
	]));
	assert.equal(replyId, sent.threadId);
	const [reopened] = await threadList(env.DB, 'open');
	assert.equal(reopened.id, sent.threadId);
	assert.equal(reopened.unread, 1);
	assert.equal(reopened.who, 'Bob');
});

test('a new email supports BCC-only recipients and keeps failed sends open with the error', async () => {
	const { env } = fakeEnv();
	const deliveries: Parameters<SendEmailBinding['send']>[0][] = [];
	env.DEV_MODE = '';
	env.EMAIL = {
		send: async (msg) => {
			deliveries.push(msg);
			return { messageId: 'bcc-msg@agenticaiuw.com' };
		}
	};
	const ok = await sendNewMessage(env, null, 'Club update', { to: [], cc: [], bcc: ['a@wisc.edu', 'b@wisc.edu'], text: 'Hello all!', files: [] }, 'America/Chicago');
	assert.equal(ok.ok, true);
	assert.equal(deliveries.length, 1);
	assert.equal(deliveries[0].to, undefined);
	assert.deepEqual(deliveries[0].bcc, ['a@wisc.edu', 'b@wisc.edu']);

	// Without an EMAIL binding, the failed email stays in Open with its error.
	env.EMAIL = undefined;
	const failed = await sendNewMessage(env, null, 'Will fail', { to: ['a@wisc.edu'], cc: [], bcc: [], text: 'Hi', files: [] }, 'America/Chicago');
	assert.equal(failed.ok, false);
	assert.ok(failed.threadId);
	const thread = await threadById(env.DB, failed.threadId!);
	assert.equal(thread?.status, 'open');
	const [msg] = await threadMessages(env.DB, failed.threadId!);
	assert.match(msg.error, /EMAIL sending binding/);
});

test('a scheduled new email shows in Open, sends with its exact subject into Done, and canceling removes an empty thread', async () => {
	const { env, objects, sql } = fakeEnv();
	sql.exec("INSERT INTO members (id, name) VALUES (1, 'Evan Liu')");
	const file = { name: 'agenda.txt', type: 'text/plain', bytes: new TextEncoder().encode('items').buffer as ArrayBuffer };
	const at = Date.parse('2026-11-26T14:00:00Z');
	const tid = await scheduleNewMessage(env, 1, 'Tomorrow kickoff', { to: ['jane@acme.com'], cc: [], bcc: [], text: 'See you soon', files: [file] }, at);

	const [pending] = await threadList(env.DB, 'open');
	assert.equal(pending.id, tid);
	assert.equal(pending.who, 'Evan Liu scheduled');
	assert.equal(pending.preview, 'See you soon');
	assert.equal(pending.unread, 0);

	assert.deepEqual(await sendDueScheduled(env, new Date(at)), { sent: 1, failed: 0 });
	assert.deepEqual(await threadList(env.DB, 'open'), []);
	const [sentThread] = await threadList(env.DB, 'done');
	assert.equal(sentThread.id, tid);
	assert.equal(sentThread.who, 'Evan Liu sent');
	const [out] = await threadMessages(env.DB, tid);
	assert.equal(out.subject, 'Tomorrow kickoff');
	assert.equal(out.in_reply_to, '');
	assert.deepEqual(out.files.map((f) => f.name), ['agenda.txt']);
	assert.equal([...objects.keys()].filter((k) => k.startsWith('sched/')).length, 0);

	// Canceling a scheduled new email cleans up its waiting file and empty thread; canceling a reply keeps its thread.
	const cancelTid = await scheduleNewMessage(env, 1, 'Never mind', { to: ['jane@acme.com'], cc: [], bcc: [], text: 'Draft', files: [file] }, at);
	const [waiting] = await scheduledIn(env.DB, cancelTid);
	assert.deepEqual(await cancelScheduled(env, cancelTid, waiting.id), { canceled: true, deletedThread: true });
	assert.equal(await threadById(env.DB, cancelTid), null);
	assert.equal([...objects.keys()].filter((k) => k.startsWith('sched/')).length, 0);

	await scheduleMessage(env, 1, tid, { mode: 'reply', of: out.id, to: ['jane@acme.com'], cc: [], bcc: [], text: 'Follow-up', files: [] }, at);
	const [replyWaiting] = await scheduledIn(env.DB, tid);
	assert.deepEqual(await cancelScheduled(env, tid, replyWaiting.id), { canceled: true, deletedThread: false });
	assert.ok(await threadById(env.DB, tid));
});

test('recipientsOk enforces at least one recipient and Cloudflare visible recipient limits', () => {
	assert.equal(recipientsOk([], [], []), false);
	assert.equal(recipientsOk([], ['cc@example.com'], []), false);
	assert.equal(recipientsOk(['to@example.com'], [], []), true);
	assert.equal(recipientsOk([], [], ['bcc@example.com']), true);
	const fifty = Array.from({ length: 50 }, (_, i) => `u${i}@example.com`);
	assert.equal(recipientsOk([fifty[0]], fifty.slice(1), []), true);
	assert.equal(recipientsOk([fifty[0]], fifty.slice(1), ['extra@example.com']), false);
});

test('ticket-prefixed emails without In-Reply-To headers thread together by ticket key', async () => {
	const { env } = fakeEnv();
	const t1 = await receiveEmail(env, eml(['From: jira@cai-wisc.atlassian.net', 'To: team@agenticaiuw.com', 'Subject: CAIIT-1812 Re: Hardware Request', 'Message-ID: <j1@jira>', '', 'Opened']));
	const t2 = await receiveEmail(env, eml(['From: jira@cai-wisc.atlassian.net', 'To: team@agenticaiuw.com', 'Subject: CAIIT-1812 Re: Hardware Request', 'Message-ID: <j2@jira>', '', 'Update']));
	const t3 = await receiveEmail(env, eml(['From: exec@wisc.edu', 'To: team@agenticaiuw.com', 'Subject: FW: CAIIT-1812 Re: Hardware Request', 'Message-ID: <j3@wisc>', '', 'Forwarded']));
	const other = await receiveEmail(env, eml(['From: jira@cai-wisc.atlassian.net', 'To: team@agenticaiuw.com', 'Subject: CAIIT-9999 Different Ticket', 'Message-ID: <j4@jira>', '', 'Other']));
	assert.equal(t2, t1);
	assert.equal(t3, t1);
	assert.notEqual(other, t1);
});

test('nested email groups: official members ⊂ students (no ForwardFest-only) and multi-batch BCC delivery works', async () => {
	const { env, sql } = fakeEnv();
	sql.exec('DROP TABLE members; CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL DEFAULT "", active INTEGER NOT NULL DEFAULT 1);');
	sql.exec('CREATE TABLE newsletter (id INTEGER PRIMARY KEY, email TEXT NOT NULL, sources TEXT NOT NULL DEFAULT "");');
	sql.exec(`
		INSERT INTO members (id, name, email, active) VALUES
			(1, 'Alex', 'exec@wisc.edu', 1),
			(2, 'Club', 'team@agenticaiuw.com', 1),
			(3, 'Inactive', 'old@wisc.edu', 0),
			(4, 'New Member', 'newmember@wisc.edu', 1);
		INSERT INTO newsletter (id, email, sources) VALUES
			(1, 'exec@wisc.edu', 'New member form 2026-05-05'),
			(2, 'student@wisc.edu', 'Fall kickoff RSVP'),
			(3, 'ffonly@corp.com', 'ForwardFest talk 2026-08-20'),
			(4, 'ffandstudent@wisc.edu', 'ForwardFest talk 2026-08-20; Fall kickoff RSVP');
	`);

	const official = await activeMemberEmails(env.DB, env.MAIL_FROM);
	assert.deepEqual(official, ['exec@wisc.edu', 'newmember@wisc.edu']);

	const students = await studentAudienceEmails(env.DB, env.MAIL_FROM);
	assert.deepEqual(students, ['exec@wisc.edu', 'ffandstudent@wisc.edu', 'newmember@wisc.edu', 'student@wisc.edu']);
	for (const e of official) assert.ok(students.includes(e), 'every official member must be inside students');
	assert.ok(!students.includes('ffonly@corp.com'), 'ForwardFest-only signups must be excluded from students');

	// Sending to 81 BCC recipients splits into two batches (50 + 31).
	const deliveries: Parameters<SendEmailBinding['send']>[0][] = [];
	delete (env as { DEV_MODE?: string }).DEV_MODE;
	env.EMAIL = {
		send: async (m) => {
			deliveries.push(m);
			return { messageId: `<batch-${deliveries.length}@agenticaiuw.com>` };
		}
	};
	const eightyOne = Array.from({ length: 81 }, (_, i) => `member${i}@wisc.edu`);
	const res = await sendNewMessage(env, 1, 'Club update', { to: [], cc: [], bcc: eightyOne, text: 'Hello everyone', files: [] }, 'America/Chicago');
	assert.equal(res.ok, true);
	assert.equal(deliveries.length, 2);
	assert.equal(deliveries[0].bcc?.length, 50);
	assert.equal(deliveries[1].bcc?.length, 31);
	assert.equal(deliveries[0].to, undefined);
});

test('inline images render with cid in HTML, send as inline attachments, and survive scheduled sends', async () => {
	const { env, sql } = fakeEnv();
	sql.exec("INSERT INTO members (id, name) VALUES (1, 'Evan Liu')");
	const deliveries: Parameters<SendEmailBinding['send']>[0][] = [];
	delete (env as { DEV_MODE?: string }).DEV_MODE;
	env.EMAIL = {
		send: async (m) => {
			deliveries.push(m);
			return { messageId: `<img-${deliveries.length}@agenticaiuw.com>` };
		}
	};
	const png = new Uint8Array([137, 80, 78, 71]).buffer;
	const { bodyHtml, plainText, hasRichHtml } = renderComposedBody('See **bold** and *italic* [site](https://agenticaiuw.com):\n\n- First\n- Second\n\n![Flyer](cid:img-1)\n\nThanks!', [{ cid: 'img-1', name: 'flyer.png' }]);
	assert.equal(hasRichHtml, true);
	assert.match(bodyHtml, /<strong>bold<\/strong>/);
	assert.match(bodyHtml, /<em>italic<\/em>/);
	assert.match(bodyHtml, /<a href="https:\/\/agenticaiuw\.com"/);
	assert.match(bodyHtml, /<ul[^>]*><li>First<\/li><li>Second<\/li><\/ul>/);
	assert.match(bodyHtml, /<img src="cid:img-1" alt="Flyer"/);
	assert.match(plainText, /See bold and italic site \(https:\/\/agenticaiuw\.com\):/);
	assert.match(plainText, /\[Image: Flyer\]/);

	const sent = await sendNewMessage(
		env,
		null,
		'Demo Day',
		{
			to: ['a@wisc.edu'],
			cc: [],
			bcc: [],
			text: 'See flyer:\n\n![Flyer](cid:img-1)',
			files: [],
			inlineImages: [{ cid: 'img-1', name: 'flyer.png', type: 'image/png', bytes: png }]
		},
		'America/Chicago'
	);
	assert.equal(sent.ok, true);
	assert.equal(deliveries.length, 1);
	assert.match(deliveries[0].html ?? '', /<img src="https:\/\/hub\.agenticaiuw\.com\/s\/mail-img\/[0-9a-f-]{36}"/);
	const [msg] = await threadMessages(env.DB, sent.threadId!);
	assert.equal(msg.files[0].inline, 1);
	assert.equal(msg.files[0].content_id, 'img-1');
	assert.match(msg.html, /\/s\/mail-img\/[0-9a-f-]{36}/);

	// Scheduled email with an inline image preserves it when sent by the cron.
	const at = Date.parse('2026-12-10T14:00:00Z');
	const schedTid = await scheduleNewMessage(
		env,
		1,
		'Scheduled Flyer',
		{
			to: ['b@wisc.edu'],
			cc: [],
			bcc: [],
			text: 'Coming soon:\n\n![Poster](cid:img-2)',
			files: [],
			inlineImages: [{ cid: 'img-2', name: 'poster.png', type: 'image/png', bytes: png }]
		},
		at
	);
	assert.deepEqual(await sendDueScheduled(env, new Date(at)), { sent: 1, failed: 0 });
	assert.equal(deliveries.length, 2);
	assert.match(deliveries[1].html ?? '', /<img src="https:\/\/hub\.agenticaiuw\.com\/s\/mail-img\/[0-9a-f-]{36}"/);
	const [schedMsg] = await threadMessages(env.DB, schedTid);
	assert.equal(schedMsg.files[0].inline, 1);
	assert.equal(schedMsg.files[0].content_id, 'img-2');
	assert.equal((sql.prepare('SELECT COUNT(*) AS n FROM inbox_scheduled').get() as { n: number }).n, 0);

	// WYSIWYG HTML sanitizer keeps safe tags + valid cid images and strips scripts/handlers/bad links.
	const clean = sanitizeComposedHtml(
		'<p><b>Bold</b> <i>Italic</i> <a href="https://agenticaiuw.com" onclick="alert(1)">Link</a> <a href="javascript:alert(1)">Bad</a><script>evil()</script><img src="cid:img-1" alt="Flyer" onerror="x()"><img src="cid:unknown" alt="Nope"></p>',
		new Set(['img-1'])
	);
	assert.match(clean, /<b>Bold<\/b>/);
	assert.match(clean, /<i>Italic<\/i>/);
	assert.match(clean, /<a href="https:\/\/agenticaiuw\.com"/);
	assert.ok(!clean.includes('javascript:'));
	assert.ok(!clean.includes('onclick'));
	assert.ok(!clean.includes('<script'));
	assert.match(clean, /<img src="cid:img-1" alt="Flyer"/);
	assert.ok(!clean.includes('cid:unknown'));
});

test('frameHtml disables vertical iframe scrollbars and locks auto height to prevent resize oscillation', () => {
	const out = frameHtml('<!DOCTYPE html><div><html><body style="height:100%"><p>Hi</p></body></html></div>', []);
	assert.match(out, /^<!doctype html>/);
	assert.match(out, /overflow-y:hidden!important/);
	assert.match(out, /height:auto!important/);
	assert.match(out, /display:flow-root/);
});

test('multi-batch BCC broadcasts thread per recipient, keep custom subjects, and match inbound replies from any batch', async () => {
	const { env, sql } = fakeEnv();
	delete (env as { DEV_MODE?: string }).DEV_MODE;
	const sent: { msg: Parameters<SendEmailBinding['send']>[0]; id: string }[] = [];
	env.EMAIL = { send: async (msg) => { const id = `b-${sent.length + 1}@agenticaiuw.com`; sent.push({ msg, id }); return { messageId: `<${id}>` }; } };
	const roster = Array.from({ length: 115 }, (_, i) => `u${String(i).padStart(3, '0')}@wisc.edu`);
	const r1 = await sendNewMessage(env, null, 'Winter AI Chit Chat Tomorrow 1:30PM CST!', { to: [], cc: [], bcc: roster, text: 'Tomorrow!', files: [] }, 'America/Chicago');
	assert.equal(r1.ok, true);
	assert.equal(sent.length, 3);
	const tid = r1.threadId!, m1By = new Map(sent.flatMap((s) => ((s.msg.bcc ?? []) as string[]).map((r) => [r, s.id] as const)));
	const b2 = sent.length;
	assert.equal((await sendMessage(env, null, tid, { mode: 'reply', of: null, to: [], cc: [], bcc: [...roster, 'newbie@wisc.edu'], text: 'Today!', files: [] }, 'America/Chicago')).ok, true);
	const m2By = new Map<string, string>();
	for (const s of sent.slice(b2)) for (const r of (s.msg.bcc ?? []) as string[]) {
		const exp = m1By.get(r) ?? sent[0].id;
		assert.deepEqual([s.msg.headers?.['In-Reply-To'], s.msg.headers?.References], [`<${exp}>`, `<${exp}>`]);
		m2By.set(r, s.id);
	}
	assert.equal(m2By.size, 116);
	const b3 = sent.length;
	assert.equal((await sendMessage(env, null, tid, { mode: 'reply', of: null, to: [], cc: [], bcc: roster, subject: 'Starting now: Winter AI Chit Chat', text: 'Join!', files: [] }, 'America/Chicago')).ok, true);
	for (const s of sent.slice(b3)) {
		assert.equal(s.msg.subject, 'Starting now: Winter AI Chit Chat');
		for (const r of (s.msg.bcc ?? []) as string[]) assert.deepEqual([s.msg.headers?.['In-Reply-To'], s.msg.headers?.References], [`<${m2By.get(r)}>`, `<${m1By.get(r)}> <${m2By.get(r)}>`]);
	}
	assert.equal(await receiveEmail(env, eml([`From: S <${roster[110]}>`, 'To: team@agenticaiuw.com', 'Subject: Question', 'Message-ID: <q1@wisc.edu>', `In-Reply-To: <${m1By.get(roster[110])}>`, '', 'Recorded?'])), tid);
	assert.equal(await receiveEmail(env, eml([`From: S <${roster[112]}>`, 'To: team@agenticaiuw.com', 'Subject: Re: Winter AI Chit Chat Tomorrow 1:30PM CST!', 'Message-ID: <q2@wisc.edu>', '', 'Joining!'])), tid);
	sql.exec("INSERT INTO members (id, name) VALUES (1, 'Evan Liu')");
	const at = Date.parse('2026-12-28T15:00:00Z');
	await scheduleMessage(env, 1, tid, { mode: 'reply', of: null, to: ['jane@acme.com'], cc: [], bcc: [], subject: 'Updated: Today', text: 'Soon', files: [] }, at);
	assert.deepEqual(await sendDueScheduled(env, new Date(at)), { sent: 1, failed: 0 });
	assert.equal((await threadMessages(env.DB, tid)).at(-1)!.subject, 'Updated: Today');
});

test('E_RECIPIENT_SUPPRESSED binary-splits batches, caches suppressions, threads replies, self-heals, and keeps partial Message-IDs', async () => {
	const { env, sql } = fakeEnv();
	delete (env as { DEV_MODE?: string }).DEV_MODE;
	const cfSup = new Set(['u017@wisc.edu', 'u083@wisc.edu']);
	const delivered: { msg: Parameters<SendEmailBinding['send']>[0]; id: string }[] = [];
	let calls = 0;
	env.EMAIL = {
		send: async (msg) => {
			calls++;
			const addrs = [...(msg.to ? [typeof msg.to === 'string' ? msg.to : (msg.to as { email: string }).email] : []), ...((msg.bcc ?? []) as (string | { email: string })[]).map((x) => (typeof x === 'string' ? x : x.email))];
			if (addrs.some((a) => cfSup.has(a.toLowerCase()))) throw Object.assign(new Error('This email address has been suppressed'), { code: 'E_RECIPIENT_SUPPRESSED' });
			const id = `ok-${delivered.length + 1}@agenticaiuw.com`;
			delivered.push({ msg, id });
			return { messageId: `<${id}>` };
		}
	};
	const roster = Array.from({ length: 110 }, (_, i) => `u${String(i).padStart(3, '0')}@wisc.edu`);
	const r1 = await sendNewMessage(env, null, 'Chit Chat Tomorrow', { to: [], cc: [], bcc: roster, text: 'Hello!', files: [] }, 'America/Chicago');
	assert.equal(r1.ok, true);
	assert.equal(r1.deliveredCount, 108);
	assert.deepEqual([...(r1.suppressed ?? [])].sort(), ['u017@wisc.edu', 'u083@wisc.edu']);
	assert.deepEqual(delivered.flatMap((d) => (d.msg.bcc ?? []) as string[]).sort(), roster.filter((e) => !cfSup.has(e)).sort());
	const [m1] = await threadMessages(env.DB, r1.threadId!);
	assert.ok(m1.message_id && !m1.error && /108 recipients.*2 suppressed addresses skipped/.test(m1.delivery_note ?? ''));
	assert.equal((sql.prepare('SELECT status FROM email_log ORDER BY id DESC LIMIT 1').get() as { status: string }).status, 'sent');
	const m1By = new Map(delivered.flatMap((d) => ((d.msg.bcc ?? []) as string[]).map((r) => [r, d.id] as const)));
	const c0 = calls, d0 = delivered.length;
	assert.equal((await sendMessage(env, null, r1.threadId!, { mode: 'reply', of: m1.id, to: [], cc: [], bcc: roster, text: 'Soon!', files: [] }, 'America/Chicago')).ok, true);
	assert.equal(calls - c0, delivered.length - d0);
	for (const d of delivered.slice(d0)) for (const r of (d.msg.bcc ?? []) as string[]) assert.equal(d.msg.headers?.['In-Reply-To'], `<${m1By.get(r)}>`);
	cfSup.delete('u017@wisc.edu');
	assert.equal((await sendNewMessage(env, null, 'Direct', { to: ['u017@wisc.edu'], cc: [], bcc: [], text: 'Hi', files: [] }, 'America/Chicago')).ok, true);
	assert.deepEqual((sql.prepare('SELECT email FROM email_suppressions ORDER BY email').all() as { email: string }[]).map((r) => r.email), ['u083@wisc.edu']);
	let n = 0;
	env.EMAIL = { send: async () => (++n === 2 ? Promise.reject(new Error('503 outage')) : { messageId: `<p-${n}@agenticaiuw.com>` }) };
	const partial = await sendNewMessage(env, null, 'Partial', { to: [], cc: [], bcc: Array.from({ length: 60 }, (_, i) => `p${i}@wisc.edu`), text: 'Hi', files: [] }, 'America/Chicago');
	assert.deepEqual([partial.ok, partial.deliveredCount, partial.failedCount], [false, 50, 10]);
	assert.equal((sql.prepare('SELECT status FROM email_log ORDER BY id DESC LIMIT 1').get() as { status: string }).status, 'failed');
	const [pm] = await threadMessages(env.DB, partial.threadId!);
	assert.equal(pm.message_id, 'p-1@agenticaiuw.com');
	assert.match(pm.delivery_note ?? '', /Partially sent \(50 delivered, 10 failed\)/);
});
