<script lang="ts">
	import SlideView from '$lib/components/slides/SlideView.svelte';
	import { meetMediaUrl, type DeckSyncState, type MeetingSlide } from '$lib/meet';

	let {
		meetingId,
		slide,
		guestToken = '',
		deck,
		isPresenter = false,
		followSync = true,
		onScroll,
		onVideoSync
	}: {
		meetingId: number;
		slide: MeetingSlide;
		guestToken?: string;
		deck: DeckSyncState;
		isPresenter?: boolean;
		followSync?: boolean;
		onScroll?: (ratio: number) => void;
		onVideoSync?: (videoTime: number, playing: boolean) => void;
	} = $props();

	function rewriteGuestMedia(html: string): string {
		if (!guestToken) return html;
		return html.replace(/(src="\/meet\/\d+\/media\/[^"?]+)(")/g, `$1?k=${encodeURIComponent(guestToken)}$2`);
	}
</script>

<SlideView
	{slide}
	resolveMediaUrl={(key) => meetMediaUrl(meetingId, key, guestToken)}
	rewriteBodyHtml={guestToken ? rewriteGuestMedia : undefined}
	{deck}
	{isPresenter}
	{followSync}
	{onScroll}
	{onVideoSync}
/>
