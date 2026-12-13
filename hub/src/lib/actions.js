// @ts-nocheck
// Browser behaviors as Svelte actions (`use:name`).

const on = (el, ev, fn, opts) => {
	el.addEventListener(ev, fn, opts);
	return () => el.removeEventListener(ev, fn, opts);
};
const listen = (...offs) => ({ destroy: () => offs.forEach((f) => f?.()) });
const mk = (tag, props = {}, doc = document) => Object.assign(doc.createElement(tag), props);

/** Library filters: hide items that don't match the chosen author or type. */
export function libraryFilters(filters) {
	const section = filters.closest('.meeting-library');
	const author = filters.querySelector('[data-library-author-filter]');
	const type = filters.querySelector('[data-library-type-filter]');
	return listen(
		on(filters, 'change', () => {
			let visible = 0;
			for (const item of section.querySelectorAll('[data-library-item]')) {
				item.hidden = !!((author.value && item.dataset.libraryAuthor !== author.value) || (type.value && item.dataset.libraryType !== type.value));
				if (!item.hidden) visible++;
			}
			section.querySelector('[data-library-no-results]').hidden = visible > 0;
		})
	);
}

/** <input type=file>: refuse selections exceeding `limit` bytes (default 8 MiB). */
export function fileLimit(input, limit = 8 * 1024 * 1024) {
	return listen(
		on(input, 'change', () => {
			const over = [...input.files].reduce((t, f) => t + f.size, 0) > limit;
			input.setCustomValidity(over ? `Choose files totaling no more than ${limit / 1024 / 1024} MiB.` : '');
			if (input.validationMessage) input.reportValidity();
		})
	);
}

/** Submit a form as soon as a <select> inside it changes. */
export const submitOnSelect = (form) => listen(on(form, 'change', (e) => e.target.tagName === 'SELECT' && form.requestSubmit()));

/** Tabs switching panels in place. `{ url: true }` keeps history in sync. */
export function tabs(group, opts = {}) {
	const list = [...group.querySelectorAll(opts.url ? ':scope > [role="tablist"] > [role="tab"]' : '[role="tab"]')];
	const select = (tab, updateUrl = false) => {
		for (const opt of list) {
			const active = opt === tab;
			opt.setAttribute('aria-selected', String(active));
			opt.tabIndex = active ? 0 : -1;
			document.getElementById(opt.getAttribute('aria-controls')).hidden = !active;
		}
		if (updateUrl && tab.href) history.replaceState(history.state, '', tab.href);
	};
	const offs = list.flatMap((tab, i) => [
		on(tab, 'click', (e) => {
			if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
			e.preventDefault();
			select(tab, !!opts.url);
		}),
		on(tab, 'keydown', (e) => {
			const n = list.length;
			const next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'ArrowLeft' ? (i + n - 1) % n : null;
			if (next === null) return;
			e.preventDefault();
			select(list[next], !!opts.url);
			list[next].focus();
		})
	]);
	if (opts.url) {
		const reveal = () => {
			const target = document.getElementById(location.hash.slice(1));
			const panel = target?.closest('[role="tabpanel"]');
			if (!panel || !group.contains(panel)) return;
			select(list.find((t) => t.getAttribute('aria-controls') === panel.id));
			target.scrollIntoView({ block: 'start' });
		};
		reveal();
		offs.push(on(window, 'hashchange', reveal));
	}
	return listen(...offs);
}

/** Button that opens the named <dialog> and restores focus on close. */
export function opensDialog(button, id) {
	return listen(
		on(button, 'click', () => {
			const dialog = document.getElementById(id);
			if (!(dialog instanceof HTMLDialogElement)) return;
			dialog.showModal();
			dialog.addEventListener('close', () => button.focus(), { once: true });
		})
	);
}

/** Close a <dialog> when its backdrop is clicked. */
export const backdropClose = (dialog) => listen(on(dialog, 'click', (e) => e.target === dialog && dialog.close()));

function showReason(box, why) {
	box.querySelector('.label').textContent = why;
	box.hidden = false;
}

/** Reveal a meeting's reason input when date or time changes. */
export function reasonBox(box) {
	const form = box.closest('form');
	const input = box.querySelector('input');
	const timing = ['date', 'time', 'end_time'].map((n) => form.elements[n]).filter(Boolean);
	const was = timing.map((el) => el.value);
	return listen(
		on(form, 'change', (e) => {
			if (!timing.includes(e.target)) return;
			input.required = timing.some((el, i) => el.value !== was[i]);
			if (input.required) showReason(box, 'Reason for the new date or time');
			else if (!input.value.trim()) box.hidden = true;
		})
	);
}

/** Page-wide listeners: confirm prompts, required-reason submitters, and menu closing. */
export function globalBehaviors() {
	const openMenus = () => document.querySelectorAll('details.menu[open]');
	let pendingNeed = null;
	const offs = [
		on(document, 'submit', (e) => {
			const name = e.submitter?.dataset.needs;
			const field = name && e.target.querySelector(`[name=${name}]`);
			if (!field || field.value.trim()) {
				if (pendingNeed?.field && e.target.contains(pendingNeed.field)) pendingNeed = null;
				return;
			}
			e.preventDefault();
			e.stopImmediatePropagation();
			pendingNeed = { form: e.target, field, submitter: e.submitter };
			const box = field.closest('[data-reason]');
			if (box) showReason(box, 'Reason for canceling');
			field.required = true;
			field.reportValidity();
			field.focus();
		}),
		on(document, 'keydown', (e) => {
			if (e.key !== 'Enter' || !pendingNeed || e.target !== pendingNeed.field) return;
			const { form, field, submitter } = pendingNeed;
			if (!field.value.trim() || !form.isConnected || !submitter.isConnected) return;
			e.preventDefault();
			pendingNeed = null;
			form.requestSubmit(submitter);
		}),
		on(document, 'submit', (e) => {
			const msg = e.submitter?.dataset.confirm || e.target.dataset.confirm;
			if (msg && !confirm(msg)) e.preventDefault();
		}),
		on(document, 'click', (e) => {
			for (const menu of openMenus()) if (!menu.contains(e.target)) menu.open = false;
		}),
		on(document, 'keydown', (e) => {
			if (e.key !== 'Escape') return;
			for (const menu of openMenus()) {
				menu.open = false;
				menu.querySelector('summary')?.focus();
			}
		})
	];
	return () => offs.forEach((f) => f());
}

/** Save changed attendance entries sequentially without clobbering concurrent check-ins. */
export function attendanceAutosave(form) {
	let pending = Promise.resolve();
	const status = form.querySelector('[data-attendance-status]');
	const save = (entries) => {
		if (!status) return form.requestSubmit();
		status.textContent = 'Saving…';
		pending = pending
			.then(async () => {
				const res = await fetch(form.action, { method: 'POST', body: new URLSearchParams(entries) });
				if (!res.ok || !res.url.includes('ok=attendance')) throw new Error('Save failed');
			})
			.then(() => (status.textContent = 'Saved'))
			.catch(() => (status.textContent = 'Could not save attendance. Please try again.'));
	};
	return listen(
		on(form, 'change', (e) => e.target.matches('input[type="radio"]:checked') && save([[e.target.name, e.target.value]])),
		on(form, 'attendance-mark-all', () => save([...form.querySelectorAll('input[type="radio"][value="present"]:checked')].map((i) => [i.name, i.value])))
	);
}

/** Attendance: mark everyone present in one click. */
export function allPresent(btn) {
	return listen(
		on(btn, 'click', () => {
			for (const r of btn.form.querySelectorAll('input[type=radio][value=present]')) r.checked = true;
			btn.form.dispatchEvent(new Event('attendance-mark-all'));
		})
	);
}

/** Scroll attendance history table to the latest column when first opened. */
export function scrollToEnd(details) {
	return listen(on(details, 'toggle', () => { const t = details.open && details.querySelector('.table-scroll'); if (t) t.scrollLeft = t.scrollWidth; }, { once: true }));
}

/** Team + people checkbox picker with "whole club" lock and automatic team sync. */
export function picker(node) {
	const boxes = [...node.querySelectorAll('.picker-list input[type=checkbox]')];
	const teams = [...node.querySelectorAll('.picker-teams input[type=checkbox]')];
	const club = teams.find((t) => t.value === 'club');
	const count = node.querySelector('[data-picker-count]');
	const onTeam = (box, team) => team === club || !!box.closest('label').dataset.teams?.split(' ').includes(team.value);
	const members = (team) => boxes.filter((b) => onTeam(b, team));
	const sync = () => {
		for (const b of boxes) b.disabled = !!club?.checked;
		if (count) {
			const n = boxes.filter((b) => b.checked).length;
			count.textContent = n === 1 ? '1 person' : `${n} people`;
		}
		node.dispatchEvent(new Event('people-sync', { bubbles: true }));
	};
	if (teams.length) node.append(mk('input', { type: 'hidden', name: 'people_synced', value: '1' }));
	for (const team of teams) {
		team.addEventListener('change', () => {
			if (team === club) teams.forEach((t) => t !== club && (t.checked = false));
			else if (club?.checked) {
				club.checked = false;
				boxes.forEach((b) => (b.checked = false));
			}
			for (const b of members(team)) b.checked = team.checked || teams.some((t) => t.checked && onTeam(b, t));
			sync();
		});
	}
	for (const b of boxes) {
		b.addEventListener('change', () => {
			if (!b.checked) teams.forEach((t) => t.checked && onTeam(b, t) && !members(t).some((x) => x.checked) && (t.checked = false));
			sync();
		});
	}
	node.querySelector('[data-picker-clear]')?.addEventListener('click', () => {
		[...boxes, ...teams].forEach((x) => (x.checked = false));
		sync();
	});
	sync();
}

// Searchable people comboboxes (<select data-person> and [data-pick-people]).
const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
let comboSeq = 0;

function combo({ input, wrap, options, pick }) {
	const listId = `combo-${++comboSeq}`;
	const list = mk('ul', { id: listId, className: 'combo-list', hidden: true });
	list.setAttribute('role', 'listbox');
	Object.assign(input, { autocomplete: 'off', spellcheck: false });
	for (const [k, v] of [['role', 'combobox'], ['aria-autocomplete', 'list'], ['aria-expanded', 'false'], ['aria-controls', listId]]) input.setAttribute(k, v);
	wrap.append(list);

	let shown = [], active = -1, typed = false, ptrX = -1, ptrY = -1;
	const resetPtr = () => { ptrX = ptrY = -1; };
	const highlight = (scroll = true) => {
		[...list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
		const li = list.children[active];
		if (li) { input.setAttribute('aria-activedescendant', li.id); if (scroll) li.scrollIntoView({ block: 'nearest' }); }
		else input.removeAttribute('aria-activedescendant');
	};
	const close = () => {
		list.hidden = true;
		input.setAttribute('aria-expanded', 'false');
		input.removeAttribute('aria-activedescendant');
	};
	const choose = (i) => { if (shown[i]) { typed = false; pick(shown[i]); } };
	const render = () => {
		const q = typed ? fold(input.value) : '';
		const words = q.split(' ').filter(Boolean);
		const starts = (name) => words.every((w) => name.startsWith(w) || name.includes(' ' + w));
		shown = options()
			.map((o) => ({ o, name: fold(o.text) }))
			.filter(({ name }) => words.every((w) => name.includes(w)))
			.sort((a, b) => Number(starts(b.name)) - Number(starts(a.name)))
			.map(({ o }) => o);
		list.replaceChildren(
			...shown.map((o, i) => {
				const li = mk('li', { id: `${listId}-${i}`, textContent: o.text });
				li.setAttribute('role', 'option');
				if (o.blank) li.classList.add('combo-blank');
				li.addEventListener('pointermove', (e) => {
					if (ptrX < 0) { ptrX = e.clientX; ptrY = e.clientY; return; }
					if (Math.abs(e.clientX - ptrX) < 2 && Math.abs(e.clientY - ptrY) < 2) return;
					ptrX = e.clientX; ptrY = e.clientY;
					if (active !== i) { active = i; highlight(false); }
				});
				li.addEventListener('mousedown', (e) => e.preventDefault());
				li.addEventListener('click', () => choose(i));
				return li;
			})
		);
		if (!shown.length) list.append(mk('li', { className: 'combo-none', textContent: q ? 'No one matches' : 'No one left to add' }));
		active = shown.length ? 0 : -1;
		resetPtr();
		list.hidden = false;
		input.setAttribute('aria-expanded', 'true');
		highlight();
	};
	input.addEventListener('focus', () => { typed = false; input.select(); render(); });
	input.addEventListener('click', () => list.hidden && render());
	input.addEventListener('input', () => { typed = true; render(); });
	input.addEventListener('keydown', (e) => {
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			if (list.hidden) return render();
			if (!shown.length) return;
			resetPtr();
			active = (active + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
			highlight();
		} else if (e.key === 'Enter' && !list.hidden) { e.preventDefault(); choose(active); }
		else if (e.key === 'Escape' && !list.hidden) { e.preventDefault(); e.stopPropagation(); close(); input.dispatchEvent(new Event('combo-cancel')); }
	});
	input.addEventListener('blur', () => { close(); input.dispatchEvent(new Event('combo-cancel')); });
	return { render, close };
}

/** <select data-person>: searchable single-person combobox. */
export function personSelect(select) {
	if (select.dataset.enhanced && select.nextElementSibling?.classList.contains('combo')) select.nextElementSibling.remove();
	select.dataset.enhanced = '1';
	select.classList.add('combo-native');
	select.tabIndex = -1;
	select.setAttribute('aria-hidden', 'true');
	const wrap = mk('div', { className: 'combo' });
	const blank = [...select.options].find((o) => o.value === '');
	const input = mk('input', { type: 'text', className: 'combo-input', placeholder: blank?.text || 'Type a name', disabled: select.disabled });
	input.setAttribute('aria-label', select.getAttribute('aria-label') || select.closest('label, .field')?.querySelector('.label')?.textContent || 'Person');
	const showSelected = () => { const o = select.selectedOptions[0]; input.value = o && o.value !== '' ? o.text.trim() : ''; };
	wrap.append(input);
	select.after(wrap);
	const focusInput = (e) => { if (e.target !== input && !wrap.contains(e.target)) { e.preventDefault(); input.focus(); } };
	if (select.id) document.querySelectorAll(`label[for="${CSS.escape(select.id)}"]`).forEach((l) => l.addEventListener('click', focusInput));
	select.closest('label')?.addEventListener('click', focusInput);
	combo({
		input,
		wrap,
		options: () => [...select.options].filter((o) => !o.disabled && (o.value !== '' || !select.required)).map((o) => ({ text: o.text.trim(), value: o.value, blank: o.value === '' })),
		pick: (o) => {
			const changed = select.value !== o.value;
			select.value = o.value;
			showSelected();
			wrap.classList.remove('invalid');
			input.blur();
			if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
		}
	});
	input.addEventListener('combo-cancel', showSelected);
	select.addEventListener('invalid', (e) => { e.preventDefault(); wrap.classList.add('invalid'); input.focus(); });
	select.form?.addEventListener('reset', () => setTimeout(showSelected));
	showSelected();
	return { destroy: () => wrap.remove() };
}

/** [data-pick-people]: multi-person chip picker backed by checkboxes. */
export function peopleList(box) {
	box.classList.add('combo-hidden');
	const field = mk('div', { className: 'people-field combo' });
	const chips = mk('div', { className: 'people-chips' });
	const input = mk('input', { type: 'text', className: 'combo-input', placeholder: 'Type a name to add' });
	const legend = box.closest('fieldset')?.querySelector('legend')?.textContent?.trim();
	input.setAttribute('aria-label', legend ? `${legend}: type a name to add` : 'Type a name to add');
	field.append(chips, input);
	box.before(field);
	const boxes = () => [...box.querySelectorAll('input[type=checkbox]')];
	const nameOf = (b) => b.closest('label').textContent.replace(/\s+/g, ' ').trim();
	const set = (b, checked) => { b.checked = checked; b.dispatchEvent(new Event('change', { bubbles: true })); };
	const draw = () => {
		const all = boxes();
		field.hidden = all.length > 0 && all.every((b) => b.disabled);
		chips.replaceChildren(
			...all.filter((b) => b.checked).map((b) => {
				const name = nameOf(b);
				const chip = mk('span', { className: 'person-chip' });
				const x = mk('button', { type: 'button', className: 'person-chip-x', textContent: '×' });
				x.setAttribute('aria-label', `Remove ${name}`);
				x.addEventListener('click', () => { set(b, false); draw(); input.focus(); });
				chip.append(name, x);
				return chip;
			})
		);
	};
	const { render } = combo({
		input,
		wrap: field,
		options: () => boxes().filter((b) => !b.checked && !b.disabled).map((b) => ({ text: nameOf(b), box: b })),
		pick: (o) => { set(o.box, true); input.value = ''; draw(); render(); }
	});
	input.addEventListener('combo-cancel', () => (input.value = ''));
	input.addEventListener('keydown', (e) => {
		if (e.key !== 'Backspace' || input.value) return;
		const last = boxes().filter((b) => b.checked && !b.disabled).pop();
		if (!last) return;
		set(last, false);
		draw();
		if (document.activeElement === input) render();
	});
	field.addEventListener('click', (e) => (e.target === field || e.target === chips) && input.focus());
	const scope = box.closest('.picker') || box.closest('form') || document;
	draw();
	return listen(on(scope, 'people-sync', draw), on(scope, 'change', (e) => !box.contains(e.target) && draw()), () => field.remove());
}

const SUNDAY_ROOM = 'Wisconsin Entrepreneurship Hub 2nd floor (1403 University Ave)';

/** Meeting form defaults: end time = start + 1h; Sunday default room. */
export function meetingTimes(form) {
	const start = form.querySelector('input[name=time]'), end = form.querySelector('input[name=end_time]');
	if (start && end) {
		let auto = !end.value;
		end.addEventListener('change', () => (auto = false));
		start.addEventListener('change', () => {
			if (!auto) return;
			const [h, m] = start.value.split(':').map(Number);
			end.value = start.value && h < 23 ? `${String(h + 1).padStart(2, '0')}:${String(m).padStart(2, '0')}` : '';
			end.dispatchEvent(new Event('change', { bubbles: true }));
		});
	}
	const date = form.querySelector('input[name=date]'), where = form.querySelector('input[name=location]');
	if (date && where) {
		const fill = () => { if (!where.value.trim() && date.value && new Date(`${date.value}T12:00`).getDay() === 0) where.value = SUNDAY_ROOM; };
		date.addEventListener('change', fill);
		fill();
	}
}

/** Form QR screen: polls response count every 3s and displays optional "of N". */
export function liveCount(count) {
	const total = document.querySelector('[data-live-total]'), of = document.querySelector('[data-live-of]');
	const key = total && `form-total-${total.dataset.liveTotal}`;
	try { if (total) total.value = localStorage.getItem(key) ?? ''; } catch {}
	const show = () => {
		const n = Number(total?.value) || 0;
		if (of) of.textContent = n > 0 ? ` of ${n}` : '';
		count.parentElement.classList.toggle('all-in', n > 0 && Number(count.textContent) >= n);
	};
	total?.addEventListener('input', () => { try { localStorage.setItem(key, total.value); } catch {} show(); });
	show();
	const timer = setInterval(async () => {
		try {
			const res = await fetch(count.dataset.liveCount, { headers: { Accept: 'application/json' } });
			if (res.ok) count.textContent = (await res.json()).count;
			show();
		} catch {}
	}, 3000);
	return { destroy: () => clearInterval(timer) };
}

/** Website schema form: list add/reorder/remove and JSON serialization on submit. */
export function siteForm(form) {
	const root = form.querySelector('[data-site-root]');
	const CONTAINER = '[data-obj], [data-item], [data-site-root]';
	const ownFields = (box) => [...box.querySelectorAll('[data-k]')].filter((el) => el.parentElement.closest(CONTAINER) === box);
	const items = (list) => [...list.querySelector(':scope > [data-items]').children].filter((el) => el.matches('[data-item]'));
	const readObj = (box) => Object.fromEntries(ownFields(box).map((el) => [el.dataset.k, read(el)]));
	const read = (el) =>
		el.matches('[data-obj]')
			? readObj(el)
			: el.matches('[data-list]')
				? el.matches('[data-strings]') ? items(el).map((li) => li.querySelector('[data-k]').value) : items(el).map(readObj)
				: el.type === 'checkbox' ? el.checked : el.value;
	const count = (list) => { const n = list.querySelector(':scope > .site-list-head [data-count]'); if (n) n.textContent = items(list).length; };
	const fit = (t) => { t.style.height = 'auto'; t.style.height = `${t.scrollHeight + 2}px`; };
	let dirty = false;
	const mark = (v) => { dirty = v; form.toggleAttribute('data-dirty', v); };

	root.addEventListener('input', (e) => {
		mark(true);
		if (e.target.matches('textarea')) fit(e.target);
		const item = e.target.closest('[data-item]');
		const span = item?.querySelector(':scope > details > summary [data-item-title]');
		if (span?.dataset.titleKey) {
			const input = ownFields(item).find((el) => el.dataset.k === span.dataset.titleKey);
			if (input && item.querySelector(':scope > details > .site-item-body')?.contains(input)) span.textContent = input.value.trim() || span.dataset.fallback;
		}
	});
	root.addEventListener('change', (e) => {
		mark(true);
		if (e.target.matches('[data-team-select]')) {
			const line = e.target.parentElement.querySelector('[data-team-people]');
			if (line) line.textContent = e.target.selectedOptions[0]?.dataset.people ?? '';
		}
	});
	root.addEventListener('click', (e) => {
		const add = e.target.closest('[data-add]');
		if (add) {
			const list = add.closest('[data-list]'), box = list.querySelector(':scope > [data-items]');
			box.append(list.querySelector(':scope > template[data-tpl]').content.cloneNode(true));
			count(list);
			mark(true);
			return box.lastElementChild.querySelector('input, textarea')?.focus();
		}
		const item = e.target.closest('[data-item]');
		if (!item) return;
		if (e.target.closest('[data-remove]')) {
			const list = item.closest('[data-list]');
			item.remove();
			count(list);
			mark(true);
		} else if (e.target.closest('[data-move]')) {
			const btn = e.target.closest('[data-move]'), up = btn.dataset.move === '-1';
			const sib = up ? item.previousElementSibling : item.nextElementSibling;
			if (!sib) return;
			up ? sib.before(item) : sib.after(item);
			btn.focus();
			mark(true);
		}
	});
	root.addEventListener('toggle', (e) => e.target.open && e.target.querySelectorAll('textarea').forEach(fit), true);
	root.querySelectorAll('textarea').forEach((t) => t.offsetParent && fit(t));
	const submitOnEnter = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } };
	root.addEventListener('keydown', (e) => e.target.matches('.site-string textarea') && submitOnEnter(e));
	form.querySelector('[data-note]')?.addEventListener('keydown', submitOnEnter);
	form.addEventListener('submit', () => { form.querySelector('input[name="data"]').value = JSON.stringify(readObj(root)); mark(false); });
	return listen(on(window, 'beforeunload', (e) => dirty && e.preventDefault()));
}

// ---------- Sandboxed email iframe (dark mode + quote folding + auto-height) ----------

const SVG = 'http://www.w3.org/2000/svg';
const parseColor = (v) => {
	const m = /^rgba?\(([^)]+)\)$/.exec(v);
	const p = m && m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
	return p && p.length >= 3 && p.every((n) => !Number.isNaN(n)) ? [p[0], p[1], p[2], p[3] ?? 1] : null;
};
const toLin = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGam = (c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const oklab = ([r, g, b]) => {
	[r, g, b] = [toLin(r), toLin(g), toLin(b)];
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return { L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s };
};
const cssColor = ({ L, a, b }, alpha = 1) => {
	const [l, m, s] = [(L + 0.3963377774 * a + 0.2158037573 * b) ** 3, (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, (L - 0.0894841775 * a - 1.291485548 * b) ** 3];
	const [r, g, bl] = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(
		(c) => Math.round(toGam(Math.min(1, Math.max(0, c))))
	);
	return alpha < 1 ? `rgba(${r}, ${g}, ${bl}, ${alpha})` : `rgb(${r}, ${g}, ${bl})`;
};
const darkBg = (c, paper) => {
	if (c.L < 0.5) return c;
	const L = paper.L + (1 - c.L) * 0.6;
	if (Math.hypot(c.a, c.b) < 0.03) return { L, a: paper.a, b: paper.b };
	const k = Math.min(0.8, (L / c.L) * 1.3);
	return { L, a: c.a * k, b: c.b * k };
};
const lightInk = (c, ink, behind) => {
	let { L, a, b } = c;
	if (L < 0.62) {
		L = ink.L - L * ((ink.L - 0.62) / 0.62);
		if (Math.hypot(c.a, c.b) < 0.03) ({ a, b } = ink);
	}
	if (L - behind < 0.4) L = Math.min(ink.L, behind + 0.45);
	return { L, a, b };
};

function darken(doc, frame) {
	const view = doc.defaultView;
	let paperRgb = null;
	for (let el = frame.parentElement; el && !paperRgb; el = el.parentElement) {
		const c = parseColor(getComputedStyle(el).backgroundColor);
		if (c && c[3] > 0.5) paperRgb = c;
	}
	const paper = oklab(paperRgb ?? [28, 25, 22]);
	const ink = oklab(parseColor(getComputedStyle(frame).color) ?? [246, 241, 230]);
	doc.documentElement.style.setProperty('background-color', cssColor(paper), 'important');
	doc.documentElement.style.setProperty('color', cssColor(ink), 'important');
	const behind = new Map([[doc.documentElement, paper.L]]), skip = new Set(), writes = [];
	for (const el of [doc.body, ...doc.body.querySelectorAll('*')]) {
		const parent = el.parentElement;
		const cs = !skip.has(parent) && (el.namespaceURI !== SVG || el.localName === 'svg') ? view.getComputedStyle(el) : null;
		if (!cs || cs.backgroundImage !== 'none') { skip.add(el); continue; }
		const set = [];
		let under = behind.get(parent) ?? paper.L;
		const bg = parseColor(cs.backgroundColor);
		if (bg && bg[3] > 0) {
			const d = darkBg(oklab(bg), paper);
			set.push(['background-color', cssColor(d, bg[3])]);
			if (bg[3] > 0.5) under = d.L;
		}
		behind.set(el, under);
		const fg = parseColor(cs.color);
		if (fg) set.push(['color', cssColor(lightInk(oklab(fg), ink, under), fg[3])]);
		for (const side of ['top', 'right', 'bottom', 'left']) {
			if (cs.getPropertyValue(`border-${side}-style`) === 'none' || !parseFloat(cs.getPropertyValue(`border-${side}-width`))) continue;
			const ln = parseColor(cs.getPropertyValue(`border-${side}-color`));
			if (ln && ln[3] > 0) {
				const c = oklab(ln), db = darkBg(c, paper);
				set.push([`border-${side}-color`, cssColor(c.L >= 0.5 ? { ...db, L: db.L + 0.06 } : { ...c, L: 0.75 - c.L * 0.3 }, ln[3])]);
			}
		}
		writes.push([el, set]);
	}
	for (const [el, set] of writes) for (const [k, v] of set) el.style.setProperty(k, v, 'important');
}

const QUOTE_SEL = '.gmail_quote, blockquote[type="cite"], .moz-cite-prefix, .yahoo_quoted, [id^="yahoo_quoted"], .protonmail_quote, blockquote';
const OUTLOOK_SEL = '#appendonsend, #divRplyFwdMsg, [id^="mail-editor-reference-message"]';

function foldQuotes(doc) {
	const body = doc.body, range = doc.createRange();
	const shows = (r) => r.toString().trim() !== '' || !!r.cloneContents().querySelector('img');
	let start = null, last = null, toEnd = false;

	for (const el of body.querySelectorAll(QUOTE_SEL)) {
		let prev = el.previousSibling;
		while (prev && ((prev.nodeType === 3 && !prev.textContent.trim()) || prev.nodeName === 'BR')) prev = prev.previousSibling;
		const head = prev && prev.textContent.length < 400 && /\bwrote:\s*$/i.test(prev.textContent.trim()) ? prev : null;
		if (el.localName === 'blockquote' && el.getAttribute('type') !== 'cite' && !head) continue;
		start = head ?? el;
		last = el.classList.contains('moz-cite-prefix') ? (el.nextElementSibling ?? el) : el;
		break;
	}

	const after = doc.createRange();
	const outlookHits = [
		body.querySelector(OUTLOOK_SEL),
		[...body.querySelectorAll('div[style*="border-top"]')].find((d) => /^\s*From:/.test(d.textContent) && /\b(Sent|Date):/.test(d.textContent)),
		[...body.querySelectorAll('b, strong')].find((b) => {
			if (b.textContent.trim() !== 'From:') return false;
			after.setStartAfter(b);
			after.setEnd(body, body.childNodes.length);
			return /\b(Sent|Date):/.test(after.toString().slice(0, 400));
		})
	];
	const walk = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
	for (let n = walk.nextNode(); n; n = walk.nextNode()) {
		if (/^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i.test(n.textContent)) { outlookHits.push(n); break; }
	}
	const outlook = outlookHits.filter(Boolean).sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))[0];
	if (outlook && (!start || outlook.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING)) {
		start = outlook.previousElementSibling?.localName === 'hr' ? outlook.previousElementSibling : outlook;
		toEnd = true;
	}
	if (!start || /forwarded message/i.test(start.textContent.slice(0, 200))) return;

	range.setStart(body, 0);
	range.setEndBefore(start);
	if (!shows(range) || /forwarded message:?$/i.test(range.toString().trim())) return;
	if (!toEnd) {
		range.setStartAfter(last);
		range.setEnd(body, body.childNodes.length);
		if (shows(range)) return;
	}
	range.setStartBefore(start);
	range.setEnd(body, body.childNodes.length);
	const details = mk('details', { className: 'hub-quote' }, doc);
	details.append(mk('summary', { textContent: '•••', title: 'Show quoted text' }, doc), range.extractContents());
	body.append(details);
	const style = mk('style', { textContent: '.hub-quote>summary{display:inline-block;list-style:none;margin:10px 0 4px;padding:0 10px;border-radius:6px;background:#2f2a25;color:#f6f1e6;font:700 12px/20px system-ui,sans-serif;letter-spacing:2px;cursor:pointer}.hub-quote>summary::-webkit-details-marker{display:none}.hub-quote>summary:hover{background:#48413a}' }, doc);
	(doc.head ?? body).append(style);
}

/** Sandboxed email frame: dark mode, quote folding, and dynamic height. */
export function mailFrame(frame, opts = {}) {
	let ready = null, observer = null, raf = 0;
	let applied = 0, lastW = 0, stableFloor = 0, lastChangeAt = 0, flips = 0, lastDir = 0;
	const lockNoScroll = (doc) => {
		const root = doc.documentElement, body = doc.body;
		root.style.setProperty('height', 'auto', 'important');
		root.style.setProperty('min-height', '0', 'important');
		root.style.setProperty('overflow-x', 'auto', 'important');
		root.style.setProperty('overflow-y', 'hidden', 'important');
		body.style.setProperty('height', 'auto', 'important');
		body.style.setProperty('min-height', '0', 'important');
		body.style.setProperty('overflow-y', 'hidden', 'important');
		if (doc.defaultView?.getComputedStyle(body).display === 'block') body.style.setProperty('display', 'flow-root');
	};
	const measure = (doc) => {
		const contentH = doc.compatMode === 'CSS1Compat' ? doc.body.getBoundingClientRect().height : doc.body.scrollHeight;
		const xOverflow = doc.documentElement.scrollWidth > doc.documentElement.clientWidth + 1 ? 16 : 0;
		return Math.max(60, Math.ceil(contentH) + xOverflow);
	};
	const fit = (force = false) => {
		raf = 0;
		const doc = frame.contentDocument;
		if (!doc?.documentElement || !doc.body) return;
		const w = Math.round(frame.clientWidth);
		if (force || Math.abs(w - lastW) > 1) {
			lastW = w;
			stableFloor = 0;
			flips = 0;
			lastDir = 0;
		}
		let next = measure(doc);
		if (stableFloor && next < stableFloor) next = stableFloor;
		if (applied && Math.abs(next - applied) <= 1) return;
		if (applied) {
			const now = performance.now();
			const dir = next > applied ? 1 : -1;
			if (now - lastChangeAt < 600 && lastDir && dir !== lastDir) {
				flips++;
				if (flips >= 1) {
					next = Math.max(next, applied);
					stableFloor = next;
				}
			} else if (now - lastChangeAt >= 600) {
				flips = 0;
			}
			lastDir = dir;
			lastChangeAt = now;
		}
		if (next === applied) return;
		applied = next;
		frame.style.height = `${next}px`;
	};
	const schedule = (force = false) => {
		if (force) {
			if (raf) (cancelAnimationFrame(raf), (raf = 0));
			fit(true);
			return;
		}
		if (!raf) raf = requestAnimationFrame(() => fit(false));
	};
	const setup = () => {
		const doc = frame.contentDocument;
		if (!doc?.body || doc === ready) return;
		ready = doc;
		applied = 0;
		lastW = 0;
		stableFloor = 0;
		flips = 0;
		lastDir = 0;
		try {
			if (opts.fold !== false) foldQuotes(doc);
			darken(doc, frame);
			lockNoScroll(doc);
		} catch (e) { console.error(e); }
		frame.style.visibility = 'visible';
		observer?.disconnect();
		observer = new ResizeObserver(() => schedule(false));
		observer.observe(doc.body);
		doc.addEventListener('toggle', () => setTimeout(() => schedule(true), 0), true);
		doc.addEventListener('load', () => schedule(true), true);
		fit(true);
	};
	frame.addEventListener('load', setup);
	if (frame.contentDocument?.readyState === 'complete' && frame.contentDocument.URL === 'about:srcdoc') setup();
	return listen(on(window, 'resize', () => schedule(true)), () => {
		frame.removeEventListener('load', setup);
		if (raf) cancelAnimationFrame(raf);
		observer?.disconnect();
	});
}
