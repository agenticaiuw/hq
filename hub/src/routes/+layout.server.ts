import { clubMeta } from '$lib/server/website';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals: { env } }) => {
	const branding = await clubMeta(env.DB).catch(() => ({ name: 'Agentic AI UW', university: 'UW–Madison' }));
	return {
		clubName: branding.name,
		university: branding.university
	};
};
