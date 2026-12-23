<script lang="ts">
	import { onMount, tick } from 'svelte';
	import type { DecisionTargetOption } from '$lib/decisions';
	import { OUTREACH_LABEL } from '$lib/ui';
	import type { HubLinkItem } from '../../routes/(app)/hub-links/+server';
	import MemberSelect from './MemberSelect.svelte';
	import WhenInput from './WhenInput.svelte';

	type BuiltinCmd = { id: string; label: string; hint: string; badge: string; keywords: string[]; run: () => void };
	type Option = { type: 'cmd'; cmd: BuiltinCmd } | { type: 'link'; item: HubLinkItem } | { type: 'semantic'; q: string };

	let {
		global: isGlobal = false, open = false, query = '', meetingId = 0, meetingTitle = '', currentLine = '', teamId = 0,
		canCreateAction = false, actionPeople = [], defaultDue = '', decisionOptions = [], defaultDecisionTarget = 'club', mode = 'before',
		onInsert, onClose, onActionCreated, onCreateDecision, onStartVote, onStartInput, onStartTimer
	}: {
		global?: boolean; open?: boolean; query?: string; meetingId?: number; meetingTitle?: string; currentLine?: string; teamId?: number;
		canCreateAction?: boolean; actionPeople?: { id: number; name: string }[]; defaultDue?: string;
		decisionOptions?: DecisionTargetOption[]; defaultDecisionTarget?: string; mode?: 'before' | 'during';
		onInsert?: (text: string) => void; onClose?: () => void; onActionCreated?: () => void;
		onCreateDecision?: (title: string, rule: string, target: string) => Promise<number | null>;
		onStartVote?: (prompt: string) => void; onStartInput?: (prompt: string) => void; onStartTimer?: (label: string) => void;
	} = $props();

	let gOpen = $state(false), gLine = $state(''), gStart = 0, gEnd = 0, gEl: HTMLTextAreaElement | null = null;
	const isOpen = $derived(isGlobal ? gOpen : open), lineText = $derived(isGlobal ? gLine : currentLine);

	function emitInsert(text: string) {
		if (!isGlobal) return void onInsert?.(text);
		gOpen = false;
		if (!gEl) return;
		const el = gEl, before = el.value.slice(0, gStart), nextPos = before.length + text.length;
		el.value = before + text + el.value.slice(gEnd);
		el.dispatchEvent(new Event('input', { bubbles: true }));
		tick().then(() => { el.focus(); el.selectionStart = el.selectionEnd = nextPos; });
	}
	function emitClose() {
		if (!isGlobal) return void onClose?.();
		gOpen = false;
		const el = gEl, pos = gStart;
		tick().then(() => { if (el) { el.focus(); el.selectionStart = el.selectionEnd = Math.min(pos, el.value.length); } });
	}

	onMount(() => {
		if (!isGlobal) return;
		const okEl = (el: EventTarget | null): el is HTMLTextAreaElement =>
			el instanceof HTMLTextAreaElement && !el.readOnly && !el.disabled && !el.closest('.doc-blocks, .slash-palette');
		async function uploadDrop(el: HTMLTextAreaElement, files: File[]) {
			if (!files.length) return;
			const start = el.selectionStart, end = el.selectionEnd;
			const ph = files.length === 1 ? `[Uploading ${files[0].name}…]` : `[Uploading ${files.length} files…]`;
			el.value = el.value.slice(0, start) + ph + el.value.slice(end);
			el.dispatchEvent(new Event('input', { bubbles: true }));
			try {
				const fd = new FormData();
				files.forEach((f) => fd.append('files', f));
				const res = await fetch('/files/upload', { method: 'POST', body: fd });
				const links = res.ok ? (((await res.json()) as { files?: { name: string; href: string }[] }).files ?? []).map((f) => `[${f.name}](${f.href})`).join(' ') : '';
				el.value = el.value.replace(ph, links ? `${links} ` : '');
			} catch { el.value = el.value.replace(ph, ''); }
			el.dispatchEvent(new Event('input', { bubbles: true }));
		}
		const onInput = (e: Event) => {
			if (!okEl(e.target)) return;
			const el = e.target, pos = el.selectionStart;
			if (pos !== el.selectionEnd) return;
			const before = el.value.slice(0, pos), lineBefore = before.slice(before.lastIndexOf('\n') + 1);
			if (!/(?:^|\s)\/$/.test(lineBefore)) return;
			const offset = pos - 1;
			el.value = el.value.slice(0, offset) + el.value.slice(pos);
			el.selectionStart = el.selectionEnd = offset;
			el.dispatchEvent(new Event('input', { bubbles: true }));
			gEl = el; gStart = gEnd = offset; gLine = lineBefore.slice(0, -1).trim(); gOpen = true;
		};
		const onFiles = (e: ClipboardEvent | DragEvent) => {
			if (!okEl(e.target)) return;
			const files = Array.from(('clipboardData' in e ? e.clipboardData?.files : e.dataTransfer?.files) ?? []);
			if (files.length) (e.preventDefault(), void uploadDrop(e.target, files));
		};
		const onDragOver = (e: DragEvent) => okEl(e.target) && e.dataTransfer?.types?.includes('Files') && e.preventDefault();
		const pairs: [string, EventListener][] = [['input', onInput], ['paste', onFiles as EventListener], ['dragover', onDragOver as EventListener], ['drop', onFiles as EventListener]];
		pairs.forEach(([ev, fn]) => document.addEventListener(ev, fn, true));
		return () => pairs.forEach(([ev, fn]) => document.removeEventListener(ev, fn, true));
	});

	const KIND_LABELS: Record<HubLinkItem['kind'], string> = {
		page: 'Page', person: 'Person', team: 'Team', subteam: 'Subteam', kb: 'Document', decision: 'Decision',
		announcement: 'Announcement', github: 'GitHub', code: 'Code', discord: 'Discord', task: 'Task', board: 'Unassigned', meeting: 'Meeting', update: 'Update', email: 'Email', contact: OUTREACH_LABEL, file: 'File'
	};

	let activeIdx = $state(0), subView = $state<'menu' | 'action' | 'board' | 'record-decision' | 'live-decision' | 'carry' | 'ai' | 'meetings'>('menu');
	let menuQuery = $state(''), remoteItems = $state<HubLinkItem[]>([]), loadingLinks = $state(false), semanticRanFor = $state('');
	let fetchTimer: ReturnType<typeof setTimeout> | null = null, uploadingFile = $state(false);
	let paletteEl = $state<HTMLDivElement | null>(null), listEl = $state<HTMLDivElement | null>(null), menuInputEl = $state<HTMLInputElement | null>(null), uploadInputEl = $state<HTMLInputElement | null>(null);
	let lastPtr = { x: -1, y: -1 };
	const resetPtr = () => { lastPtr = { x: -1, y: -1 }; };
	function onItemMove(e: PointerEvent, i: number) {
		if (lastPtr.x < 0) { lastPtr = { x: e.clientX, y: e.clientY }; return; }
		if (Math.abs(e.clientX - lastPtr.x) < 2 && Math.abs(e.clientY - lastPtr.y) < 2) return;
		lastPtr = { x: e.clientX, y: e.clientY };
		activeIdx = i;
	}
	const scrollActive = () => tick().then(() => listEl?.children[activeIdx]?.scrollIntoView({ block: 'nearest' }));

	let aiPrompt = $state(''), aiRunning = $state(false), aiStatus = $state(''), aiReply = $state(''), aiError = $state('');
	let aiSteps = $state<{ tool: string; ok: boolean; summary: string }[]>([]), aiInputEl = $state<HTMLInputElement | null>(null);

	let taskTitle = $state(''), taskAssignee = $state(''), taskDue = $state(''), taskSaving = $state(false), taskError = $state('');
	let taskTitleEl = $state<HTMLInputElement | null>(null);

	let decTitle = $state(''), decRule = $state(''), decTarget = $state('club'), decSaving = $state(false), decError = $state('');
	let decTitleEl = $state<HTMLInputElement | null>(null);

	let carryText = $state(''), multiSearch = $state(''), multiSelected = $state<Record<string, HubLinkItem>>({}), carrySaving = $state(false), carryError = $state('');
	let carryInputEl = $state<HTMLInputElement | null>(null), multiSearchEl = $state<HTMLInputElement | null>(null);
	const multiSelectedList = $derived(Object.values(multiSelected));
	const visibleMeetings = $derived(subView === 'carry' ? remoteItems.filter((item) => item.id !== String(meetingId)) : remoteItems);

	const fallbackDue = () => defaultDue || new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
	const cleanLine = () => lineText.replace(/^\s*(?:>|[-*•]\s*(?:\[[ xX]\]\s*)?)+/, '').replace(/\s*→ added to (?:\[[^\]]*\]\([^)]*\)(?:,\s*)?)+/g, '').trim();
	const toggleMulti = (mt: HubLinkItem) => { const next = { ...multiSelected }; next[mt.id] ? delete next[mt.id] : (next[mt.id] = mt); multiSelected = next; };

	function openTaskForm(kind: 'action' | 'board') {
		subView = kind; taskTitle = ''; taskAssignee = kind === 'action' ? String(actionPeople[0]?.id ?? '') : ''; taskDue = fallbackDue(); taskError = '';
		tick().then(() => taskTitleEl?.focus({ preventScroll: true }));
	}

	function openDecisionForm(kind: 'record-decision' | 'live-decision', prefill = '') {
		subView = kind;
		decTitle = prefill.trim().slice(0, 200);
		decRule = '';
		decTarget = defaultDecisionTarget || decisionOptions[0]?.value || 'club';
		decError = '';
		tick().then(() => decTitleEl?.focus({ preventScroll: true }));
	}

	async function handleUploadFiles(files: FileList | null) {
		if (!files?.length || uploadingFile) return;
		uploadingFile = true;
		try {
			const fd = new FormData();
			if (teamId > 0) fd.set('team_id', String(teamId));
			Array.from(files).forEach((f) => fd.append('files', f));
			const res = await fetch('/files/upload', { method: 'POST', body: fd });
			if (res.ok) {
				const uploaded = ((await res.json()) as { files?: { name: string; href: string; media_type?: string }[] }).files ?? [];
				const links = uploaded.map((f) => (/^image\//i.test(f.media_type ?? '') || /\.(png|jpe?g|gif|webp|avif)$/i.test(f.name) ? `![${f.name}](${f.href}?inline=1)` : `[${f.name}](${f.href})`)).join(' ');
				links ? emitInsert(`${links} `) : emitClose();
			} else emitClose();
		} catch { emitClose(); } finally { uploadingFile = false; if (uploadInputEl) uploadInputEl.value = ''; }
	}

	async function fetchLinks(q: string, kind: HubLinkItem['kind'] | 'all', semantic = false) {
		loadingLinks = true;
		try {
			const res = await fetch(`/hub-links?q=${encodeURIComponent(q)}&kind=${encodeURIComponent(kind)}${semantic ? '&semantic=1' : ''}`, { headers: { accept: 'application/json' } });
			if (res.ok) {
				remoteItems = ((await res.json()) as { items?: HubLinkItem[] }).items ?? [];
				if (semantic) ((semanticRanFor = `${kind}:${q}`), (activeIdx = 0), resetPtr());
			}
		} catch {} finally { loadingLinks = false; }
	}

	const builtins = $derived.by((): BuiltinCmd[] => {
		const line = cleanLine();
		const fmt = (id: string, label: string, hint: string, text: string, keywords: string[], badge = 'Format'): BuiltinCmd => ({ id, label, hint, badge, keywords, run: () => emitInsert(text) });
		const list: BuiltinCmd[] = [
			{ id: 'ai', label: 'Ask Badge…', hint: 'Run Hub actions or ask questions', badge: 'Badge', keywords: ['badge', 'ai', 'mcp', 'assistant', 'run'], run: () => { subView = 'ai'; aiPrompt = aiStatus = aiReply = aiError = ''; aiSteps = []; tick().then(() => aiInputEl?.focus({ preventScroll: true })); } }
		];
		if (meetingId > 0) {
			if (onCreateDecision) list.push({ id: 'live-vote', label: 'Decision (vote & confirm)', hint: 'Embed a live decision vote right here', badge: 'Vote', keywords: ['decision', 'vote', 'proposal', 'rule', 'confirm', 'embed'], run: () => openDecisionForm('live-decision', line) });
			else if (onStartVote) list.push({ id: 'live-vote', label: 'Decision (vote & confirm)', hint: 'Embed a live decision vote right here', badge: 'Vote', keywords: ['decision', 'vote', 'proposal', 'rule', 'confirm', 'embed'], run: () => (emitClose(), onStartVote(line)) });
			if (canCreateAction && decisionOptions.length) list.push({ id: 'record-decision', label: 'Record decision', hint: 'Save decision to team & insert block', badge: 'Decision', keywords: ['decision', 'decided', 'record', 'rule', 'team', 'scope'], run: () => openDecisionForm('record-decision', line) });
			if (onStartInput) list.push({ id: 'live-input', label: 'Embed Ask (question)', hint: 'Hidden answers until Reveal', badge: 'Embed', keywords: ['ask', 'question', 'answers', 'silent', 'input', 'embed'], run: () => (emitClose(), onStartInput(line)) });
			if (onStartTimer) list.push({ id: 'live-timer', label: 'Start countdown timer', hint: 'Synced timer for everyone', badge: 'Live', keywords: ['timer', 'countdown', 'clock', 'timebox'], run: () => (emitClose(), onStartTimer(line)) });
			list.push({ id: 'carry', label: "Add to other meetings' agendas", hint: 'Copy this item to other meetings', badge: 'Meeting', keywords: ['meeting', 'agenda', 'send', 'carry', 'forward', 'next'], run: () => { subView = 'carry'; carryText = line; multiSearch = ''; multiSelected = {}; carryError = ''; fetchLinks('', 'meeting'); tick().then(() => carryInputEl?.focus({ preventScroll: true })); } });
		}
		if (canCreateAction && meetingId > 0) list.push({ id: 'action', label: 'Assign task', hint: 'Create and assign from this meeting', badge: 'Task', keywords: ['task', 'assign', 'action', 'todo', 'delegate'], run: () => openTaskForm('action') });
		if (teamId > 0) list.push({ id: 'board', label: 'Unassigned team task', hint: 'Add a task to the team board', badge: 'Board', keywords: ['unassigned', 'board', 'backlog'], run: () => openTaskForm('board') });
		list.push(
			fmt('bullet', 'Bullet point', '- ', '- ', ['bullet', 'list']),
			fmt('check', 'Checklist item', '- [ ] ', '- [ ] ', ['check', 'checklist', 'checkbox']),
			fmt('note', 'Blue note', '> ', '> ', ['note', 'blue', 'quote']),
			fmt('decision', 'Decision block', '> Decision: (text only)', '> **Decision:** ', ['decision', 'decided', 'block', 'note']),
			fmt('proposal', 'Proposal', '**Proposal:**', '**Proposal:** ', ['proposal', 'plan']),
			fmt('timebox', 'Timebox [5m]', 'Add duration tag', '[5m] ', ['timebox', 'timer', 'minutes']),
			fmt('heading', 'Section heading', '### ', '### ', ['heading', 'h3', 'section']),
			{ id: 'time', label: 'Timestamp', hint: 'Current date & time', badge: 'Insert', keywords: ['time', 'now', 'date', 'timestamp'], run: () => emitInsert(`*${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}* `) },
			fmt('divider', 'Divider', '---', '\n---\n', ['divider', 'hr', 'separator']),
			{ id: 'upload-file', label: 'Upload file…', hint: 'PDF, image, or doc', badge: 'Upload', keywords: ['upload', 'attach', 'file', 'pdf', 'image'], run: () => uploadInputEl?.click() },
			{ id: 'link-meetings', label: 'Link meetings…', hint: 'Pick one or more meetings', badge: 'Link', keywords: ['meeting', 'calendar', 'event', 'link'], run: () => { subView = 'meetings'; multiSearch = ''; multiSelected = {}; fetchLinks('', 'meeting'); tick().then(() => multiSearchEl?.focus({ preventScroll: true })); } }
		);
		return list;
	});

	const filteredBuiltins = $derived.by(() => {
		const q = menuQuery.trim().toLowerCase();
		if (!q) return builtins;
		const tokens = q.split(/\s+/).filter(Boolean);
		return builtins
			.map((cmd, idx) => {
				const l = cmd.label.toLowerCase(), h = cmd.hint.toLowerCase(), kws = cmd.keywords;
				if (!tokens.every((t) => l.includes(t) || h.includes(t) || kws.some((k) => k.includes(t)))) return null;
				let score = kws.includes(q) || l === q ? 100 : l.startsWith(q) || kws.some((k) => k.startsWith(q)) ? 60 : 0;
				for (const t of tokens) score += kws.includes(t) ? 30 : l.includes(t) || kws.some((k) => k.startsWith(t)) ? 20 : kws.some((k) => k.includes(t)) ? 10 : 2;
				return { cmd, score, idx };
			})
			.filter((x): x is NonNullable<typeof x> => x !== null)
			.sort((a, b) => b.score - a.score || a.idx - b.idx)
			.map((x) => x.cmd);
	});

	const combinedOptions = $derived.by((): Option[] => {
		const q = menuQuery.trim(), opts: Option[] = filteredBuiltins.map((cmd) => ({ type: 'cmd', cmd }));
		if (q.length >= 1) {
			for (const item of remoteItems.slice(0, 14)) opts.push({ type: 'link', item });
			if (q.length >= 2 && semanticRanFor !== `all:${q}`) opts.push({ type: 'semantic', q });
		}
		return opts;
	});

	$effect(() => {
		if (!isOpen) { subView = 'menu'; menuQuery = ''; activeIdx = 0; resetPtr(); remoteItems = []; semanticRanFor = ''; return; }
		subView = 'menu'; menuQuery = query.trim(); activeIdx = 0; resetPtr();
		tick().then(() => menuInputEl?.focus({ preventScroll: true }));
	});

	$effect(() => {
		if (!isOpen) return;
		if (fetchTimer) clearTimeout(fetchTimer);
		if (subView === 'menu') {
			const q = menuQuery.trim();
			activeIdx = 0;
			resetPtr();
			if (q.length >= 1) fetchTimer = setTimeout(() => fetchLinks(q, 'all'), 90);
			else ((remoteItems = []), (semanticRanFor = ''));
		} else if (subView === 'carry' || subView === 'meetings') {
			fetchTimer = setTimeout(() => fetchLinks(multiSearch.trim(), 'meeting'), 90);
		}
	});

	function selectOption(opt: Option) {
		if (opt.type === 'cmd') opt.cmd.run();
		else if (opt.type === 'semantic') fetchLinks(opt.q, 'all', true);
		else emitInsert(`[${opt.item.title}](${opt.item.href})${opt.item.kind === 'person' && mode === 'during' ? ': ' : ' '}`);
	}

	async function submitAiCommand(e: SubmitEvent) {
		e.preventDefault();
		if (aiRunning || !aiPrompt.trim()) return;
		aiRunning = true; aiStatus = 'Badge is thinking…'; aiError = aiReply = ''; aiSteps = [];
		try {
			const ctx = [meetingTitle ? `Meeting: ${meetingTitle} (id ${meetingId})` : '', lineText ? `Current note:\n${lineText}` : ''].filter(Boolean).join('\n\n');
			const res = await fetch('/hub-assistant', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' }, body: JSON.stringify({ prompt: aiPrompt.trim(), context: ctx }) });
			if (!res.ok || !res.body) return void (aiError = `Could not reach Badge (${res.status}).`);
			const reader = res.body.getReader(), decoder = new TextDecoder();
			let buf = '';
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				const lines = buf.split('\n');
				buf = lines.pop() ?? '';
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						const ev = JSON.parse(line) as { type: string; text?: string; step?: { tool: string; ok: boolean; summary: string }; reply?: string; message?: string };
						if (ev.type === 'status' && ev.text) aiStatus = ev.text;
						else if (ev.type === 'step' && ev.step) aiSteps = [...aiSteps, ev.step];
						else if (ev.type === 'done') ((aiReply = ev.reply ?? 'Done!'), (aiStatus = ''), onActionCreated?.());
						else if (ev.type === 'error') ((aiError = ev.message || 'Badge hit an error.'), (aiStatus = ''));
					} catch {}
				}
			}
		} catch { aiError = 'Could not reach Badge.'; } finally { aiRunning = false; aiStatus = ''; }
	}

	async function submitDecision(e: SubmitEvent, kind: 'record-decision' | 'live-decision') {
		e.preventDefault();
		if (decSaving) return;
		const title = decTitle.trim();
		if (!title) return void (decError = 'Enter a decision.');
		decSaving = true; decError = '';
		try {
			if (kind === 'live-decision' && onCreateDecision) {
				const createdId = await onCreateDecision(title, decRule.trim(), decTarget);
				if (!createdId) return void (decError = 'Could not create live decision.');
				emitClose();
				return;
			}
			const res = await fetch(`/meetings/${meetingId}/live`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ action: 'decision_record', title, rule: decRule.trim(), target: decTarget })
			});
			const data = (await res.json().catch(() => null)) as { id?: number; href?: string; title?: string; error?: string } | null;
			if (!res.ok || !data?.href) return void (decError = data?.error || 'Could not record decision.');
			emitInsert(`> [**Decision:**](${data.href}) ${data.title || title}`);
			setTimeout(() => onActionCreated?.(), 250);
		} catch { decError = 'Could not save decision.'; } finally { decSaving = false; }
	}

	async function submitTask(e: SubmitEvent, kind: 'action' | 'board') {
		e.preventDefault();
		if (taskSaving) return;
		if (!taskTitle.trim() || (kind === 'action' && !taskAssignee)) return void (taskError = kind === 'action' ? 'Enter a title and pick an assignee.' : 'Enter a task title.');
		taskSaving = true; taskError = '';
		try {
			const fd = new FormData();
			fd.set('title', taskTitle.trim());
			fd.set('due', taskDue || fallbackDue());
			if (kind === 'action') fd.set('assignee', taskAssignee); else fd.set('unassigned', '1');
			const res = await fetch(kind === 'action' ? `/meetings/${meetingId}/actions` : `/teams/${teamId}/board`, { method: 'POST', body: fd, headers: { accept: 'application/json' } });
			const data = (await res.json().catch(() => null)) as { error?: string; title?: string; href?: string; due_date?: string; tasks?: { title: string; assignee_name: string; due_date: string; href: string }[] } | null;
			if (!res.ok) return void (taskError = data?.error === 'date' ? 'Pick a valid due date.' : data?.error === 'forbidden' ? 'No permission.' : 'Could not create task.');
			if (kind === 'action' && data?.tasks?.[0]) {
				const t = data.tasks[0];
				emitInsert(`**Action item:** [${t.title}](${t.href}) — ${t.assignee_name} (due ${t.due_date})`);
			} else if (kind === 'board' && data?.href && data?.title) emitInsert(`**Unassigned task:** [${data.title}](${data.href}) (due ${data.due_date ?? taskDue})`);
			else emitClose();
			setTimeout(() => onActionCreated?.(), 250);
		} catch { taskError = 'Could not create task.'; } finally { taskSaving = false; }
	}

	async function submitMultiMeetings(e?: SubmitEvent) {
		e?.preventDefault();
		if (subView === 'meetings') {
			if (!multiSelectedList.length) return;
			const links = multiSelectedList.map((mt) => `[${mt.title} (${mt.subtitle})](${mt.href})`).join(', ');
			multiSelected = {};
			return emitInsert(`${links} `);
		}
		if (carrySaving) return;
		const text = carryText.trim();
		if (!text || !multiSelectedList.length) return void (carryError = !text ? 'Enter the agenda item text.' : 'Select at least one meeting.');
		carrySaving = true; carryError = '';
		try {
			const backlink = meetingTitle ? ` (from [${meetingTitle}](/meetings/${meetingId}))` : '';
			const payloadTitle = `${text.slice(0, 400 - backlink.length)}${backlink}`;
			const results = await Promise.all(multiSelectedList.map(async (target) => {
				const fd = new FormData();
				fd.set('title', payloadTitle);
				const res = await fetch(`/meetings/${target.id}/agenda`, { method: 'POST', body: fd, headers: { accept: 'application/json' } });
				return { target, ok: res.ok };
			}));
			const ok = results.filter((r) => r.ok).map((r) => r.target);
			if (!ok.length) return void (carryError = 'Could not add to the selected agendas.');
			multiSelected = {};
			emitInsert(`→ added to ${ok.map((t) => `[${t.title} (${t.subtitle})](${t.href})`).join(', ')}`);
		} catch { carryError = 'Could not add to the selected agendas.'; } finally { carrySaving = false; }
	}

	function handleListKey(e: KeyboardEvent) {
		if (e.key === 'Escape' || (e.key === 'Backspace' && !menuQuery)) return (e.preventDefault(), emitClose());
		if (e.key === ' ' && !menuQuery) return (e.preventDefault(), emitInsert('/ '));
		if (e.key === 'ArrowDown' && combinedOptions.length) return (e.preventDefault(), resetPtr(), (activeIdx = (activeIdx + 1) % combinedOptions.length), scrollActive());
		if (e.key === 'ArrowUp' && combinedOptions.length) return (e.preventDefault(), resetPtr(), (activeIdx = (activeIdx - 1 + combinedOptions.length) % combinedOptions.length), scrollActive());
		if (e.key === 'Tab' && combinedOptions.length) return (e.preventDefault(), selectOption(combinedOptions[Math.max(0, activeIdx)]));
		if (e.key === 'Enter') {
			e.preventDefault();
			const target = combinedOptions[activeIdx] ?? combinedOptions[0];
			if (target) return selectOption(target);
			const q = menuQuery.trim();
			if (q.length >= 2 && semanticRanFor !== `all:${q}`) fetchLinks(q, 'all', true);
		}
	}
</script>

<svelte:window onmousedown={(e) => { if (isOpen && !paletteEl?.contains(e.target as Node)) emitClose(); }} />
<input bind:this={uploadInputEl} type="file" multiple hidden onchange={(e) => handleUploadFiles(e.currentTarget.files)} />

{#if isOpen}
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<div class="slash-palette" bind:this={paletteEl} role="dialog" aria-label="Slash commands" onmousedown={(e) => e.stopPropagation()} onkeydown={(e) => { if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), emitClose()); }}>
		{#if subView === 'menu'}
			<div class="slash-search-bar">
				<span class="slash-prefix" aria-hidden="true">/</span>
				<input bind:this={menuInputEl} bind:value={menuQuery} class="slash-search-input" type="text" placeholder="Search commands, tasks, people, pages…" aria-label="Search slash commands" autocomplete="off" onkeydown={handleListKey} />
				<button type="button" class="link-btn small" onclick={emitClose}>Esc</button>
			</div>
			<div class="slash-list" role="listbox" bind:this={listEl}>
				{#if !combinedOptions.length}
					<p class="slash-empty">{loadingLinks ? 'Searching…' : 'No matching commands or Hub items.'}</p>
				{:else}
					{#each combinedOptions as opt, i}
						<button type="button" class="slash-item" class:active={i === activeIdx} role="option" aria-selected={i === activeIdx} onpointermove={(e) => onItemMove(e, i)} onmousedown={(e) => (e.preventDefault(), e.stopPropagation(), selectOption(opt))}>
							<div class="slash-item-main">
								<span class="slash-item-title">{opt.type === 'cmd' ? opt.cmd.label : opt.type === 'semantic' ? `Semantic search for “${opt.q}”` : opt.item.title}</span>
								<span class="slash-item-hint">{opt.type === 'cmd' ? opt.cmd.hint : opt.type === 'semantic' ? 'Press Enter to search with AI' : opt.item.subtitle}</span>
							</div>
							<span class="slash-badge">{opt.type === 'cmd' ? opt.cmd.badge : opt.type === 'semantic' ? 'Enter ↵' : `${KIND_LABELS[opt.item.kind]}${opt.item.semantic ? ' · AI' : ''}`}</span>
						</button>
					{/each}
				{/if}
			</div>
		{:else if subView === 'ai'}
			<form class="slash-form" onsubmit={submitAiCommand}>
				<div class="slash-head"><span class="slash-head-label" style="display:inline-flex;align-items:center;gap:6px;"><img src="/badge.svg" alt="" width="16" height="15" />Ask Badge</span><button type="button" class="link-btn small" onclick={emitClose}>Close</button></div>
				{#if lineText}<p class="slash-ai-ctx">Using note: “{lineText.replace(/\s+/g, ' ').slice(0, 140)}{lineText.length > 140 ? '…' : ''}”</p>{/if}
				{#if aiError}<p class="bad" style="margin:0;font-size:.85rem;">{aiError}</p>{/if}
				<input bind:this={aiInputEl} bind:value={aiPrompt} placeholder="Ask Badge to do something…" maxlength={800} aria-label="Instruction for Badge" />
				{#if aiStatus}<p class="slash-ai-status">{aiStatus}</p>{/if}
				{#if aiSteps.length}<div class="slash-ai-steps">{#each aiSteps as s}<div class="slash-ai-step" class:err={!s.ok}><span>{s.ok ? '✓' : '✕'} <code>{s.tool}</code></span>{#if s.summary}<span class="hint" style="margin:0;">{s.summary}</span>{/if}</div>{/each}</div>{/if}
				{#if aiReply}<p class="slash-ai-reply">{aiReply}</p>{/if}
				<div class="slash-form-actions">
					<button class="btn small primary" disabled={aiRunning || !aiPrompt.trim()}>{aiRunning ? 'Running…' : aiReply ? 'Run again' : 'Run'}</button>
					{#if aiReply}<button type="button" class="btn small" onclick={() => emitInsert(aiReply)}>Insert</button>{/if}
					<button type="button" class="btn small ghost" onclick={() => (subView = 'menu')}>Back</button>
				</div>
			</form>
		{:else if subView === 'record-decision' || subView === 'live-decision'}
			<form class="slash-form" onsubmit={(e) => submitDecision(e, subView === 'live-decision' ? 'live-decision' : 'record-decision')}>
				<div class="slash-head"><span class="slash-head-label">{subView === 'live-decision' ? 'Live decision (vote)' : 'Record decision'}</span><button type="button" class="link-btn small" onclick={emitClose}>Cancel</button></div>
				{#if decError}<p class="bad" style="margin:0;font-size:.85rem;">{decError}</p>{/if}
				<div class="slash-form-grid slash-form-grid-2">
					<input bind:this={decTitleEl} bind:value={decTitle} placeholder="Decision…" maxlength={200} required aria-label="Decision" />
					{#if decisionOptions.length}
						<select bind:value={decTarget} aria-label="Team">
							{#each decisionOptions as opt (opt.value)}
								<option value={opt.value}>{opt.label}</option>
							{/each}
						</select>
					{/if}
				</div>
				{#if subView === 'live-decision'}
					<input bind:value={decRule} placeholder="Optional details…" maxlength={400} aria-label="Optional details" />
				{/if}
				<div class="slash-form-actions">
					<button type="submit" class="btn small primary" disabled={decSaving || !decTitle.trim()}>{decSaving ? 'Saving…' : subView === 'live-decision' ? 'Embed vote' : 'Save & insert'}</button>
					{#if subView === 'record-decision'}
						<button type="button" class="btn small" onclick={() => emitInsert(`> **Decision:** ${decTitle.trim() ? `${decTitle.trim()}` : ''}`)}>Text only</button>
					{/if}
					<button type="button" class="btn small ghost" onclick={() => (subView = 'menu')}>Back</button>
				</div>
			</form>
		{:else if subView === 'action' || subView === 'board'}
			<form class="slash-form" onsubmit={(e) => submitTask(e, subView === 'action' ? 'action' : 'board')}>
				<div class="slash-head"><span class="slash-head-label">{subView === 'action' ? 'Assign task' : 'Unassigned team task'}</span><button type="button" class="link-btn small" onclick={emitClose}>Cancel</button></div>
				{#if taskError}<p class="bad" style="margin:0;font-size:.85rem;">{taskError}</p>{/if}
				<div class="slash-form-grid" class:slash-form-grid-2={subView === 'board'}>
					<input bind:this={taskTitleEl} bind:value={taskTitle} placeholder="Task title" maxlength={200} aria-label="Task title" />
					{#if subView === 'action'}<MemberSelect members={actionPeople} bind:value={taskAssignee} blank="Assign to…" />{/if}
					<WhenInput kind="date" bind:value={taskDue} ariaLabel="Due date" />
				</div>
				<div class="slash-form-actions">
					<button type="submit" class="btn small primary" disabled={taskSaving}>{taskSaving ? 'Saving…' : subView === 'action' ? 'Assign & insert' : 'Create & insert'}</button>
					<button type="button" class="btn small ghost" onclick={() => (subView = 'menu')}>Back</button>
				</div>
			</form>
		{:else}
			<form class="slash-form" onsubmit={submitMultiMeetings}>
				<div class="slash-head"><span class="slash-head-label">{subView === 'carry' ? "Add to other meetings' agendas" : 'Link meetings'}</span><button type="button" class="link-btn small" onclick={() => (subView = 'menu')}>Back</button></div>
				{#if carryError}<p class="bad" style="margin:0;font-size:.85rem;">{carryError}</p>{/if}
				{#if subView === 'carry'}<input bind:this={carryInputEl} bind:value={carryText} placeholder="Agenda item text" maxlength={320} aria-label="Agenda item text" />{/if}
				<div class="slash-bulk-bar">
					<input bind:this={multiSearchEl} bind:value={multiSearch} placeholder="Filter meetings…" aria-label="Filter meetings" />
					<button type="button" class="btn small ghost" disabled={!visibleMeetings.length} onclick={() => { const next = { ...multiSelected }; visibleMeetings.forEach((mt) => (next[mt.id] = mt)); multiSelected = next; }}>Select all</button>
					{#if multiSelectedList.length}<button type="button" class="link-btn small" onclick={() => (multiSelected = {})}>Clear ({multiSelectedList.length})</button>{/if}
				</div>
				<div class="slash-list slash-check-list" role="listbox" aria-multiselectable="true">
					{#if !visibleMeetings.length}<p class="slash-empty">{loadingLinks ? 'Searching…' : 'No matching meetings.'}</p>
					{:else}
						{#each visibleMeetings as mt (mt.id)}
							{@const checked = Boolean(multiSelected[mt.id])}
							<label class="slash-check-item" class:selected={checked}>
								<input type="checkbox" {checked} onchange={() => toggleMulti(mt)} />
								<div class="slash-item-main"><span class="slash-item-title">{mt.title}</span><span class="slash-item-hint">{mt.subtitle}</span></div>
							</label>
						{/each}
					{/if}
				</div>
				<div class="slash-form-actions">
					<button class="btn small primary" disabled={carrySaving || !multiSelectedList.length}>{carrySaving ? 'Saving…' : !multiSelectedList.length ? 'Select meetings' : `${subView === 'carry' ? 'Add to' : 'Insert'} ${multiSelectedList.length} ${multiSelectedList.length === 1 ? 'meeting' : 'meetings'}`}</button>
					<button type="button" class="btn small ghost" onclick={() => (subView = 'menu')}>Back</button>
				</div>
			</form>
		{/if}
	</div>
{/if}

<style>
	.slash-palette { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); width: min(680px, calc(100vw - 32px)); z-index: 10050; border-radius: 14px; border: 1px solid color-mix(in srgb, var(--blue, #60a5fa) 45%, var(--line)); background: var(--surface); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65); overflow: visible; font-size: 0.92rem; }
	.slash-head, .slash-search-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--line); background: color-mix(in srgb, var(--surface-2) 65%, var(--bg)); border-radius: 13px 13px 0 0; }
	.slash-prefix { font-weight: 800; color: var(--accent, #ff6b5f); user-select: none; }
	.slash-search-input { flex: 1; min-width: 0; border: 0 !important; background: transparent !important; box-shadow: none !important; padding: 4px 0 !important; min-height: 0 !important; color: var(--fg); }
	.slash-search-input:focus { outline: none !important; }
	.slash-head-label { font-size: 0.78rem; font-weight: 600; color: var(--muted); }
	.slash-list { max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; padding: 4px; }
	.slash-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; text-align: left; padding: 8px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--fg); cursor: pointer; }
	.slash-item.active { background: color-mix(in srgb, var(--blue, #60a5fa) 16%, var(--raised)); }
	.slash-item-main { display: flex; flex-direction: column; min-width: 0; }
	.slash-item-title { font-weight: 600; font-size: 0.9rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.slash-item-hint { font-size: 0.78rem; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.slash-badge { flex-shrink: 0; white-space: nowrap; font-size: 0.72rem; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: var(--raised); color: var(--muted); border: 1px solid var(--line); }
	.slash-empty { margin: 0; padding: 12px; font-size: 0.85rem; color: var(--muted); }
	.slash-form { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px 12px; }
	.slash-form > .slash-head { margin: -10px -12px 0; }
	.slash-form-grid { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr) minmax(0, 0.9fr); gap: 8px; }
	.slash-form-grid-2 { grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr); }
	@media (max-width: 680px) { .slash-form-grid, .slash-form-grid-2 { grid-template-columns: 1fr; } }
	.slash-form-actions, .slash-bulk-bar { display: flex; align-items: center; gap: 8px; }
	.slash-bulk-bar input { flex: 1; min-width: 0; }
	.slash-check-list { max-height: 210px; border: 1px solid var(--line); border-radius: 10px; background: color-mix(in srgb, var(--surface-2) 45%, var(--bg)); }
	.slash-check-item { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border-radius: 7px; cursor: pointer; }
	.slash-check-item:hover { background: color-mix(in srgb, var(--blue, #60a5fa) 12%, var(--raised)); }
	.slash-check-item.selected { background: color-mix(in srgb, var(--blue, #60a5fa) 18%, var(--raised)); }
	.slash-check-item input[type='checkbox'] { width: 16px; height: 16px; flex: 0 0 auto; accent-color: var(--accent, #e53935); }
	.slash-ai-ctx { margin: 0; font-size: 0.78rem; color: var(--muted); padding: 6px 9px; border-radius: 7px; background: color-mix(in srgb, var(--blue, #60a5fa) 10%, var(--surface-2)); border: 1px solid color-mix(in srgb, var(--blue, #60a5fa) 22%, var(--line)); }
	.slash-ai-status { margin: 0; font-size: 0.82rem; color: var(--blue, #60a5fa); }
	.slash-ai-steps { display: flex; flex-direction: column; gap: 5px; max-height: 150px; overflow-y: auto; }
	.slash-ai-step { display: flex; flex-wrap: wrap; gap: 6px; font-size: 0.78rem; padding: 5px 9px; border-radius: 8px; background: color-mix(in srgb, var(--good, #34d399) 12%, var(--surface)); color: var(--good, #34d399); border: 1px solid color-mix(in srgb, var(--good, #34d399) 28%, var(--line)); }
	.slash-ai-step.err { background: color-mix(in srgb, var(--bad, #f87171) 14%, var(--surface)); color: var(--bad, #f87171); border-color: color-mix(in srgb, var(--bad, #f87171) 30%, var(--line)); }
	.slash-ai-reply { margin: 0; padding: 8px 10px; border-radius: 8px; background: color-mix(in srgb, var(--surface-2) 70%, var(--bg)); border: 1px solid var(--line); font-size: 0.88rem; }
</style>
