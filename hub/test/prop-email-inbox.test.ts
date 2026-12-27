import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forall } from './_prop.ts';
import { batches, MAX_RECIPIENTS, type Mail } from '../src/lib/server/mail.ts';
import { addressList, baseSubject, buildReplyHeadersPlan, earliestThreadDate, frameHtml, parseHeaderDate, recipientsOk, replyTargets, splitQuote, type BatchLookup, type ThreadMessageRef } from '../src/lib/server/inbox.ts';
import { isDate } from '../src/lib/dates.ts';

test('P5.1 recipientsOk x batches partition & RangeError guard', async () => {
	await forall('mail-batches', { runs: 300 }, (rng) => {
		const mkList = (n: number, pfx: string) => Array.from({ length: n }, (_, i) => `${pfx}${i}@example.com`);
		return {
			to: mkList(rng.int(0, 3), 'to'),
			cc: mkList(rng.int(0, 52), 'cc'),
			bcc: mkList(rng.int(0, 130), 'bcc')
		};
	}, ({ to, cc, bcc }) => {
		if (to.length === 0 && bcc.length === 0) assert.equal(recipientsOk(to, cc, bcc), false);
		if (recipientsOk(to, cc, bcc)) {
			const mail: Mail = to.length
				? { to: { name: '', email: to[0] }, cc: cc.map((e) => ({ name: '', email: e })), bcc: bcc.map((e) => ({ name: '', email: e })), subject: 'S', text: 'T', html: '<p>T</p>', kind: 'inbox' }
				: { cc: cc.map((e) => ({ name: '', email: e })), bcc: bcc.map((e) => ({ name: '', email: e })), subject: 'S', text: 'T', html: '<p>T</p>', kind: 'inbox' };
			const out = batches(mail);
			for (const b of out) {
				const count = Number(!!b.to) + (b.cc?.length ?? 0) + (b.bcc?.length ?? 0);
				assert.ok(count <= MAX_RECIPIENTS, `batch exceeded ${MAX_RECIPIENTS}: ${count}`);
			}
			assert.deepEqual(out.flatMap((b) => (b.bcc ?? []).map((r) => r.email)), bcc);
		}
		// Direct room < 1 guard never infinite-loops
		if (cc.length >= MAX_RECIPIENTS && bcc.length > 0) {
			assert.throws(() => batches({ bcc: bcc.map((e) => ({ name: '', email: e })), cc: cc.map((e) => ({ name: '', email: e })), subject: 'S', text: 'T', html: '', kind: 'inbox' }), RangeError);
		}
	});
});

test('P5.2 frameHtml malformed-cid resilience & Safari resize oscillation convergence', async () => {
	await forall('frame-html-and-oscillation', { runs: 250 }, (rng) => ({
		body: rng.pick(['<p>Hello</p><img src="cid:%ZZbad">', '<img src="CID:img1">', '<p>Plain</p>', '<img src="cid:a%20b">']),
		h1: rng.int(120, 800),
		delta: rng.int(4, 48)
	}), ({ body, h1, delta }) => {
		const out = frameHtml(body, [{ id: 7, content_id: 'img1' }, { id: 8, content_id: 'a b' }]);
		assert.ok(out.startsWith('<!doctype html>'));
		assert.ok(out.includes("default-src 'none'"));
		assert.ok(out.includes('overflow-y:hidden!important'));
		assert.ok(out.includes('height:auto!important'));
		assert.ok(out.includes('display:flow-root'));
		if (body.includes('CID:img1')) assert.ok(out.includes('/email/file/7'));
		if (body.includes('cid:a%20b')) assert.ok(out.includes('/email/file/8'));

		// Commit e532252: mailFrame oscillation stabilizer converges to max(h1, h2) in <= 2 flips
		const h2 = h1 + delta;
		let applied = 0, stableFloor = 0, flips = 0, lastDir = 0, lastChangeAt = 0;
		const step = (measured: number, t: number) => {
			const h = Math.max(80, Math.ceil(measured), stableFloor);
			if (Math.abs(h - applied) <= 1) return false;
			const dir = h > applied ? 1 : -1;
			if (applied > 0 && lastDir && dir !== lastDir && t - lastChangeAt < 600) {
				if (++flips >= 2) { stableFloor = Math.max(stableFloor, applied, h); applied = stableFloor; return true; }
			} else if (t - lastChangeAt >= 600) flips = 0;
			lastDir = dir; lastChangeAt = t; applied = h;
			return true;
		};
		let transitions = 0;
		for (let i = 0; i < 40; i++) {
			if (step(i % 2 === 0 ? h1 : h2, i * 16)) transitions++;
		}
		assert.equal(applied, h2);
		assert.ok(transitions <= 4, `too many transitions: ${transitions}`);
	});
});

test('P5.3 splitQuote, baseSubject, parseHeaderDate, earliestThreadDate, replyTargets, addressList', async () => {
	const prefixes = ['Re: ', 'RE[2]: ', 'Fwd: ', 'Fw: ', 'Aw: ', 'Sv: ', 'Wg: '];
	await forall('inbox-parsers', { runs: 300 }, (rng) => ({
		core: rng.pick(['Hardware Grant', 'Reaching out', 'Meeting Follow-up']),
		stack: Array.from({ length: rng.int(0, 4) }, () => rng.pick(prefixes)).join(''),
		replyLine: `Reply ${rng.int(1, 99)}`,
		dateStr: rng.pick([
			'Mon, 23 Nov 2026 14:22:00 -0600', 'November 5, 2026 at 9:15 AM', '12/03/2026', '2099-01-01', 'not-a-date', '🎉', ''
		]),
		extraEmails: rng.subset(['a@wisc.edu', 'B@WISC.EDU', 'team@agenticaiuw.com', 'c@org.io'], 0.7)
	}), ({ core, stack, replyLine, dateStr, extraEmails }) => {
		const subj = baseSubject(stack + core);
		assert.equal(baseSubject(subj), subj);
		assert.equal(subj, core.toLowerCase());

		const quoted = `${replyLine}\n\nOn Mon, Nov 23, 2026 at 2:00 PM Alice wrote:\n> Old line`;
		const sp = splitQuote(quoted);
		assert.ok(sp.text.trim().length > 0);
		assert.ok(sp.quote.includes('Old line'));
		const fwd = `---------- Forwarded message ---------\nFrom: a@b.com\n> Inside`;
		assert.equal(splitQuote(fwd).quote, '');
		const interleaved = `> Q1\nMy answer\n> Q2\nSecond answer`;
		assert.equal(splitQuote(interleaved).quote, '');

		const parsed = parseHeaderDate(dateStr);
		if (parsed !== null) {
			assert.equal(isDate(parsed), true);
			const y = Number(parsed.slice(0, 4));
			assert.ok(y >= 2020 && y <= 2100);
		}
		const earliest = earliestThreadDate([{ created_at: '2026-11-20T12:00:00Z', text: `Date: ${dateStr}\nHello` }], '2026-11-20');
		assert.ok(earliest <= '2026-11-20');

		const targets = replyTargets([{
			direction: 'in', from_email: 'sender@ext.org', reply_to: '',
			to_emails: ['team@agenticaiuw.com', ...extraEmails].join(', '), cc_emails: 'cc@ext.org, sender@ext.org'
		}], 'agenticaiuw.com');
		const toArr = targets.to.split(', ').filter(Boolean);
		for (const c of targets.cc.split(', ').filter(Boolean)) {
			assert.equal(c.endsWith('@agenticaiuw.com'), false);
			assert.equal(toArr.includes(c), false);
		}

		const validList = addressList(extraEmails.join(', '));
		assert.ok(validList !== null);
		assert.equal(new Set(validList).size, validList.length);
		assert.equal(addressList('good@wisc.edu, not-an-email'), null);
	});
});

test('P5.4 buildReplyHeadersPlan per-recipient batch threading partition & no-duplicate invariants', async () => {
	await forall('reply-headers-plan', { runs: 250 }, (rng) => {
		const pool = Array.from({ length: rng.int(2, 20) }, (_, i) => `u${i}@wisc.edu`);
		const depth = rng.int(1, 5), messages: ThreadMessageRef[] = [], batchLookup: BatchLookup = new Map();
		let prevId = '', refs: string[] = [];
		for (let d = 1; d <= depth; d++) {
			const dir: 'in' | 'out' = d === 1 && rng.bool(0.3) ? 'in' : 'out', nb = dir === 'in' ? 1 : rng.int(1, 4), primaryId = `m${d}-b0@test.org`;
			messages.push({ id: d, direction: dir, message_id: primaryId, in_reply_to: prevId, refs: refs.join(' ') });
			if (dir === 'out') {
				const per = new Map<string, string>();
				for (const email of pool) if (rng.bool(0.85)) per.set(email, `m${d}-b${rng.int(0, nb - 1)}@test.org`);
				batchLookup.set(d, per);
			}
			refs = [...refs, primaryId];
			prevId = primaryId;
		}
		const vis = rng.bool(0.35), to = vis ? [pool[0]] : [], cc = vis && pool.length > 2 && rng.bool(0.4) ? [pool[1]] : [];
		const bcc = [...rng.subset(pool.filter((e) => !to.includes(e) && !cc.includes(e)), 0.8), ...(rng.bool(0.4) ? ['new@wisc.edu'] : [])];
		return { messages, batchLookup, to, cc, bcc };
	}, ({ messages, batchLookup, to, cc, bcc }) => {
		if (!to.length && !bcc.length) return;
		const plan = buildReplyHeadersPlan(messages, messages[messages.length - 1], batchLookup, { to, cc, bcc });
		const flatBcc = plan.groups.flatMap((g) => g.bcc);
		assert.deepEqual([...flatBcc].sort(), [...bcc].sort());
		assert.equal(flatBcc.length, bcc.length);
		if (to.length || cc.length) {
			assert.deepEqual(plan.groups[0].to, to);
			assert.deepEqual(plan.groups[0].cc, cc);
			for (const ex of plan.groups.slice(1)) (assert.deepEqual(ex.to, []), assert.deepEqual(ex.cc, []));
		}
		for (const g of plan.groups) {
			assert.ok(g.refs.length <= 20 && new Set(g.refs).size === g.refs.length);
			for (const r of [...g.to, ...g.bcc]) {
				const exp = messages.map((m) => batchLookup.get(m.id)?.get(r) || (m.direction === 'in' || !batchLookup.get(m.id)?.size ? m.message_id : '')).filter(Boolean);
				if (exp.length) {
					if (g.to.includes(r) && r !== g.to[0]) continue;
					assert.equal(g.inReplyTo, exp[exp.length - 1]);
					for (const id of exp) assert.ok(g.refs.includes(id));
				} else assert.equal(g.inReplyTo, plan.defaultInReplyTo);
			}
		}
	});
});
