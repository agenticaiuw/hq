<script lang="ts">
	import { backdropClose } from '$lib/actions.js';
	import Field from './Field.svelte';

	let {
		id,
		kbAreas = ['Project & teams'],
		teamId = null,
		teamName = '',
		showAccess = false,
		defaultKind = 'doc',
		sectionLabel = 'Section'
	}: {
		id: string;
		kbAreas?: string[];
		teamId?: number | null;
		teamName?: string;
		showAccess?: boolean;
		defaultKind?: 'doc' | 'slides';
		sectionLabel?: string;
	} = $props();

	let docKind = $state<'doc' | 'slides'>('doc');
	let audience = $state<'members' | 'execs'>('members');
	$effect(() => { docKind = defaultKind; });
	const defaultArea = $derived(teamName || kbAreas[0] || 'Project & teams');
	const areaListId = $derived(`${id}-areas`);
</script>

<dialog {id} class="members-dialog" aria-labelledby="{id}-title" use:backdropClose>
	<div class="members-dialog-content stack">
		<header>
			<h2 id="{id}-title">{docKind === 'slides' ? 'New slides' : 'New document'}</h2>
			<form method="dialog"><button class="btn small">Close</button></form>
		</header>
		<form class="stack" method="post" action="/handbook?/create">
			{#if teamId}<input type="hidden" name="owner_team_id" value={String(teamId)} />{/if}

			<fieldset class="field">
				<legend class="label">Format</legend>
				<div class="seg full">
					<label>
						<input type="radio" name="doc_kind" value="doc" bind:group={docKind} />
						<span>Document</span>
					</label>
					<label>
						<input type="radio" name="doc_kind" value="slides" bind:group={docKind} />
						<span>Slides</span>
					</label>
				</div>
			</fieldset>

			<Field label="Title">
				<input name="title" maxlength={120} required />
			</Field>

			<Field label={sectionLabel}>
				<input name="area" maxlength={60} list={areaListId} value={defaultArea} />
				<datalist id={areaListId}>
					{#if teamName && !kbAreas.includes(teamName)}<option value={teamName}></option>{/if}
					{#each kbAreas as a}<option value={a}></option>{/each}
				</datalist>
			</Field>

			{#if showAccess}
				<fieldset class="field">
					<legend class="label">Access</legend>
					<div class="seg full">
						<label>
							<input type="radio" name="audience" value="members" bind:group={audience} />
							<span>Every member</span>
						</label>
						<label>
							<input type="radio" name="audience" value="execs" bind:group={audience} />
							<span>Execs only</span>
						</label>
					</div>
				</fieldset>
			{/if}

			<div><button class="btn primary">Create</button></div>
		</form>
	</div>
</dialog>
