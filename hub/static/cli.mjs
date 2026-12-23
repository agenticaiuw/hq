#!/usr/bin/env node
// Agentic AI UW Hub CLI — zero-dependency Node 18+ client for https://hub.agenticaiuw.com.
// Install: curl -fsSL https://hub.agenticaiuw.com/cli.mjs -o ~/.local/bin/hub && chmod +x ~/.local/bin/hub
// Sign in: hub login   (or set HUB_TOKEN=<token> from https://hub.agenticaiuw.com/connect)

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const DEFAULT_URL = 'https://hub.agenticaiuw.com';
const CONFIG_PATH = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'agenticaiuw-hub', 'config.json');

function loadConfig() {
	try {
		if (existsSync(CONFIG_PATH)) return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
	} catch {}
	return {};
}

function saveConfig(cfg) {
	mkdirSync(dirname(CONFIG_PATH), { recursive: true });
	writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
	try {
		chmodSync(CONFIG_PATH, 0o600);
	} catch {}
}

function getBaseUrl() {
	return (process.env.HUB_URL || loadConfig().url || DEFAULT_URL).replace(/\/+$/, '');
}

function getToken() {
	return process.env.HUB_TOKEN || loadConfig().token || '';
}

function die(msg, code = 1) {
	console.error(msg);
	process.exit(code);
}

async function ask(prompt) {
	const rl = createInterface({ input: stdin, output: stdout });
	try {
		return (await rl.question(prompt)).trim();
	} finally {
		rl.close();
	}
}

async function mcpRequest(method, params = {}) {
	const token = getToken();
	if (!token) die('Not signed in. Run `hub login` or set HUB_TOKEN (from https://hub.agenticaiuw.com/connect).');
	const res = await fetch(`${getBaseUrl()}/mcp`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
			Accept: 'application/json'
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
	});
	const data = await res.json().catch(() => null);
	if (res.status === 401) die('Session expired or invalid. Run `hub login` again.');
	if (!res.ok || !data) die(`Request failed (${res.status}).`);
	if (data.error) die(`Error: ${data.error.message}`);
	return data.result;
}

async function callTool(name, args = {}) {
	const result = await mcpRequest('tools/call', { name, arguments: args });
	const text = result?.content?.[0]?.text ?? '';
	if (result?.isError) die(text || 'Tool error.');
	if (result?.structuredContent !== undefined) return result.structuredContent;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function parseFlags(argv) {
	const pos = [];
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--') {
			pos.push(...argv.slice(i + 1));
			break;
		}
		if (a.startsWith('--')) {
			const eq = a.indexOf('=');
			if (eq !== -1) {
				flags[a.slice(2, eq)] = a.slice(eq + 1);
			} else {
				const key = a.slice(2);
				const next = argv[i + 1];
				if (next !== undefined && !next.startsWith('--')) {
					flags[key] = next;
					i++;
				} else {
					flags[key] = true;
				}
			}
		} else {
			pos.push(a);
		}
	}
	return { pos, flags };
}

function printOut(data, asJson) {
	if (asJson || typeof data === 'string') {
		console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
		return;
	}
	console.log(JSON.stringify(data, null, 2));
}

function usage() {
	console.log(`Agentic AI UW Hub CLI (${getBaseUrl()})

Auth:
  hub login [--email <addr>]       Sign in with a 6-digit email code
  hub logout                       Sign out and revoke the saved token
  hub whoami                       Show your profile, role, and teams
  hub mcp-config                   Print MCP client JSON config for your account

Shortcuts:
  hub availability <hours>         Set weekly available hours (or "" to clear)
  hub tasks [--all] [--status open|done|dropped|all] [--team <id>] [--q <text>]
  hub task new --title <text> --due <YYYY-MM-DD> [--time <HH:MM>] [--details <text>] [--team <id>]
  hub task done <id> | open <id> | drop <id>
  hub task comment <id> <text>
  hub task remind <id> <message>
  hub meetings [--days <n>] [--back <n>]
  hub meeting <id> | check-in <id> | announce <id>
  hub teams
  hub team <id>
  hub people [--q <text>]
  hub kb [slug]
  hub kb new --title <text> [--slides] [--team <id>] [--area <name>] [--execs]
  hub slides <slug|meeting_id>
  hub slides add <slug|meeting_id> --title <text> [--kind title|article|image|video|embed] [--subtitle <text>] [--url <url>]
  hub slides delete <slug|meeting_id> <slide_id>
  hub announcements [--team <id>]
  hub announcement new --title <text> --body <text> [--team <id>] [--discord] [--pin]
  hub announcement <id> | discord <id>
  hub comment <decision|kb|announcement> <id> <text>
  hub discord [--channel <id>] [--q <text>]
  hub github [repos|commits|files|read|prs] [--repo <owner/repo>] [--path <file>] [--q <text>]
  hub sync discord [--dry-run] | discord-archive [--force] | github
  hub contacts [--q <text>] [--status <s>] [--kind <k>]
  hub contacts update --ids 1,2 --field status --value "Reached out"
  hub contacts delete 1 2 3
  hub inbox [thread_id] [--done]
  hub inbox done <id> | reopen <id> | unread <id>
  hub send --to <emails> --subject <text> --text <body> [--cc <emails>] [--bcc <emails>]

All Hub actions (MCP + direct POST):
  hub tools                        List every MCP tool available to your account
  hub call <tool> [json] [--key val ...]
  hub post <path> [json] [--key val ...]  POST directly to any Hub route action

Options:
  --json                           Print raw JSON output
  HUB_URL / HUB_TOKEN              Override Hub URL or bearer token`);
}

async function cmdLogin(flags) {
	const base = getBaseUrl();
	const email = typeof flags.email === 'string' ? flags.email.trim() : await ask('Club email: ');
	if (!email) die('Email is required.');
	const codeRes = await fetch(`${base}/api/app/code`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ email })
	});
	const codeData = await codeRes.json().catch(() => ({}));
	if (!codeRes.ok) die(codeData.error || `Could not send code (${codeRes.status}).`);
	if (codeData.dev_code) console.log(`Dev code: ${codeData.dev_code}`);
	else console.log(`Sent a 6-digit sign-in code to ${email}.`);

	const code = await ask('6-digit code: ');
	const sessRes = await fetch(`${base}/api/app/session`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ email, code })
	});
	const sess = await sessRes.json().catch(() => ({}));
	if (!sessRes.ok || !sess.token) die(sess.error || `Sign-in failed (${sessRes.status}).`);
	saveConfig({ url: base, token: sess.token, expires_at: sess.expires_at, email: sess.member?.email || email });
	console.log(`Signed in as ${sess.member?.name || email} (${sess.member?.role || 'member'}). Saved to ${CONFIG_PATH}.`);
}

async function cmdLogout() {
	const token = getToken();
	if (token) {
		await fetch(`${getBaseUrl()}/api/app/logout`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}` }
		}).catch(() => {});
	}
	if (existsSync(CONFIG_PATH)) rmSync(CONFIG_PATH);
	console.log('Signed out.');
}

async function main() {
	const { pos, flags } = parseFlags(process.argv.slice(2));
	const cmd = pos[0];
	const asJson = !!flags.json;
	if (!cmd || cmd === 'help' || flags.help || flags.h) {
		usage();
		return;
	}

	if (cmd === 'login') return cmdLogin(flags);
	if (cmd === 'logout') return cmdLogout();
	if (cmd === 'mcp-config') {
		const token = getToken() || '<YOUR_HUB_TOKEN>';
		console.log(
			JSON.stringify(
				{
					mcpServers: {
						'agenticaiuw-hub': {
							url: `${getBaseUrl()}/mcp`,
							headers: { Authorization: `Bearer ${token}` }
						}
					}
				},
				null,
				2
			)
		);
		return;
	}
	if (cmd === 'whoami') {
		const me = await callTool('me');
		if (asJson) return printOut(me, true);
		console.log(`${me.name} <${me.email}> (${me.role}${me.title ? ` · ${me.title}` : ''})`);
		console.log(`Teams: ${(me.teams || []).map((t) => `${t.name} (#${t.id})`).join(', ') || 'none'}`);
		console.log(`Open tasks: ${me.open_tasks}`);
		return;
	}
	if (cmd === 'tools') {
		const res = await mcpRequest('tools/list');
		if (asJson) return printOut(res.tools, true);
		for (const t of res.tools || []) console.log(`${t.name.padEnd(22)} ${t.description}`);
		return;
	}
	if (cmd === 'call') {
		const name = pos[1];
		if (!name) die('Usage: hub call <tool> [json] [--key val ...]');
		let args = {};
		if (pos[2]) {
			try {
				args = JSON.parse(pos[2]);
			} catch {
				die('Second argument must be valid JSON.');
			}
		}
		for (const [k, v] of Object.entries(flags)) {
			if (k === 'json') continue;
			args[k] = /^\d+$/.test(String(v)) ? Number(v) : v;
		}
		const res = await callTool(name, args);
		return printOut(res, true);
	}
	if (cmd === 'post') {
		const path = pos[1];
		if (!path || !path.startsWith('/')) die('Usage: hub post </path> [json] [--key val ...]');
		let fields = {};
		if (pos[2]) {
			try {
				fields = JSON.parse(pos[2]);
			} catch {
				die('Second argument must be valid JSON.');
			}
		}
		for (const [k, v] of Object.entries(flags)) {
			if (k === 'json') continue;
			fields[k] = v;
		}
		const res = await callTool('hub_post', { path, fields });
		return printOut(res, true);
	}
	if (cmd === 'availability') {
		const res = await callTool('set_availability', { hours: pos[1] ?? '' });
		return printOut(res, asJson);
	}
	if (cmd === 'tasks') {
		const res = await callTool('list_tasks', {
			scope: flags.all ? 'all' : 'mine',
			status: typeof flags.status === 'string' ? flags.status : 'open',
			...(flags.team ? { team_id: Number(flags.team) } : {}),
			...(typeof flags.q === 'string' ? { q: flags.q } : {})
		});
		if (asJson) return printOut(res, true);
		if (!res.tasks?.length) return console.log('No tasks.');
		for (const t of res.tasks) {
			console.log(`#${t.id}\t[${t.status}]\t${t.due_date}${t.due_time ? ' ' + t.due_time : ''}\t${t.title}${t.team ? ` (${t.team})` : ''}`);
		}
		return;
	}
	if (cmd === 'task') {
		const sub = pos[1];
		if (sub === 'new') {
			const res = await callTool('create_task', {
				title: flags.title,
				due_date: flags.due,
				...(flags.time ? { due_time: flags.time } : {}),
				...(flags.details ? { details: flags.details } : {}),
				...(flags.team ? { team_id: Number(flags.team) } : {}),
				...(flags.urgent ? { urgent: true } : {})
			});
			return printOut(res, asJson);
		}
		if (sub === 'done' || sub === 'open' || sub === 'drop') {
			const id = pos[2];
			if (!id) die(`Usage: hub task ${sub} <id>`);
			const res = await callTool('update_task_status', { id, status: sub === 'drop' ? 'dropped' : sub });
			return printOut(res, asJson);
		}
		if (sub === 'comment') {
			const id = Number(pos[2]);
			const comment = pos.slice(3).join(' ');
			if (!id || !comment) die('Usage: hub task comment <id> <text>');
			const res = await callTool('add_task_comment', { id, comment });
			return printOut(res, asJson);
		}
		if (sub === 'remind') {
			const id = Number(pos[2]);
			const message = pos.slice(3).join(' ');
			if (!id || !message) die('Usage: hub task remind <id> <message>');
			const res = await callTool('remind_task', { id, message });
			return printOut(res, asJson);
		}
		die('Usage: hub task <new|done|open|drop|comment|remind> ...');
	}
	if (cmd === 'meeting') {
		const sub = pos[1];
		if (sub === 'check-in') return printOut(await callTool('check_in_meeting', { id: Number(pos[2]) }), asJson);
		if (sub === 'announce') return printOut(await callTool('announce_meeting', { id: Number(pos[2]) }), asJson);
		if (/^\d+$/.test(sub || '')) return printOut(await callTool('get_meeting', { id: Number(sub) }), true);
		die('Usage: hub meeting <id|check-in <id>|announce <id>>');
	}
	if (cmd === 'meetings') {
		const res = await callTool('list_meetings', {
			...(flags.days ? { days_ahead: Number(flags.days) } : {}),
			...(flags.back ? { days_back: Number(flags.back) } : {})
		});
		if (asJson) return printOut(res, true);
		if (!res.meetings?.length) return console.log('No meetings.');
		for (const m of res.meetings) {
			console.log(`#${m.id}\t${m.date}${m.time ? ' ' + m.time : ''}\t${m.title}${m.location ? ` · ${m.location}` : ''}`);
		}
		return;
	}
	if (cmd === 'teams') {
		const res = await callTool('list_teams');
		if (asJson) return printOut(res, true);
		for (const t of res.teams || []) {
			console.log(`#${t.id}\t${t.name}${t.is_member ? ' (mine)' : ''}\t${t.members} members`);
		}
		return;
	}
	if (cmd === 'team') {
		const id = Number(pos[1]);
		if (!id) die('Usage: hub team <id>');
		const res = await callTool('get_team', { team_id: id });
		return printOut(res, asJson);
	}
	if (cmd === 'people') {
		const res = await callTool('list_people', typeof flags.q === 'string' ? { q: flags.q } : {});
		if (asJson) return printOut(res, true);
		for (const p of res.people || []) {
			console.log(`#${p.id}\t${p.name}${p.email ? ` <${p.email}>` : ''}${p.title ? ` · ${p.title}` : ''}`);
		}
		return;
	}
	if (cmd === 'kb') {
		const slug = pos[1];
		if (slug === 'new') {
			if (!flags.title) die('Usage: hub kb new --title <text> [--slides] [--team <id>] [--area <name>] [--execs]');
			const res = await callTool('create_knowledge_page', {
				title: String(flags.title),
				doc_kind: flags.slides ? 'slides' : 'doc',
				...(typeof flags.area === 'string' ? { area: flags.area } : {}),
				...(flags.team ? { team_id: Number(flags.team) } : {}),
				...(flags.execs ? { audience: 'execs' } : {})
			});
			return printOut(res, asJson);
		}
		if (!slug) {
			const res = await callTool('list_knowledge');
			if (asJson) return printOut(res, true);
			for (const p of res.pages || []) console.log(`${p.slug.padEnd(28)} ${p.title}${p.doc_kind === 'slides' ? ' [Slides]' : ''} (${p.section})`);
			return;
		}
		const res = await callTool('get_knowledge', { slug });
		if (asJson) return printOut(res, true);
		if (res.doc_kind === 'slides') {
			console.log(`# ${res.title} (${(res.slides || []).length} slides)`);
			for (const [i, sl] of (res.slides || []).entries()) console.log(`${i + 1}. [${sl.kind}] ${sl.title} (${sl.id})`);
			return;
		}
		console.log(`# ${res.title}\n\n${res.body}`);
		return;
	}
	if (cmd === 'slides') {
		const sub = pos[1];
		const targetArgs = (t) => (/^\d+$/.test(t || '') ? { meeting_id: Number(t) } : { slug: t });
		if (sub === 'add') {
			const target = pos[2];
			if (!target || !flags.title) die('Usage: hub slides add <slug|meeting_id> --title <text> [--kind title|article|image|video|embed] [--subtitle <text>] [--url <url>]');
			const res = await callTool('create_slide', {
				...targetArgs(target),
				title: String(flags.title),
				...(typeof flags.kind === 'string' ? { kind: flags.kind } : {}),
				...(typeof flags.subtitle === 'string' ? { subtitle: flags.subtitle } : {}),
				...(typeof flags.url === 'string' ? { source_url: flags.url } : {}),
				...(typeof flags.body === 'string' ? { body_html: flags.body } : {})
			});
			return printOut(res, asJson);
		}
		if (sub === 'delete') {
			const target = pos[2], id = pos[3];
			if (!target || !id) die('Usage: hub slides delete <slug|meeting_id> <slide_id>');
			return printOut(await callTool('delete_slide', { ...targetArgs(target), id }), asJson);
		}
		if (!sub) die('Usage: hub slides <slug|meeting_id>');
		const res = await callTool('list_slides', targetArgs(sub));
		if (asJson) return printOut(res, true);
		for (const [i, sl] of (res.slides || []).entries()) console.log(`${i + 1}. [${sl.kind}] ${sl.title} (${sl.id})`);
		return;
	}
	if (cmd === 'contacts') {
		const sub = pos[1];
		if (sub === 'update') {
			const ids = String(flags.ids || '').split(',').map(Number).filter((x) => x > 0);
			if (!ids.length || !flags.field) die('Usage: hub contacts update --ids 1,2 --field status --value "Reached out"');
			return printOut(await callTool('bulk_update_contacts', { ids, field: String(flags.field), value: typeof flags.value === 'string' ? flags.value : '' }), asJson);
		}
		if (sub === 'delete') {
			const ids = pos.slice(2).flatMap((x) => x.split(',')).map(Number).filter((x) => x > 0);
			if (!ids.length) die('Usage: hub contacts delete <id...>');
			return printOut(await callTool('bulk_delete_contacts', { ids }), asJson);
		}
		const res = await callTool('list_contacts', {
			...(typeof flags.q === 'string' ? { q: flags.q } : {}),
			...(typeof flags.status === 'string' ? { status: flags.status } : {}),
			...(typeof flags.kind === 'string' ? { kind: flags.kind } : {})
		});
		if (asJson) return printOut(res, true);
		if (!res.contacts?.length) return console.log('No contacts.');
		for (const c of res.contacts) {
			console.log(`#${c.id}\t${c.organization || c.name}\t${c.status || '—'}\t${c.email || ''}`);
		}
		return;
	}
	if (cmd === 'inbox' || cmd === 'email') {
		const sub = pos[1];
		if (sub === 'done' || sub === 'reopen' || sub === 'unread') {
			const tid = Number(pos[2]);
			if (!tid) die(`Usage: hub inbox ${sub} <thread_id>`);
			return printOut(await callTool('update_inbox_thread', { thread_id: tid, action: sub }), asJson);
		}
		if (sub && /^\d+$/.test(sub)) {
			const res = await callTool('get_inbox_thread', { thread_id: Number(sub) });
			return printOut(res, asJson);
		}
		const res = await callTool('list_inbox', { folder: flags.done ? 'done' : 'open' });
		if (asJson) return printOut(res, true);
		if (!res.threads?.length) return console.log('No threads.');
		for (const t of res.threads) {
			console.log(`#${t.id}\t${t.unread ? '*' : ' '}\t${t.who}\t${t.subject}`);
		}
		return;
	}
	if (cmd === 'send') {
		const res = await callTool('send_email', {
			...(typeof flags.to === 'string' ? { to: flags.to } : {}),
			...(typeof flags.cc === 'string' ? { cc: flags.cc } : {}),
			...(typeof flags.bcc === 'string' ? { bcc: flags.bcc } : {}),
			subject: flags.subject,
			text: flags.text
		});
		return printOut(res, asJson);
	}
	if (cmd === 'announcements') {
		const res = await callTool('list_announcements', flags.team ? { team_id: Number(flags.team) } : {});
		if (asJson) return printOut(res, true);
		if (!res.announcements?.length) return console.log('No announcements.');
		for (const a of res.announcements) console.log(`#${a.id}\t${a.team_name || 'Club'}\t${a.title}${a.discord_posted_at ? ' [Discord]' : ''}`);
		return;
	}
	if (cmd === 'announcement') {
		const sub = pos[1];
		if (sub === 'new') {
			if (!flags.title || !flags.body) die('Usage: hub announcement new --title <text> --body <text> [--team <id>] [--discord] [--pin]');
			return printOut(await callTool('create_announcement', {
				title: String(flags.title),
				body: String(flags.body),
				...(flags.team ? { team_id: Number(flags.team) } : {}),
				...(flags.pin ? { pinned: true } : {}),
				...(flags.discord ? { post_to_discord: true } : {})
			}), asJson);
		}
		if (sub === 'discord') {
			const id = Number(pos[2]);
			if (!id) die('Usage: hub announcement discord <id>');
			return printOut(await callTool('mirror_announcement_to_discord', { id }), asJson);
		}
		if (/^\d+$/.test(sub || '')) return printOut(await callTool('get_announcement', { id: Number(sub) }), true);
		die('Usage: hub announcement <new|discord <id>|<id>>');
	}
	if (cmd === 'comment') {
		const [entityType, entityId, ...rest] = pos.slice(1);
		const body = rest.join(' ');
		if (!['decision', 'kb', 'announcement'].includes(entityType || '') || !entityId || !body) {
			die('Usage: hub comment <decision|kb|announcement> <id> <text>');
		}
		return printOut(await callTool('add_comment', { entity_type: entityType, entity_id: entityId, body }), asJson);
	}
	if (cmd === 'discord') {
		const res = await callTool('search_discord_messages', {
			...(typeof flags.channel === 'string' ? { channel_id: flags.channel } : {}),
			...(typeof flags.q === 'string' ? { q: flags.q } : {})
		});
		if (asJson) return printOut(res, true);
		if (!res.messages?.length) return console.log('No synced Discord messages.');
		for (const m of res.messages) console.log(`[#${m.channel_name || m.channel_id}] ${m.author_name}: ${(m.content || '').replace(/\s+/g, ' ').slice(0, 120)}`);
		return;
	}
	if (cmd === 'github') {
		const sub = pos[1];
		if (sub === 'repos') {
			const res = await callTool('list_github_repos');
			if (asJson) return printOut(res, true);
			for (const r of res.repos || []) console.log(`${r.full_name}\t${r.language || '—'}\t${r.file_count || 0} files`);
			return;
		}
		if (sub === 'commits') {
			const res = await callTool('list_github_commits', { ...(typeof flags.repo === 'string' ? { repo: flags.repo } : {}) });
			if (asJson) return printOut(res, true);
			for (const c of res.commits || []) console.log(`${c.repo}@${c.sha.slice(0, 7)}\t${c.author_name || c.author_login}\t${c.message.split('\n')[0]}`);
			return;
		}
		if (sub === 'files') {
			const repo = typeof flags.repo === 'string' ? flags.repo : pos[2];
			if (!repo) die('Usage: hub github files --repo <owner/repo> [--q <text>]');
			const res = await callTool('list_github_files', { repo, ...(typeof flags.q === 'string' ? { q: flags.q } : {}) });
			if (asJson) return printOut(res, true);
			for (const f of res.files || []) console.log(f.path);
			return;
		}
		if (sub === 'read') {
			const repo = typeof flags.repo === 'string' ? flags.repo : pos[2];
			const path = typeof flags.path === 'string' ? flags.path : pos[3];
			if (!repo || !path) die('Usage: hub github read --repo <owner/repo> --path <file>');
			const res = await callTool('read_github_file', { repo, path });
			if (asJson) return printOut(res, true);
			console.log(res.content || '');
			return;
		}
		const res = await callTool('list_github_items', {
			...(typeof flags.repo === 'string' ? { repo: flags.repo } : {}),
			...(typeof flags.kind === 'string' ? { kind: flags.kind } : {}),
			...(typeof flags.q === 'string' ? { q: flags.q } : {})
		});
		if (asJson) return printOut(res, true);
		if (!res.items?.length) return console.log('No synced GitHub items.');
		for (const g of res.items) console.log(`${g.repo}#${g.number}\t[${g.kind}/${g.state}]\t${g.title}${g.author_login ? ` (@${g.author_login})` : ''}`);
		return;
	}
	if (cmd === 'sync') {
		const sub = pos[1];
		if (sub === 'discord') return printOut(await callTool('sync_discord_roles', { ...(flags['dry-run'] ? { dry_run: true } : {}), ...(flags.member ? { member_id: Number(flags.member) } : {}) }), asJson);
		if (sub === 'discord-archive') return printOut(await callTool('sync_discord_archive', { ...(flags.force ? { force: true } : {}), ...(flags.status ? { status_only: true } : {}) }), asJson);
		if (sub === 'github') return printOut(await callTool('sync_github_org', { ...(typeof flags.repo === 'string' ? { repo: flags.repo } : {}) }), asJson);
		die('Usage: hub sync <discord [--dry-run]|discord-archive [--force]|github>');
	}
	die(`Unknown command: ${cmd}. Run \`hub help\` for usage.`);
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
