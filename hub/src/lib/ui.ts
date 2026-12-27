import { daysBetween, todayIn, weekday } from './dates.ts';
import type { Role, TaskRow } from './types.ts';

export const esc = (s: string) =>
	s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export const andList = (items: string[]) => (items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

export function fileKind(name: string): string {
	const ext = name.split('.').pop()?.toLowerCase() ?? '';
	if (['doc', 'docx'].includes(ext)) return 'Word document';
	if (['ppt', 'pptx'].includes(ext)) return 'PowerPoint';
	if (['xls', 'xlsx'].includes(ext)) return 'Excel spreadsheet';
	if (ext === 'pdf') return 'PDF';
	if (ext === 'txt') return 'Text file';
	if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'Image';
	if (['wav', 'mp3', 'ogg', 'flac', 'm4a'].includes(ext)) return 'Audio';
	return 'File';
}

export type PersonStats = { open: number; overdue: number; done: number; on_time: number; marked: number; attended: number; excused: number };
export type PersonTeamRole = { team_id: number; team_name: string; team_kind: 'exec' | 'project'; is_lead: number; title: string };
export type BoardPerson = PersonStats & {
	id: number; name: string; email: string; role: Role; title: string; major?: string; active: number; is_owner?: number;
	team_names: string | null; is_lead?: number; team_roles?: PersonTeamRole[];
};
export type GroupStats = Map<number, { total: number; done: number }>;
export type Named = { name: string; email?: string };

export const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : '—');
export const attendanceRate = (r: Pick<PersonStats, 'attended' | 'marked' | 'excused'>) => pct(r.attended, r.marked - r.excused);
export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

export const dueParts = (today: string, due: string) => [
	{ label: 'Overdue', bad: true, has: (date: string) => date < today },
	{ label: 'Due in the next 7 days', bad: false, has: (date: string) => date >= today && date <= due },
	{ label: 'Later', bad: false, has: (date: string) => date > due }
];

export function collapseTasks(tasks: TaskRow[], viewerId: number) {
	const byGroup = new Map<number, TaskRow[]>();
	for (const t of tasks) if (t.group_id) (byGroup.get(t.group_id) ?? byGroup.set(t.group_id, []).get(t.group_id)!).push(t);
	const out: { task: TaskRow; copies: TaskRow[] }[] = [];
	for (const t of tasks) {
		const copies = t.group_id ? byGroup.get(t.group_id)! : [t];
		if (copies.length < 2) out.push({ task: t, copies: [t] });
		else if (copies[0] === t) out.push({ task: copies.find((x) => x.assignee_id === viewerId) ?? t, copies });
	}
	return out;
}

export function netIds(people: Named[]) {
	const count = new Map<string, number>();
	for (const p of people) {
		const k = p.name.trim().toLowerCase();
		count.set(k, (count.get(k) ?? 0) + 1);
	}
	return (p: Named) => (p.email && (count.get(p.name.trim().toLowerCase()) ?? 0) > 1 ? p.email.split('@')[0] : '');
}

const fmtDate = (iso: string, timeZone: string, opts: Intl.DateTimeFormatOptions) =>
	new Intl.DateTimeFormat('en-US', { timeZone, ...opts }).format(new Date(iso)).replace(/,/g, '');

export function listDate(iso: string, timeZone: string, now = new Date()) {
	const day = todayIn(timeZone, new Date(iso)), today = todayIn(timeZone, now), ago = daysBetween(day, today);
	if (ago <= 0) return fmtDate(iso, timeZone, { hour: 'numeric', minute: '2-digit' });
	if (ago < 7) return fmtDate(iso, timeZone, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
	if (day.slice(0, 4) === today.slice(0, 4)) return fmtDate(iso, timeZone, { weekday: 'short', month: 'numeric', day: 'numeric' });
	return fmtDate(iso, timeZone, { year: 'numeric', month: 'numeric', day: 'numeric' });
}

export const fullDate = (iso: string, timeZone: string) =>
	fmtDate(iso, timeZone, { weekday: 'short', month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

export function dayGroup(iso: string, timeZone: string, now = new Date()) {
	const day = todayIn(timeZone, new Date(iso)), today = todayIn(timeZone, now), ago = daysBetween(day, today), week = weekday(today);
	if (ago <= 0) return 'Today';
	if (ago === 1) return 'Yesterday';
	if (ago <= week) return 'This week';
	if (ago <= week + 7) return 'Last week';
	if (ago <= week + 14) return 'Two weeks ago';
	if (ago <= week + 21) return 'Three weeks ago';
	const months = (Number(today.slice(0, 4)) - Number(day.slice(0, 4))) * 12 + Number(today.slice(5, 7)) - Number(day.slice(5, 7));
	return months <= 1 ? 'Last month' : 'Older';
}

export const avatarHue = (name: string) => {
	let h = 0;
	for (const c of name.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) % 360;
	return h;
};

export const sentEmailHref = (r: { id: number; thread_id: number | null }, showAuto: boolean, q = '') => {
	const p = new URLSearchParams();
	if (r.thread_id) (p.set('show', 'sent'), p.set('sent', String(r.id)));
	if (showAuto) p.set('auto', '1');
	if (q) p.set('q', q);
	return r.thread_id ? `/email/${r.thread_id}?${p}` : `/email/sent/${r.id}${p.size ? `?${p}` : ''}`;
};

const TEAM_TONES: Record<string, string> = {
	'exec board': 'exec',
	'all leads': 'all-leads',
	'club event': 'event',
	hardware: 't-orange',
	cloud: 't-sky',
	automation: 't-teal',
	research: 't-indigo',
	'product design': 't-rose',
	business: 't-green'
};
const FALLBACK_TONES = ['t-sky', 't-teal', 't-indigo', 't-orange', 't-rose', 't-green', 'all-leads'];

export function teamTone(name: string, kind?: string): string {
	if (kind === 'exec') return 'exec';
	if (kind === 'all_leads') return 'all-leads';
	if (kind === 'event') return 'event';
	const key = name.trim().toLowerCase();
	if (TEAM_TONES[key]) return TEAM_TONES[key];
	let h = 0;
	for (const c of key) h = (h * 31 + c.charCodeAt(0)) % 997;
	return FALLBACK_TONES[h % FALLBACK_TONES.length];
}

export function splitTitles(raw?: string | null): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const part of String(raw ?? '').split(/[,\n]+/)) {
		const clean = part.trim();
		const key = clean.toLowerCase();
		if (clean && !seen.has(key)) {
			seen.add(key);
			out.push(clean);
		}
	}
	return out;
}

export function personTitles(clubTitle?: string | null, roles: PersonTeamRole[] = []): string[] {
	const out = splitTitles(clubTitle);
	const seen = new Set(out.map((t) => t.toLowerCase()));
	const projectRoles = roles.filter((r) => r.team_kind !== 'exec');
	for (const tr of roles) {
		for (const t of splitTitles(tr.title)) {
			const key = t.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(projectRoles.length > 1 && tr.team_kind !== 'exec' ? `${t} (${tr.team_name})` : t);
		}
	}
	return out;
}

export const OUTREACH_LABEL = 'Outreach/Grants';
export const OUTREACH_SCOPES = ['UW', 'External'] as const;
export const OUTREACH_TYPES_BY_SCOPE: Record<'UW' | 'External', readonly string[]> = {
	UW: ['Grant', 'Office / Dept', 'Club', 'Person'],
	External: ['Company', 'Grant', 'Club', 'Person']
};
const PRIORITY_STATUSES = new Set(['confirmed', 'approved', 'applied', 'in progress', 'waiting', 'denied', 'redirected', 'no response', 'met', 'partial', 'mixed']);
export function isPriorityOutreach(r: { priority?: string; kind?: string; amount?: string; outcome?: string; status?: string }, hasActivity: boolean) {
	if (r.priority === 'Focus') return true;
	if (r.priority === 'Archive') return false;
	return (
		(r.kind ?? '').toLowerCase() === 'grant' ||
		!!(r.amount ?? '').trim() ||
		!!(r.outcome ?? '').trim() ||
		hasActivity ||
		PRIORITY_STATUSES.has((r.status ?? '').toLowerCase())
	);
}
export function outreachStatusTone(s: string) {
	const v = (s ?? '').toLowerCase();
	if (/partial|mixed|wait|redirect|no response/.test(v)) return 'warn';
	if (/confirm|approv|won|funded/.test(v)) return 'good';
	if (/denied|said no|reject/.test(v)) return 'bad';
	return /applied|progress|met/.test(v) ? 'blue' : '';
}

export const surveyPath = '/forms/club-needs';
export const surveyArchiveKey = '70dacb27-c06f-45c5-8afe-1d3eceb260df';
export type SurveyQuestion = { id: string; label: string; long?: boolean; required?: boolean };
export type ClubNeedsForm = { title: string; description: string; questions: SurveyQuestion[] };
export type Answers = Record<string, string>;
export const DEFAULT_CLUB_NEEDS_TITLE = 'Club Needs Survey';
export const DEFAULT_CLUB_NEEDS_DESCRIPTION = 'Tell the club what tools and support you need. Execs and the Business team can review your answers.';
export const defaultQuestions: SurveyQuestion[] = [
	{ id: 'hours', label: 'How many hours a week do you plan to spend on software development in the club?', long: false, required: true },
	{ id: 'plan', label: 'What AI plan are you currently on?', long: false, required: true },
	{ id: 'enough', label: 'Is your current plan enough for your development work in the club?', long: false, required: true },
	{ id: 'team', label: 'What team are you on?', long: false, required: true },
	{ id: 'examples', label: 'Give us some examples of how you use your coding subscriptions.', long: true, required: true },
	{ id: 'needs', label: 'What other needs can the club help with?', long: true, required: true }
];
export const responseHref = (member: number) => `${surveyPath}?response=${member}`;

const baBs = (names: string[]) => names.flatMap((n) => [`${n}, BA`, `${n}, BS`]);
const bs = (names: string[]) => names.map((n) => `${n}, BS`);
const bba = (names: string[]) => names.map((n) => `${n}, BBA`);

export const MAJORS: readonly string[] = [
	...bs([
		'Agricultural and Applied Economics', 'Agricultural Business Management', 'Agroecology', 'Agronomy', 'Horticulture', 'Plant Science and Technology',
		'Animal and Veterinary Biosciences', 'Animal Sciences', 'Dairy and Food Animal Management', 'Dairy Science', 'Biochemistry', 'Biological Systems Engineering',
		'Biology', 'Microbiology', 'Community and Environmental Sociology', 'Entomology', 'Global Health', 'Environmental Sciences', 'Soil Science', 'Food Science',
		'Forest Science', 'Wildlife Ecology', 'Genetics and Genomics', 'Life Sciences Communication', 'Nutritional Sciences', 'Plant Pathology',
		'Civil Engineering', 'Environmental Engineering', 'Geological Engineering', 'Biomedical Engineering', 'Chemical Engineering', 'Computer Engineering',
		'Electrical Engineering', 'Industrial Engineering', 'Engineering Physics', 'Nuclear Engineering', 'Engineering Mechanics', 'Mechanical Engineering',
		'Aerospace Engineering', 'Materials Science and Engineering', 'Art Education', 'Art', 'Health Promotion and Health Equity', 'Kinesiology',
		'Physical Education', 'Dance', 'Rehabilitation Psychology', 'Special Education', 'Educational Policy Studies', 'Theatre and Drama',
		'Community and Organizational Development', 'Consumer Behavior and Marketplace Studies', 'Consumer Finance and Financial Planning',
		'Consumer Marketplace Studies', 'Personal Finance', 'Design, Innovation, and Society', 'Interior Architecture', 'Textiles and Fashion Design',
		'Human Development and Family Studies', 'Pharmaceutical Sciences', 'Pharmacology and Toxicology'
	]).map((m) => (['Biochemistry, BS', 'Biology, BS', 'Microbiology, BS', 'Environmental Sciences, BS'].includes(m) ? `${m} (CALS)` : m)),
	'Nutritional Sciences, BS Nutrition and Dietetics', 'Naval Science, BNS', 'Social Work, BSW', 'Applied Mathematics, Engineering, and Physics, BS AMEP',
	'Applied Social Science, BLS', 'Biochemistry, BA (L&S)', 'Biochemistry, BS (L&S)', 'Microbiology, BA (L&S)', 'Microbiology, BS (L&S)',
	'Environmental Sciences, BA (L&S)', 'Environmental Sciences, BS (L&S)', 'Biology, BA (L&S)', 'Biology, BS (L&S)',
	'Journalism, JBA', 'Journalism, JBS', 'Environmental Studies Major', 'Landscape Architecture, BLA', 'Music: Education, BM', 'Music: Performance, BM',
	'Art, BFA', 'Dance, BFA', 'Communication Sciences and Disorders, BSE', 'Elementary Education, BSE', 'Elementary Education and Special Education, BSE',
	'Nursing, BSN', 'Nursing, BSN (Accelerated Program)', 'Nursing, BSN (Collaborative Program)',
	...baBs([
		'African American Studies', 'African Cultural Studies', 'International Studies', 'Latin American, Caribbean, and Iberian Studies', 'Social Welfare',
		'Anthropology', 'Mathematics', 'Sociology', 'Art History', 'Asian Languages and Cultures', 'Chinese', 'Japanese', 'Korean Language and Culture',
		'Astronomy–Physics', 'Atmospheric and Oceanic Sciences', 'Molecular and Cell Biology', 'Neurobiology', 'Zoology', 'Botany', 'Conservation Biology',
		'Portuguese', 'Spanish', 'Cartography and Geographic Information Systems', 'Geography', 'Chemistry', 'Chicanx/e and Latinx/e Studies',
		'Classical Humanities', 'Classics', 'Latin', 'Communication Arts', 'Communication Sciences and Disorders', 'Computer Sciences', 'Legal Studies',
		'Data Science', 'Statistics', 'German', 'Polish', 'Russian', 'Scandinavian Studies', 'Economics', 'English', 'French', 'Italian',
		"Gender and Women's Studies", 'Geology and Geophysics', 'Public Policy', 'History', 'Information Science', 'Landscape and Urban Studies',
		'Jewish Studies', 'Linguistics', 'Music', 'Philosophy', 'Physics', 'Political Science', 'Psychology', 'Religious Studies'
	]),
	...bba([
		'Business: Accounting', 'Business Administration: Human Resources', 'Business Administration: Management', 'Business: Entrepreneurship',
		'Business: Human Resource Management', 'Business: Management and Human Resources', 'Business: Management', 'Business Administration: Marketing',
		'Business: Marketing', 'Business: Actuarial Science', 'Business: Risk Management and Insurance', 'Business: Finance, Investment, and Banking',
		'Business: Information Systems', 'Business: Operations and Technology Management', 'Business: Supply Chain Management',
		'Business: International Business', 'Business: Real Estate and Urban Land Economics'
	])
];


export const FLASH: Record<string, string> = {
	'inbox-sent': 'Reply sent.', 'inbox-sent-done': 'Reply sent, and the conversation is marked done.', 'inbox-email-sent': 'Email sent.',
	'inbox-done': 'Marked done. It comes back to Open if they write again.', 'inbox-forwarded': 'Forwarded.',
	'inbox-forwarded-done': 'Forwarded, and the conversation is marked done.', 'inbox-scheduled': 'Scheduled. It sends at the time you picked.',
	'inbox-scheduled-done': 'Scheduled, and the conversation is marked done.', 'inbox-canceled': 'Scheduled email canceled.',
	saved: 'Saved.', 'update-saved': 'Update saved.', created: 'Created.',
	scheduled: 'Scheduled. The repeats are on the Meetings page, each with its own notes and attendance.',
	emailed: 'Created, and everyone on it was emailed.', 'scheduled-emailed': 'Scheduled, and everyone on it was emailed. The repeats are on the Meetings page.',
	'saved-emailed': 'Saved, and people were emailed about the change.', announced: 'Everyone on it was emailed.',
	done: 'Marked done. Reminders for it have stopped.', reopened: 'Reopened.', dropped: 'Dropped. No more reminders for it.',
	commented: 'Comment added.', reminded: 'Reminder emailed to everyone who hasn’t finished it.',
	assigned: 'Assigned. Everyone on it was emailed.', 'assigned-self': 'Assigned to you.',
	'tasks-created': 'Tasks created. Each person got one email listing their new tasks.',
	removed: 'Taken off the task. Their reminders have stopped.', attendance: 'Attendance saved.', deleted: 'Deleted.',
	'contacts-updated': 'Selected entries updated.', 'contacts-deleted': 'Selected entries deleted.',
	canceled: 'Canceled, and everyone on it was emailed.', imported: 'Roster updated.',
	reminders: 'Reminder run finished. See the log below.', digest: 'Digest sent to execs.',
	test: 'Test email sent. Check the log below.', invited: 'Sign-in invites sent. See the log below.',
	'site-saved': 'Saved. The website shows it within a minute.', 'site-unchanged': 'Nothing changed, so no new version was saved.',
	restored: 'Restored. That version is live again, and the text it replaced stays in the history.',
	uploaded: 'Uploaded.', 'file-removed': 'Removed. Execs can put it back from Removed files.', 'file-restored': 'Put back.',
	'page-removed': 'Page removed. Execs can put it back from Removed pages at the bottom of the Handbook.', 'page-restored': 'Page put back.',
	'iphone-ready': 'Your iPhone is already registered! Tap Install Hive below.',
	'iphone-building': 'iPhone registered! A signed Hive build is running (~20 minutes). Leave this page open or come back shortly to install.',
	'discord-posted': 'Published and mirrored to Discord.',
	'discord-synced': 'Discord roles synced.',
	'discord-archive-started': 'Discord server history backfill started.',
	'github-synced': 'GitHub org, code, and PRs synced.'
};

export const ERRORS: Record<string, string> = {
	'inbox-address': 'Check the To, Cc and Bcc addresses. Separate them with commas.', 'inbox-when': 'Pick a send time later than now and within a year.',
	'inbox-subject': 'Add a subject.', 'inbox-message': 'Write the message first.', 'inbox-empty': 'Write the reply first.',
	'inbox-files': 'The files together have to be under 18 MB.', 'inbox-failed': 'The reply didn’t send. It’s saved below with the reason; try again.',
	'inbox-partial': 'Sent to some recipients, while others failed. Check the message below for details.',
	'inbox-email-failed': 'The email didn’t send. It’s saved below with the reason; try again.',
	reason: 'Add a reason for canceling. It goes in the email to everyone.', 'reason-change': 'Add a reason for the new date or time. It goes in the email to everyone.',
	summary: 'Enter a summary contribution of 1 to 10000 characters.', duration: 'Enter a duration from 1 to 1440 whole minutes.',
	missing: 'Fill in the required fields.', 'contacts-none': 'Select at least one entry first.', hours: 'Enter a number from 0 to 168.',
	stale: 'This item changed. Review the latest version and try again.', file: 'Choose a supported file up to 32 MiB.',
	'library-file': 'Choose PDF, Word, PowerPoint, Excel, text, image or audio files, up to 32 MiB at a time.',
	'file-space': 'The attachment storage limit has been reached.', link: 'Use valid HTTPS links.', 'library-link': 'Enter a valid HTTP or HTTPS link.',
	cal: 'Use an HTTPS link on cal.com.', selection: 'Choose active people and subteams on this team.', assignment: 'Choose at least one person or subteam.',
	team: 'Pick at least one team, or Whole club.', date: 'Use a valid date.', until: 'Pick an end date for the repeats that comes after the first date.',
	time: 'The end time should be after the start time.', email: 'That email address looks wrong.', exists: 'Someone with that email is already on the roster.',
	github: 'That GitHub username looks wrong. Use letters, numbers and dashes.', forbidden: "You don't have permission to do that.",
	unreminded: "The reminder didn't go out. Try again in a minute.", unsent: "It's saved, but the email to everyone didn't go out. They'll still get the usual reminder before it.",
	self: "You can't remove your own exec access.", owner: 'Only the site owner can change that.',
	last: "They're the only one on it. Reassign the task to someone else, or drop it.", partial: 'Some of the tasks were created, but not all. Check the list below.',
	'iphone-udid': 'That does not look like a valid iPhone UDID.', 'iphone-expired': 'That registration profile expired. Tap Register this iPhone to try again.',
	'iphone-limit': 'You already reached the per-member limit of 5 registered iPhones. Ask an exec if you need another.',
	'iphone-cap': 'The club reached Apple’s 100-iPhone annual limit. Ask an exec.',
	'iphone-token': 'iPhone registration is not configured on the Hub yet (missing GitHub dispatch token). Tell an exec.',
	'iphone-dispatch': 'Could not start the signed iPhone build on GitHub. Tell an exec.',
	'discord-failed': 'Saved in The Hub, but posting to Discord failed. Check your Discord webhook in Settings.',
	'sync-failed': 'Sync failed. Check the status in Settings.'
};
