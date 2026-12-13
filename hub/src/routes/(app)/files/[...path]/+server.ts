import { error, json, redirect } from '@sveltejs/kit';
import { surveyArchiveKey, surveyPath } from '$lib/ui';
import { isExec } from '$lib/perm';
import { safeRedirect } from '$lib/server/auth';
import { first, nowIso, run } from '$lib/server/db';
import { FILES_BUDGET, UPLOAD_LIMIT, canRemoveFile, canSeeFile, extractExifTakenAt, fileByKey, fileResponse, uploadPlaces } from '$lib/server/files';
import { id as parseId, readForm, str } from '$lib/server/form';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer: v } }) => {
	const key = params.path;
	if (!key || key.includes('/')) error(404, 'Not found');
	if (key === surveyArchiveKey) redirect(303, surveyPath);
	const file = await fileByKey(env.DB, key);
	if (!file || !canSeeFile(v, file) || (file.removed_at && !isExec(v))) error(404, 'Not found');
	return fileResponse(env, file, { inline: url.searchParams.get('inline') === '1' });
};

export const POST: RequestHandler = async ({ params, request, locals: { env, viewer } }) => {
	const rem = /^([^/]+)\/remove$/.exec(params.path);
	if (rem) {
		const file = await fileByKey(env.DB, decodeURIComponent(rem[1]));
		if (!file || file.removed_at || !canRemoveFile(viewer, file)) error(404, 'Not found');
		const back = str((await readForm(request)).back, 300);
		await run(env.DB, 'UPDATE club_files SET removed_at = ?, removed_by = ? WHERE key = ?', nowIso(), viewer.id, file.key);
		redirect(303, safeRedirect(back, '/photos'));
	}
	if (params.path !== 'upload') error(404, 'Not found');
	const places = await uploadPlaces(env.DB, viewer);
	if (!places.length) error(403, 'You do not have permission to upload files.');
	const fd = await request.formData().catch(() => null);
	if (!fd) error(400, 'Expected multipart/form-data.');
	const rawTeam = fd.get('team_id');
	const requested = rawTeam ? parseId(String(rawTeam)) : null;
	let targetTeam: number | null;
	if (requested !== null) {
		const allowed = places.find((p) => p.id === requested);
		if (!allowed) error(403, 'Cannot upload to that team.');
		targetTeam = allowed.id;
	} else {
		targetTeam = places.find((p) => p.id === null) ? null : places[0].id;
	}
	const entries = fd.getAll('files').filter((x): x is File => x instanceof File && x.size > 0);
	if (!entries.length) error(400, 'No files provided.');
	const total = entries.reduce((s, f) => s + f.size, 0);
	if (total > UPLOAD_LIMIT) error(413, 'Upload exceeds the 32 MB limit.');
	const used = (await first<{ n: number }>(env.DB, 'SELECT COALESCE(SUM(size), 0) AS n FROM club_files'))?.n ?? 0;
	if (used + total > FILES_BUDGET) error(507, 'Club file storage budget reached.');
	const uploaded: { key: string; name: string; href: string; media_type: string; size: number }[] = [];
	const keys: string[] = [];
	try {
		for (const f of entries) {
			const bytes = await f.arrayBuffer();
			const key = crypto.randomUUID();
			const name = (f.name || 'attachment').trim().slice(0, 180);
			const mediaType = (f.type || 'application/octet-stream').slice(0, 120);
			const takenAt = /^image\/jpe?g$/i.test(mediaType) ? extractExifTakenAt(bytes) : '';
			await env.FILES.put(key, bytes, { httpMetadata: { contentType: mediaType } });
			keys.push(key);
			await env.DB.prepare('INSERT INTO club_files (key, name, media_type, size, team_id, uploaded_by, taken_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
				.bind(key, name, mediaType, bytes.byteLength, targetTeam, viewer.id, takenAt)
				.run();
			uploaded.push({ key, name, href: `/files/${encodeURIComponent(key)}`, media_type: mediaType, size: bytes.byteLength });
		}
	} catch (e) {
		if (keys.length) await env.FILES.delete(keys).catch(() => {});
		throw e;
	}
	return json({ files: uploaded });
};
