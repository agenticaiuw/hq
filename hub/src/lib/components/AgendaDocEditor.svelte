<script lang="ts">
	import { mount, onDestroy, onMount, tick, unmount } from 'svelte';
	import { Editor, Node } from '@tiptap/core';
	import { DOMSerializer } from '@tiptap/pm/model';
	import { TextSelection } from '@tiptap/pm/state';
	import Image from '@tiptap/extension-image';
	import Placeholder from '@tiptap/extension-placeholder';
	import TaskItem from '@tiptap/extension-task-item';
	import TaskList from '@tiptap/extension-task-list';
	import StarterKit from '@tiptap/starter-kit';
	import { renderInline, sanitizeDocHtml, toEditorHtml } from '$lib/doc-html';
	import type { DecisionTargetOption } from '$lib/decisions';
	import { cleanItemTitle, extractItemTimeboxMinutes, formatCountdown } from '$lib/meetings';
	import InlineAgendaBlock, { type LiveBlockStore } from './InlineAgendaBlock.svelte';
	import SlashMenu from './SlashMenu.svelte';

	type Props = {
		value: string;
		mode?: 'before' | 'during' | 'doc';
		meetingId?: number;
		meetingTitle?: string;
		teamId?: number;
		canCreateAction?: boolean;
		actionPeople?: { id: number; name: string }[];
		defaultDue?: string;
		decisionOptions?: DecisionTargetOption[];
		defaultDecisionTarget?: string;
		inPresent?: boolean;
		presentSize?: number;
		readOnly?: boolean;
		showToolbar?: boolean;
		compact?: boolean;
		placeholder?: string;
		enableItemLive?: boolean;
		liveBlockStore?: LiveBlockStore;
		onRemoveBlock?: (key: string) => void;
		onChange?: (nextHtml: string, immediate?: boolean) => void;
		onSaveNow?: () => void;
		onActionCreated?: () => void;
		onStartVote?: (prompt: string) => void;
		onStartInput?: (prompt: string) => void;
		onStartTimer?: (label: string) => void;
		onActiveItemVisibilityChange?: (visible: boolean) => void;
	};

	let {
		value = '', mode = 'before', meetingId = 0, meetingTitle = '', teamId = 0, canCreateAction = false,
		actionPeople = [], defaultDue = '', decisionOptions = [], defaultDecisionTarget = 'club', inPresent = false, presentSize = 1.3, readOnly = false,
		showToolbar = true, compact = false, placeholder = '', enableItemLive = false, liveBlockStore,
		onRemoveBlock, onChange, onSaveNow, onActionCreated, onStartVote, onStartInput, onStartTimer,
		onActiveItemVisibilityChange
	}: Props = $props();

	type ItemSlot = { key: string; index: number; top: number; title: string; minutes: number | null };

	let stageEl = $state<HTMLDivElement | null>(null);
	let mountEl = $state<HTMLDivElement | null>(null);
	let editor = $state<Editor | null>(null);
	let txTick = $state(0), lastSynced = '', lastSyncedCanon = '', syncedMeetingId = 0;

	let itemSlots = $state<ItemSlot[]>([]), openSlotKey = $state<string | null>(null), slotCustomMin = $state(5);

	let inlineComposer = $state<'none' | 'ask' | 'decision'>('none');
	let composerTitle = $state(''), composerRule = $state(''), composerTarget = $state(''), composerBusy = $state(false), composerErr = $state('');
	let composerInputEl = $state<HTMLInputElement | null>(null);
	let savedInsertPos = $state<number | null>(null), savedSelectionPos = $state<number | null>(null), lastCursorAfterPos = $state<number | null>(null);

	let slashOpen = $state(false), slashQuery = $state(''), slashLine = $state('');
	let imageInputEl = $state<HTMLInputElement | null>(null), uploadingImage = $state(false), uploadError = $state('');
	let stickyTop = $state(0), editorFocused = $state(false);
	let blurTimer: ReturnType<typeof setTimeout> | null = null;
	const toolbarVisible = $derived(!readOnly && showToolbar && (mode === 'doc' || editorFocused || inlineComposer !== 'none'));

	const liveTimer = $derived(liveBlockStore?.liveTimer ?? null);
	const liveRemainingSec = $derived(liveBlockStore?.liveRemainingSec ?? 0);
	const canManageLive = $derived(liveBlockStore?.snap.canManage ?? false);

	const normalizeHtml = (html: string) => {
		const t = html.trim();
		return !t || t === '<p></p>' || t === '<p><br></p>' ? '' : t;
	};
	const canonicalHtml = (html: string) => {
		const n = normalizeHtml(html);
		return n ? sanitizeDocHtml(n) : '';
	};
	const markSynced = (html: string) => ((lastSynced = normalizeHtml(html)), (lastSyncedCanon = canonicalHtml(lastSynced)));
	const emitCurrent = (ed: Editor, immediate = true) => {
		const next = normalizeHtml(ed.getHTML());
		markSynced(next);
		onChange?.(next, immediate);
	};

	function computeLineAfterPos(ed: Editor): number {
		try {
			const pos = ed.state.selection.$from;
			if (pos.depth >= 1) return pos.after(pos.depth);
		} catch {}
		return ed.state.doc.content.size;
	}

	function captureInsertPos(preserveExisting = false) {
		if (preserveExisting && savedInsertPos !== null) return;
		savedInsertPos = !editor ? null : editor.isFocused ? computeLineAfterPos(editor) : (lastCursorAfterPos ?? computeLineAfterPos(editor));
	}

	export function openInlineComposer(kind: 'ask' | 'decision', prefill = '') {
		captureInsertPos(savedInsertPos !== null);
		inlineComposer = kind;
		composerTitle = prefill.trim().slice(0, 200);
		composerRule = composerErr = '';
		composerTarget = liveBlockStore?.defaultDecisionTarget || liveBlockStore?.decisionOptions?.[0]?.value || 'club';
		tick().then(() => composerInputEl?.focus({ preventScroll: true }));
	}

	function toggleInlineComposer(kind: 'ask' | 'decision') {
		if (inlineComposer === kind) return ((inlineComposer = 'none'), (savedInsertPos = null));
		savedInsertPos = null;
		openInlineComposer(kind);
	}

	async function submitInlineComposer(e: SubmitEvent) {
		e.preventDefault();
		if (composerBusy || !composerTitle.trim()) return;
		composerBusy = true;
		composerErr = '';
		try {
			const createdId =
				inlineComposer === 'ask' && liveBlockStore?.onCreateAsk
					? await liveBlockStore.onCreateAsk(composerTitle.trim())
					: inlineComposer === 'decision' && liveBlockStore?.onCreateDecision
						? await liveBlockStore.onCreateDecision(composerTitle.trim(), composerRule.trim(), composerTarget)
						: null;
			if (createdId && inlineComposer !== 'none') {
				insertAgendaBlock(inlineComposer, createdId);
				inlineComposer = 'none';
				composerTitle = composerRule = '';
			} else composerErr = inlineComposer === 'ask' ? 'Could not create question.' : 'Could not create proposed decision.';
		} finally {
			composerBusy = false;
		}
	}

	function saveItemTimer(slotIndex: number, minutes: number | null) {
		const ed = editor;
		if (!ed || readOnly) return;
		let seen = 0, targetStart = -1;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		let targetNode: any = null;
		ed.state.doc.forEach((topChild, topOffset) => {
			if (topChild.type.name !== 'taskList') return;
			topChild.forEach((li, liOffset) => {
				if (li.type.name !== 'taskItem') return;
				if (seen === slotIndex) ((targetStart = topOffset + 1 + liOffset), (targetNode = li));
				seen++;
			});
		});
		if (!targetNode || targetStart < 0) return;
		const tr = ed.state.tr;
		const timeRe = /\s*(?:\[\d{1,3}\s*(?:m|min|mins|minute|minutes)\]|(?:\(\s*~?\s*\d{1,3}\s*(?:m|min|mins|minute|minutes)\s*\)))/gi;
		const edits: { from: number; to: number }[] = [];
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		targetNode.descendants((child: any, relPos: number) => {
			if (!child.isText || !child.text) return;
			timeRe.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = timeRe.exec(child.text))) edits.push({ from: targetStart + 1 + relPos + m.index, to: targetStart + 1 + relPos + m.index + m[0].length });
		});
		for (let i = edits.length - 1; i >= 0; i--) tr.delete(edits[i].from, edits[i].to);
		if (minutes && minutes >= 1 && minutes <= 180) {
			const firstP = tr.doc.nodeAt(targetStart)?.firstChild;
			if (firstP?.isTextblock) tr.insertText(` [${minutes}m]`, targetStart + 2 + firstP.content.size);
		}
		ed.view.dispatch(tr);
		emitCurrent(ed, true);
		openSlotKey = null;
		requestAnimationFrame(measureItemSlots);
	}

	const hasLiveTimer = $derived(!!(liveTimer && (liveTimer.durationSec > 0 || liveTimer.endsAt || liveTimer.remainingSec > 0)));
	const timerExpired = $derived(hasLiveTimer && liveRemainingSec === 0 && !!(liveTimer?.expired || liveTimer?.running));
	const timerWarning = $derived(hasLiveTimer && liveRemainingSec > 0 && liveRemainingSec <= 30 && !!liveTimer?.running);
	const timerPct = $derived(liveTimer?.durationSec ? Math.min(100, Math.max(0, (liveRemainingSec / liveTimer.durationSec) * 100)) : 0);

	function timerMatchesSlot(slot: ItemSlot): boolean {
		if (!hasLiveTimer || !liveTimer?.label) return false;
		const a = slot.title.toLowerCase(), b = liveTimer.label.toLowerCase();
		return !!(a && b && (a === b || (b.length >= 12 && a.startsWith(b.slice(0, 24))) || (a.length >= 12 && b.startsWith(a.slice(0, 24)))));
	}

	function checkActiveSlotVisibility() {
		if (!enableItemLive || !mountEl || !hasLiveTimer) return void onActiveItemVisibilityChange?.(false);
		const idx = (itemSlots ?? []).findIndex(timerMatchesSlot);
		const li = idx >= 0 ? mountEl.querySelectorAll<HTMLLIElement>('.gdoc-prose > ul[data-type="taskList"] > li')[idx] : null;
		if (!li) return void onActiveItemVisibilityChange?.(false);
		const r = li.getBoundingClientRect();
		onActiveItemVisibilityChange?.(r.top < window.innerHeight - 28 && r.top + 56 > 56);
	}

	function measureItemSlots() {
		if (!enableItemLive || !mountEl || !stageEl) return void ((itemSlots?.length) && (itemSlots = []));
		const stageRect = stageEl.getBoundingClientRect();
		itemSlots = Array.from(mountEl.querySelectorAll<HTMLLIElement>('.gdoc-prose > ul[data-type="taskList"] > li')).map((li, index) => {
			const rawFirst = (li.querySelector(':scope > div > p')?.textContent ?? li.textContent ?? '').trim();
			return {
				key: `slot-${index}`, index,
				top: Math.max(0, Math.round(li.getBoundingClientRect().top - stageRect.top + 6)),
				title: cleanItemTitle(rawFirst) || `Agenda item ${index + 1}`,
				minutes: extractItemTimeboxMinutes(li.textContent ?? '')
			};
		});
		checkActiveSlotVisibility();
	}

	function triggerItemTimer(slot: ItemSlot, mins: number) {
		openSlotKey = null;
		liveBlockStore?.onStartTimer?.(Math.max(1, Math.min(180, Math.round(mins) || 5)), slot.title);
	}

	async function uploadFilesInline(files: File[], dropPos?: number) {
		const ed = editor;
		if (!ed || readOnly || !files.length) return;
		uploadingImage = true;
		uploadError = '';
		try {
			const send = (withTeam: boolean) => {
				const fd = new FormData();
				if (withTeam && teamId > 0) fd.set('team_id', String(teamId));
				for (const f of files) fd.append('files', f);
				return fetch('/files/upload', { method: 'POST', body: fd });
			};
			let res = await send(true);
			if (res.status === 403 && teamId > 0) res = await send(false);
			if (!res.ok) return void (uploadError = res.status === 413 ? 'File is too large (max 32 MB).' : 'Could not upload image.');
			const uploaded = ((await res.json()) as { files?: { name: string; href: string; media_type?: string }[] }).files ?? [];
			if (!uploaded.length) return;
			let chain = ed.chain().focus();
			if (typeof dropPos === 'number') chain = chain.setTextSelection(dropPos);
			for (const f of uploaded) {
				if (/^image\//i.test(f.media_type ?? '') || /\.(png|jpe?g|gif|webp|avif)$/i.test(f.name)) {
					chain = chain.setImage({ src: `${f.href}?inline=1`, alt: f.name });
				} else {
					const safeName = f.name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
					chain = chain.insertContent(`<a href="${f.href.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">${safeName}</a>&nbsp;`);
				}
			}
			chain.run();
			emitCurrent(ed, true);
		} catch {
			uploadError = 'Could not upload image.';
		} finally {
			uploadingImage = false;
			if (imageInputEl) imageInputEl.value = '';
		}
	}

	function openSlashMenu(ed: Editor) {
		savedInsertPos = computeLineAfterPos(ed);
		savedSelectionPos = ed.state.selection.from;
		slashQuery = '';
		slashLine = ed.state.selection.$from.parent.textContent.trim();
		slashOpen = true;
	}

	function closeSlash() {
		slashOpen = false;
		slashQuery = '';
		tick().then(() => {
			if (inlineComposer === 'none') {
				savedInsertPos = savedSelectionPos = null;
				editor?.commands.focus(undefined, { scrollIntoView: false });
			}
		});
	}

	function toggleListSmart(ed: Editor, listKind: 'bulletList' | 'orderedList') {
		const tag = listKind === 'orderedList' ? 'ol' : 'ul';
		if (ed.isActive('taskItem') && !ed.isActive(listKind)) {
			const { from, to, empty } = ed.state.selection;
			if (!empty) {
				const holder = document.createElement('div');
				holder.appendChild(DOMSerializer.fromSchema(ed.schema).serializeFragment(ed.state.doc.slice(from, to).content));
				const lines = holder.innerHTML.replace(/<\/p>\s*<p[^>]*>/gi, '<br>').replace(/^<p[^>]*>|<\/p>$/gi, '').split(/<br\s*\/?>/i).map((l) => l.trim()).filter(Boolean);
				if (lines.length) return void ed.chain().focus().deleteRange({ from, to }).insertContent(`<${tag}>${lines.map((l) => `<li><p>${l}</p></li>`).join('')}</${tag}>`).run();
			} else if (!ed.isActive('bulletList') && !ed.isActive('orderedList')) {
				return void ed.chain().focus().insertContent(`<${tag}><li><p></p></li></${tag}>`).run();
			}
		}
		listKind === 'orderedList' ? ed.chain().focus().toggleOrderedList().run() : ed.chain().focus().toggleBulletList().run();
	}

	function insertFromSlash(inserted: string) {
		const ed = editor, restorePos = savedSelectionPos;
		slashOpen = false;
		slashQuery = '';
		savedInsertPos = savedSelectionPos = null;
		if (!ed) return;
		const focusPos = restorePos !== null ? Math.max(0, Math.min(restorePos, ed.state.doc.content.size)) : undefined;
		const focused = () => ed.chain().focus(focusPos, { scrollIntoView: false });

		if (inserted === '- ') return (focusPos !== undefined && focused().run(), toggleListSmart(ed, 'bulletList'));
		if (inserted === '- [ ] ') return void focused().toggleTaskList().run();
		if (inserted === '> ') return void focused().toggleBlockquote().run();
		if (inserted.startsWith('> ')) {
			const rest = inserted.slice(2);
			focused().setBlockquote().insertContent(rest ? renderInline(rest) : '').run();
			return emitCurrent(ed, true);
		}
		if (inserted === '### ') return void focused().toggleHeading({ level: 3 }).run();
		if (inserted === '\n---\n') return void focused().setHorizontalRule().run();

		const imgs = Array.from(inserted.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g));
		if (imgs.length) {
			let chain = focused();
			for (const m of imgs) chain = chain.setImage({ src: m[2], alt: m[1] || 'image' });
			const rem = inserted.replace(/!\[[^\]]*\]\([^)\s]+\)/g, '').trim();
			if (rem) chain = chain.insertContent(`${renderInline(rem)}&nbsp;`);
			chain.run();
			return emitCurrent(ed, true);
		}
		focused().insertContent(`${renderInline(inserted.trimEnd())}&nbsp;`).run();
		emitCurrent(ed, true);
	}

	function promptForLink() {
		const ed = editor;
		if (!ed || readOnly) return;
		const entered = window.prompt('Link URL (empty to remove):', (ed.getAttributes('link').href as string) || 'https://');
		if (entered === null) return;
		const url = entered.trim();
		if (!url) return void ed.chain().focus().extendMarkRange('link').unsetLink().run();
		const href = /^(?:https?:\/\/|mailto:|\/)/i.test(url) ? url : `https://${url}`;
		if (ed.state.selection.empty) ed.chain().focus().insertContent(`<a href="${href.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">${href}</a>&nbsp;`).run();
		else ed.chain().focus().extendMarkRange('link').setLink({ href }).run();
	}

	const runToolbar = (fn: (ed: Editor) => void) => { if (editor && !readOnly) (fn(editor), txTick++); };
	const indentList = (ed: Editor) =>
		ed.can().sinkListItem('taskItem') ? ed.chain().focus().sinkListItem('taskItem').run() : ed.can().sinkListItem('listItem') && ed.chain().focus().sinkListItem('listItem').run();
	const outdentList = (ed: Editor) =>
		ed.can().liftListItem('taskItem') ? ed.chain().focus().liftListItem('taskItem').run() : ed.can().liftListItem('listItem') && ed.chain().focus().liftListItem('listItem').run();

	export function addNote() {
		const ed = editor;
		if (!ed || readOnly) return;
		if (ed.isEmpty) return void ed.chain().focus().setBlockquote().run();
		const last = ed.state.doc.lastChild;
		if (last?.type.name === 'blockquote' && !last.textContent.trim()) return void ed.chain().focus('end').run();
		ed.chain().focus().insertContentAt(ed.state.doc.content.size, '<blockquote><p></p></blockquote>').focus('end').run();
	}

	export function appendHtml(html: string) {
		if (!editor || readOnly || !html.trim()) return;
		editor.chain().insertContentAt(editor.state.doc.content.size, html).run();
		emitCurrent(editor, true);
	}

	export const isFocused = () =>
		!!editor?.isFocused || slashOpen || inlineComposer !== 'none' || (typeof document !== 'undefined' && !!mountEl?.contains(document.activeElement));

	export function insertAgendaBlock(kind: 'ask' | 'decision', blockId: number) {
		const ed = editor;
		if (!ed || readOnly || blockId < 1) return;
		const blockType = ed.schema.nodes.agendaBlock;
		if (!blockType) return;
		const node = blockType.create({ kind, blockId }), doc = ed.state.doc;
		const targetPos = Math.max(0, Math.min(savedInsertPos ?? lastCursorAfterPos ?? computeLineAfterPos(ed), doc.content.size));
		let insertPos: number | null = null;
		try {
			const resolved = doc.resolve(targetPos);
			for (let d = resolved.depth; d >= 0; d--) {
				const idx = d === resolved.depth ? resolved.index(d) : resolved.indexAfter(d);
				if (resolved.node(d).canReplaceWith(idx, idx, blockType)) {
					insertPos = d === resolved.depth ? targetPos : resolved.after(d + 1);
					break;
				}
			}
		} catch {}
		if (insertPos !== null) {
			ed.view.dispatch(ed.state.tr.insert(insertPos, node));
			lastCursorAfterPos = Math.min(insertPos + node.nodeSize, ed.state.doc.content.size);
		} else {
			ed.chain().insertContentAt(targetPos, { type: 'agendaBlock', attrs: { kind, blockId } }).run();
			lastCursorAfterPos = Math.min(targetPos + node.nodeSize, ed.state.doc.content.size);
		}
		savedInsertPos = savedSelectionPos = null;
		emitCurrent(ed, true);
		requestAnimationFrame(() => {
			const el = mountEl?.querySelector<HTMLElement>(`[data-hub-block="${kind}"][data-id="${blockId}"]`);
			if (!el) return;
			const r = el.getBoundingClientRect();
			if (r.top < 72 || r.bottom > window.innerHeight - 24) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
		});
	}

	onMount(() => {
		if (!mountEl) return;
		const initialHtml = toEditorHtml(value);
		markSynced(initialHtml);
		syncedMeetingId = meetingId;

		const AgendaBlockNode = Node.create({
			name: 'agendaBlock', group: 'block', atom: true, selectable: true,
			addAttributes: () => ({ kind: { default: 'ask' }, blockId: { default: 0 } }),
			parseHTML: () => [{
				tag: 'div[data-hub-block]',
				getAttrs: (el) => {
					if (!(el instanceof HTMLElement)) return false;
					const k = el.getAttribute('data-hub-block'), bid = Number(el.getAttribute('data-id') || 0);
					return (k === 'ask' || k === 'decision') && Number.isInteger(bid) && bid >= 1 ? { kind: k, blockId: bid } : false;
				}
			}],
			renderHTML: ({ node }) => ['div', { 'data-hub-block': String(node.attrs.kind || 'ask'), 'data-id': String(node.attrs.blockId || 0) }],
			addNodeView: () => ({ node, getPos, editor: viewEd }) => {
				const dom = document.createElement('div');
				const blockKind = node.attrs.kind === 'decision' ? 'decision' : 'ask', blockIdNum = Number(node.attrs.blockId || 0);
				dom.className = 'agenda-block-host';
				dom.dataset.hubBlock = blockKind;
				dom.dataset.id = String(blockIdNum);
				const mounted = liveBlockStore?.onPost
					? mount(InlineAgendaBlock, {
							target: dom,
							props: {
								kind: blockKind, blockId: blockIdNum, store: liveBlockStore, onPost: liveBlockStore.onPost,
								onRemove: readOnly ? undefined : () => {
									onRemoveBlock?.(`${blockKind}:${blockIdNum}`);
									const pos = typeof getPos === 'function' ? getPos() : null;
									if (typeof pos === 'number') viewEd.chain().focus(undefined, { scrollIntoView: false }).deleteRange({ from: pos, to: pos + node.nodeSize }).run();
								}
							}
						})
					: null;
				return { dom, stopEvent: () => true, ignoreMutation: () => true, destroy: () => mounted && unmount(mounted) };
			}
		});

		const ed: Editor = new Editor({
			element: mountEl, editable: !readOnly, content: initialHtml,
			extensions: [
				StarterKit.configure({
					heading: { levels: [1, 2, 3] },
					link: { openOnClick: true, autolink: true, linkOnPaste: true, defaultProtocol: 'https', HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer' } }
				}),
				TaskList, TaskItem.configure({ nested: true }), Image.configure({ inline: false, allowBase64: false }), AgendaBlockNode,
				Placeholder.configure({ placeholder: placeholder || (mode === 'during' ? 'Take notes… (type / to insert)' : 'Start typing… (type / to insert)') })
			],
			editorProps: {
				attributes: { class: 'gdoc-prose', spellcheck: 'true' },
				handlePaste(_view, event) {
					if (readOnly) return false;
					const imgs = Array.from(event.clipboardData?.items ?? []).filter((it) => it.kind === 'file' && it.type.startsWith('image/')).map((it) => it.getAsFile()).filter((f): f is File => f !== null);
					if (!imgs.length) return false;
					event.preventDefault();
					uploadFilesInline(imgs);
					return true;
				},
				handleDrop(view, event, _slice, moved) {
					if (readOnly || moved) return false;
					const files = Array.from(event.dataTransfer?.files ?? []).filter((f) => f.size > 0);
					if (!files.length) return false;
					event.preventDefault();
					uploadFilesInline(files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
					return true;
				},
				handleTripleClick(view, pos, event) {
					const r = view.state.doc.resolve(pos);
					if (!r.parent.isTextblock) return false;
					let hasBreak = false, start = 0, end = r.parent.content.size;
					r.parent.forEach((child, off) => {
						if (child.type.name !== 'hardBreak') return;
						hasBreak = true;
						if (off + child.nodeSize <= r.parentOffset) start = off + child.nodeSize;
						else if (off >= r.parentOffset && end === r.parent.content.size) end = off;
					});
					if (!hasBreak) return false;
					event.preventDefault();
					view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, r.start() + start, r.start() + end)));
					return true;
				},
				handleKeyDown(view, event): boolean {
					const k = event.key.toLowerCase();
					if ((event.metaKey || event.ctrlKey) && (k === 's' || k === 'k')) {
						event.preventDefault();
						if (k === 's') (emitCurrent(ed, true), onSaveNow?.());
						else promptForLink();
						return true;
					}
					if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
						const fromPos = view.state.selection.$from, toPos = view.state.selection.$to;
						for (let d = fromPos.depth; d >= 1; d--) {
							const node = fromPos.node(d);
							if (node.type.name === 'blockquote') {
								if (/^\s*decision\s*:/i.test(node.textContent)) {
									const pType = view.state.schema.nodes.paragraph;
									if (!pType) return false;
									event.preventDefault();
									const afterBlock = fromPos.after(d);
									const curParentEnd = fromPos.end(fromPos.depth);
									const trailing = toPos.pos < curParentEnd ? view.state.doc.slice(toPos.pos, curParentEnd).content : null;
									let tr = view.state.tr;
									if (fromPos.pos !== toPos.pos) tr = tr.delete(fromPos.pos, toPos.pos);
									if (trailing && trailing.size > 0) tr = tr.delete(tr.mapping.map(fromPos.pos), tr.mapping.map(curParentEnd));
									const insertAt = tr.mapping.map(afterBlock);
									tr = tr.insert(insertAt, trailing && trailing.size > 0 ? pType.create(null, trailing) : pType.create());
									tr = tr.setSelection(TextSelection.create(tr.doc, insertAt + 1));
									view.dispatch(tr.scrollIntoView());
									return true;
								}
								break;
							}
						}
					}
					if (event.key === 'Tab' && (ed.isActive('bulletList') || ed.isActive('orderedList') || ed.isActive('taskList'))) {
						event.preventDefault();
						event.shiftKey ? outdentList(ed) : indentList(ed);
						return true;
					}
					if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && view.state.selection.empty) {
						const sel = view.state.selection;
						const before = sel.$from.parent.textBetween(0, sel.$from.parentOffset, '\0', '\0');
						if (!before || /[\s\u00a0]$/.test(before)) return (event.preventDefault(), openSlashMenu(ed), true);
					}
					return false;
				}
			},
			onFocus() {
				if (blurTimer) (clearTimeout(blurTimer), (blurTimer = null));
				editorFocused = true;
			},
			onBlur() {
				if (blurTimer) clearTimeout(blurTimer);
				blurTimer = setTimeout(() => { if (!editor?.isFocused && inlineComposer === 'none') editorFocused = false; }, 160);
			},
			onTransaction({ editor: trEd }) { txTick++; if (trEd.isFocused) lastCursorAfterPos = computeLineAfterPos(trEd); },
			onUpdate({ editor: updated }) {
				const next = normalizeHtml(updated.getHTML());
				if (next !== lastSynced) (markSynced(next), onChange?.(next, false));
			}
		});
		editor = ed;

		const updateSticky = () => (stickyTop = window.innerWidth <= 900 ? Math.round(document.querySelector<HTMLElement>('.mobile-topbar')?.getBoundingClientRect().height ?? 0) : 0);
		const onResize = () => (updateSticky(), measureItemSlots());
		const onDocClick = () => { if (openSlotKey) openSlotKey = null; };
		updateSticky();
		requestAnimationFrame(measureItemSlots);
		window.addEventListener('resize', onResize, { passive: true });
		window.addEventListener('scroll', checkActiveSlotVisibility, { passive: true, capture: true });
		window.addEventListener('click', onDocClick);
		const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
		const topbar = document.querySelector<HTMLElement>('.mobile-topbar');
		if (topbar) ro?.observe(topbar);
		ro?.observe(mountEl);
		return () => {
			window.removeEventListener('resize', onResize);
			window.removeEventListener('scroll', checkActiveSlotVisibility, { capture: true });
			window.removeEventListener('click', onDocClick);
			ro?.disconnect();
		};
	});

	$effect(() => {
		void [txTick, inPresent, presentSize, enableItemLive, liveTimer?.label, hasLiveTimer];
		if (typeof requestAnimationFrame !== 'undefined') {
			const raf = requestAnimationFrame(measureItemSlots);
			return () => cancelAnimationFrame(raf);
		}
	});

	onDestroy(() => { if (blurTimer) clearTimeout(blurTimer); editor?.destroy(); editor = null; });
	$effect(() => { if (editor && editor.isEditable !== !readOnly) editor.setEditable(!readOnly); });

	$effect(() => {
		const ed = editor;
		if (!ed) return;
		const incoming = toEditorHtml(value), canon = canonicalHtml(incoming);
		if (ed.isFocused || slashOpen || inlineComposer !== 'none' || mountEl?.contains(document.activeElement)) return;
		if (canon === lastSyncedCanon) return;
		if (canon === canonicalHtml(ed.getHTML())) return void markSynced(incoming);
		const prevY = syncedMeetingId === meetingId ? window.scrollY : null;
		syncedMeetingId = meetingId;
		markSynced(incoming);
		ed.commands.setContent(incoming || '', { emitUpdate: false });
		if (prevY !== null) {
			window.scrollTo({ top: prevY, behavior: 'instant' as ScrollBehavior });
			requestAnimationFrame(() => Math.abs(window.scrollY - prevY) > 4 && window.scrollTo({ top: prevY, behavior: 'instant' as ScrollBehavior }));
		}
	});

	const isActive = (name: string, attrs?: Record<string, unknown>) => (void txTick, editor ? editor.isActive(name, attrs) : false);
</script>

{#snippet tbBtn(label: string, title: string, onclick: () => void, cls = '', active = false, disabled = false)}
	<button type="button" class="tb-btn {cls}" class:active {title} {disabled} onmousedown={(e) => e.preventDefault()} {onclick}>{label}</button>
{/snippet}

{#snippet composerForm()}
	<form class="inline-composer" onsubmit={submitInlineComposer}>
		<input bind:this={composerInputEl} type="text" maxlength="200" required placeholder={inlineComposer === 'ask' ? 'Question to embed at cursor…' : 'Decision title…'} bind:value={composerTitle} />
		{#if inlineComposer === 'decision' && liveBlockStore?.decisionOptions?.length}
			<select class="inline-composer-scope" aria-label="Team" bind:value={composerTarget}>
				{#each liveBlockStore.decisionOptions as opt (opt.value)}
					<option value={opt.value}>{opt.label}</option>
				{/each}
			</select>
		{/if}
		{#if inlineComposer === 'decision'}<input type="text" maxlength="400" placeholder="Optional details…" bind:value={composerRule} />{/if}
		<button type="submit" class="btn small primary" disabled={composerBusy || !composerTitle.trim()}>{composerBusy ? 'Adding…' : inlineComposer === 'ask' ? 'Embed ask' : 'Embed decision'}</button>
		<button type="button" class="btn small ghost" onclick={() => ((inlineComposer = 'none'), (savedInsertPos = null))}>Cancel</button>
		{#if composerErr}<span class="gdoc-upload-err">{composerErr}</span>{/if}
	</form>
{/snippet}

<div class="gdoc-wrap" class:gdoc-present={inPresent} class:gdoc-readonly={readOnly} class:gdoc-compact={compact} class:gdoc-has-item-live={enableItemLive && (itemSlots?.length ?? 0) > 0} class:gdoc-timer-running={enableItemLive && hasLiveTimer}>
	{#if toolbarVisible}
		<div class="gdoc-toolbar-dock" style="--gdoc-sticky-top:{stickyTop}px;">
			<div class="gdoc-toolbar" role="toolbar" aria-label="Formatting">
				<div class="tb-group">
					{@render tbBtn('○', mode === 'doc' ? 'Checklist' : 'Agenda item', () => runToolbar((ed) => ed.chain().focus().toggleTaskList().run()), '', isActive('taskList') && !isActive('bulletList') && !isActive('orderedList'))}
					{@render tbBtn('•', 'Bullet list', () => runToolbar((ed) => toggleListSmart(ed, 'bulletList')), '', isActive('bulletList'))}
					{@render tbBtn('1.', 'Numbered list', () => runToolbar((ed) => toggleListSmart(ed, 'orderedList')), 'tb-text', isActive('orderedList'))}
				</div>
				<span class="tb-sep" aria-hidden="true"></span>
				<div class="tb-group">
					{@render tbBtn('B', 'Bold (⌘B)', () => runToolbar((ed) => ed.chain().focus().toggleBold().run()), 'tb-bold', isActive('bold'))}
					{@render tbBtn('I', 'Italic (⌘I)', () => runToolbar((ed) => ed.chain().focus().toggleItalic().run()), 'tb-italic', isActive('italic'))}
					{@render tbBtn('Code', 'Inline code', () => runToolbar((ed) => ed.chain().focus().toggleCode().run()), 'tb-text', isActive('code'))}
					{@render tbBtn('H2', 'Heading 2', () => runToolbar((ed) => ed.chain().focus().toggleHeading({ level: 2 }).run()), 'tb-text', isActive('heading', { level: 2 }))}
					{@render tbBtn('H3', 'Heading 3', () => runToolbar((ed) => ed.chain().focus().toggleHeading({ level: 3 }).run()), 'tb-text', isActive('heading', { level: 3 }))}
				</div>
				<span class="tb-sep" aria-hidden="true"></span>
				<div class="tb-group">
					{@render tbBtn('Note', 'Note', () => runToolbar((ed) => ed.chain().focus().toggleBlockquote().run()), 'tb-text', isActive('blockquote'))}
					{@render tbBtn('Link', 'Link (⌘K)', promptForLink, 'tb-text', isActive('link'))}
					{@render tbBtn(uploadingImage ? 'Uploading…' : 'Image', 'Insert image', () => imageInputEl?.click(), 'tb-text', false, uploadingImage)}
					{#if enableItemLive && canManageLive && liveBlockStore?.onCreateAsk && liveBlockStore?.onCreateDecision}
						<span class="tb-sep" aria-hidden="true"></span>
						{@render tbBtn('+ Ask', 'Embed question', () => toggleInlineComposer('ask'), 'tb-text', inlineComposer === 'ask')}
						{@render tbBtn('+ Decision', 'Embed decision', () => toggleInlineComposer('decision'), 'tb-text', inlineComposer === 'decision')}
					{/if}
				</div>
			</div>
			{#if inlineComposer !== 'none'}{@render composerForm()}{/if}
		</div>
	{:else if inlineComposer !== 'none' && !readOnly}
		<div class="inline-composer-sticky">{@render composerForm()}</div>
	{/if}
	{#if !readOnly}
		<input bind:this={imageInputEl} type="file" accept="image/*" multiple hidden onchange={(e) => { const f = Array.from(e.currentTarget.files ?? []); if (f.length) uploadFilesInline(f); }} />
		{#if uploadError}<p class="gdoc-upload-err">{uploadError}</p>{/if}
	{/if}

	<div class="gdoc-stage" bind:this={stageEl}>
		<div class="gdoc-surface" bind:this={mountEl}></div>
		{#if enableItemLive && itemSlots?.length}
			<div class="item-live-layer" aria-label="Agenda item timers">
				{#each itemSlots as slot (slot.key)}
					{@const isActiveSlot = timerMatchesSlot(slot)}
					{@const isOpen = openSlotKey === slot.key}
					{#if isActiveSlot || slot.minutes !== null || canManageLive}
						<div class="item-live-anchor" class:is-open={isOpen} class:is-empty={!isActiveSlot && slot.minutes === null} style="top:{slot.top}px;" onmousedown={(e) => e.stopPropagation()}>
							{#if isActiveSlot && liveTimer}
								<div class="item-timer-live" class:is-warn={timerWarning} class:is-expired={timerExpired}>
									<span class="item-clock">{formatCountdown(liveRemainingSec)}</span>
									{#if timerExpired}<span class="item-up-tag">UP</span>{/if}
									{#if canManageLive}
										{#if liveTimer.running}<button type="button" class="item-ctl" title="Pause" onclick={(e) => (e.stopPropagation(), liveBlockStore?.onPauseTimer?.())}>⏸</button>
										{:else if liveRemainingSec > 0}<button type="button" class="item-ctl" title="Resume" onclick={(e) => (e.stopPropagation(), liveBlockStore?.onResumeTimer?.())}>▶</button>{/if}
										<button type="button" class="item-ctl" title="+1m" onclick={(e) => (e.stopPropagation(), liveBlockStore?.onAddMinute?.())}>+1m</button>
										<button type="button" class="item-ctl" title="Stop" onclick={(e) => (e.stopPropagation(), liveBlockStore?.onClearTimer?.())}>×</button>
									{/if}
									{#if liveTimer.durationSec > 0}<span class="item-timer-bar" aria-hidden="true"><span style="width:{timerPct}%;"></span></span>{/if}
								</div>
							{:else if slot.minutes !== null}
								{#if canManageLive}
									<div class="item-pill-group">
										<button type="button" class="item-start-pill" title="Start {slot.minutes}m" onclick={(e) => (e.stopPropagation(), triggerItemTimer(slot, slot.minutes!))}>▶ {slot.minutes}m</button>
										<button type="button" class="item-more-btn" title="Edit timer" onclick={(e) => { e.stopPropagation(); openSlotKey = isOpen ? null : ((slotCustomMin = slot.minutes ?? 5), slot.key); }}>✎</button>
									</div>
								{:else}
									<span class="item-time-tag">{slot.minutes}m</span>
								{/if}
							{:else if canManageLive}
								<button type="button" class="item-add-pill" onclick={(e) => { e.stopPropagation(); openSlotKey = isOpen ? null : ((slotCustomMin = 5), slot.key); }}>+ <span class="item-add-label">Timer</span></button>
							{/if}
							{#if isOpen && canManageLive}
								<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
								<form class="item-popover" onclick={(e) => e.stopPropagation()} onsubmit={(e) => { e.preventDefault(); saveItemTimer(slot.index, Math.max(1, Math.min(180, Math.round(Number(slotCustomMin)) || 5))); }}>
									<input type="number" min="1" max="180" bind:value={slotCustomMin} aria-label="Minutes" />
									<span class="hint" style="margin:0;">min</span>
									<button type="submit" class="btn small">Save</button>
									<button type="button" class="btn small primary" onclick={() => { const m = Math.max(1, Math.min(180, Math.round(Number(slotCustomMin)) || 5)); saveItemTimer(slot.index, m); triggerItemTimer(slot, m); }}>Start</button>
									{#if slot.minutes !== null}<button type="button" class="btn small ghost" onclick={() => saveItemTimer(slot.index, null)}>×</button>{/if}
								</form>
							{/if}
						</div>
					{/if}
				{/each}
			</div>
		{/if}
	</div>

	{#if !readOnly && showToolbar && !inPresent && mode !== 'doc'}
		<button type="button" class="gdoc-append-btn" onclick={() => { if (!editor || readOnly) return; if (mode === 'during') return addNote(); editor.chain().focus('end').insertContent('<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p></p></li></ul>').run(); }}>
			{mode === 'during' ? '+ Add a note' : '+ Add agenda item'}
		</button>
	{/if}
</div>

<SlashMenu open={slashOpen} query={slashQuery} {meetingId} {meetingTitle} currentLine={slashLine} {teamId} {canCreateAction} {actionPeople} {defaultDue} decisionOptions={decisionOptions.length ? decisionOptions : (liveBlockStore?.decisionOptions ?? [])} defaultDecisionTarget={liveBlockStore?.defaultDecisionTarget || defaultDecisionTarget} mode={mode === 'doc' ? 'before' : mode} onInsert={insertFromSlash} onClose={closeSlash} {onActionCreated} onCreateDecision={enableItemLive && canManageLive && liveBlockStore?.onCreateDecision ? async (title, rule, target) => { const id = await liveBlockStore.onCreateDecision!(title, rule, target); if (id) insertAgendaBlock('decision', id); return id; } : undefined} {onStartInput} {onStartTimer} />

<style>
	.gdoc-wrap { display: flex; flex-direction: column; gap: 10px; }
	.gdoc-compact { gap: 4px; }
	.gdoc-toolbar-dock { position: sticky; top: var(--gdoc-sticky-top, 0px); z-index: 15; margin: 0; padding: 4px 0 8px; background: color-mix(in srgb, var(--bg) 92%, transparent); border-bottom: 1px solid var(--line); backdrop-filter: blur(10px); }
	.gdoc-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; }
	.tb-group { display: inline-flex; align-items: center; gap: 2px; }
	.tb-sep { width: 1px; height: 15px; margin: 0 5px; background: var(--line); }
	.tb-btn { display: inline-flex; align-items: center; justify-content: center; min-width: 26px; height: 26px; padding: 0 6px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--muted); font: 500 0.82rem/1 var(--sans); cursor: pointer; }
	.tb-btn:hover:not(:disabled) { color: var(--fg); background: color-mix(in srgb, var(--fg) 8%, transparent); }
	.tb-btn:disabled { opacity: 0.35; cursor: default; }
	.tb-btn.active { background: color-mix(in srgb, var(--blue, #60a5fa) 18%, transparent); color: var(--blue, #60a5fa); }
	.tb-text { font-size: 0.78rem; font-weight: 500; }
	.tb-bold { font-weight: 800; }
	.tb-italic { font-style: italic; font-family: Georgia, serif; }
	.inline-composer-sticky { position: fixed; top: 66px; left: 50%; transform: translateX(-50%); width: min(760px, calc(100vw - 32px)); z-index: 10040; }
	.inline-composer { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; padding: 8px 10px; border-radius: 9px; border: 1px solid color-mix(in srgb, var(--blue, #60a5fa) 45%, var(--line-strong)); background: color-mix(in srgb, var(--surface) 96%, var(--bg)); box-shadow: 0 10px 28px -10px rgb(0 0 0 / 0.75); }
	.inline-composer input { flex: 1 1 200px; min-width: 0; height: 30px; padding: 0 9px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); font-size: 0.86rem; }
	.inline-composer-scope { width: auto; flex: 0 0 auto; min-height: 30px; height: 30px; padding: 0 28px 0 9px; border-radius: 6px; border: 1px solid var(--line); background-color: var(--bg); color: var(--fg); font-size: 0.84rem; }
	.gdoc-stage { position: relative; }
	.gdoc-surface { min-height: 120px; padding: 4px 2px; cursor: text; }
	.gdoc-has-item-live .gdoc-surface :global(.gdoc-prose > ul[data-type='taskList'] > li > div > p:first-child) { padding-right: 104px; }
	.gdoc-has-item-live.gdoc-timer-running .gdoc-surface :global(.gdoc-prose > ul[data-type='taskList'] > li > div > p:first-child) { padding-right: 176px; }
	.item-live-layer { position: absolute; inset: 0; pointer-events: none; z-index: 6; }
	.item-live-anchor { position: absolute; right: 2px; display: inline-flex; align-items: center; pointer-events: auto; font-size: 0.8rem; }
	.item-live-anchor.is-open { z-index: 25; }
	.item-live-anchor.is-empty { opacity: 0.32; transition: opacity 0.14s ease; }
	.item-live-anchor.is-empty:hover, .item-live-anchor.is-empty:focus-within, .item-live-anchor.is-open { opacity: 1; }
	.item-pill-group { display: inline-flex; align-items: center; gap: 3px; }
	.item-start-pill, .item-add-pill, .item-more-btn { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 8px; border-radius: 999px; border: 1px solid var(--line); background: color-mix(in srgb, var(--surface-2) 86%, var(--bg)); color: var(--muted); font: 600 0.75rem/1 var(--mono); cursor: pointer; }
	.item-add-pill { font-family: var(--sans); font-weight: 500; background: transparent; border-style: dashed; }
	.item-more-btn { padding: 0 6px; font-family: var(--sans); background: transparent; border-color: transparent; opacity: 0.6; }
	.item-live-anchor:hover .item-more-btn, .item-live-anchor.is-open .item-more-btn { opacity: 1; border-color: var(--line); background: var(--surface-2); }
	.item-start-pill:hover, .item-add-pill:hover, .item-more-btn:hover { border-color: var(--line-strong); color: var(--fg); background: var(--raised); }
	.item-time-tag { display: inline-flex; align-items: center; height: 24px; padding: 0 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); font: 600 0.72rem/1 var(--mono); }
	.item-timer-live { position: relative; overflow: hidden; display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 7px 2px 10px; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--blue, #60a5fa) 55%, var(--line)); background: color-mix(in srgb, var(--blue, #60a5fa) 14%, var(--surface)); color: var(--fg); }
	.item-timer-live.is-warn { border-color: color-mix(in srgb, #f59e0b 65%, var(--line)); background: color-mix(in srgb, #f59e0b 16%, var(--surface)); }
	.item-timer-live.is-expired { border-color: color-mix(in srgb, var(--accent) 75%, var(--line)); background: color-mix(in srgb, var(--accent) 22%, var(--surface)); }
	.item-clock { font: 750 0.82rem/1 var(--mono); font-variant-numeric: tabular-nums; }
	.item-timer-live.is-warn .item-clock { color: #fbbf24; }
	.item-timer-live.is-expired .item-clock, .item-up-tag { color: #fda4af; }
	.item-up-tag { font: 800 0.64rem/1 var(--sans); }
	.item-ctl { border: 0; background: color-mix(in srgb, var(--fg) 10%, transparent); color: var(--fg); font: 600 0.7rem/1 var(--sans); height: 20px; padding: 0 5px; border-radius: 999px; cursor: pointer; }
	.item-timer-bar { position: absolute; left: 0; right: 0; bottom: 0; height: 2.5px; background: color-mix(in srgb, var(--fg) 10%, transparent); }
	.item-timer-bar > span { display: block; height: 100%; background: var(--blue, #60a5fa); transition: width 0.45s linear; }
	.item-timer-live.is-warn .item-timer-bar > span { background: #f59e0b; }
	.item-timer-live.is-expired .item-timer-bar > span { background: var(--accent); }
	.item-popover { position: absolute; top: calc(100% + 6px); right: 0; padding: 6px 8px; border-radius: 10px; border: 1px solid var(--line-strong); background: var(--surface); box-shadow: 0 16px 38px -10px rgb(0 0 0 / 0.75); display: flex; align-items: center; gap: 5px; }
	.item-popover input { width: 56px; height: 28px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); font: 600 0.82rem/1 var(--mono); }
	@media (max-width: 640px) {
		.gdoc-has-item-live .gdoc-surface :global(.gdoc-prose > ul[data-type='taskList'] > li > div > p:first-child) { padding-right: 78px; }
		.gdoc-has-item-live.gdoc-timer-running .gdoc-surface :global(.gdoc-prose > ul[data-type='taskList'] > li > div > p:first-child) { padding-right: 132px; }
		.item-add-label { display: none; }
	}
	.gdoc-append-btn { align-self: flex-start; padding: 5px 6px; border: 0; background: transparent; color: var(--muted); font: 500 0.84rem/1.4 var(--sans); opacity: 0.7; cursor: pointer; border-radius: 6px; }
	.gdoc-append-btn:hover { opacity: 1; background: color-mix(in srgb, var(--raised) 50%, transparent); }
	.gdoc-compact .gdoc-surface { min-height: 44px; padding: 6px 8px; }
	.gdoc-readonly .gdoc-surface { min-height: 0; padding: 2px 0; cursor: default; }
	.gdoc-present .gdoc-surface { font-size: var(--present-size, 1.35rem); line-height: 1.62; padding: 16px 18px; }
	.gdoc-present.gdoc-compact .gdoc-surface { padding: 6px 2px; }
	.gdoc-upload-err { margin: 0; font-size: 0.82rem; color: var(--bad, #f87171); }
	.gdoc-surface :global(.gdoc-prose) { outline: none; padding-left: 1.7em; font-size: 0.98rem; line-height: 1.6; color: var(--fg); word-break: break-word; }
	.gdoc-compact .gdoc-surface :global(.gdoc-prose) { padding-left: 0; }
	.gdoc-present .gdoc-surface :global(.gdoc-prose) { font-size: inherit; line-height: inherit; }
	.gdoc-surface :global {
		.gdoc-prose > *:first-child { margin-top: 0; }
		.gdoc-prose > *:last-child { margin-bottom: 0; }
		.gdoc-prose p { margin: 0.35em 0; }
		.gdoc-prose h1 { font-size: 1.45em; font-weight: 800; margin: 0.9em 0 0.35em; line-height: 1.25; }
		.gdoc-prose h2 { font-size: 1.25em; font-weight: 750; margin: 0.85em 0 0.3em; line-height: 1.3; }
		.gdoc-prose h3 { font-size: 1.08em; font-weight: 700; margin: 0.75em 0 0.25em; line-height: 1.35; }
		.gdoc-prose a { color: var(--blue, #60a5fa); text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
		.gdoc-prose code { font-family: var(--mono); font-size: 0.88em; padding: 1px 5px; border-radius: 4px; background: var(--raised); }
		.gdoc-prose hr { border: 0; border-top: 1px solid var(--line); margin: 0.9em 0; }
		.gdoc-prose img { display: block; max-width: 100%; max-height: 460px; height: auto; margin: 0.65em 0; border-radius: 8px; border: 1px solid var(--line); background: var(--surface-2); }
		.gdoc-prose img.ProseMirror-selectednode { outline: 2px solid var(--blue, #60a5fa); outline-offset: 2px; }
		.gdoc-prose ul:not([data-type='taskList']) { list-style: disc; padding-left: 1.45em; margin: 0.35em 0; }
		.gdoc-prose ul:not([data-type='taskList']) ul { list-style: circle; margin: 0.15em 0; }
		.gdoc-prose ul:not([data-type='taskList']) ul ul { list-style: square; }
		.gdoc-prose ol { list-style: decimal; padding-left: 1.55em; margin: 0.35em 0; }
		.gdoc-prose ol > li { margin: 0.35em 0; }
		.gdoc-prose ol > li > ul { margin: 0.2em 0 0.35em; }
		.gdoc-prose li { margin: 0.2em 0; }
		.gdoc-prose li > p { margin: 0.15em 0; }
		.gdoc-prose ul[data-type='taskList'] { list-style: none; padding-left: 0; margin: 0.25em 0; }
		.gdoc-prose ul[data-type='taskList'] ul[data-type='taskList'] { padding-left: 1.55em; margin: 0.2em 0; }
		.gdoc-prose ul[data-type='taskList'] > li { display: flex; align-items: flex-start; gap: 0.65em; margin: 0; padding: 8px 0; border-bottom: 1px solid color-mix(in srgb, var(--line) 45%, transparent); }
		.gdoc-prose > ul[data-type='taskList'] > li { margin-left: -1.7em; }
		.gdoc-prose ul[data-type='taskList'] > li:last-child { border-bottom: 0; }
		.gdoc-prose ul[data-type='taskList'] ul[data-type='taskList'] > li { padding: 4px 0; border-bottom: 0; }
		.gdoc-prose ul[data-type='taskList'] > li > label { flex: 0 0 auto; display: inline-flex; align-items: center; margin: 0.28em 0 0; user-select: none; }
		.gdoc-prose ul[data-type='taskList'] > li > label > span { display: none; }
		.gdoc-prose ul[data-type='taskList'] > li > label input[type='checkbox'] { appearance: none; -webkit-appearance: none; width: 1.05em; height: 1.05em; margin: 0; border-radius: 50%; border: 1.5px solid color-mix(in srgb, var(--muted) 55%, var(--line)); background: transparent; cursor: pointer; position: relative; }
		.gdoc-prose ul[data-type='taskList'] > li > label input[type='checkbox']:hover { border-color: var(--fg); }
		.gdoc-prose ul[data-type='taskList'] > li > label input[type='checkbox']:checked { background: color-mix(in srgb, var(--good, #34d399) 22%, var(--surface)); border-color: color-mix(in srgb, var(--good, #34d399) 65%, var(--line)); }
		.gdoc-prose ul[data-type='taskList'] > li > label input[type='checkbox']:checked::after { content: ''; position: absolute; left: 0.31em; top: 0.13em; width: 0.25em; height: 0.5em; border: solid var(--good, #34d399); border-width: 0 1.8px 1.8px 0; transform: rotate(42deg); }
		.gdoc-prose ul[data-type='taskList'] > li > div { flex: 1 1 auto; min-width: 0; }
		.gdoc-prose ul[data-type='taskList'] > li > div > p:first-child { margin-top: 0; }
		.gdoc-prose ul[data-type='taskList'] > li[data-checked='true'] > div > p { text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--muted) 55%, transparent); color: var(--muted); opacity: 0.7; }
		.gdoc-prose blockquote { margin: 0.45em 0; padding: 6px 12px; border-left: 3px solid var(--blue, #60a5fa); background: color-mix(in srgb, var(--blue-surface, rgba(59, 130, 246, 0.12)) 65%, transparent); color: color-mix(in srgb, var(--blue, #60a5fa) 62%, var(--fg)); border-radius: 0 8px 8px 0; }
		.gdoc-prose p.is-editor-empty:first-child::before { content: attr(data-placeholder); float: left; color: var(--muted); opacity: 0.55; pointer-events: none; height: 0; }
	}
	.gdoc-compact .gdoc-surface :global(.gdoc-prose > ul[data-type='taskList'] > li) { margin-left: 0; }
</style>
