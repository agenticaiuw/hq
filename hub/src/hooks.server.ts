import { redirect, type Handle, type HandleServerError } from '@sveltejs/kit';
import { badgerDiscordMember, bearerViewer, sessionViewer } from '$lib/server/auth';
import { loadViewer } from '$lib/server/db';
import { recordEdit } from '$lib/server/history';
import { isLinkPreviewBot, renderOgHtml } from '$lib/server/files';
import { isPublicMeetAccess } from '$lib/server/meet-studio';
import { rebuildWebsiteQuietly } from '$lib/server/website';

/** Pages and endpoints anyone can reach: sign-in, the iPhone app's API, MCP (bearer-auth), CLI download, public meeting forms, the team sign-up form, the website's text and newsletter signup, Badger's (signed with its token), signed share preview links, and iOS profiled's signed UDID enrollment callback. */
const PUBLIC = [/^\/(login|verify|logout|done|privacy|join)$/, /^\/robots\.txt$/, /^\/api\/app\//, /^\/mcp$/, /^\/cli\.mjs$/, /^\/f\/[^/]+$/, /^\/s\//, /^\/api\/site$/, /^\/api\/site\/photo\/[^/]+$/, /^\/api\/newsletter$/, /^\/api\/bot\//, /^\/api\/github\/webhook$/, /^\/api\/hive-iphone\/enroll$/];

function safePagePreview(url: URL): { title: string; description: string } {
	const p = url.pathname;
	if (p === '/photos') return { title: 'Photos — Agentic AI UW Hub', description: 'Club photo gallery in the Hub. Sign in to view.' };
	if (p.startsWith('/meet/')) return { title: 'Meet — Agentic AI UW Hub', description: 'Dedicated video call room on Agentic AI UW Hub.' };
	if (p.startsWith('/meetings')) return { title: 'Meetings — Agentic AI UW Hub', description: 'Club meetings and agendas in the Hub. Sign in to view.' };
	if (p.startsWith('/handbook')) return { title: 'Knowledge base — Agentic AI UW Hub', description: 'Club handbook and documentation. Sign in to view.' };
	if (p.startsWith('/tasks')) return { title: 'Tasks — Agentic AI UW Hub', description: 'Club tasks and boards in the Hub. Sign in to view.' };
	if (p.startsWith('/teams')) return { title: 'Teams — Agentic AI UW Hub', description: 'Club team workspace in the Hub. Sign in to view.' };
	return { title: 'Agentic AI UW Hub', description: 'Member hub for Agentic AI UW. Sign in to view.' };
}

/** Endpoints called from outside the Hub's browser session (check their own origin, Bearer token, or signed enrollment token). */
const CROSS_ORIGIN_OK = /^(\/api\/newsletter|\/api\/github\/webhook|\/api\/hive-iphone\/enroll|\/mcp)$/;
/** Routes that either have their own dedicated snapshot/revision logging or are read-only/auth endpoints. */
const SKIP_GENERIC_HISTORY = /^(\/login|\/verify|\/logout|\/hub-links|\/hub-assistant|\/meet\/\d+(\/|$)|\/outreach(\/|$)|\/handbook(\/|$)|\/history(\/|$)|\/api\/newsletter|\/api\/hive-iphone\/enroll|\/mcp)/;
/** Meeting pages that save as you type. Their saves fold into one history entry (recordEdit's mergeMinutes). */
const SAVES_AS_YOU_TYPE = /^\/meetings\/\d+\/(agenda|attendance|update|summary|checklist|decisions)(\/|$)/;
/** Paths whose POST mutations can actually alter the public website (avoids 15+ D1 siteFeed queries on live meeting typing/votes/tasks/email). */
const WEBSITE_AFFECTING_POST = /^\/(handbook|site|teams|people|photos|meetings|settings)(\/|$)/;
const SKIP_WEBSITE_REBUILD = /^\/meetings\/\d+\/(live|agenda|attendance|update|summary|checklist|decisions|votes|rounds|timer|comments)(\/|$)|^\/meet\/\d+(\/|$)|\/(tasks|board-tasks|comments|files)(\/|$)/;
const SECRET_FIELD = /pass|secret|token|cookie|auth|code|credential|signature/i;

async function captureSafeMutationPayload(request: Request, pathname: string): Promise<Record<string, unknown> | undefined> {
	const ct = (request.headers.get('content-type') ?? '').toLowerCase();
	const len = Number(request.headers.get('content-length') ?? '0');
	if (len > 40_000 || ct.includes('application/octet-stream') || pathname.startsWith('/meet/')) return undefined;
	if (ct.includes('multipart/form-data') && (pathname.startsWith('/files') || pathname.startsWith('/photos'))) return undefined;
	try {
		const clone = request.clone();
		if (ct.includes('application/json')) {
			const obj = (await clone.json()) as Record<string, unknown>;
			if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
			const safe: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(obj)) {
				if (SECRET_FIELD.test(k)) continue;
				if (typeof v === 'string') safe[k] = v.slice(0, 1500);
				else if (typeof v === 'number' || typeof v === 'boolean' || v === null) safe[k] = v;
			}
			return Object.keys(safe).length ? safe : undefined;
		}
		if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
			const fd = await clone.formData();
			const safe: Record<string, unknown> = {};
			for (const [k, v] of fd.entries()) {
				if (SECRET_FIELD.test(k)) continue;
				if (typeof v === 'string') safe[k] = v.slice(0, 1500);
				else if (v && typeof v === 'object' && 'name' in v) safe[k] = `[file: ${String(v.name).slice(0, 120)}]`;
			}
			return Object.keys(safe).length ? safe : undefined;
		}
	} catch {
		// ignore unreadable bodies
	}
	return undefined;
}

function classifyPath(pathname: string): { entityType: string; entityId: string } {
	const parts = pathname.split('/').filter(Boolean);
	const head = parts[0] ?? 'hub';
	const idPart = parts[1] ?? '';
	if (head === 'meetings') return { entityType: 'meeting', entityId: idPart || 'all' };
	if (head === 'tasks') return { entityType: 'task', entityId: idPart || 'all' };
	// The phone app's own route for ticking a task off.
	if (head === 'api' && parts[1] === 'app' && parts[2] === 'tasks') return { entityType: 'task', entityId: parts[3] || 'all' };
	if (head === 'board-tasks') return { entityType: 'board_task', entityId: idPart || 'all' };
	if (head === 'teams') return { entityType: 'team', entityId: idPart || 'all' };
	if (head === 'people') return { entityType: 'person', entityId: idPart || 'all' };
	if (head === 'email') return { entityType: 'email', entityId: idPart || 'all' };
	if (head === 'files' || head === 'photos') return { entityType: 'file', entityId: idPart || 'all' };
	if (head === 'forms') return { entityType: 'form', entityId: idPart || 'all' };
	return { entityType: head, entityId: idPart || pathname };
}

export const handle: Handle = async ({ event, resolve }) => {
	event.locals.env = event.platform!.env;
	const { request, url } = event;
	const hasBearer = /^Bearer\s+\S+$/i.test(request.headers.get('Authorization') ?? '');

	// Every browser form posts to this site. Refuse cross-site posts on top of SameSite cookies.
	// Bearer-authenticated API/MCP requests do not rely on ambient cookies.
	if (request.method !== 'GET' && request.method !== 'HEAD' && !CROSS_ORIGIN_OK.test(url.pathname) && !hasBearer) {
		const origin = request.headers.get('Origin');
		const site = request.headers.get('Sec-Fetch-Site');
		if ((origin && origin !== url.origin) || (site && site !== 'same-origin' && site !== 'none')) {
			return new Response('Cross-site request refused.', { status: 403 });
		}
	}

	// Everything else needs a signed-in, active roster member (cookie session, personal Bearer token, or Badger Discord-linked token).
	if (!PUBLIC.some((p) => p.test(url.pathname))) {
		let viewer = null;
		if (hasBearer) {
			const badger = await badgerDiscordMember(event.locals.env, request);
			viewer = badger.isBadger ? (badger.member ? await loadViewer(event.locals.env.DB, badger.member) : null) : await bearerViewer(event);
		} else {
			viewer = await sessionViewer(event);
		}
		if (!viewer) {
			const meetMatch = /^\/meet\/(\d+)(\/|$)/.exec(url.pathname);
			const validMeetGuest = meetMatch ? await isPublicMeetAccess(event.locals.env, Number(meetMatch[1]), url.searchParams.get('k')) : false;
			if (!validMeetGuest) {
				if (hasBearer) return new Response('Unauthorized.', { status: 401 });
				if (request.method === 'GET' && isLinkPreviewBot(request.headers.get('User-Agent'))) {
					const preview = safePagePreview(url);
					return renderOgHtml({ ...preview, url: url.href });
				}
				if (request.method !== 'GET') redirect(302, '/login');
				redirect(302, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
			}
		} else {
			event.locals.viewer = viewer;
		}
		if (request.method === 'GET') {
			const p = url.pathname;
			if (p === '/inbox' || p.startsWith('/inbox/')) redirect(301, `/email${p.slice(6)}${url.search}`);
			if (p === '/files') redirect(301, '/handbook#archive');
			if (p === '/site') redirect(303, '/handbook');
			if (p === '/teams') redirect(303, '/');
			if (p.startsWith('/decisions/') && !/^\/decisions\/\d+$/.test(p)) redirect(301, '/handbook?tab=decisions');
		}
	}

	const isMutation =
		request.method !== 'GET' &&
		request.method !== 'HEAD' &&
		request.method !== 'OPTIONS' &&
		!!event.locals.viewer &&
		!SKIP_GENERIC_HISTORY.test(url.pathname);
	const payloadPromise = isMutation ? captureSafeMutationPayload(request, url.pathname) : null;

	const response = await resolve(event);
	if (response.status === 101) return response;
	// Only rebuild the static website when a POST hits a route that can change public content.
	if (request.method === 'POST' && response.status < 400 && !CROSS_ORIGIN_OK.test(url.pathname) && WEBSITE_AFFECTING_POST.test(url.pathname) && !SKIP_WEBSITE_REBUILD.test(url.pathname)) {
		event.platform?.ctx.waitUntil(rebuildWebsiteQuietly(event.locals.env));
	}
	// Universal edit history safety net across the Hub (meetings, tasks, teams, people, files, forms, settings).
	if (isMutation && response.status < 400) {
		const viewer = event.locals.viewer;
		const { entityType, entityId } = classifyPath(url.pathname);
		const actionKey = url.search.startsWith('?/') ? url.search.slice(2).split('&')[0] : request.method.toLowerCase();
		event.platform?.ctx.waitUntil(
			(async () => {
				const after = payloadPromise ? await payloadPromise : undefined;
				await recordEdit(event.locals.env.DB, {
					entityType,
					entityId,
					action: actionKey,
					summary: `${request.method} ${url.pathname}${url.search.startsWith('?/') ? url.search.split('&')[0] : ''}`,
					after,
					editor: viewer,
					mergeMinutes: SAVES_AS_YOU_TYPE.test(url.pathname) ? 30 : undefined
				});
			})()
		);
	}
	try {
		response.headers.set('X-Frame-Options', 'DENY');
		response.headers.set('Referrer-Policy', 'same-origin');
		response.headers.set('X-Content-Type-Options', 'nosniff');
		// The public website content and photos are public; keep their cache headers intact.
		if (url.pathname === '/api/site') response.headers.set('Cache-Control', 'public, max-age=15');
		else if (!url.pathname.startsWith('/api/site/photo/')) response.headers.set('Cache-Control', 'no-store');
	} catch {
		// Some responses (a proxied fetch) have fixed headers.
	}
	return response;
};

export const handleError: HandleServerError = ({ error, event, status }) => {
	if (status !== 404) console.error('[hub error]', event.url.pathname, error);
	const detail = error instanceof Error ? error.message : String(error ?? '');
	const isExecViewer = event.locals.viewer?.role === 'exec';
	return {
		message:
			status === 404
				? 'Not found'
				: isExecViewer && detail
					? `Something went wrong (${detail.slice(0, 180)}). Try reloading.`
					: 'Something went wrong. Try again, and tell an exec if it keeps happening.'
	};
};
