<script lang="ts">
	import { peopleList } from '$lib/actions.js';
	import type { BoardTask } from '$lib/tasks';
	import type { RosterMember, Subteam } from '$lib/types';
	import { netIds } from '$lib/ui';
	import Field from './Field.svelte';
	import WhenInput from './WhenInput.svelte';

	let {
		action,
		due,
		members = undefined,
		subteams = undefined,
		assignedPeople,
		assignedSubteams,
		task = undefined,
		returnToBoard = false,
		returnPath = undefined,
		allowUnassigned = true,
		blankHint = 'Leave blank for a general team task.'
	}: {
		action: string;
		due: string;
		members?: Pick<RosterMember, 'id' | 'name' | 'email'>[];
		subteams?: Pick<Subteam, 'id' | 'name'>[];
		assignedPeople: Set<number>;
		assignedSubteams: Set<number>;
		task?: BoardTask;
		returnToBoard?: boolean;
		returnPath?: string;
		allowUnassigned?: boolean;
		blankHint?: string;
	} = $props();

	const netId = $derived(netIds(members ?? []));
	let rows = $state([{ title: '', due: '' }]);
	let details = $state('');
	let initDue = '';

	$effect(() => {
		if (!task && due !== initDue) {
			initDue = due;
			if (rows.length === 1 && !rows[0].title && !rows[0].due) rows = [{ title: '', due }];
		}
	});

	function addRow() {
		rows = [...rows, { title: '', due: rows[rows.length - 1]?.due || due }];
	}

	function removeRow(idx: number) {
		if (rows.length <= 1) return;
		rows = rows.filter((_, i) => i !== idx);
	}

	function resetAfterSubmit() {
		if (task) return;
		rows = [{ title: '', due }];
		details = '';
	}

	const filledCount = $derived(rows.filter((r) => r.title.trim()).length);
</script>

<form class="card stack" method="post" {action} onhubsubmitted={resetAfterSubmit}>
	{#if task}<input type="hidden" name="version" value={task.version} />{/if}
	{#if !task}<input type="hidden" name="status" value="open" />{/if}
	{#if returnToBoard}<input type="hidden" name="return_to_board" value="1" />{/if}
	{#if returnPath}<input type="hidden" name="return_path" value={returnPath} />{/if}
	{#if task}
		<Field label="Task"><input name="title" maxlength={200} required value={task.title} /></Field>
		<Field label="Details"><textarea name="details" rows={4} maxlength={10000} value={task.details}></textarea></Field>
		<Field label="Due date"><WhenInput kind="date" name="due" required value={task.due_date} label="Due date" /></Field>
	{:else}
		<div class="field">
			<span class="label">{rows.length > 1 ? 'Tasks' : 'Task'}</span>
			<div class="bt-rows">
				{#each rows as row, i (i)}
					<div class="bt-row">
						<input name="title" maxlength={200} required={i === 0} bind:value={row.title} aria-label="Task {i + 1}" />
						<WhenInput kind="date" name="due" required={i === 0 || !!row.title.trim()} bind:value={row.due} label="Due date" />
						{#if rows.length > 1}
							<button type="button" class="icon-btn bt-rm" aria-label="Remove task {i + 1}" onclick={() => removeRow(i)}>×</button>
						{/if}
					</div>
				{/each}
			</div>
			<div>
				<button type="button" class="btn ghost small" onclick={addRow}>+ Another task</button>
			</div>
		</div>
		<Field label="Details"><textarea name="details" rows={3} maxlength={10000} bind:value={details}></textarea></Field>
	{/if}
	{#if members}
		<fieldset>
			<legend>Assign to people</legend>
			<div class="selection-grid" data-pick-people use:peopleList>
				{#each members as m (m.id)}
					<label class="check">
						<input type="checkbox" name="person" value={m.id} checked={assignedPeople.has(m.id)} />
						{m.name}{#if netId(m)}<small class="netid"> {netId(m)}</small>{/if}
					</label>
				{/each}
			</div>
		</fieldset>
		{#if subteams?.length}
			<fieldset>
				<legend>Assign to subteams</legend>
				<div class="selection-grid">
					{#each subteams as s (s.id)}
						<label class="check">
							<input type="checkbox" name="subteam" value={s.id} checked={assignedSubteams.has(s.id)} />
							{s.name}
						</label>
					{/each}
				</div>
			</fieldset>
		{/if}
		<p class="hint">{blankHint}</p>
	{:else if !task && allowUnassigned}
		<label class="check">
			<input type="checkbox" name="unassigned" value="1" />
			Leave unassigned (general team task)
		</label>
	{/if}
	<div><button class="btn primary">{task ? 'Save task' : filledCount > 1 ? `Create ${filledCount} tasks` : 'Create task'}</button></div>
</form>

<style>
	.bt-rows { display: flex; flex-direction: column; gap: 8px; }
	.bt-row { display: grid; grid-template-columns: minmax(0, 1fr) 150px auto; gap: 8px; align-items: center; }
	.bt-rm { color: var(--muted); font-size: 16px; padding: 4px 6px; }
	.bt-rm:hover { color: var(--danger, #f87171); }
	@media (max-width: 560px) {
		.bt-row { grid-template-columns: minmax(0, 1fr) auto; }
		.bt-row > input[name='title'] { grid-column: 1; grid-row: 1; }
		.bt-row > .bt-rm { grid-column: 2; grid-row: 1; }
		.bt-row > :global(.when-wrap) { grid-column: 1 / -1; grid-row: 2; }
	}
</style>
