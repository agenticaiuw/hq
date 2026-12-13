import { redirect } from '@sveltejs/kit';
import { isExec } from '$lib/perm';
import { listDiscordChannels, listDiscordMessages, triggerDiscordArchiveBackfill } from '$lib/server/archive';
import { readForm, str } from '$lib/server/form';
import { loadIntegrationsStatus } from '$lib/server/integrations';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, locals: { env, viewer: v } }) => {
	const q = (url.searchParams.get('q') ?? '').trim();
	const before = (url.searchParams.get('before') ?? '').trim();
	const requestedChannel = (url.searchParams.get('channel') ?? '').trim();
	const [channels, status] = await Promise.all([
		listDiscordChannels(env.DB, v),
		isExec(v) ? loadIntegrationsStatus(env.DB) : Promise.resolve({} as Awaited<ReturnType<typeof loadIntegrationsStatus>>)
	]);
	const validChannel = requestedChannel && channels.some((c) => c.id === requestedChannel) ? requestedChannel : '';
	const activeChannelId = validChannel || (!q && channels[0]?.id ? channels[0].id : '');
	const messages = await listDiscordMessages(env.DB, v, { channelId: activeChannelId || undefined, q: q || undefined, beforeId: before || undefined, limit: 60 });
	const activeChannel = channels.find((c) => c.id === activeChannelId) ?? null;

	return {
		title: 'Discord archive',
		active: 'discord' as const,
		zone: env.TIMEZONE,
		channels,
		activeChannel,
		messages: [...messages].reverse(),
		oldestId: messages.length === 60 ? messages[messages.length - 1]?.id ?? '' : '',
		q,
		status: {
			summary: isExec(v) ? (status.discord_archive_summary ?? '') : '',
			syncedAt: isExec(v) ? (status.discord_archive_synced_at ?? '') : ''
		},
		canSync: isExec(v)
	};
};

export const actions: Actions = {
	backfill: async ({ request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/discord?error=forbidden');
		const form = await readForm(request);
		const force = str(form.force) === '1';
		const res = await triggerDiscordArchiveBackfill(env, { force });
		redirect(303, `/discord?${res.ok ? 'ok=discord-archive-started' : 'error=sync-failed'}`);
	}
};
