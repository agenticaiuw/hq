import { isExec } from '$lib/perm';
import { sentList, threadById, threadList } from '$lib/server/inbox';
import { businessOnly } from '$lib/server/form';
import type { LayoutServerLoad } from './$types';

/**
 * The message list beside every Inbox page, as in Outlook: open or done conversations, or the Sent
 * folder (everything the hub has sent), newest first. An open conversation shows the list it's in.
 */
export const load: LayoutServerLoad = async ({ url, params, route, locals: { env, viewer } }) => {
	businessOnly(viewer);
	const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
	const showAuto = isExec(viewer) && url.searchParams.get('auto') === '1';
	const base = { zone: env.TIMEZONE, address: env.MAIL_FROM, q, showAuto };
	if (route.id?.startsWith('/(app)/email/sent') || url.searchParams.get('show') === 'sent')
		return { ...base, show: 'sent' as const, threads: [], sent: await sentList(env.DB, q, showAuto) };
	const id = params.id && /^[0-9]+$/.test(params.id) ? Number(params.id) : null;
	const thread = id ? await threadById(env.DB, id) : null;
	const forcedShow = url.searchParams.get('show');
	const show: 'open' | 'done' =
		forcedShow === 'open' || forcedShow === 'done'
			? forcedShow
			: thread
				? thread.status
				: 'open';
	return { ...base, show, threads: await threadList(env.DB, show, q), sent: [] };
};
