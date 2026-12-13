import { error, redirect } from '@sveltejs/kit';
import { renderSVG } from 'uqr';
import { canSeeMeeting, isExec } from '$lib/perm';
import { sessionMember, sessionViewer } from '$lib/server/auth';
import { first, loadViewer, meetingById, memberByEmail, nowIso } from '$lib/server/db';
import { isEmail, readForm, str } from '$lib/server/form';
import { bare, formUrl, questionsOf, RATINGS } from '$lib/meetings';
import { editableMeeting, formForMeeting } from '$lib/server/meetings';
import type { Env, Form } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

async function openForm(env: Env, token: string) {
	const f = await first<Form>(env.DB, 'SELECT * FROM forms WHERE token = ?', token);
	const m = f && (await meetingById(env.DB, f.meeting_id));
	if (!f || !m) error(404, 'Form not found');
	return { f, m };
}

export const load: PageServerLoad = async (event) => {
	const env = event.locals.env;
	const { f, m } = await openForm(env, event.params.token);
	if (event.url.searchParams.get('screen') === '1') {
		const member = await sessionMember(event);
		const viewer = member && (await loadViewer(env.DB, member));
		const editable = viewer && (await editableMeeting(env, viewer, String(m.id)));
		const full = editable && (await formForMeeting(env.DB, m.id));
		if (!editable || !full) error(404, 'Not found');
		const url = formUrl(env.APP_URL, full);
		return {
			screen: true as const,
			title: `${full.title} · ${m.title}`,
			meeting: { id: m.id, title: m.title },
			form: { id: full.id, title: full.title, closed: full.closed, responses: full.responses },
			url: bare(url),
			qr: renderSVG(url, { ecc: 'M', border: 2 })
		};
	}
	const me = f.closed ? null : await sessionMember(event);
	return {
		screen: false as const,
		title: f.title,
		token: f.token,
		formTitle: f.title,
		closed: !!f.closed,
		meeting: { title: m.title, date: m.date },
		questions: questionsOf(f),
		me: me && { name: me.name, email: me.email },
		error: !!event.url.searchParams.get('error')
	};
};

export const actions: Actions = {
	default: async (event) => {
		const { params, request, locals: { env } } = event;
		const { f, m } = await openForm(env, params.token);
		if (f.closed) redirect(303, `/f/${f.token}`);
		const form = await readForm(request);
		const name = str(form.name, 100);
		const email = str(form.email, 200).toLowerCase();
		if (!name || !isEmail(email)) redirect(303, `/f/${f.token}?error=missing`);
		const answers: Record<string, string> = {};
		for (const q of questionsOf(f)) {
			const value = str(form[`a_${q.id}`], 2000);
			if (q.kind === 'rating' ? RATINGS.includes(value) : value) answers[q.id] = value;
		}
		const [member, signedIn, existing] = await Promise.all([
			memberByEmail(env.DB, email),
			sessionViewer(event),
			first<{ id: number }>(env.DB, 'SELECT id FROM form_responses WHERE form_id = ? AND email = ?', f.id, email)
		]);
		const canOverwrite = !existing || (!!signedIn && (signedIn.email.toLowerCase() === email || isExec(signedIn)));
		if (!canOverwrite) redirect(303, `/f/${f.token}?error=duplicate`);
		const memberId = member?.active ? member.id : null;
		// Only auto-record attendance on public club events or when the signed-in member already has visibility to this meeting.
		const canMarkAttendance = !!memberId && (m.kind === 'event' || (!!signedIn && signedIn.id === memberId && canSeeMeeting(signedIn, m, false)));
		await env.DB.batch([
			env.DB.prepare(`INSERT INTO form_responses (form_id, name, email, member_id, answers) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (form_id, email) DO UPDATE SET name = ?2, member_id = ?4, answers = ?5, updated_at = ?6`).bind(f.id, name, email, memberId, JSON.stringify(answers), nowIso()),
			...(canMarkAttendance ? [env.DB.prepare("INSERT OR IGNORE INTO attendance (meeting_id, member_id, status) VALUES (?, ?, 'present')").bind(m.id, memberId)] : [])
		]);
		return { title: 'Thanks', thanks: name.split(' ')[0] };
	}
};
