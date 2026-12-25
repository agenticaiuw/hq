/**
 * Site text comes from the member hub (hub.agenticaiuw.com/site), where execs edit it
 * with a full history. This turns the hub's sections into what the pages render:
 * placeholders like {{club}} filled in, the vision split into bold runs, and so on.
 * content.json is the hub's text as of the last build; scripts/snapshot-content.mjs saves it.
 */
import fallback from './content.json';

export type Sections = typeof fallback;

export type Run = { t: string; strong?: boolean; cite?: boolean };
export type ClubEvent = { date: string; dateEnd?: string; time?: string; kind: string; name: string; location?: string; body: string; photos: string[] };
export type RecurringSession = { name: string; kind: string; cadence: string; time?: string; location?: string; body: string };
export type ClubValue = { title: string; body: string };
export type Supporter = { name: string; role: string; body: string };
export type FaqItem = { q: string; a: string };
export type ClubPhoto = { key: string; url: string; group: string; takenAt?: string };
export type MajorsInfo = { count: number; sample: string[] };
export type WhoWeAreSection = { heading: string; paragraphs: string[] };
export type WhoWeAre = { title: string; intro: string[]; sections: WhoWeAreSection[] };
/** A team's people come from the hub's own team: its head (the exec on it) and its leads. */
export type TeamLead = { name: string; title: string };
/** A folder in the project's repository, linked on GitHub. */
export type CodeLink = { label: string; href: string };
/** `meeting` is the team's next meeting from the hub ("Sun, Dec 6, 12:00–4:00 PM · Room"); absent when none is coming. */
export type Team = { k: string; name: string; short: string; line: string; heads: string[]; leads: TeamLead[]; goals: string[]; code: CodeLink[]; photos: string[]; meeting?: string };
type RawTeam = Omit<Team, 'heads' | 'leads' | 'goals' | 'code' | 'photos'> & { heads?: string[]; leads?: TeamLead[]; lead?: string; goals?: string[]; code?: string[]; photos?: string[] };
const toTeam =
	(repo: string) =>
	(t: RawTeam): Team => ({
		k: t.k,
		name: t.name,
		short: t.short,
		line: t.line,
		heads: t.heads ?? (t.lead ? [t.lead] : []),
		leads: t.leads ?? [],
		goals: t.goals ?? [],
		photos: (t.photos ?? []).filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)).map(safeHref),
		...(t.meeting ? { meeting: t.meeting } : {}),
		code: (t.code ?? []).map((entry) => {
			if (/^https?:\/\//i.test(entry)) {
				const label = entry.replace(/^https?:\/\/(?:www\.)?(?:github\.com\/)?/i, '').replace(/\/+$/, '');
				return { label: label || entry, href: safeHref(entry) };
			}
			const path = entry.replace(/^\/+|\/+$/g, '');
			return { label: `${path}/`, href: repo ? `${repo.replace(/\/+$/, '')}/tree/main/${path}` : '#' };
		})
	});

export type Exec = { name: string; title: string; leads: string; subteam: string; linkedin: string; officeHours: string; photo?: string; blurb?: string };

/** "a, b and c". */
const andList = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/** Links from the hub are checked there too; this keeps anything odd off the page. */
export const safeHref = (href: string) => (/^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(href) ? href : '#');

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Lines of plain text joined with line breaks, as HTML. */
export const linesHtml = (s: string) => s.split('\n').map(escape).join('<br /> ');

/** **bold**, [text](link) and line breaks, as HTML. Everything else is escaped. */
export function richHtml(s: string) {
	return s
		.split('\n')
		.map((line) =>
			escape(line)
				.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
				.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text: string, href: string) => {
					const url = safeHref(href.replace(/&amp;/g, '&'));
					const external = /^https?:\/\//i.test(url);
					return `<a href="${escape(url)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${text}</a>`;
				})
		)
		.join('<br /> ');
}

/** The vision with its **bold** phrases and the [^1] source marker. */
export function visionRuns(text: string): Run[] {
	const runs: Run[] = [];
	for (const part of text.split(/(\*\*.+?\*\*|\[\^1\])/)) {
		if (!part) continue;
		if (part === '[^1]') {
			if (runs.length) runs[runs.length - 1].cite = true;
		} else if (part.startsWith('**') && part.endsWith('**') && part.length > 4) runs.push({ t: part.slice(2, -2), strong: true });
		else runs.push({ t: part });
	}
	return runs;
}

/** Replaces every string inside a value, keeping its shape. */
function mapStrings<T>(value: T, fn: (s: string) => string): T {
	if (typeof value === 'string') return fn(value) as T;
	if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn)) as T;
	if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)])) as T;
	return value;
}

const opt = (s: string | undefined) => (s ? s : undefined);

export function buildContent(input: Partial<Sections>) {
	// A section the hub didn't send falls back to the snapshot.
	const raw = { ...fallback, ...input } as Sections;

	const base: Record<string, string> = {
		club: raw.club.name,
		short_name: raw.club.shortName,
		university: raw.club.university,
		founded: String(raw.club.founded),
		motto: raw.club.motto,
		email: raw.links.email,
		vision_source: raw.vision.sourceHref
	};
	const tokens = (s: string, extra: Record<string, string> = {}) =>
		s.replace(/\{\{\s*([a-z_]+)(?::([^}]+))?\s*\}\}/gi, (m, name: string, arg?: string) => {
			const key = name.toLowerCase();
			if (key === 'stat' && arg) {
				const st = raw.stats.items.find((i) => i.key === arg.trim());
				return st ? String(st.n) : m;
			}
			if (key === 'social' && arg) {
				const so = raw.links.social.find((i) => i.name.toLowerCase() === arg.trim().toLowerCase());
				return so ? so.href : m;
			}
			return extra[key] ?? base[key] ?? m;
		});

	const visionText = tokens(raw.vision.text);
	/* The club's one-line summary (search results, AI briefing) is the vision itself. */
	base.summary = visionText.replace(/\*\*(.+?)\*\*/g, '$1').replace(/\[\^1\]/g, '');
	const all: Record<string, string> = {
		vision: base.summary,
		stats_sentence: andList(raw.stats.items.map((i) => `${i.approx ? 'nearly ' : ''}${i.n} ${i.prose}`)),
		teams_sentence: andList((raw.teams.items as RawTeam[]).map(toTeam('')).map((t) => (t.heads.length ? `${t.name} (headed by ${andList(t.heads)})` : t.name))),
		board_sentence: andList(raw.board.members.map((m) => `${m.name} (${m.title}, heads the ${m.leads} team)`))
	};
	const s = mapStrings(raw, (x) => tokens(x, all)) as Record<string, any>;

	const club = { ...s.club };
	const social = s.links.social.map((l: { name: string; href: string }) => ({ name: l.name, href: safeHref(l.href) }));
	const team = {
		heading: s.board.heading,
		members: s.board.members.map((m: Exec): Exec => ({ ...m, linkedin: safeHref(m.linkedin), officeHours: safeHref(m.officeHours), photo: opt(m.photo), blurb: opt(m.blurb) }))
	};
	const pages = { ...mapStrings(fallback.pages, (x) => tokens(x, all)), ...s.pages };
	const pressDate = new Date(`${s.press.date}T12:00:00Z`);
	const rawPhotos = Array.isArray(s.photos?.items) ? (s.photos.items as ClubPhoto[]) : [];
	const photos: ClubPhoto[] = rawPhotos
		.filter((p) => p && typeof p.url === 'string' && /^https?:\/\//i.test(p.url))
		.map((p) => ({ key: String(p.key ?? p.url), url: safeHref(p.url), group: String(p.group ?? ''), takenAt: opt(p.takenAt) }));
	const majors: MajorsInfo = {
		count: Number(s.majors?.count) || 0,
		sample: Array.isArray(s.majors?.sample) ? (s.majors.sample as string[]).filter(Boolean) : []
	};
	const decodeEntities = (txt: string) =>
		txt
			.replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
			.replace(/&#(\d+);?/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
			.replace(/&nbsp;/gi, ' ')
			.replace(/&quot;/gi, '"')
			.replace(/&apos;|&#39;/gi, "'")
			.replace(/&mdash;/gi, '—')
			.replace(/&ndash;/gi, '–')
			.replace(/&lt;/gi, '<')
			.replace(/&gt;/gi, '>')
			.replace(/&amp;/gi, '&');
	const isHtmlBlock = (txt: string) => /<\/?(?:p|h[1-6]|div|ul|ol|li|blockquote)\b/i.test(txt);
	const parseHtmlWho = (html: string): { intro: string[]; sections: WhoWeAreSection[] } => {
		const md = decodeEntities(
			html
				.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
				.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, _l, inner: string) => `\n\n## ${inner.replace(/<[^>]+>/g, '').trim()}\n\n`)
				.replace(/<br\s*\/?>/gi, '\n')
				.replace(/<\/(?:p|div|li|ul|ol|blockquote)>/gi, '\n\n')
				.replace(/<[^>]+>/g, '')
		).trim();
		const intro: string[] = [];
		const sections: WhoWeAreSection[] = [];
		let cur: WhoWeAreSection | null = null;
		for (const block of md.split(/\n{2,}/)) {
			const clean = block.replace(/\s+/g, ' ').trim();
			if (!clean) continue;
			if (/^##\s+/.test(clean)) {
				cur = { heading: clean.replace(/^##\s+/, '').trim(), paragraphs: [] };
				sections.push(cur);
			} else (cur ? cur.paragraphs : intro).push(clean);
		}
		return { intro, sections };
	};
	const cleanPlainParagraphs = (list: unknown): string[] => {
		if (!Array.isArray(list)) return [];
		const out: string[] = [];
		for (const item of list) {
			const raw = String(item ?? '').trim();
			if (!raw) continue;
			if (isHtmlBlock(raw)) {
				const parsed = parseHtmlWho(raw);
				out.push(...parsed.intro, ...parsed.sections.flatMap((sec) => sec.paragraphs));
			} else out.push(raw);
		}
		return out;
	};
	const rawWho = (s.whoWeAre ?? {}) as Partial<WhoWeAre>;
	const rawIntro = Array.isArray(rawWho.intro) ? rawWho.intro.map(String).filter(Boolean) : [];
	const rawSections: WhoWeAreSection[] = Array.isArray(rawWho.sections)
		? rawWho.sections
				.map((sec) => ({
					heading: String(sec?.heading ?? '').replace(/<[^>]+>/g, '').trim(),
					paragraphs: cleanPlainParagraphs(sec?.paragraphs)
				}))
				.filter((sec) => sec.heading && sec.paragraphs.length)
		: [];
	let whoIntro: string[] = [];
	let whoSections: WhoWeAreSection[] = [...rawSections];
	if (rawIntro.some(isHtmlBlock)) {
		for (const chunk of rawIntro) {
			if (isHtmlBlock(chunk)) {
				const parsed = parseHtmlWho(chunk);
				whoIntro.push(...parsed.intro);
				if (!rawSections.length) whoSections.push(...parsed.sections);
			} else whoIntro.push(chunk);
		}
	} else {
		whoIntro = rawIntro;
	}
	const whoWeAre: WhoWeAre = {
		title: String(rawWho.title ?? ''),
		intro: whoIntro,
		sections: whoSections.filter((sec) => sec.heading && sec.paragraphs.length)
	};

	return {
		club,
		vision: { label: s.vision.label.replace(/\*\*(.+?)\*\*/g, '$1'), labelRuns: visionRuns(s.vision.label), runs: visionRuns(visionText), text: all.vision, source: { label: s.vision.sourceLabel, href: safeHref(s.vision.sourceHref) } },
		stats: s.stats,
		press: {
			...s.press,
			href: safeHref(s.press.href),
			dateLabel: Number.isNaN(pressDate.getTime()) ? s.press.date : pressDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
		},
		reasons: {
			heading: s.reasons.heading,
			items: s.reasons.items.map((r: { title: string; body: string; linkLabel?: string; linkHref?: string }) => ({
				title: r.title,
				body: r.body,
				link: r.linkLabel && r.linkHref ? { label: r.linkLabel, href: safeHref(r.linkHref) } : undefined
			})),
			valuesHeading: String(s.reasons.valuesHeading ?? ''),
			values: (Array.isArray(s.reasons.values) ? s.reasons.values : []) as ClubValue[],
			nonprofitHeading: String(s.reasons.nonprofitHeading ?? ''),
			nonprofitBody: String(s.reasons.nonprofitBody ?? '')
		},
		photos: { items: photos },
		majors,
		whoWeAre,
		team,
		project: {
			...s.project,
			description: cleanPlainParagraphs(s.project?.description),
			repoHref: safeHref(s.project.repoHref)
		},
		work: {
			subteams: {
				...s.teams,
				items: (s.teams.items as RawTeam[]).map(toTeam(safeHref(s.project.repoHref))),
				linkedinByName: Object.fromEntries(
					Object.entries((s.teams.linkedinByName ?? {}) as Record<string, unknown>)
						.filter(([, v]) => typeof v === 'string' && /^https?:\/\//i.test(v))
						.map(([k, v]) => [k, safeHref(String(v))])
				)
			}
		},
		events: {
			...s.events,
			recurring: (Array.isArray(s.events.recurring) ? s.events.recurring : []).map(
				(r: RecurringSession): RecurringSession => ({
					name: r.name,
					kind: r.kind,
					cadence: r.cadence,
					time: opt(r.time),
					location: opt(r.location),
					body: r.body
				})
			),
			items: s.events.items.map(
				(e: Omit<ClubEvent, 'photos'> & { photos?: string[] }): ClubEvent => ({
					date: e.date,
					dateEnd: opt(e.dateEnd),
					time: opt(e.time),
					kind: e.kind,
					name: e.name,
					location: opt(e.location),
					body: e.body,
					photos: (e.photos ?? []).filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)).map(safeHref)
				})
			)
		},
		join: {
			...s.join,
			discordLabel: s.join.discordLabel ?? '',
			discordHref: safeHref(s.join.discordHref),
			faqHeading: String(s.join.faqHeading ?? ''),
			faq: (Array.isArray(s.join.faq) ? s.join.faq : []) as FaqItem[]
		},
		partners: {
			...s.partners,
			supportersHeading: String(s.partners.supportersHeading ?? ''),
			supporters: (Array.isArray(s.partners.supporters) ? s.partners.supporters : []) as Supporter[]
		},
		social,
		contact: { heading: s.links.contactHeading, lede: s.links.contactLede, email: s.links.email },
		newsletter: { heading: s.links.newsletterHeading, placeholder: s.links.newsletterPlaceholder, button: s.links.newsletterButton, done: s.links.newsletterDone, error: s.links.newsletterError },
		memberHub: { label: s.links.hubLabel, href: safeHref(s.links.hubHref), blurb: s.links.hubBlurb },
		/* A page the hub doesn't have text for yet uses the snapshot's. */
		pages,
		nav: [
			{ label: 'Home', id: 'home', href: '/', blurb: pages.home.blurb },
			{ label: s.project.title, id: 'hive', href: '/hive/', blurb: pages.hive.blurb },
			{ label: 'Teams', id: 'teams', href: '/teams/', blurb: pages.teams.blurb },
			{ label: 'Events', id: 'events', href: '/events/', blurb: pages.events.blurb },
			{ label: 'Partners', id: 'partners', href: '/partners/', blurb: pages.partners.blurb }
		]
	};
}

export type Site = ReturnType<typeof buildContent>;
