import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MEETING_EXPECTED, MEETING_VISIBLE } from '../src/lib/server/db.ts';
import { qualifiedMeetingTitle, stripTeamPrefix, titleMentionsTeam } from '../src/lib/meetings.ts';

test('existing all-lead dates include active execs and follow Lead labels, including after a rename or roster change', () => {
	const db = new DatabaseSync(':memory:');
	db.exec(`CREATE TABLE members(id INTEGER PRIMARY KEY, active INTEGER, role TEXT);
		CREATE TABLE teams(id INTEGER PRIMARY KEY, archived INTEGER, kind TEXT);
		CREATE TABLE team_members(member_id INTEGER, team_id INTEGER, is_lead INTEGER);
		CREATE TABLE meetings(id INTEGER PRIMARY KEY, kind TEXT, title TEXT, created_by INTEGER);
		CREATE TABLE meeting_invites(meeting_id INTEGER, member_id INTEGER);
		CREATE TABLE meeting_skips(meeting_id INTEGER, member_id INTEGER);
		CREATE TABLE meeting_teams(meeting_id INTEGER, team_id INTEGER);
		CREATE TABLE attendance(meeting_id INTEGER, member_id INTEGER);
		INSERT INTO members VALUES (1,1,'member'),(2,1,'exec'),(3,1,'member'),(4,0,'member'),(5,1,'member');
		INSERT INTO teams VALUES (1,0,'exec'),(2,0,'project'),(3,1,'project');
		INSERT INTO team_members VALUES (1,2,1),(2,1,0),(2,2,1),(3,2,0),(4,2,1),(5,3,1);
		INSERT INTO meetings VALUES (10,'event','All-Lead Meeting',2),(11,'meeting','Exec Weekly Meeting',2);
		INSERT INTO meeting_teams VALUES (10,1),(11,1);
		INSERT INTO meeting_invites VALUES (10,3);`);
	db.exec(readFileSync(new URL('../migrations/0040_all_lead_meetings.sql', import.meta.url), 'utf8'));
	const recipients = db.prepare(`SELECT mb.id FROM members mb WHERE mb.active = 1 AND ${MEETING_EXPECTED} ORDER BY mb.id`);
	const ids = (meeting: number) => recipients.all({ 1: meeting }).map((r) => r.id);
	const visible = db.prepare(`SELECT m.id FROM meetings m WHERE m.id = 10 AND ${MEETING_VISIBLE}`);
	assert.deepEqual(ids(10), [1, 2]);
	assert.deepEqual(ids(11), [2]);
	assert.ok(visible.get({ 1: 1 }));
	assert.equal(visible.get({ 1: 3 }), undefined);
	db.exec("UPDATE meetings SET title = 'Leadership sync' WHERE id = 10; UPDATE team_members SET is_lead = 0 WHERE member_id = 1; UPDATE team_members SET is_lead = 1 WHERE member_id = 3");
	assert.deepEqual(ids(10), [2, 3]);
	assert.ok(visible.get({ 1: 3 }));
	db.close();
});

test('meeting title helpers avoid repeating team names while keeping short titles descriptive', () => {
	assert.equal(titleMentionsTeam('All-Lead Meeting', 'All Leads', true), true);
	assert.equal(titleMentionsTeam('Weekly Meeting', 'All Leads', true), false);
	assert.equal(titleMentionsTeam('Exec Weekly Meeting', 'Exec Board', false), true);
	assert.equal(titleMentionsTeam('Hardware Team Weekly Meeting', 'Hardware', false), true);
	assert.equal(titleMentionsTeam('Weekly Meeting', 'Automation', false), false);

	assert.equal(stripTeamPrefix('Hardware Team Weekly Meeting', 'Hardware'), 'Weekly Meeting');
	assert.equal(stripTeamPrefix('Product Design Team Working Session', 'Product Design'), 'Working Session');
	assert.equal(stripTeamPrefix('Exec Weekly Meeting', 'Exec Board'), 'Weekly Meeting');
	assert.equal(stripTeamPrefix('All-Lead Meeting', 'All Leads', true), 'All-Lead Meeting');
	assert.equal(stripTeamPrefix('Weekly Meeting', 'Automation'), 'Weekly Meeting');

	assert.equal(qualifiedMeetingTitle('Weekly Meeting', 'Automation'), 'Automation — Weekly Meeting');
	assert.equal(qualifiedMeetingTitle('Hardware Team Weekly Meeting', 'Hardware'), 'Hardware Team Weekly Meeting');
	assert.equal(qualifiedMeetingTitle('All-Lead Meeting', 'All Leads', true), 'All-Lead Meeting');
	assert.equal(qualifiedMeetingTitle('Weekly Meeting', 'All Leads', true), 'All Leads — Weekly Meeting');
});
