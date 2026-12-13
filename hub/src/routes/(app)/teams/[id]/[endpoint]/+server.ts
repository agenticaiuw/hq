import { error, json, redirect } from '@sveltejs/kit';
import { isDate } from '$lib/dates';
import { isExec } from '$lib/perm';
import { safeRedirect } from '$lib/server/auth';
import { first, run } from '$lib/server/db';
import { UPLOAD_LIMIT, addFiles } from '$lib/server/files';
import { id, list, readForm, str } from '$lib/server/form';
import { canEdit, canRead, commitRevision, createPage, formatTeamStructureMarkdown, latestVersion, pageBySlug, slugify, teamPage } from '$lib/server/knowledge';
import { notifyBoardAssignedMany } from '$lib/server/reminders';
import { assignmentIds, boardLog, canAssignOnBoard, insertAssignments } from '$lib/server/tasks';
import { canManagePage, teamRoster, teamStructure, teamSubteams } from '$lib/server/teams';
import { liveValues } from '$lib/server/website';
import { docTabsToMarkdown, isRichHtml, sanitizeDocHtml } from '$lib/doc-html';
import { fillLive, hasLive } from '$lib/site';
import { BOARD_STATUSES, boardTaskHref } from '$lib/tasks';
import type { RequestHandler } from './$types';

const EXT_MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf' };
const inferType = (f: File) => (f.type && f.type !== 'application/octet-stream' ? f.type : EXT_MIME[(f.name || '').split('.').pop()?.toLowerCase() ?? ''] ?? f.type ?? 'application/octet-stream');
const cleanFolder = (raw: unknown) => (typeof raw === 'string' ? raw.replace(/[\r\n/\\]+/g, ' ').trim().slice(0, 80) : '');

async function loadTeam(db: D1Database, rawId: string, exec: boolean) {
	const teamId = id(rawId);
	const team = teamId ? await first<{ id: number; name: string; kind: 'exec' | 'project'; archived: number }>(db, 'SELECT id, name, kind, archived FROM teams WHERE id = ?', teamId) : null;
	if (!team || team.archived || (team.kind === 'exec' && !exec)) error(404, 'Not found');
	return team;
}

export const GET: RequestHandler = async ({ params, locals: { env, viewer: v } }) => {
	const team = await loadTeam(env.DB, params.id, isExec(v));
	if (params.endpoint === 'document.md') {
		const page = await teamPage(env.DB, team.id);
		if (!page || !canRead(v, page)) error(404, 'Document not found');
		const [latest, structure] = await Promise.all([latestVersion(env.DB, page.id), teamStructure(env.DB, team.id)]);
		const source = docTabsToMarkdown(latest?.body ?? '');
		const live = hasLive(source) || !source.trim() ? await liveValues(env.DB) : {};
		const docBody = source.trim() ? (hasLive(source) ? fillLive(source, live) : source) : live[`team_overview:${team.id}`] ?? '';
		const structureMd = formatTeamStructureMarkdown(team.kind, structure.members, structure.subteams, structure.subRoster);
		const body = [docBody, structureMd].filter(Boolean).join('\n\n');
		return new Response(`# ${page.title}\n\n${body}\n`, { headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${slugify(team.name)}.md"` } });
	}
	if (params.endpoint === 'context') {
		let page = await teamPage(env.DB, team.id);
		const allowed = page ? await canEdit(env.DB, v, page) : isExec(v) || v.leadOf.has(team.id) || (await canManagePage(env.DB, v, team.id));
		if (!allowed) redirect(303, `/teams/${team.id}?tab=docs&error=forbidden`);
		if (!page) page = await pageBySlug(env.DB, await createPage(env.DB, v, { title: team.name, area: 'Teams', audience: team.kind === 'exec' ? 'execs' : 'members', team_id: team.id }));
		if (!page) error(500, 'Could not create team document');
		redirect(303, `/handbook/${page.slug}?edit`);
	}
	error(404, 'Not found');
};

export const POST: RequestHandler = async ({ params, request, locals: { env, viewer: v } }) => {
	const team = await loadTeam(env.DB, params.id, isExec(v));
	if (params.endpoint === 'context') {
		let page = await teamPage(env.DB, team.id);
		const allowed = page ? await canEdit(env.DB, v, page) : isExec(v) || v.leadOf.has(team.id) || (await canManagePage(env.DB, v, team.id));
		if (!allowed) redirect(303, `/teams/${team.id}?tab=docs&error=forbidden`);
		if (!page) page = await pageBySlug(env.DB, await createPage(env.DB, v, { title: team.name, area: 'Teams', audience: team.kind === 'exec' ? 'execs' : 'members', team_id: team.id }));
		if (!page) error(500, 'Could not create team document');
		const form = await readForm(request);
		const rawBody = str(form.body, 100000).replace(/\r\n/g, '\n').trim();
		const body = isRichHtml(rawBody) ? sanitizeDocHtml(rawBody) : rawBody;
		const latest = await latestVersion(env.DB, page.id);
		if ((latest?.id ?? 0) !== (id(form.base) ?? 0)) redirect(303, `/teams/${team.id}?tab=docs&edit=1&error=stale`);
		if ((latest?.body ?? '') === body) redirect(303, `/teams/${team.id}?tab=docs&ok=site-unchanged`);
		const saved = await commitRevision(env.DB, env.APP_SECRET, { pageId: page.id, body, editedBy: v.id, note: str(form.note, 200).trim(), expectedLatestId: latest?.id ?? 0 });
		if (!saved.ok) redirect(303, `/teams/${team.id}?tab=docs&edit=1&error=${saved.reason}`);
		redirect(303, `/teams/${team.id}?tab=docs&ok=saved`);
	}
	if (params.endpoint === 'files') {
		const wantsJson = request.headers.get('accept')?.includes('application/json') ?? false;
		const fail = (code: string, status = 400, folder = '') => wantsJson ? json({ ok: false, error: code }, { status }) : redirect(303, `/teams/${team.id}?tab=files${folder ? `&folder=${encodeURIComponent(folder)}` : ''}&error=${code}`);
		const succeed = (okCode: string, folder = '') => wantsJson ? json({ ok: true, folder }) : redirect(303, `/teams/${team.id}?tab=files${folder ? `&folder=${encodeURIComponent(folder)}` : ''}&ok=${okCode}`);
		if (!isExec(v) && !v.teamIds.has(team.id)) return fail('forbidden', 403);
		const cl = Number(request.headers.get('content-length') ?? '0');
		if (Number.isFinite(cl) && cl > UPLOAD_LIMIT + 2 * 1024 * 1024) return fail('library-file', 413);
		const form = await request.formData().catch(() => null);
		if (!form) return fail('library-file', 400);
		const op = String(form.get('op') ?? '').trim();
		if (op === 'create-folder') {
			const name = cleanFolder(form.get('name'));
			if (!name) return fail('missing', 400);
			await run(env.DB, 'INSERT OR IGNORE INTO team_file_folders (team_id, name, created_by) VALUES (?, ?, ?)', team.id, name, v.id);
			return succeed('saved', name);
		}
		if (op === 'group-photos') {
			const folder = cleanFolder(form.get('folder'));
			const groupName = String(form.get('group') ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
			const keys = form.getAll('keys').flatMap((x) => String(x).split(',')).map((k) => k.trim()).filter(Boolean);
			if (!keys.length) return fail('missing', 400, folder);
			await env.DB.batch(keys.map((key) => env.DB.prepare('UPDATE club_files SET photo_group = ? WHERE key = ? AND team_id = ?').bind(groupName, key, team.id)));
			return succeed('saved', folder);
		}
		if (op === 'rename-group') {
			const folder = cleanFolder(form.get('folder'));
			const oldGroup = String(form.get('old_group') ?? '').trim();
			const newGroup = String(form.get('new_group') ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
			if (!oldGroup) return fail('missing', 400, folder);
			await run(env.DB, 'UPDATE club_files SET photo_group = ? WHERE team_id = ? AND photo_group = ?', newGroup, team.id, oldGroup);
			return succeed('saved', folder);
		}
		const folder = cleanFolder(form.get('folder'));
		const photoGroup = String(form.get('photo_group') ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
		const uploads = form.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
		if (!uploads.length) return fail('missing', 400, folder);
		if (uploads.reduce((s, f) => s + f.size, 0) > UPLOAD_LIMIT) return fail('library-file', 413, folder);
		if (folder) await run(env.DB, 'INSERT OR IGNORE INTO team_file_folders (team_id, name, created_by) VALUES (?, ?, ?)', team.id, folder, v.id).catch(() => null);
		for (const f of uploads) {
			const ok = await addFiles(env, v.id, team.id, [{ name: (f.name || 'file').replace(/[\r\n]/g, ' ').trim().slice(0, 180) || 'file', type: inferType(f), bytes: await f.arrayBuffer() }], folder, photoGroup);
			if (!ok) return fail('file-space', 507, folder);
		}
		return succeed('uploaded', folder);
	}
	if (params.endpoint === 'board') {
		if (!isExec(v) && !v.teamIds.has(team.id)) error(404, 'Not found');
		const wantsJson = request.headers.get('accept')?.includes('application/json');
		const form = await readForm(request);
		const back = `/teams/${team.id}?tab=tasks`;
		const bad = (code: string) => (wantsJson ? json({ error: code }, { status: 400 }) : redirect(303, `${back}&error=${code}`));
		const details = str(form.details, 10000);
		const rawTitles = list(form.title).map((s) => s.slice(0, 200));
		const rawDues = list(form.due).length ? list(form.due) : list(form.due_date);
		const fallbackDue = rawDues[0] ?? '';
		const rows = rawTitles.map((title, i) => ({ title, due: rawDues[i] || fallbackDue })).filter((r) => r.title);
		const status = str(form.status) || 'open';
		if (!rows.length) return bad('missing');
		if (rows.some((r) => !isDate(r.due))) return bad('date');
		if (!BOARD_STATUSES.some(([value]) => value === status)) return bad('selection');
		const manager = canAssignOnBoard(v, team.id);
		const people = manager ? assignmentIds(form, 'person', (await teamRoster(env.DB, team.id)).map((m) => m.id)) : str(form.unassigned) === '1' ? [] : [v.id];
		const subteams = manager ? assignmentIds(form, 'subteam', (await teamSubteams(env.DB, team.id)).filter((s) => !s.archived).map((s) => s.id)) : [];
		if (!people || !subteams) return bad('selection');
		const created = rows.map((r) => ({ id: crypto.randomUUID(), title: r.title, due_date: r.due, team_name: team.name }));
		await env.DB.batch(
			created.flatMap((item) => [
				env.DB.prepare('INSERT INTO board_tasks (id, team_id, created_by, title, details, due_date, status) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(item.id, team.id, v.id, item.title, details, item.due_date, status),
				...insertAssignments(env.DB, item.id, team.id, people, subteams, ''),
				boardLog(env.DB, item.id, v.id, 'created')
			])
		);
		await notifyBoardAssignedMany(env, v, created);
		const first = created[0];
		if (wantsJson) return json({ ok: true, id: first.id, ids: created.map((c) => c.id), title: first.title, due_date: first.due_date, href: boardTaskHref(first.id) });
		const reqRet = safeRedirect(str(form.return_path));
		const boardRet = new RegExp(`^/teams/${team.id}/subteams/[1-9]\\d*$`).test(reqRet) ? `${reqRet}?ok=created` : `${back}&ok=created`;
		redirect(303, str(form.return_to_board) === '1' || created.length > 1 ? `${boardRet}#board-task-${first.id}` : `${boardTaskHref(first.id)}?ok=created`);
	}
	error(404, 'Not found');
};
