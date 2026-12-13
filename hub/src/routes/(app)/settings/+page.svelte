<script lang="ts">
	import Field from '$lib/components/Field.svelte';
	import PageHead from '$lib/components/PageHead.svelte';
	import { formatTimestamp } from '$lib/dates';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const p = $derived(data.profile);
	const ig = $derived(data.integrations);
</script>

<PageHead title="Settings" />

<div class="settings-grid">
	<section class="card stack" aria-labelledby="profile-settings-title">
		<h2 id="profile-settings-title" class="section-title" style="margin: 0;">Profile</h2>
		<form method="post" action="?/profile" class="stack">
			<Field label="Name"><input name="name" required maxlength={100} value={p.name} /></Field>
			<Field label="Email" hint="Used to sign in. Ask an exec if you need to change it.">
				<input type="email" value={p.email} disabled />
			</Field>
			<Field label="Major"><input name="major" maxlength={120} value={p.major} placeholder="e.g. Computer Science" /></Field>
			<div class="row-2">
				<Field label="Discord"><input name="discord" maxlength={100} value={p.discord} /></Field>
				<Field label="GitHub"><input name="github" maxlength={100} value={p.github} placeholder="username" /></Field>
			</div>
			<Field label="Weekly availability (hours)" hint="Roughly how many hours a week you can put into club work.">
				<input type="number" name="available_hours" min="0" max="168" step="0.5" value={p.available_hours ?? ''} />
			</Field>
			<div><button class="btn primary">Save changes</button></div>
		</form>
	</section>

	{#if ig}
		<section id="integrations" class="card stack" aria-labelledby="integrations-title">
			<div class="ig-head">
				<h2 id="integrations-title" class="section-title" style="margin: 0;">Integrations</h2>
				<div class="ig-sync-btns">
					<form method="post" action="?/syncDiscord"><button class="btn small">Sync Discord roles</button></form>
					<form method="post" action="?/syncDiscordArchive"><button class="btn small">Backfill Discord</button></form>
					<form method="post" action="?/syncGithub"><button class="btn small">Sync GitHub</button></form>
				</div>
			</div>

			{#if ig.status.discord_summary || ig.status.discord_archive_summary || ig.status.github_org_summary || ig.status.github_summary}
				<dl class="ig-status">
					{#if ig.status.discord_summary}
						<dt>Discord roles</dt>
						<dd>{ig.status.discord_summary}{#if ig.status.discord_synced_at}{' · '}<span class="hint">{formatTimestamp(ig.status.discord_synced_at, data.zone)}</span>{/if}</dd>
					{/if}
					{#if ig.status.discord_archive_summary}
						<dt>Discord archive</dt>
						<dd>{ig.status.discord_archive_summary}{#if ig.status.discord_archive_synced_at}{' · '}<span class="hint">{formatTimestamp(ig.status.discord_archive_synced_at, data.zone)}</span>{/if}</dd>
					{/if}
					{#if ig.status.github_org_summary || ig.status.github_summary}
						<dt>GitHub</dt>
						<dd>{ig.status.github_org_summary || ig.status.github_summary}{#if ig.status.github_org_synced_at || ig.status.github_synced_at}{' · '}<span class="hint">{formatTimestamp(ig.status.github_org_synced_at || ig.status.github_synced_at || '', data.zone)}</span>{/if}</dd>
					{/if}
				</dl>
			{/if}

			<form method="post" action="?/saveIntegrations" class="stack">
				<h3 class="ig-sub">Discord role sync (Hub → Discord)</h3>
				{#if !ig.hasBadgerEnvUrl}
					<Field label="Badger Bot URL" hint="Worker URL used to push role changes via Badger Bot.">
						<input type="url" name="badger_url" maxlength={300} value={ig.badger_url} placeholder="https://badger-bot.….workers.dev" />
					</Field>
				{/if}
				<div class="row-3">
					<Field label="Exec role"><input name="discord_exec_role" maxlength={80} value={ig.discord_exec_role} placeholder="Exec" /></Field>
					<Field label="Lead role"><input name="discord_lead_role" maxlength={80} value={ig.discord_lead_role} placeholder="Lead" /></Field>
					<Field label="Member role"><input name="discord_member_role" maxlength={80} value={ig.discord_member_role} placeholder="Optional" /></Field>
				</div>
				{#if ig.teams.length > 0}
					<details class="ig-details">
						<summary class="link-btn small">Team role names &amp; Discord announcement webhooks</summary>
						<div class="stack" style="margin-top: 10px;">
							{#each ig.teams as t (t.id)}
								{@const masked = ig.team_webhooks_masked[String(t.id)] ?? ''}
								<div class="row-2">
									<Field label="{t.name} role">
										<input name="team_role_{t.id}" maxlength={80} value={ig.team_roles[String(t.id)] ?? ''} placeholder={t.name} />
									</Field>
									<Field label="{t.name} webhook">
										<input type="url" name="team_webhook_{t.id}" maxlength={400} value="" placeholder={masked || 'https://discord.com/api/webhooks/…'} />
										{#if masked}<label class="check" style="margin-top:4px;font-size:0.8rem;"><input type="checkbox" name="clear_team_webhook_{t.id}" value="1" /> Clear saved webhook</label>{/if}
									</Field>
								</div>
							{/each}
						</div>
					</details>
				{/if}

				<h3 class="ig-sub">Discord announcements webhook</h3>
				<Field label="Club #announcements webhook URL" hint={ig.club_webhook_masked ? `Saved: ${ig.club_webhook_masked}` : 'Optional. Used when "Also post to Discord" is checked on an announcement.'}>
					<input type="url" name="discord_announcements_webhook" maxlength={400} value="" placeholder={ig.club_webhook_masked || 'https://discord.com/api/webhooks/…'} />
				</Field>
				{#if ig.club_webhook_masked}
					<label class="check" style="font-size: 0.84rem;"><input type="checkbox" name="clear_club_webhook" value="1" /> Remove saved club webhook</label>
				{/if}

				<h3 class="ig-sub">GitHub</h3>
				<div class="row-2">
					<Field label="GitHub organization"><input name="github_org" maxlength={80} value={ig.github_org} placeholder="agenticaiuw" /></Field>
					<Field label="Extra repositories" hint="Optional extra owner/repo entries. Webhook: {data.appUrl}/api/github/webhook">
						<input name="github_repos" maxlength={1000} value={ig.github_repos} placeholder="agenticaiuw/hive, agenticaiuw/hq" />
					</Field>
				</div>

				<div><button class="btn primary">Save integrations</button></div>
			</form>
		</section>
	{/if}
</div>

<style>
	.settings-grid { display: grid; gap: 20px; max-width: 46rem; }
	.row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
	.row-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
	.ig-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
	.ig-sync-btns { display: flex; flex-wrap: wrap; gap: 8px; }
	.ig-sub { margin: 8px 0 0; font-size: 0.9rem; font-weight: 600; color: var(--fg); padding-top: 10px; border-top: 1px solid var(--line); }
	.ig-sub:first-of-type { border-top: 0; padding-top: 0; margin-top: 0; }
	.ig-status { margin: 0; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; font-size: 0.86rem; padding: 10px 12px; border-radius: 10px; background: var(--bg); border: 1px solid var(--line); }
	.ig-status dt { color: var(--muted); font-weight: 500; }
	.ig-status dd { margin: 0; overflow-wrap: anywhere; }
	.ig-details summary { cursor: pointer; }
	@media (max-width: 640px) {
		.row-2, .row-3 { grid-template-columns: minmax(0, 1fr); }
	}
</style>
