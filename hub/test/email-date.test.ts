import assert from 'node:assert/strict';
import test from 'node:test';
import { earliestThreadDate, parseHeaderDate } from '../src/lib/server/inbox.ts';

test('parseHeaderDate handles Outlook, Apple Mail, Gmail, and day-first formats', () => {
	assert.equal(parseHeaderDate('Wednesday, October 7, 2026 12:01 PM'), '2026-10-07');
	assert.equal(parseHeaderDate('Tuesday, April 21, 2026 at 21:49'), '2026-04-21');
	assert.equal(parseHeaderDate('Sunday, 25 October 2026 23:48:46'), '2026-10-25');
	assert.equal(parseHeaderDate('Tue, Sep 15, 2026 at 2:14\u202fPM'), '2026-09-15');
	assert.equal(parseHeaderDate('10/7/2026 12:01 PM'), '2026-10-07');
	assert.equal(parseHeaderDate('2026-03-04 09:30'), '2026-03-04');
	assert.equal(parseHeaderDate('not a date'), null);
});

test('earliestThreadDate finds the first outreach date in forwarded chains', () => {
	const text = `
________________________________
From: Prof. Jordan Lee <jlee@cs.example.edu>
Date: Sunday, November 1, 2026 at 22:18
Subject: Re: Meeting Request

See you tomorrow.
________________________________
From: Prof. Jordan Lee <jlee@cs.example.edu>
Sent: Sunday, 25 October 2026 23:48:46
Subject: Re: Meeting Request

Happy to meet.
________________________________
From: Maya Lin <mlin@example.edu>
Sent: Wednesday, October 7, 2026 12:01 PM
Subject: Meeting Request

Dear Professor Lee,
`;
	assert.equal(
		earliestThreadDate([{ created_at: '2026-12-03T22:41:34.215Z', text }], '2026-12-03T22:41:34.255Z'),
		'2026-10-07'
	);
});

test('earliestThreadDate handles Gmail quote lines and ignores future/bogus dates', () => {
	const text = `
On Tue, May 12, 2026 at 10:00 PM Alex Rivera <alex@example.edu> wrote:
> Hi!
Date: Friday, January 1, 2099 at 10:00
`;
	assert.equal(
		earliestThreadDate([{ created_at: '2026-12-03T22:41:34.215Z', text }], '2026-12-03T22:41:34.255Z'),
		'2026-05-12'
	);
});
