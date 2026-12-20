import type { RecordingTrackKind } from './meet.ts';

/**
 * Progressive R2 track recorder for multi-track ISO podcast/meeting capture.
 * - Buffers MediaRecorder chunks and uploads >= 6 MiB parts to Cloudflare R2 Multipart Upload live during the call.
 * - Automatically falls back to single-shot R2 PUT for short tracks (< 6 MiB) to satisfy R2's 5 MiB non-final part rule.
 * - Retries failed part uploads up to 3 times with backoff.
 */
const MULTIPART_CHUNK_BYTES = 6 * 1024 * 1024;

export function pickRecorderMime(kind: 'video' | 'audio'): string {
	if (typeof MediaRecorder === 'undefined') return kind === 'audio' ? 'audio/webm' : 'video/webm';
	const list =
		kind === 'audio'
			? ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
			: ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
	for (const mime of list) {
		try {
			if (MediaRecorder.isTypeSupported(mime)) return mime;
		} catch {}
	}
	return '';
}

export type IsoTrackHandle = {
	trackId: string;
	kind: RecordingTrackKind;
	stop: () => Promise<{ ok: boolean; bytes: number; error?: string }>;
};

async function fetchWithRetry(url: string, init: RequestInit, attempts = 3): Promise<Response> {
	let lastErr: unknown = null;
	for (let i = 0; i < attempts; i++) {
		try {
			const res = await fetch(url, init);
			if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) return res;
			lastErr = new Error(`HTTP ${res.status}`);
		} catch (e) {
			lastErr = e;
		}
		if (i < attempts - 1) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
	}
	throw lastErr ?? new Error('Upload failed');
}

export async function startIsoTrackRecorder(opts: {
	meetingId: number;
	sessionId: string;
	guestToken?: string;
	kind: RecordingTrackKind;
	label: string;
	peerId: string;
	stream: MediaStream;
	startedEpochMs: number;
	audioOnly?: boolean;
	onBytes?: (bytes: number) => void;
}): Promise<IsoTrackHandle | null> {
	if (typeof MediaRecorder === 'undefined') return null;
	const hasAudio = opts.stream.getAudioTracks().length > 0;
	const hasVideo = !opts.audioOnly && opts.stream.getVideoTracks().length > 0;
	if (!hasAudio && !hasVideo) return null;

	const mime = pickRecorderMime(hasVideo ? 'video' : 'audio');
	const vSettings = hasVideo ? opts.stream.getVideoTracks()[0]?.getSettings?.() : undefined;
	const offsetMs = Math.max(0, Date.now() - opts.startedEpochMs);
	const q = opts.guestToken ? `?k=${encodeURIComponent(opts.guestToken)}` : '';

	const initRes = await fetch(`/meet/${opts.meetingId}/recordings/tracks${q}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			sessionId: opts.sessionId,
			kind: opts.kind,
			label: opts.label,
			peerId: opts.peerId,
			mediaType: (mime || (hasVideo ? 'video/webm' : 'audio/webm')).split(';')[0],
			width: vSettings?.width ?? 0,
			height: vSettings?.height ?? 0,
			offsetMs
		})
	});
	if (!initRes.ok) return null;
	const { trackId } = (await initRes.json()) as { trackId: string };
	if (!trackId) return null;

	const recorderOpts: MediaRecorderOptions = {};
	if (mime) recorderOpts.mimeType = mime;
	if (hasVideo) recorderOpts.videoBitsPerSecond = opts.kind === 'presentation' ? 2_200_000 : 1_800_000;
	if (hasAudio) recorderOpts.audioBitsPerSecond = 128_000;

	const recorder = new MediaRecorder(opts.stream, recorderOpts);
	const startTs = Date.now();
	let pending: Blob[] = [];
	let pendingBytes = 0;
	let uploadedBytes = 0;
	let uploadedParts = 0;
	let uploadChain: Promise<void> = Promise.resolve();
	let uploadError = '';

	const trackBase = `/meet/${opts.meetingId}/recordings/tracks/${encodeURIComponent(trackId)}`;
	const withQ = (extra: string) => `${trackBase}?${extra}${opts.guestToken ? `&k=${encodeURIComponent(opts.guestToken)}` : ''}`;

	const flushPart = (blobs: Blob[], partNumber: number) => {
		const combined = new Blob(blobs, { type: mime || 'video/webm' });
		uploadChain = uploadChain.then(async () => {
			if (!combined.size) return;
			try {
				const res = await fetchWithRetry(withQ(`part=${partNumber}`), {
					method: 'PUT',
					headers: { 'content-type': 'application/octet-stream' },
					body: combined
				});
				if (!res.ok) throw new Error(`Part ${partNumber} HTTP ${res.status}`);
				uploadedParts++;
				uploadedBytes += combined.size;
				opts.onBytes?.(uploadedBytes);
			} catch (e) {
				uploadError = e instanceof Error ? e.message : 'Chunk upload failed';
			}
		});
	};

	recorder.ondataavailable = (ev) => {
		if (!ev.data || !ev.data.size) return;
		pending.push(ev.data);
		pendingBytes += ev.data.size;
		if (pendingBytes >= MULTIPART_CHUNK_BYTES) {
			const batch = pending;
			pending = [];
			pendingBytes = 0;
			flushPart(batch, uploadedParts + 1);
		}
	};

	recorder.start(4000);

	let stopped = false;
	const stop = async (): Promise<{ ok: boolean; bytes: number; error?: string }> => {
		if (stopped) return { ok: !uploadError, bytes: uploadedBytes, error: uploadError || undefined };
		stopped = true;
		await new Promise<void>((resolve) => {
			if (recorder.state === 'inactive') return resolve();
			recorder.onstop = () => resolve();
			try {
				recorder.requestData();
				recorder.stop();
			} catch {
				resolve();
			}
		});
		const durationSec = Math.max(1, Math.round((Date.now() - startTs) / 1000));
		await uploadChain;

		const remainder = pending;
		pending = [];
		pendingBytes = 0;
		const remBlob = new Blob(remainder, { type: mime || 'video/webm' });

		try {
			if (uploadedParts === 0) {
				if (!remBlob.size) return { ok: false, bytes: 0, error: 'Empty recording track' };
				const res = await fetchWithRetry(withQ(`single=1&duration=${durationSec}`), {
					method: 'PUT',
					headers: { 'content-type': 'application/octet-stream' },
					body: remBlob
				});
				if (!res.ok) throw new Error(`Upload HTTP ${res.status}`);
				uploadedBytes = remBlob.size;
				opts.onBytes?.(uploadedBytes);
				return { ok: true, bytes: uploadedBytes };
			}
			if (remBlob.size) {
				const res = await fetchWithRetry(withQ(`part=${uploadedParts + 1}`), {
					method: 'PUT',
					headers: { 'content-type': 'application/octet-stream' },
					body: remBlob
				});
				if (!res.ok) throw new Error(`Final part HTTP ${res.status}`);
				uploadedParts++;
				uploadedBytes += remBlob.size;
				opts.onBytes?.(uploadedBytes);
			}
			const comp = await fetchWithRetry(`${trackBase}${q}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ durationSec })
			});
			if (!comp.ok) throw new Error(`Finalize HTTP ${comp.status}`);
			return { ok: !uploadError, bytes: uploadedBytes, error: uploadError || undefined };
		} catch (e) {
			const msg = e instanceof Error ? e.message : 'Could not finalize track';
			return { ok: false, bytes: uploadedBytes, error: msg };
		}
	};

	return { trackId, kind: opts.kind, stop };
}
