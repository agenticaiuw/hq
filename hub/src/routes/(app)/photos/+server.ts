import { error, json, redirect } from '@sveltejs/kit';
import { canRunBusiness, isExec } from '$lib/perm';
import { all, run } from '$lib/server/db';
import { addFiles, canRemoveFile, canSeeFile, fileByKey, UPLOAD_LIMIT, uploadPlaces, type ClubFile } from '$lib/server/files';
import { createShareToken } from '$lib/server/files';
import { rebuildWebsiteQuietly } from '$lib/server/website';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, url, locals: { env, viewer: v } }) => {
	const wantsJson = request.headers.get('accept')?.includes('application/json');
	const done = (ok: string, extra: Record<string, unknown> = {}) =>
		wantsJson ? json({ ok: true, notice: ok, ...extra }) : redirect(303, `/photos?ok=${ok}`);
	const fail = (code: string, status = 400) =>
		wantsJson ? json({ ok: false, error: code }, { status }) : redirect(303, `/photos?error=${code}`);

	const contentLength = Number(request.headers.get('content-length') || '0');
	if (contentLength > UPLOAD_LIMIT + 512 * 1024) return fail('too-large', 413);

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return fail('too-large', 413);
	}

	const op = String(form.get('op') ?? '').trim();

	if (op === 'share-link') {
		const kind = String(form.get('kind') ?? 'photos').trim();
		if (kind === 'photo') {
			const key = String(form.get('key') ?? '').trim();
			const file = key ? await fileByKey(env.DB, key) : null;
			if (!file || file.removed_at || !canSeeFile(v, file)) error(404, 'Not found');
			const token = await createShareToken(env.APP_SECRET, { kind: 'photo', key });
			return json({ ok: true, url: `${url.origin}/s/${token}` });
		}
		if (kind === 'photo-group') {
			const group = String(form.get('group') ?? '').trim();
			if (!group) return fail('missing');
			const rows = await all<Pick<ClubFile, 'key' | 'team_id' | 'team_kind'>>(
				env.DB,
				`SELECT f.key, f.team_id, t.kind AS team_kind FROM club_files f LEFT JOIN teams t ON t.id = f.team_id
				 WHERE f.removed_at = '' AND f.media_type LIKE 'image/%' AND f.photo_group = ?`,
				group
			);
			if (!rows.some((r) => canSeeFile(v, r))) error(404, 'Not found');
			const token = await createShareToken(env.APP_SECRET, { kind: 'photo-group', group });
			return json({ ok: true, url: `${url.origin}/s/${token}` });
		}
		const token = await createShareToken(env.APP_SECRET, { kind: 'photos' });
		return json({ ok: true, url: `${url.origin}/s/${token}` });
	}

	if (op === 'website-photo-team') {
		if (!canRunBusiness(v)) error(403, 'Forbidden');
		const key = String(form.get('key') ?? '').trim();
		const rawTeam = String(form.get('website_team_id') ?? '').trim();
		const websiteTeamId = rawTeam ? Number(rawTeam) : null;
		if (!key) return fail('missing');
		if (websiteTeamId !== null && (!Number.isInteger(websiteTeamId) || websiteTeamId <= 0)) return fail('selection');
		const file = await fileByKey(env.DB, key);
		if (!file || file.removed_at || !canSeeFile(v, file)) error(404, 'Not found');
		await run(env.DB, `UPDATE club_files SET website_team_id = ? WHERE removed_at = '' AND key = ?`, websiteTeamId, key);
		await rebuildWebsiteQuietly(env);
		return done('saved', { website_team_id: websiteTeamId });
	}

	if (op === 'website-photos') {
		if (!canRunBusiness(v)) error(403, 'Forbidden');
		const show = String(form.get('show') ?? '1').trim() === '1' ? 1 : 0;
		const keys = String(form.get('keys') ?? '')
			.split(',')
			.map((k) => k.trim())
			.filter(Boolean);
		if (!keys.length) return fail('missing');
		const rows = await all<Pick<ClubFile, 'key' | 'team_id' | 'team_kind'>>(
			env.DB,
			`SELECT f.key, f.team_id, t.kind AS team_kind FROM club_files f LEFT JOIN teams t ON t.id = f.team_id
			 WHERE f.removed_at = '' AND f.media_type LIKE 'image/%' AND f.key IN (SELECT value FROM json_each(?))`,
			JSON.stringify(keys)
		);
		const allowed = rows.filter((r) => canSeeFile(v, r)).map((r) => r.key);
		if (!allowed.length) error(404, 'Not found');
		await run(
			env.DB,
			`UPDATE club_files SET show_on_website = ? WHERE removed_at = '' AND key IN (SELECT value FROM json_each(?))`,
			show,
			JSON.stringify(allowed)
		);
		await rebuildWebsiteQuietly(env);
		return done('saved', { show: Boolean(show), count: allowed.length });
	}

	if (op === 'group-photos') {
		const groupName = String(form.get('photo_group') ?? '').trim().slice(0, 120);
		const keys = String(form.get('keys') ?? '')
			.split(',')
			.map((k) => k.trim())
			.filter(Boolean);
		if (!keys.length) return fail('missing');
		const rows = await all<Pick<ClubFile, 'key' | 'team_id' | 'uploaded_by'>>(
			env.DB,
			`SELECT key, team_id, uploaded_by FROM club_files WHERE removed_at = '' AND key IN (SELECT value FROM json_each(?))`,
			JSON.stringify(keys)
		);
		const allowed = rows.filter((r) => canRemoveFile(v, r)).map((r) => r.key);
		if (!allowed.length) error(403, 'Forbidden');
		await run(
			env.DB,
			`UPDATE club_files SET photo_group = ? WHERE removed_at = '' AND key IN (SELECT value FROM json_each(?))`,
			groupName,
			JSON.stringify(allowed)
		);
		return done('saved', { photo_group: groupName, count: allowed.length });
	}

	if (op === 'rename-group') {
		const oldName = String(form.get('old_group') ?? '').trim();
		const newName = String(form.get('new_group') ?? '').trim().slice(0, 120);
		if (!oldName) return fail('missing');
		const rows = await all<Pick<ClubFile, 'key' | 'team_id' | 'uploaded_by'>>(
			env.DB,
			`SELECT key, team_id, uploaded_by FROM club_files WHERE removed_at = '' AND photo_group = ?`,
			oldName
		);
		const allowed = rows.filter((r) => canRemoveFile(v, r)).map((r) => r.key);
		if (!allowed.length) error(403, 'Forbidden');
		await run(
			env.DB,
			`UPDATE club_files SET photo_group = ? WHERE removed_at = '' AND key IN (SELECT value FROM json_each(?))`,
			newName,
			JSON.stringify(allowed)
		);
		return done('saved', { photo_group: newName });
	}

	const rawTeam = String(form.get('team_id') ?? '').trim();
	const teamId = rawTeam ? Number(rawTeam) : null;
	if (teamId !== null && (!Number.isInteger(teamId) || teamId <= 0)) return fail('selection');
	const places = await uploadPlaces(env.DB, v);
	if (!places.some((p) => p.id === teamId)) {
		if (!isExec(v)) error(403, 'Forbidden');
		return fail('selection');
	}

	const photoGroup = String(form.get('photo_group') ?? '').trim().slice(0, 120);
	const files = form.getAll('file').filter((x): x is File => x instanceof File && x.size > 0);
	if (!files.length) return fail('missing');
	if (files.some((f) => f.size > UPLOAD_LIMIT)) return fail('too-large', 413);
	if (files.some((f) => !/^image\/(jpeg|png|gif|webp|avif)$/i.test(f.type))) return fail('invalid-type', 400);

	const uploads: { name: string; type: string; bytes: ArrayBuffer }[] = [];
	for (const f of files) {
		uploads.push({ name: f.name, type: f.type, bytes: await f.arrayBuffer() });
	}
	if (!(await addFiles(env, v.id, teamId, uploads, 'Photos', photoGroup))) return fail('files-full', 413);
	return done('uploaded', { count: uploads.length });
};
