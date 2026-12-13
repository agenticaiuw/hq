import { formatTimeRange } from '../dates.ts';
import type { Env } from '../types.ts';
import { all, first, getMeta, setMeta } from './db.ts';
import { countGroupMembers } from './google-group.ts';
import { valuesFromSections } from './knowledge.ts';
import { nextTeamMeetings } from './meetings.ts';
import { hubTeams, sectionData, siteContent, withHubTeams } from './site.ts';

const WORKFLOW = 'https://api.github.com/repos/agenticaiuw/hq/actions/workflows/website.yml/dispatches';
const STAT_KEYS = { discord: 'live_stat_discord', discordAt: 'live_stat_discord_at', mailing: 'live_stat_mailing', mailingAt: 'live_stat_mailing_at' } as const;
const STAT_TTL = 6 * 60 * 60 * 1000, CLUB_TZ = 'America/Chicago';

export const boardPeople = (db: D1Database) =>
	all<{ id: number; name: string; title: string; linkedin: string }>(
		db,
		"SELECT id, name, COALESCE(title, '') AS title, TRIM(COALESCE(linkedin, '')) AS linkedin FROM members WHERE active = 1 AND role = 'exec' ORDER BY name"
	).catch(() =>
		all<{ id: number; name: string; title: string }>(db, "SELECT id, name, COALESCE(title, '') AS title FROM members WHERE active = 1 AND role = 'exec' ORDER BY name").then((rows) =>
			rows.map((r) => ({ ...r, linkedin: '' }))
		)
	);

export const projectTeamMemberCount = async (db: D1Database) =>
	(await first<{ n: number }>(db, "SELECT COUNT(DISTINCT tm.member_id) AS n FROM team_members tm JOIN members m ON m.id = tm.member_id JOIN teams t ON t.id = tm.team_id WHERE m.active = 1 AND t.archived = 0 AND t.kind = 'project'").catch(() => null))?.n ?? 0;

export async function distinctMajorsInfo(db: D1Database): Promise<{ count: number; sample: string[] }> {
	const rows = await all<{ major: string }>(db, "SELECT DISTINCT TRIM(m.major) AS major FROM team_members tm JOIN members m ON m.id = tm.member_id JOIN teams t ON t.id = tm.team_id WHERE m.active = 1 AND t.archived = 0 AND t.kind = 'project' AND TRIM(COALESCE(m.major, '')) != ''").catch(() => []);
	const singles = new Map<string, { label: string; count: number }>();
	for (const r of rows) {
		for (const raw of r.major.split(/\s*(?:\+|,|&|\/|\band\b)\s*/i)) {
			const clean = raw.replace(/\s*\([^)]*\)\s*/g, '').trim();
			if (clean.length < 3 || clean.length > 40) continue;
			const k = clean.toLowerCase(), prev = singles.get(k);
			singles.set(k, { label: prev?.label ?? clean, count: (prev?.count ?? 0) + 1 });
		}
	}
	return { count: singles.size, sample: [...singles.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).map((v) => v.label).slice(0, 12) };
}

export async function websitePhotos(db: D1Database, origin = 'https://hub.agenticaiuw.com') {
	const rows = await all<{ key: string; name: string; photo_group: string; taken_at: string; updated_at: string; website_team_id: number | null }>(
		db, "SELECT key, name, COALESCE(photo_group, '') AS photo_group, COALESCE(taken_at, '') AS taken_at, updated_at, website_team_id FROM club_files WHERE removed_at = '' AND show_on_website = 1 AND media_type LIKE 'image/%' ORDER BY COALESCE(NULLIF(taken_at, ''), updated_at) DESC, name COLLATE NOCASE LIMIT 48"
	).catch(() => []);
	const base = origin.replace(/\/+$/, '');
	return rows.map((r) => ({ key: r.key, url: `${base}/api/site/photo/${r.key}`, group: r.photo_group, teamId: r.website_team_id, takenAt: (r.taken_at || r.updated_at || '').slice(0, 10) }));
}

export async function publishedHubEvents(db: D1Database) {
	const rows = await all<{ title: string; kind: string; date: string; time: string; end_time: string; location: string; public_summary: string }>(
		db, "SELECT title, kind, date, time, end_time, location, COALESCE(public_summary, '') AS public_summary FROM meetings WHERE publish_website = 1 ORDER BY date ASC, time ASC LIMIT 40"
	).catch(() => []);
	return rows.map((r) => ({ date: r.date, dateEnd: '', time: r.time ? formatTimeRange(r.time, r.end_time) : '', kind: r.kind === 'event' ? 'Event' : 'Meeting', name: r.title, location: r.location, body: r.public_summary.trim() }));
}

export function discordInviteCode(href: string): string | null {
	try {
		const u = new URL(href.trim()), host = u.hostname.toLowerCase().replace(/^www\./, ''), parts = u.pathname.split('/').filter(Boolean);
		if (host === 'discord.gg' && parts[0]) return parts[0];
		if ((host === 'discord.com' || host === 'discordapp.com') && parts[0] === 'invite' && parts[1]) return parts[1];
	} catch {}
	return null;
}

export async function fetchDiscordMemberCount(db: D1Database, fetchImpl: typeof fetch = fetch): Promise<number | null> {
	const { social } = await clubBranding(db);
	const href = social.find(([name, h]) => name.toLowerCase() === 'discord' || !!discordInviteCode(h))?.[1];
	const code = href ? discordInviteCode(href) : null;
	if (!code) return null;
	const res = await fetchImpl(`https://discord.com/api/v10/invites/${encodeURIComponent(code)}?with_counts=true`, { headers: { 'user-agent': 'DiscordBot (https://agenticaiuw.com, 1.0)', accept: 'application/json' } });
	if (!res.ok) return (console.error('[stats] discord invite answered', res.status), null);
	const n = Number(((await res.json().catch(() => ({}))) as { approximate_member_count?: unknown }).approximate_member_count);
	return Number.isInteger(n) && n > 0 ? n : null;
}

const posInt = (raw: string | null) => { const n = Number(raw); return raw && Number.isInteger(n) && n > 0 ? n : 0; };

export async function syncCommunityStats(env: Env, opts: { force?: boolean; now?: number; fetchImpl?: typeof fetch } = {}) {
	const now = opts.now ?? Date.now();
	const [discordAt, mailingAt] = await Promise.all([getMeta(env.DB, STAT_KEYS.discordAt), getMeta(env.DB, STAT_KEYS.mailingAt)]);
	const stale = (at: string | null) => opts.force || !at || now - Date.parse(at) >= STAT_TTL || Number.isNaN(Date.parse(at));
	const [discord, mailing] = await Promise.all([
		stale(discordAt) ? fetchDiscordMemberCount(env.DB, opts.fetchImpl).catch((e) => (console.error('[stats] discord:', e), null)) : null,
		stale(mailingAt) ? countGroupMembers(env).catch((e) => (console.error('[stats] group:', e), null)) : null
	]);
	const nowIso = new Date(now).toISOString(), writes: Promise<unknown>[] = [];
	if (discord && discord > 0) writes.push(setMeta(env.DB, STAT_KEYS.discord, String(discord)), setMeta(env.DB, STAT_KEYS.discordAt, nowIso));
	if (mailing && mailing > 0) writes.push(setMeta(env.DB, STAT_KEYS.mailing, String(mailing)), setMeta(env.DB, STAT_KEYS.mailingAt, nowIso));
	if (writes.length) await Promise.all(writes);
	return { discord, mailing };
}

export const syncCommunityStatsQuietly = (env: Env) => syncCommunityStats(env).catch((err) => console.error('[stats]', err instanceof Error ? err.message : err));

export async function clubMeta(db: D1Database): Promise<{ name: string; university: string }> {
	const club = await sectionData(db, 'club').catch(() => null);
	return {
		name: (typeof club?.data.name === 'string' && club.data.name.trim()) || 'Agentic AI UW',
		university: (typeof club?.data.university === 'string' && club.data.university.trim()) || 'University of Wisconsin–Madison'
	};
}

export async function clubBranding(db: D1Database): Promise<{ name: string; university: string; social: [string, string][] }> {
	const [club, links] = await Promise.all([clubMeta(db), sectionData(db, 'links').catch(() => null)]);
	const social = (Array.isArray(links?.data.social) ? (links.data.social as Record<string, unknown>[]) : [])
		.map((s) => [String(s?.name ?? '').trim(), String(s?.href ?? '').trim()] as [string, string]).filter(([n, h]) => !!n && /^https?:\/\//i.test(h));
	return { ...club, social };
}

const kbBody = (db: D1Database, slug: string) =>
	first<{ title: string; body: string | null }>(db, "SELECT p.title, (SELECT v.body FROM kb_versions v WHERE v.page_id = p.id ORDER BY v.id DESC LIMIT 1) AS body FROM kb_pages p WHERE p.slug = ? AND p.removed_at = '' LIMIT 1", slug).catch(() => null);

async function whoWeAreFromKb(db: D1Database) {
	const row = await kbBody(db, 'what-we-are');
	if (!row?.body?.trim()) return { title: '', intro: [] as string[], sections: [] as { heading: string; paragraphs: string[] }[] };
	const intro: string[] = [], sections: { heading: string; paragraphs: string[] }[] = [];
	let cur: { heading: string; paragraphs: string[] } | null = null;
	for (const raw of row.body.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
		const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
		if (!lines.length) continue;
		if (/^##\s+/.test(lines[0])) {
			cur = { heading: lines[0].replace(/^##\s+/, '').trim(), paragraphs: [] };
			sections.push(cur);
			const rest = lines.slice(1).join(' ').trim();
			if (rest) cur.paragraphs.push(rest);
		} else (cur ? cur.paragraphs : intro).push(lines.join(' ').trim());
	}
	return { title: row.title.trim(), intro, sections };
}

async function hiveOverviewFromKb(db: D1Database): Promise<string[]> {
	const row = await kbBody(db, 'hive');
	return row?.body?.trim() ? row.body.replace(/\r\n?/g, '\n').split(/\n{2,}/).map((b) => b.split('\n').map((l) => l.trim()).filter(Boolean).join(' ')).filter(Boolean) : [];
}

export async function siteFeed(db: D1Database, origin = 'https://hub.agenticaiuw.com') {
	const [content, teams, board, advisors, execTeam, memberLinks, liveTeamCount, majorsInfo, rawDiscord, rawMailing, meetings, photos, hubEvents, whoWeAre, hiveOverview] = await Promise.all([
		siteContent(db), hubTeams(db), boardPeople(db),
		all<{ id: number; name: string; title: string; linkedin: string }>(db, "SELECT id, name, COALESCE(title, '') AS title, TRIM(COALESCE(linkedin, '')) AS linkedin FROM members WHERE active = 1 AND lower(COALESCE(title, '')) LIKE '%advisor%' ORDER BY name").catch(() => []),
		first<{ id: number; name: string; description: string }>(db, "SELECT id, name, COALESCE(description, '') AS description FROM teams WHERE kind = 'exec' AND archived = 0 ORDER BY id LIMIT 1").catch(() => null),
		all<{ name: string; linkedin: string }>(db, "SELECT name, TRIM(linkedin) AS linkedin FROM members WHERE active = 1 AND TRIM(COALESCE(linkedin, '')) != ''").catch(() => []),
		projectTeamMemberCount(db), distinctMajorsInfo(db), getMeta(db, STAT_KEYS.discord).catch(() => null), getMeta(db, STAT_KEYS.mailing).catch(() => null),
		nextTeamMeetings(db, CLUB_TZ).catch(() => new Map<number, string>()), websitePhotos(db, origin), publishedHubEvents(db), whoWeAreFromKb(db), hiveOverviewFromKb(db)
	]);
	const photosByTeam = new Map<number, string[]>();
	for (const p of photos) if (p.teamId) (photosByTeam.get(p.teamId) ?? photosByTeam.set(p.teamId, []).get(p.teamId)!).push(p.url);
	const withPeople = withHubTeams(content.sections.teams, teams);
	const teamItems = (withPeople.items as Record<string, unknown>[]).map((item) => {
		const tid = Number(item.team), meeting = meetings.get(tid), teamPhotos = photosByTeam.get(tid) ?? [];
		return { ...item, ...(meeting ? { meeting } : {}), ...(teamPhotos.length ? { photos: teamPhotos } : {}) };
	});
	const sections = content.sections;
	const liveStats: Record<string, number> = { team: liveTeamCount, discord: posInt(rawDiscord), mailing: posInt(rawMailing), majors: majorsInfo.count };
	if (Array.isArray(sections.stats?.items)) {
		const items = (sections.stats.items as Record<string, unknown>[]).map((it) => {
			const live = liveStats[String(it?.key ?? '').trim().toLowerCase()];
			return live > 0 ? { ...it, n: live, approx: false } : it;
		});
		if (majorsInfo.count > 0 && !items.some((it) => String(it?.key ?? '').trim().toLowerCase() === 'majors')) {
			items.push({ key: 'majors', n: majorsInfo.count, approx: false, label: 'majors across project team members', prose: 'majors across its project team members' });
		}
		sections.stats = { ...sections.stats, items };
	}
	const entries = teamItems as { team: number; k: string; short: string; heads: string[] }[];
	const boardMembers: Record<string, unknown>[] = ((sections.board.members ?? []) as Record<string, unknown>[]).flatMap((card) => {
		const person = board.find((p) => (card.member ? p.id === Number(card.member) : p.name === card.name));
		if (!person) return [];
		const headed = entries.filter((item) => item.heads.includes(person.name)), { member: _m, ...profile } = card;
		return [{
			...profile,
			name: person.name,
			title: person.title.trim() || String(profile.title ?? ''),
			linkedin: person.linkedin || String(profile.linkedin ?? ''),
			leads: headed.map((t) => t.short).join(' and '),
			subteam: headed[0]?.k ?? ''
		}];
	});
	for (const a of advisors) {
		if (boardMembers.some((m) => m.name === a.name)) continue;
		const slug = a.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
		boardMembers.push({ name: a.name, title: a.title.trim().toLowerCase() === 'advisor' ? 'Faculty Advisor' : a.title.trim() || 'Faculty Advisor', leads: '', subteam: '', linkedin: a.linkedin, officeHours: '', photo: slug ? `/images/board/${slug}.jpg` : '', blurb: '' });
	}
	sections.board = { ...sections.board, members: boardMembers };
	if (execTeam) {
		const execPhotos = photosByTeam.get(execTeam.id) ?? [];
		(teamItems as Record<string, unknown>[]).unshift({ k: 'exec', team: execTeam.id, name: execTeam.name, short: execTeam.name, line: execTeam.description, heads: boardMembers.length ? boardMembers.map((m) => String(m.name)) : board.map((p) => p.name), leads: [], goals: [], code: [], ...(execPhotos.length ? { photos: execPhotos } : {}) });
	}
	const linkedinByName: Record<string, string> = {}, liRe = /^https?:\/\/([a-z0-9-]+\.)?linkedin\.com\//i;
	for (const r of memberLinks) if (liRe.test(r.linkedin)) linkedinByName[r.name] = r.linkedin;
	for (const bm of boardMembers) {
		const url = typeof bm.linkedin === 'string' ? bm.linkedin.trim() : '', name = String(bm.name ?? '');
		if (url && liRe.test(url) && name && !linkedinByName[name]) linkedinByName[name] = url;
	}
	content.sections.teams = { ...withPeople, items: teamItems, linkedinByName };
	if (hubEvents.length) {
		const existing = Array.isArray(sections.events?.items) ? (sections.events.items as Record<string, unknown>[]) : [];
		const seen = new Set(existing.map((e) => `${String(e.date ?? '')}::${String(e.name ?? '').trim().toLowerCase()}`)), merged = [...existing];
		for (const ev of hubEvents) {
			const sig = `${ev.date}::${ev.name.trim().toLowerCase()}`;
			if (!seen.has(sig)) (seen.add(sig), merged.push(ev));
		}
		merged.sort((a, b) => String(a.date ?? '').localeCompare(String(b.date ?? '')));
		sections.events = { ...sections.events, items: merged };
	}
	const eventPhotos = photos.filter((p) => !p.teamId && p.group);
	if (eventPhotos.length && Array.isArray(sections.events?.items)) {
		const stop = new Set(['2026', '2027', 'fall', 'spring', 'winter', 'summer', 'club', 'meeting', 'event', 'student', 'organization', 'the', 'and', 'for']);
		const tokens = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w.length >= 3 && !stop.has(w));
		sections.events = {
			...sections.events,
			items: (sections.events.items as Record<string, unknown>[]).map((ev) => {
				const evToks = new Set(tokens(String(ev.name ?? '')));
				const matched = evToks.size ? eventPhotos.filter((p) => tokens(p.group).some((t) => evToks.has(t))).map((p) => p.url) : [];
				return matched.length ? { ...ev, photos: matched } : ev;
			})
		};
	}
	sections.photos = { items: photos };
	sections.majors = majorsInfo;
	sections.whoWeAre = whoWeAre;
	sections.project = { ...sections.project, description: hiveOverview };
	const clubMotto = String(sections.club?.motto ?? '').trim(), clubStatement = String(sections.club?.statement ?? '').trim();
	if (clubMotto || clubStatement) sections.vision = { ...sections.vision, ...(clubMotto ? { label: clubMotto } : {}), ...(clubStatement ? { text: clubStatement } : {}) };
	sections.join = { ...sections.join, lede: [sections.join.lede, sections.join.eligibility].filter(Boolean).join(' ') };
	return content;
}

export const liveValues = async (db: D1Database) => valuesFromSections((await siteFeed(db)).sections);

export async function rebuildWebsite(env: Env) {
	if (!env.GITHUB_DISPATCH_TOKEN) return;
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify((await siteFeed(env.DB)).sections))));
	const digest = [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
	if ((await getMeta(env.DB, 'website_rebuilt_for')) === digest) return;
	const res = await fetch(WORKFLOW, {
		method: 'POST',
		headers: { authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'agenticaiuw-hub', 'x-github-api-version': '2022-11-28' },
		body: JSON.stringify({ ref: 'main' })
	});
	if (!res.ok) throw new Error(`GitHub answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
	await setMeta(env.DB, 'website_rebuilt_for', digest);
}

export const rebuildWebsiteQuietly = (env: Env) => rebuildWebsite(env).catch((err) => console.error('[website]', err instanceof Error ? err.message : err));
