import { error, redirect } from '@sveltejs/kit';
import { todayIn } from '$lib/dates';
import { isExec } from '$lib/perm';
import { safeRedirect } from '$lib/server/auth';
import { backlinksFor } from '$lib/server/knowledge';
import { first, nowIso, run } from '$lib/server/db';
import { canRemoveFile, fileByKey } from '$lib/server/files';
import { id, isHttpUrl, readForm, str } from '$lib/server/form';
import { createPage, teamPage } from '$lib/server/knowledge';
import { addPerson, addToTeam, teamBack } from '$lib/server/teams';
import { notifyTeamAdded } from '$lib/server/reminders';
import { loadTeamPage } from '$lib/server/teams';
import { canManagePage } from '$lib/server/teams';
import { syncDiscordRolesQuietly } from '$lib/server/integrations';
import { rebuildWebsiteQuietly } from '$lib/server/website';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, url, locals: { env, viewer } }) => {
	const teamId = id(params.id);
	const [data, backlinks] = await Promise.all([
		loadTeamPage(env, viewer, url, params.id),
		teamId ? backlinksFor(env.DB, viewer, `/teams/${teamId}`) : Promise.resolve([])
	]);
	return { ...data, backlinks };
};

export const actions: Actions = {
	save: async ({ params, request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/?error=forbidden');
		const teamId = id(params.id);
		if (!teamId) redirect(303, '/?error=missing');
		const form = await readForm(request);
		const archived = str(form.archived) === '1' ? 1 : 0;
		const name = str(form.name, 100);
		if (name) {
			if (await first(env.DB, 'SELECT 1 FROM teams WHERE lower(name) = lower(?) AND id != ?', name, teamId)) redirect(303, `/teams/${teamId}?error=exists`);
			await run(env.DB, 'UPDATE teams SET name = ?, kind = ?, archived = ? WHERE id = ?', name, str(form.kind) === 'exec' ? 'exec' : 'project', archived, teamId);
		} else {
			await run(env.DB, 'UPDATE teams SET archived = ? WHERE id = ?', archived, teamId);
		}
		redirect(303, teamBack(request, teamId));
	},
	handbook: async ({ params, locals: { env, viewer: v } }) => {
		const team = await first<{ id: number; name: string; kind: string }>(env.DB, 'SELECT id, name, kind FROM teams WHERE id = ? AND archived = 0', id(params.id));
		if (!team || !(v.leadOf.has(team.id) || (await canManagePage(env.DB, v, team.id)))) error(404, 'Not found');
		const existing = await teamPage(env.DB, team.id);
		const slug = existing?.slug ?? (await createPage(env.DB, v, { title: team.name, area: 'Teams', audience: team.kind === 'exec' ? 'execs' : 'members', team_id: team.id }));
		redirect(303, `/handbook/${slug}?edit`);
	},
	addMember: async ({ params, request, locals: { env, viewer: v } }) => {
		const teamId = id(params.id);
		const team = teamId ? await first<{ id: number; kind: 'exec' | 'project'; archived: number }>(env.DB, 'SELECT id, kind, archived FROM teams WHERE id = ?', teamId) : null;
		if (!team || team.archived || (!isExec(v) && !(team.kind === 'project' && v.leadOf.has(team.id)))) redirect(303, '/?error=forbidden');
		const form = await readForm(request);
		const memberId = id(form.member) ?? (str(form.email) ? await addPerson(env.DB, str(form.name), str(form.email)) : null);
		if (!memberId) redirect(303, `/teams/${team.id}?tab=members&error=${str(form.email) && str(form.name) ? 'email' : 'missing'}`);
		const lead = isExec(v) && str(form.lead) === '1';
		if (await addToTeam(env.DB, team.id, memberId, lead)) await notifyTeamAdded(env, v, team.id, memberId);
		await Promise.all([rebuildWebsiteQuietly(env), syncDiscordRolesQuietly(env, memberId)]);
		redirect(303, teamBack(request, team.id, 'members'));
	},
	editMember: async ({ params, request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/?error=forbidden');
		const teamId = id(params.id);
		const form = await readForm(request);
		const memberId = id(form.member);
		const shown = str(form.boxes).split(',');
		const flag = (key: string) => (form[key] !== undefined ? Number(str(form[key]) === '1') : shown.includes(key) ? 0 : null);
		await run(
			env.DB,
			`UPDATE team_members SET title = COALESCE(?, title),
			 is_lead = COALESCE(?, is_lead) * (SELECT role != 'exec' FROM members WHERE id = member_id),
			 can_manage_page = COALESCE(?, can_manage_page)
			 WHERE team_id = ? AND member_id = ?`,
			form.title === undefined ? null : str(form.title, 80),
			flag('lead'),
			flag('page'),
			teamId ?? 0,
			memberId ?? 0
		);
		await Promise.all([rebuildWebsiteQuietly(env), memberId ? syncDiscordRolesQuietly(env, memberId) : Promise.resolve()]);
		redirect(303, safeRedirect(str(form.back)) || teamBack(request, teamId, 'members'));
	},
	removeMember: async ({ params, request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/?error=forbidden');
		const teamId = id(params.id);
		const form = await readForm(request);
		const memberId = id(form.member) ?? 0;
		await run(env.DB, 'DELETE FROM team_members WHERE team_id = ? AND member_id = ?', teamId ?? 0, memberId);
		await Promise.all([rebuildWebsiteQuietly(env), memberId ? syncDiscordRolesQuietly(env, memberId) : Promise.resolve()]);
		redirect(303, safeRedirect(str(form.back)) || teamBack(request, teamId, 'members'));
	},
	merge: async ({ params, request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/?error=forbidden');
		const from = id(params.id);
		const into = id((await readForm(request)).into);
		if (!from || !into || from === into) redirect(303, `/teams/${from}?error=missing`);
		const db = env.DB;
		const today = todayIn(env.TIMEZONE);
		const upcoming = 'SELECT meeting_id FROM meeting_teams WHERE team_id = ?1 AND meeting_id IN (SELECT id FROM meetings WHERE date >= ?3)';
		await db.batch([
			db.prepare('INSERT INTO team_members (team_id, member_id, is_lead) SELECT ?2, member_id, is_lead FROM team_members WHERE team_id = ?1 ON CONFLICT(team_id, member_id) DO UPDATE SET is_lead = MAX(is_lead, excluded.is_lead)').bind(from, into),
			db.prepare("UPDATE tasks SET team_id = ?2 WHERE team_id = ?1 AND status = 'open'").bind(from, into),
			db.prepare('UPDATE meetings SET team_id = ?2 WHERE team_id = ?1 AND date >= ?3').bind(from, into, today),
			db.prepare('INSERT OR IGNORE INTO meeting_teams (meeting_id, team_id) SELECT meeting_id, ?2 FROM meeting_teams WHERE team_id = ?1 AND meeting_id IN (SELECT id FROM meetings WHERE date >= ?3)').bind(from, into, today),
			db.prepare(`DELETE FROM meeting_teams WHERE team_id = ?1 AND meeting_id IN (${upcoming})`).bind(from, into, today),
			db.prepare("UPDATE kb_pages SET removed_at = ?2 WHERE team_id = ?1 AND removed_at = ''").bind(from, nowIso()),
			db.prepare('DELETE FROM hub_embeddings WHERE team_id = ?1').bind(from),
			db.prepare('UPDATE teams SET archived = 1 WHERE id = ?').bind(from)
		]);
		redirect(303, `/teams/${into}?ok=saved`);
	},
	profile: async ({ params, request, locals: { env, viewer: v } }) => {
		const team = id(params.id);
		if (!team || (!v.leadOf.has(team) && !(await canManagePage(env.DB, v, team)))) error(404, 'Not found');
		const form = await readForm(request);
		const links = [str(form.discord, 2048), str(form.github, 2048)];
		const cal = str(form.cal, 2048);
		const rawBack = str(form.back, 200);
		const path = /^\/(handbook|teams)\/[a-zA-Z0-9/_-]+$/.test(rawBack) ? rawBack : `/teams/${team}`;
		const errQ = path.startsWith('/handbook/') ? '?edit&' : '?';
		if (links.some((url) => url && (!isHttpUrl(url) || new URL(url).protocol !== 'https:'))) redirect(303, `${path}${errQ}error=link`);
		if (cal && (!isHttpUrl(cal) || new URL(cal).protocol !== 'https:' || !['cal.com', 'www.cal.com'].includes(new URL(cal).hostname.toLowerCase()))) redirect(303, `${path}${errQ}error=cal`);
		await run(env.DB, 'UPDATE teams SET discord_url = ?, github_url = ?, cal_url = ? WHERE id = ?', ...links, cal, team);
		redirect(303, `${path}?ok=saved`);
	},
	addSubteam: async ({ params, request, locals: { env, viewer: v } }) => {
		const team = id(params.id);
		if (!team || !(await canManagePage(env.DB, v, team))) error(404, 'Not found');
		const form = await readForm(request);
		const name = str(form.name, 100);
		const description = str(form.description, 5000);
		if (!name) redirect(303, `/teams/${team}?error=missing`);
		const result = await run(env.DB, 'INSERT INTO subteams (team_id, name, description) SELECT id, ?, ? FROM teams WHERE id = ? ON CONFLICT (team_id, name) DO NOTHING', name, description, team);
		redirect(303, result.meta.changes ? `/teams/${team}/subteams/${result.meta.last_row_id}?ok=created` : `/teams/${team}?error=exists`);
	},
	removeFile: async ({ params, request, locals: { env, viewer: v } }) => {
		const teamId = id(params.id);
		const key = str((await readForm(request)).key, 300);
		const file = key ? await fileByKey(env.DB, key) : null;
		if (!teamId || !file || file.team_id !== teamId || file.removed_at) error(404, 'Not found');
		if (!canRemoveFile(v, file)) redirect(303, `/teams/${teamId}?tab=files&error=forbidden`);
		await run(env.DB, 'UPDATE club_files SET removed_at = ?, removed_by = ? WHERE key = ?', nowIso(), v.id, file.key);
		redirect(303, `/teams/${teamId}?tab=files&ok=file-removed`);
	}
};
