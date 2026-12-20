<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import MeetDrawer, { type DrawerTab } from '$lib/components/meet/MeetDrawer.svelte';
	import MeetSlideView from '$lib/components/meet/MeetSlideView.svelte';
	import {
		EMPTY_DECK_STATE,
		EMPTY_RECORDING_STATE,
		formatBytes,
		formatDuration,
		type CallPeerSummary,
		type ChatMsg,
		type DeckSyncState,
		type MeetingSlide,
		type MeetPoll,
		type RecordingSession,
		type RecordingSyncState,
		type RecordingTimelineEvent
	} from '$lib/meet';
	import { startIsoTrackRecorder, type IsoTrackHandle } from '$lib/meet-recorder';
	import { initials } from '$lib/ui';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type RemotePeer = CallPeerSummary & { stream: MediaStream | null; connectionState: string; speaking: boolean };
	type TileData = {
		id: string;
		name: string;
		stream: MediaStream | null;
		showVideo: boolean;
		mirror: boolean;
		muted: boolean;
		speaking: boolean;
		hand: boolean;
		mic: boolean;
		screen: boolean;
	};

	const ICE_SERVERS: RTCIceServer[] = [
		{ urls: 'stun:stun.cloudflare.com:3478' },
		{ urls: 'stun:stun.l.google.com:19302' }
	];

	let stage = $state<'lobby' | 'connecting' | 'live'>('lobby');
	let guestName = $state('');
	let micOn = $state(true);
	let camOn = $state(true);
	let screenOn = $state(false);
	let handRaised = $state(false);
	let localSpeaking = $state(false);
	let mediaError = $state('');
	let statusNote = $state('');
	let copiedLink = $state(false);
	let presentMenuOpen = $state(false);
	let drawer = $state<DrawerTab | null>(null);
	let unreadChat = $state(0);
	let followSync = $state(true);
	let pinnedPeerId = $state<string | null>(null);
	let nowClock = $state('');
	let clockOffsetMs = 0;
	let nowMs = $state(Date.now());

	let slides = $state<MeetingSlide[]>([]);
	let recordings = $state<RecordingSession[]>([]);
	let deck = $state<DeckSyncState>({ ...EMPTY_DECK_STATE });
	let recording = $state<RecordingSyncState>({ ...EMPTY_RECORDING_STATE });
	let chat = $state<ChatMsg[]>([]);
	let agenda = $state('');
	let polls = $state<MeetPoll[]>([]);
	let hasRequiredMedia = $state(false);
	let lobbyDrawer = $state<DrawerTab | null>(null);
	let initialPeers = $state<CallPeerSummary[]>([]);
	let remotes = $state<RemotePeer[]>([]);

	let audioDevices = $state<MediaDeviceInfo[]>([]);
	let videoDevices = $state<MediaDeviceInfo[]>([]);
	let selectedAudioId = $state('');
	let selectedVideoId = $state('');

	let cameraStream: MediaStream | null = null;
	let screenStream: MediaStream | null = null;
	let localStream = $state<MediaStream | null>(null);
	let ws: WebSocket | null = null;
	let myPeerId = $state('');
	let pingTimer: ReturnType<typeof setInterval> | null = null;
	let speakTimer: ReturnType<typeof setInterval> | null = null;
	let recTimer: ReturnType<typeof setInterval> | null = null;
	let recElapsedSec = $state(0);
	let recBusy = $state(false);
	let recUploadedBytes = $state(0);
	let recStatusNote = $state('');

	const pcs = new Map<string, RTCPeerConnection>();
	const pendingIce = new Map<string, RTCIceCandidateInit[]>();
	let audioCtx: AudioContext | null = null;
	const analysers = new Map<string, { analyser: AnalyserNode; data: Uint8Array<ArrayBuffer>; source: MediaStreamAudioSourceNode }>();

	// Multi-track ISO recording state
	let activeRecSessionId: string | null = null;
	let activeRecEpochMs = 0;
	let isRecordingHost = false;
	let localTrackHandles: IsoTrackHandle[] = [];
	let recPresentationStream: MediaStream | null = null;
	let recCanvasStop: (() => void) | null = null;
	let mixAudioCtx: AudioContext | null = null;
	let mixDest: MediaStreamAudioDestinationNode | null = null;
	const mixSources = new Map<string, MediaStreamAudioSourceNode>();
	let timelineEvents: RecordingTimelineEvent[] = [];

	const meetingId = $derived(data.meeting.id);
	const displayName = $derived(data.isGuest ? (guestName.trim() || 'Guest') : (data.viewer?.name ?? 'Member'));
	const totalCount = $derived(stage === 'live' ? remotes.length + 1 : initialPeers.length);
	const currentSlide = $derived(slides.length ? slides[Math.min(Math.max(0, deck.slideIndex), slides.length - 1)] : null);
	const isPresenter = $derived(!!myPeerId && deck.presenterPeerId === myPeerId);
	const joinLocked = $derived(!data.canManage && data.opensAtMs > 0 && nowMs < data.opensAtMs);
	const hostEarly = $derived(data.canManage && data.opensAtMs > 0 && nowMs < data.opensAtMs);
	const needsName = $derived(data.isGuest && guestName.trim().length < 2);
	const myVoterKey = $derived(data.viewer ? `m:${data.viewer.id}` : `g:${myPeerId || displayName}`);
	const openPoll = $derived(polls.find((p) => p.status === 'open') ?? null);
	const openPollUnanswered = $derived(openPoll && !openPoll.responses?.[myVoterKey] ? openPoll : null);

	function formatCountdown(ms: number): string {
		const sec = Math.max(0, Math.ceil(ms / 1000));
		const d = Math.floor(sec / 86400);
		const h = Math.floor((sec % 86400) / 3600);
		const m = Math.floor((sec % 3600) / 60);
		const s = sec % 60;
		if (d > 0) return `${d}d ${h}h`;
		if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
		return `${m}m ${String(s).padStart(2, '0')}s`;
	}

	function formatOpenTime(ms: number, tz: string): string {
		try {
			return new Intl.DateTimeFormat('en-US', {
				hour: 'numeric',
				minute: '2-digit',
				timeZone: tz || 'America/Chicago',
				timeZoneName: 'short'
			}).format(new Date(ms));
		} catch {
			return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
		}
	}

	const allTiles = $derived<TileData[]>([
		{
			id: 'local',
			name: `${displayName} (You)`,
			stream: localStream,
			showVideo: !!(localStream && (camOn || screenOn)),
			mirror: !screenOn,
			muted: true,
			speaking: localSpeaking,
			hand: handRaised,
			mic: micOn,
			screen: screenOn
		},
		...remotes.map((r) => ({
			id: r.peerId,
			name: r.name,
			stream: r.stream,
			showVideo: !!(r.stream && (r.cam || r.screen)),
			mirror: false,
			muted: false,
			speaking: r.speaking,
			hand: r.hand,
			mic: r.mic,
			screen: r.screen
		}))
	]);

	let hydratedMeetingId = 0;
	$effect(() => {
		if (data.meeting.id !== hydratedMeetingId) {
			hydratedMeetingId = data.meeting.id;
			slides = data.slides ?? [];
			recordings = data.recordings ?? [];
			deck = { ...EMPTY_DECK_STATE, ...(data.initialDeck ?? {}) };
			recording = { ...EMPTY_RECORDING_STATE, ...(data.initialRecording ?? {}) };
			initialPeers = data.initialPeers ?? [];
			agenda = data.initialAgenda ?? '';
			polls = data.initialPolls ?? [];
		}
	});

	function srcObject(node: HTMLVideoElement, stream: MediaStream | null) {
		node.srcObject = stream;
		return {
			update(next: MediaStream | null) { if (node.srcObject !== next) node.srcObject = next; },
			destroy() { node.srcObject = null; }
		};
	}

	const syncTracks = () => {
		micOn = true;
		camOn = true;
		if (!cameraStream) { hasRequiredMedia = false; return; }
		const aLive = cameraStream.getAudioTracks().filter((t) => t.readyState === 'live');
		const vLive = cameraStream.getVideoTracks().filter((t) => t.readyState === 'live');
		aLive.forEach((t) => (t.enabled = true));
		vLive.forEach((t) => (t.enabled = true));
		hasRequiredMedia = aLive.length > 0 && vLive.length > 0;
	};
	const sendWs = (payload: unknown) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(payload));
	const broadcastState = () => sendWs({ type: 'state', mic: micOn, cam: camOn, screen: screenOn, hand: handRaised });

	function logTimeline(ev: Omit<RecordingTimelineEvent, 'tMs'>) {
		if (!isRecordingHost || !activeRecSessionId || !activeRecEpochMs) return;
		timelineEvents.push({ tMs: Math.max(0, Date.now() - activeRecEpochMs), ...ev });
	}

	async function enumerateDevices() {
		if (!navigator.mediaDevices?.enumerateDevices) return;
		try {
			const list = await navigator.mediaDevices.enumerateDevices();
			audioDevices = list.filter((d) => d.kind === 'audioinput' && d.label.trim());
			videoDevices = list.filter((d) => d.kind === 'videoinput' && d.label.trim());
			if (!selectedAudioId && audioDevices.length) selectedAudioId = audioDevices[0].deviceId;
			if (!selectedVideoId && videoDevices.length) selectedVideoId = videoDevices[0].deviceId;
		} catch {}
	}

	async function startPreview(audioId?: string, videoId?: string) {
		mediaError = '';
		if (cameraStream && !audioId && !videoId) return;
		if (!navigator.mediaDevices?.getUserMedia) {
			hasRequiredMedia = false;
			mediaError = 'Camera and microphone are required to join.';
			return;
		}
		if (cameraStream && (audioId || videoId)) {
			cameraStream.getTracks().forEach((t) => t.stop());
			cameraStream = null;
		}
		const audioConstraint: MediaTrackConstraints | boolean = audioId
			? { deviceId: { exact: audioId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
			: { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
		const videoConstraint: MediaTrackConstraints | boolean = videoId
			? { deviceId: { exact: videoId }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } }
			: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } };
		try {
			cameraStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: videoConstraint });
			localStream = screenOn && screenStream ? screenStream : cameraStream;
			syncTracks();
			await enumerateDevices();
		} catch {
			cameraStream = null;
			localStream = null;
			hasRequiredMedia = false;
			mediaError = 'Camera and microphone are required to join.';
		}
	}

	async function switchDevice(kind: 'audio' | 'video', deviceId: string) {
		if (kind === 'audio') selectedAudioId = deviceId;
		else selectedVideoId = deviceId;
		await startPreview(selectedAudioId || undefined, selectedVideoId || undefined);
		if (stage === 'live') {
			if (kind === 'audio') {
				attachSpeakingMonitor('local', cameraStream);
				attachMixAudio('local', cameraStream);
				await replaceTrack('audio', cameraStream?.getAudioTracks()[0] ?? null, cameraStream ?? undefined);
			} else if (!screenOn) {
				await replaceTrack('video', cameraStream?.getVideoTracks()[0] ?? null, cameraStream ?? undefined);
			}
		}
	}

	function detachSpeakingMonitor(key: string) {
		const entry = analysers.get(key);
		if (!entry) return;
		try { entry.source.disconnect(); } catch {}
		analysers.delete(key);
	}

	function attachSpeakingMonitor(key: string, stream: MediaStream | null) {
		detachSpeakingMonitor(key);
		if (!stream?.getAudioTracks().length) return;
		try {
			audioCtx ??= new AudioContext();
			if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
			const source = audioCtx.createMediaStreamSource(stream);
			const analyser = audioCtx.createAnalyser();
			analyser.fftSize = 256;
			source.connect(analyser);
			analysers.set(key, { analyser, data: new Uint8Array(analyser.frequencyBinCount), source });
		} catch {}
	}

	function startSpeakingLoop() {
		if (speakTimer) return;
		speakTimer = setInterval(() => {
			for (const [key, { analyser, data: freq }] of analysers) {
				analyser.getByteFrequencyData(freq);
				let sum = 0;
				for (let i = 0; i < freq.length; i++) sum += freq[i];
				const active = sum / freq.length > 16;
				if (key === 'local') {
					const next = micOn && active;
					if (localSpeaking !== next) {
						localSpeaking = next;
						logTimeline({ type: 'speaker', peerId: myPeerId, memberId: data.viewer?.id, name: displayName, active: next });
					}
				} else {
					const i = remotes.findIndex((r) => r.peerId === key);
					if (i !== -1) {
						const next = remotes[i].mic && active;
						if (remotes[i].speaking !== next) {
							remotes[i] = { ...remotes[i], speaking: next };
							logTimeline({ type: 'speaker', peerId: remotes[i].peerId, memberId: remotes[i].memberId, name: remotes[i].name, active: next });
						}
					}
				}
			}
		}, 180);
	}

	function attachMixAudio(key: string, stream: MediaStream | null) {
		if (!mixAudioCtx || !mixDest) return;
		const prev = mixSources.get(key);
		if (prev) {
			try { prev.disconnect(); } catch {}
			mixSources.delete(key);
		}
		if (!stream?.getAudioTracks().length) return;
		try {
			const src = mixAudioCtx.createMediaStreamSource(stream);
			src.connect(mixDest);
			mixSources.set(key, src);
		} catch {}
	}

	async function sendOffer(remotePeerId: string, pc: RTCPeerConnection, opts?: RTCOfferOptions) {
		try {
			await pc.setLocalDescription(await pc.createOffer(opts));
			sendWs({ type: 'offer', to: remotePeerId, sdp: pc.localDescription });
		} catch {}
	}

	async function flushPendingIce(remotePeerId: string, pc: RTCPeerConnection) {
		const q = pendingIce.get(remotePeerId);
		if (!q?.length) return;
		pendingIce.delete(remotePeerId);
		for (const c of q) await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
	}

	function upsertRemote(peer: CallPeerSummary) {
		if (remotes.some((r) => r.peerId === peer.peerId)) return;
		remotes = [...remotes, { ...peer, stream: null, connectionState: 'connecting', speaking: false }];
		if (peer.screen && !deck.active) pinnedPeerId = peer.peerId;
		logTimeline({ type: 'peer', peerId: peer.peerId, memberId: peer.memberId, name: peer.name, active: true, mic: peer.mic, cam: peer.cam });
	}

	function removePeer(id: string) {
		const left = remotes.find((r) => r.peerId === id);
		if (left) logTimeline({ type: 'peer', peerId: left.peerId, memberId: left.memberId, name: left.name, active: false });
		pcs.get(id)?.close();
		pcs.delete(id);
		pendingIce.delete(id);
		detachSpeakingMonitor(id);
		attachMixAudio(id, null);
		remotes = remotes.filter((r) => r.peerId !== id);
		if (pinnedPeerId === id) pinnedPeerId = null;
	}

	async function ensurePeerConnection(remotePeerId: string, initiateOffer: boolean) {
		let pc = pcs.get(remotePeerId);
		if (pc) return pc;
		pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
		pcs.set(remotePeerId, pc);
		const audioTrack = cameraStream?.getAudioTracks()[0] ?? null;
		const videoTrack = (screenOn && screenStream ? screenStream.getVideoTracks()[0] : cameraStream?.getVideoTracks()[0]) ?? null;
		const out = new MediaStream();
		if (audioTrack) (out.addTrack(audioTrack), pc.addTrack(audioTrack, out));
		else pc.addTransceiver('audio', { direction: 'recvonly' });
		if (videoTrack) (out.addTrack(videoTrack), pc.addTrack(videoTrack, out));
		else pc.addTransceiver('video', { direction: 'recvonly' });

		pc.onicecandidate = (e) => e.candidate && sendWs({ type: 'ice', to: remotePeerId, candidate: e.candidate.toJSON() });
		pc.ontrack = (e) => {
			const stream = e.streams[0] ?? new MediaStream([e.track]);
			const i = remotes.findIndex((r) => r.peerId === remotePeerId);
			if (i !== -1) remotes[i] = { ...remotes[i], stream };
			if (e.track.kind === 'audio') {
				attachSpeakingMonitor(remotePeerId, stream);
				attachMixAudio(remotePeerId, stream);
			}
		};
		pc.onconnectionstatechange = () => {
			const state = pc?.connectionState ?? 'closed';
			const i = remotes.findIndex((r) => r.peerId === remotePeerId);
			if (i !== -1) remotes[i] = { ...remotes[i], connectionState: state };
			if (state === 'failed' && pc && myPeerId < remotePeerId) sendOffer(remotePeerId, pc, { iceRestart: true });
		};
		if (initiateOffer) await sendOffer(remotePeerId, pc);
		return pc;
	}

	async function refreshSlides() {
		try {
			const q = data.guestToken ? `?k=${encodeURIComponent(data.guestToken)}` : '';
			const res = await fetch(`/meet/${meetingId}/slides${q}`);
			if (res.ok) {
				const body = (await res.json()) as { slides: MeetingSlide[] };
				slides = body.slides ?? [];
			}
		} catch {}
	}

	async function refreshRecordings() {
		if (data.isGuest) return;
		try {
			const res = await fetch(`/meet/${meetingId}/recordings`);
			if (res.ok) {
				const body = (await res.json()) as { sessions: RecordingSession[] };
				recordings = body.sessions ?? [];
			}
		} catch {}
	}

	async function joinCall(autoPresent = false) {
		if (joinLocked || needsName) return;
		await startPreview(selectedAudioId || undefined, selectedVideoId || undefined);
		if (!hasRequiredMedia) {
			mediaError = 'Enable camera and microphone to join.';
			return;
		}
		lobbyDrawer = null;
		stage = 'connecting';
		statusNote = 'Connecting…';
		attachSpeakingMonitor('local', cameraStream);
		startSpeakingLoop();

		const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
		const params = new URLSearchParams({ mic: micOn ? '1' : '0', cam: camOn ? '1' : '0' });
		if (data.guestToken) params.set('k', data.guestToken);
		if (data.isGuest) params.set('name', displayName);
		const socket = new WebSocket(`${proto}//${location.host}/meet/${meetingId}/ws?${params.toString()}`);
		ws = socket;
		socket.onopen = () => {
			stage = 'live';
			statusNote = '';
			pingTimer = setInterval(() => sendWs({ type: 'ping' }), 25_000);
		};
		socket.onmessage = async (event) => {
			let msg: any;
			try { msg = JSON.parse(String(event.data)); } catch { return; }
			if (msg.type === 'welcome') {
				myPeerId = msg.peerId;
				if (msg.deck) deck = { ...EMPTY_DECK_STATE, ...msg.deck };
				if (msg.recording) recording = { ...EMPTY_RECORDING_STATE, ...msg.recording };
				if (Array.isArray(msg.chat)) chat = msg.chat;
				if (typeof msg.agenda === 'string') agenda = msg.agenda;
				if (Array.isArray(msg.polls)) polls = msg.polls;
				for (const peer of (msg.peers ?? []) as CallPeerSummary[]) {
					upsertRemote(peer);
					await ensurePeerConnection(peer.peerId, myPeerId < peer.peerId);
				}
				if (autoPresent && slides.length) startPresentingSlide(0);
				if (recording.active && recording.sessionId && !activeRecSessionId) {
					void startParticipantIsoCapture(recording.sessionId, recording.startedEpochMs || Date.now());
				}
			} else if (msg.type === 'peer-joined' && msg.peer) {
				upsertRemote(msg.peer);
				await ensurePeerConnection(msg.peer.peerId, myPeerId < msg.peer.peerId);
			} else if (msg.type === 'peer-left' && msg.peerId) {
				removePeer(msg.peerId);
			} else if (msg.type === 'peer-state' && msg.peerId) {
				const i = remotes.findIndex((r) => r.peerId === msg.peerId);
				if (i !== -1) {
					const prevScreen = remotes[i].screen;
					remotes[i] = {
						...remotes[i],
						mic: typeof msg.mic === 'boolean' ? msg.mic : remotes[i].mic,
						cam: typeof msg.cam === 'boolean' ? msg.cam : remotes[i].cam,
						screen: typeof msg.screen === 'boolean' ? msg.screen : remotes[i].screen,
						hand: typeof msg.hand === 'boolean' ? msg.hand : remotes[i].hand
					};
					if (!prevScreen && msg.screen && !deck.active) pinnedPeerId = msg.peerId;
					if (prevScreen && !msg.screen && pinnedPeerId === msg.peerId) pinnedPeerId = null;
					logTimeline({ type: 'peer', peerId: remotes[i].peerId, memberId: remotes[i].memberId, name: remotes[i].name, mic: remotes[i].mic, cam: remotes[i].cam });
					if (prevScreen !== remotes[i].screen) logTimeline({ type: 'screen', peerId: remotes[i].peerId, name: remotes[i].name, active: remotes[i].screen });
				}
			} else if (msg.type === 'deck-state' && msg.deck) {
				deck = { ...EMPTY_DECK_STATE, ...msg.deck };
				if (deck.active) {
					const s = slides[deck.slideIndex];
					logTimeline({ type: 'slide', slideIndex: deck.slideIndex, slideId: s?.id, title: s?.title, kind: s?.kind });
				}
			} else if (msg.type === 'deck-reload') {
				void refreshSlides();
			} else if (msg.type === 'recording-state' && msg.recording) {
				const prevActive = recording.active;
				recording = { ...EMPTY_RECORDING_STATE, ...msg.recording };
				if (recording.active && recording.sessionId && !activeRecSessionId && !isRecordingHost) {
					void startParticipantIsoCapture(recording.sessionId, recording.startedEpochMs || Date.now());
				} else if (prevActive && !recording.active && !isRecordingHost && activeRecSessionId) {
					void stopParticipantIsoCapture();
				}
			} else if (msg.type === 'chat' && msg.msg) {
				chat = [...chat.slice(-59), msg.msg as ChatMsg];
				if (drawer !== 'chat' && msg.msg.peerId !== myPeerId) unreadChat++;
			} else if (msg.type === 'offer' && msg.from && msg.sdp) {
				const pc = await ensurePeerConnection(msg.from, false);
				try {
					await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
					await flushPendingIce(msg.from, pc);
					await pc.setLocalDescription(await pc.createAnswer());
					sendWs({ type: 'answer', to: msg.from, sdp: pc.localDescription });
				} catch {}
			} else if (msg.type === 'answer' && msg.from && msg.sdp) {
				const pc = pcs.get(msg.from);
				if (pc) try { await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp)); await flushPendingIce(msg.from, pc); } catch {}
			} else if (msg.type === 'ice' && msg.from && msg.candidate) {
				const pc = pcs.get(msg.from);
				if (pc?.remoteDescription) pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
				else pendingIce.set(msg.from, [...(pendingIce.get(msg.from) ?? []), msg.candidate]);
			}
		};
		socket.onerror = () => (statusNote = 'Connection error — try rejoining.');
		socket.onclose = () => { if (stage === 'live' || stage === 'connecting') statusNote = 'Disconnected.'; };
	}

	async function replaceTrack(kind: 'audio' | 'video', nextTrack: MediaStreamTrack | null, stream?: MediaStream) {
		for (const [remotePeerId, pc] of pcs) {
			const sender =
				pc.getSenders().find((s) => s.track?.kind === kind) ??
				(kind === 'video' ? pc.getTransceivers().find((t) => t.receiver.track?.kind === 'video')?.sender : undefined);
			if (sender) await sender.replaceTrack(nextTrack).catch(() => {});
			else if (nextTrack) {
				pc.addTrack(nextTrack, stream ?? new MediaStream([nextTrack]));
				await sendOffer(remotePeerId, pc);
			}
		}
	}

	async function toggleTrack(_kind: 'audio' | 'video') {
		// Camera and microphone remain required and cannot be turned off.
	}

	async function stopScreenShare() {
		if (!screenOn) return;
		screenOn = false;
		screenStream?.getTracks().forEach((t) => t.stop());
		screenStream = null;
		localStream = cameraStream;
		if (pinnedPeerId === 'local') pinnedPeerId = null;
		await replaceTrack('video', cameraStream?.getVideoTracks()[0] ?? null);
		broadcastState();
		logTimeline({ type: 'screen', peerId: myPeerId, name: displayName, active: false });
	}

	async function toggleScreen() {
		presentMenuOpen = false;
		if (screenOn) return stopScreenShare();
		if (!navigator.mediaDevices?.getDisplayMedia) return void (mediaError = 'Screen sharing unsupported.');
		try {
			screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
			const track = screenStream.getVideoTracks()[0];
			if (!track) return;
			if (deck.active && isPresenter) stopPresentingDeck();
			screenOn = true;
			localStream = screenStream;
			pinnedPeerId = 'local';
			track.onended = () => stopScreenShare();
			await replaceTrack('video', track);
			broadcastState();
			logTimeline({ type: 'screen', peerId: myPeerId, name: displayName, active: true });
		} catch {}
	}

	// ---------- Synchronized Deck controls ----------
	function emitDeck(next: Partial<DeckSyncState>) {
		deck = {
			...deck,
			...next,
			presenterPeerId: next.active === false ? null : myPeerId,
			presenterName: next.active === false ? '' : displayName,
			updatedAt: Date.now()
		};
		sendWs({
			type: 'deck',
			active: deck.active,
			slideIndex: deck.slideIndex,
			scrollRatio: deck.scrollRatio,
			videoTime: deck.videoTime,
			videoPlaying: deck.videoPlaying
		});
	}

	function startPresentingSlide(index = 0) {
		presentMenuOpen = false;
		if (!slides.length) {
			drawer = 'slides';
			return;
		}
		const idx = Math.min(Math.max(0, index), slides.length - 1);
		followSync = true;
		emitDeck({ active: true, slideIndex: idx, scrollRatio: 0, videoTime: 0, videoPlaying: false });
		const s = slides[idx];
		logTimeline({ type: 'slide', slideIndex: idx, slideId: s?.id, title: s?.title, kind: s?.kind });
	}

	function stopPresentingDeck() {
		emitDeck({ active: false, scrollRatio: 0, videoTime: 0, videoPlaying: false });
	}

	function stepSlide(delta: number) {
		if (!slides.length) return;
		const next = Math.min(Math.max(0, deck.slideIndex + delta), slides.length - 1);
		if (next === deck.slideIndex) return;
		startPresentingSlide(next);
	}

	function handleSlideScroll(ratio: number) {
		if (!isPresenter) return;
		emitDeck({ active: true, scrollRatio: ratio });
		logTimeline({ type: 'scroll', slideIndex: deck.slideIndex, scrollRatio: ratio });
	}

	function handleSlideVideoSync(videoTime: number, playing: boolean) {
		if (!isPresenter) return;
		emitDeck({ active: true, videoTime, videoPlaying: playing });
		logTimeline({ type: 'video', slideIndex: deck.slideIndex, videoTime, playing });
	}

	// ---------- Multi-Track ISO Recording (Moonshots / ON Podcast style) ----------
	function createStageFallbackStream(): { stream: MediaStream; stop: () => void } {
		const canvas = document.createElement('canvas');
		canvas.width = 1280;
		canvas.height = 720;
		const ctx = canvas.getContext('2d');
		let alive = true;
		const draw = () => {
			if (!alive || !ctx) return;
			ctx.fillStyle = '#141210';
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			const activeVid = document.querySelector<HTMLVideoElement>('.slide-video');
			const activeImg = document.querySelector<HTMLImageElement>('.image-canvas img, .slide-title-media img, .article-hero img');
			if (activeVid && activeVid.readyState >= 2) {
				const r = Math.min(canvas.width / (activeVid.videoWidth || 1280), canvas.height / (activeVid.videoHeight || 720));
				const w = (activeVid.videoWidth || 1280) * r;
				const h = (activeVid.videoHeight || 720) * r;
				ctx.drawImage(activeVid, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
			} else if (activeImg && activeImg.complete && activeImg.naturalWidth > 0) {
				const r = Math.min((canvas.width - 80) / activeImg.naturalWidth, (canvas.height - 140) / activeImg.naturalHeight);
				const w = activeImg.naturalWidth * r;
				const h = activeImg.naturalHeight * r;
				ctx.drawImage(activeImg, (canvas.width - w) / 2, 40, w, h);
			}
			const s = currentSlide;
			ctx.fillStyle = '#f6f1e6';
			ctx.font = '700 32px system-ui, sans-serif';
			ctx.fillText(s ? `${deck.slideIndex + 1}/${slides.length} · ${s.title}`.slice(0, 68) : data.meeting.title.slice(0, 68), 44, canvas.height - 44);
			requestAnimationFrame(draw);
		};
		draw();
		const stream = canvas.captureStream(15);
		return {
			stream,
			stop: () => {
				alive = false;
				stream.getTracks().forEach((t) => t.stop());
			}
		};
	}

	async function startParticipantIsoCapture(sessionId: string, startedEpochMs: number) {
		if (!cameraStream || activeRecSessionId === sessionId) return;
		activeRecSessionId = sessionId;
		activeRecEpochMs = startedEpochMs;
		recStatusNote = 'Recording local camera ISO…';
		const camHandle = await startIsoTrackRecorder({
			meetingId,
			sessionId,
			guestToken: data.guestToken,
			kind: 'camera',
			label: displayName,
			peerId: myPeerId,
			stream: cameraStream,
			startedEpochMs,
			onBytes: (b) => (recUploadedBytes = b)
		}).catch(() => null);
		if (camHandle) localTrackHandles = [...localTrackHandles, camHandle];
	}

	async function stopParticipantIsoCapture() {
		const handles = localTrackHandles;
		localTrackHandles = [];
		recStatusNote = 'Uploading ISO track…';
		await Promise.allSettled(handles.map((h) => h.stop()));
		activeRecSessionId = null;
		activeRecEpochMs = 0;
		recStatusNote = '';
	}

	async function startHostMultiTrackRecording() {
		if (!data.canManage || recBusy || recording.active) return;
		recBusy = true;
		recStatusNote = 'Starting Cloudflare R2 session…';
		try {
			const res = await fetch(`/meet/${meetingId}/recordings`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'start', title: `${data.meeting.title} · ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` })
			});
			const body = (await res.json()) as { ok?: boolean; session?: { id: string; started_at: string; started_epoch_ms: number }; error?: string };
			if (!res.ok || !body.session) throw new Error(body.error || 'Could not start recording');

			const sess = body.session;
			activeRecSessionId = sess.id;
			activeRecEpochMs = sess.started_epoch_ms || Date.now();
			isRecordingHost = true;
			recUploadedBytes = 0;
			timelineEvents = [];
			if (agenda.trim()) logTimeline({ type: 'agenda', agenda });
			if (deck.active && currentSlide) {
				logTimeline({ type: 'slide', slideIndex: deck.slideIndex, slideId: currentSlide.id, title: currentSlide.title, kind: currentSlide.kind });
			}

			// Broadcast to every peer so their browsers automatically record full-res local camera+mic ISO tracks.
			recording = {
				active: true,
				sessionId: sess.id,
				startedAt: sess.started_at,
				startedEpochMs: activeRecEpochMs,
				by: displayName,
				peerId: myPeerId
			};
			sendWs({ type: 'recording', active: true, sessionId: sess.id, startedAt: sess.started_at, startedEpochMs: activeRecEpochMs });

			const handles: IsoTrackHandle[] = [];
			let bytesByTrack = new Map<string, number>();
			const trackBytes = (k: string, b: number) => {
				bytesByTrack.set(k, b);
				let sum = 0;
				for (const v of bytesByTrack.values()) sum += v;
				recUploadedBytes = sum;
			};

			// 1. Host's own clean full-res local camera + mic ISO track
			if (cameraStream) {
				const cam = await startIsoTrackRecorder({
					meetingId,
					sessionId: sess.id,
					kind: 'camera',
					label: displayName,
					peerId: myPeerId,
					stream: cameraStream,
					startedEpochMs: activeRecEpochMs,
					onBytes: (b) => trackBytes('cam', b)
				}).catch(() => null);
				if (cam) handles.push(cam);
			}

			// 2. Master Audio Mix (local mic + all remote peers) for rock-solid sync & backup
			try {
				mixAudioCtx = new AudioContext();
				if (mixAudioCtx.state === 'suspended') await mixAudioCtx.resume().catch(() => {});
				mixDest = mixAudioCtx.createMediaStreamDestination();
				attachMixAudio('local', cameraStream);
				for (const r of remotes) attachMixAudio(r.peerId, r.stream);
				const mixHandle = await startIsoTrackRecorder({
					meetingId,
					sessionId: sess.id,
					kind: 'mix_audio',
					label: 'Master Audio Mix',
					peerId: myPeerId,
					stream: mixDest.stream,
					startedEpochMs: activeRecEpochMs,
					audioOnly: true,
					onBytes: (b) => trackBytes('mix', b)
				}).catch(() => null);
				if (mixHandle) handles.push(mixHandle);
			} catch {}

			// 3. Presentation / Slides ISO track (prefer current browser tab capture, fallback to screenShare or stage canvas)
			let presStream: MediaStream | null = null;
			if (navigator.mediaDevices?.getDisplayMedia) {
				try {
					presStream = await (navigator.mediaDevices.getDisplayMedia as any)({
						video: { displaySurface: 'browser', frameRate: 30 },
						audio: true,
						preferCurrentTab: true,
						selfBrowserSurface: 'include'
					});
					recPresentationStream = presStream;
				} catch {
					presStream = null;
				}
			}
			if (!presStream) {
				if (screenOn && screenStream) {
					presStream = screenStream;
				} else {
					const fallback = createStageFallbackStream();
					presStream = fallback.stream;
					recCanvasStop = fallback.stop;
				}
			}
			if (presStream) {
				const pres = await startIsoTrackRecorder({
					meetingId,
					sessionId: sess.id,
					kind: 'presentation',
					label: 'Presentation & Slides',
					peerId: myPeerId,
					stream: presStream,
					startedEpochMs: activeRecEpochMs,
					onBytes: (b) => trackBytes('pres', b)
				}).catch(() => null);
				if (pres) handles.push(pres);
			}

			localTrackHandles = handles;
			recStatusNote = `${handles.length} ISO tracks live`;
			recElapsedSec = 0;
			if (recTimer) clearInterval(recTimer);
			recTimer = setInterval(() => {
				recElapsedSec = Math.max(0, Math.floor((Date.now() - activeRecEpochMs) / 1000));
			}, 1000);
		} catch (e) {
			mediaError = e instanceof Error ? e.message : 'Recording failed to start.';
		} finally {
			recBusy = false;
		}
	}

	async function stopHostMultiTrackRecording() {
		if (!isRecordingHost || !activeRecSessionId || recBusy) return;
		recBusy = true;
		recStatusNote = 'Finalizing tracks to Cloudflare R2…';
		const sessionId = activeRecSessionId;
		const durationSec = Math.max(1, Math.round((Date.now() - activeRecEpochMs) / 1000));
		if (recTimer) (clearInterval(recTimer), (recTimer = null));

		// Notify all peers to stop & flush their local camera ISO tracks.
		recording = { ...EMPTY_RECORDING_STATE };
		sendWs({ type: 'recording', active: false });

		const handles = localTrackHandles;
		localTrackHandles = [];
		await Promise.allSettled(handles.map((h) => h.stop()));

		recPresentationStream?.getTracks().forEach((t) => t.stop());
		recPresentationStream = null;
		recCanvasStop?.();
		recCanvasStop = null;
		for (const src of mixSources.values()) try { src.disconnect(); } catch {}
		mixSources.clear();
		mixAudioCtx?.close().catch(() => {});
		mixAudioCtx = null;
		mixDest = null;

		// Give remote peers a brief moment to complete their final small chunk PUT before closing manifest.
		if (remotes.length) await new Promise((r) => setTimeout(r, 1200));

		try {
			const res = await fetch(`/meet/${meetingId}/recordings`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'finish', sessionId, durationSec, timeline: timelineEvents })
			});
			if (res.ok) {
				const body = (await res.json()) as { sessions?: RecordingSession[] };
				if (body.sessions) recordings = body.sessions;
			}
		} catch {}

		activeRecSessionId = null;
		activeRecEpochMs = 0;
		isRecordingHost = false;
		timelineEvents = [];
		recStatusNote = '';
		recBusy = false;
		drawer = 'recordings';
	}

	async function copyMeetLink() {
		const url = data.isGuest && data.guestToken ? `${location.origin}/meet/${meetingId}?k=${data.guestToken}` : `${location.origin}/meet/${meetingId}`;
		try {
			await navigator.clipboard.writeText(url);
			copiedLink = true;
			setTimeout(() => (copiedLink = false), 1800);
		} catch {}
	}

	function toggleDrawer(next: DrawerTab) {
		drawer = drawer === next ? null : next;
		if (drawer === 'chat') unreadChat = 0;
		if (drawer === 'recordings') void refreshRecordings();
	}

	function sendChat(text: string) {
		sendWs({ type: 'chat', text });
	}

	function handleAgendaChanged(next: string) {
		agenda = next;
		logTimeline({ type: 'agenda', agenda: next });
	}

	function handlePollsChanged(next: MeetPoll[]) {
		polls = next;
		const top = next[0];
		if (top) logTimeline({ type: 'poll', pollId: top.id, prompt: top.prompt, kind: top.kind, status: top.status, summary: JSON.stringify(Object.values(top.responses ?? {}).map((r) => ({ name: r.name, choice: r.choice, text: r.text }))) });
	}

	function handleSlidesChanged(next: MeetingSlide[]) {
		slides = next;
		sendWs({ type: 'deck-reload' });
	}

	function onKeyDown(e: KeyboardEvent) {
		if (stage !== 'live') return;
		const t = e.target as HTMLElement | null;
		if (['INPUT', 'TEXTAREA', 'SELECT'].includes(t?.tagName ?? '') || t?.isContentEditable) return;
		if (deck.active && (isPresenter || data.canManage)) {
			if (e.key === 'ArrowRight' || e.key === 'PageDown') {
				e.preventDefault();
				stepSlide(1);
			} else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
				e.preventDefault();
				stepSlide(-1);
			}
		}
		if (e.key === 'm' || e.key === 'M') void toggleTrack('audio');
		else if (e.key === 'v' || e.key === 'V') void toggleTrack('video');
		else if (e.key === 'Escape') presentMenuOpen = false;
	}

	function teardown() {
		if (isRecordingHost && activeRecSessionId) void stopHostMultiTrackRecording();
		else if (activeRecSessionId) void stopParticipantIsoCapture();
		if (pingTimer) (clearInterval(pingTimer), (pingTimer = null));
		if (speakTimer) (clearInterval(speakTimer), (speakTimer = null));
		if (recTimer) (clearInterval(recTimer), (recTimer = null));
		try { ws?.close(1000, 'Left call'); } catch {}
		ws = null;
		pcs.forEach((pc) => pc.close());
		pcs.clear();
		pendingIce.clear();
		for (const k of [...analysers.keys()]) detachSpeakingMonitor(k);
		audioCtx?.close().catch(() => {});
		audioCtx = null;
		screenStream?.getTracks().forEach((t) => t.stop());
		cameraStream?.getTracks().forEach((t) => t.stop());
		screenStream = cameraStream = localStream = null;
		remotes = [];
		screenOn = handRaised = localSpeaking = false;
		pinnedPeerId = null;
		stage = 'lobby';
		statusNote = '';
	}

	function leaveCall() {
		teardown();
		if (!data.isGuest) location.href = `/meetings/${meetingId}`;
	}

	onMount(() => {
		void startPreview();
		const tick = () => (nowClock = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
		tick();
		const clockTimer = setInterval(tick, 15_000);
		clockOffsetMs = data.serverNowMs ? data.serverNowMs - Date.now() : 0;
		nowMs = Date.now() + clockOffsetMs;
		const gateTimer = setInterval(() => { nowMs = Date.now() + clockOffsetMs; }, 1000);
		return () => { clearInterval(clockTimer); clearInterval(gateTimer); };
	});
	onDestroy(teardown);
</script>

<svelte:window onkeydown={onKeyDown} onbeforeunload={teardown} />

{#snippet videoTile(t: TileData, compact = false, spotlight = false)}
	<div class="tile" class:is-compact={compact} class:is-spotlight={spotlight} class:is-speaking={t.speaking}>
		{#if t.showVideo}
			<video class="tile-video" class:is-mirror={t.mirror} autoplay playsinline muted={t.muted} use:srcObject={t.stream}></video>
		{:else}
			{#if t.stream && !t.muted}<video class="tile-audio-only" autoplay playsinline use:srcObject={t.stream}></video>{/if}
			<div class="tile-avatar-wrap">
				<span class="tile-avatar" class:is-sm={compact}>{initials(t.name.replace(/ \(You\)$/, ''))}</span>
			</div>
		{/if}
		<div class="tile-bar">
			<span class="tile-name">{t.name}{t.screen ? ' · Screen' : ''}</span>
			<span class="tile-badges">
				{#if t.hand}<span class="tile-pill hand">Hand</span>{/if}
				{#if !t.mic}<span class="tile-pill muted">Muted</span>{/if}
			</span>
		</div>
		{#if !deck.active}
			<button type="button" class="tile-pin" onclick={() => (pinnedPeerId = spotlight ? null : t.id)}>{spotlight ? 'Unpin' : 'Pin'}</button>
		{/if}
	</div>
{/snippet}

<div class="meet-root">
	{#if stage !== 'live'}
		<header class="lobby-top">
			<a class="lobby-brand" href={data.isGuest ? '#' : `/meetings/${meetingId}`}>
				<img src="/badge.svg" alt="" width="30" height="28" />
				<span>Agentic AI UW</span>
				<span class="lobby-brand-sub">Meet</span>
			</a>
			<div class="lobby-user">
				{#if !data.isGuest && data.viewer}
					<span>{data.viewer.name}</span>
				{:else}
					<span>Guest</span>
				{/if}
			</div>
		</header>

		<main class="lobby-main">
			<div class="lobby-preview-col">
				<div class="lobby-preview">
					{#if localStream && hasRequiredMedia}
						<video class="tile-video is-mirror" autoplay playsinline muted use:srcObject={localStream}></video>
						<div class="lobby-req-pill">Camera & mic on</div>
					{:else}
						<div class="tile-avatar-wrap">
							<span class="tile-avatar is-lg">{initials(displayName)}</span>
							<span class="lobby-cam-note">Camera & mic required</span>
							<button type="button" class="join-secondary" onclick={() => startPreview(selectedAudioId || undefined, selectedVideoId || undefined)}>Enable camera & mic</button>
						</div>
					{/if}
				</div>
				{#if mediaError}<p class="lobby-warn">{mediaError}</p>{/if}
				{#if audioDevices.length > 1 || videoDevices.length > 1}
					<div class="lobby-devices">
						{#if audioDevices.length > 1}
							<select aria-label="Microphone" value={selectedAudioId} onchange={(e) => switchDevice('audio', e.currentTarget.value)}>
								{#each audioDevices as d}<option value={d.deviceId}>{d.label || 'Microphone'}</option>{/each}
							</select>
						{/if}
						{#if videoDevices.length > 1}
							<select aria-label="Camera" value={selectedVideoId} onchange={(e) => switchDevice('video', e.currentTarget.value)}>
								{#each videoDevices as d}<option value={d.deviceId}>{d.label || 'Camera'}</option>{/each}
							</select>
						{/if}
					</div>
				{/if}
			</div>

			<div class="lobby-join-col">
				<h1>{data.meeting.title}</h1>
				<p class="lobby-peers">
					{#if joinLocked}
						Opens at {formatOpenTime(data.opensAtMs, data.timeZone)} · {data.openMinsBefore} min before start
					{:else if hostEarly}
						Host early access · Opens for members in {formatCountdown(data.opensAtMs - nowMs)}
					{:else if initialPeers.length}
						In call: {initialPeers.map((p) => p.name).join(', ')}
					{:else}
						Ready to join
					{/if}
				</p>
				{#if data.isGuest}
					<input class="guest-input" type="text" bind:value={guestName} maxlength="60" placeholder="Your full name" required />
				{/if}
				<div class="lobby-actions">
					<button type="button" class="join-primary" disabled={stage === 'connecting' || joinLocked || needsName || !hasRequiredMedia} onclick={() => joinCall(false)}>
						{joinLocked ? `Opens in ${formatCountdown(data.opensAtMs - nowMs)}` : needsName ? 'Enter your name' : !hasRequiredMedia ? 'Camera & mic required' : stage === 'connecting' ? 'Joining…' : 'Join now'}
					</button>
					{#if slides.length && !joinLocked && hasRequiredMedia && !needsName}
						<button type="button" class="join-secondary" disabled={stage === 'connecting'} onclick={() => joinCall(true)}>
							Present ({slides.length})
						</button>
					{/if}
				</div>
				<div class="lobby-links">
					{#if data.canAddSlides}
						<button type="button" class="text-link" onclick={() => (lobbyDrawer = lobbyDrawer === 'slides' ? null : 'slides')}>
							{lobbyDrawer === 'slides' ? 'Hide slides' : `Slides (${slides.length}) · + Add`}
						</button>
					{/if}
					<button type="button" class="text-link" onclick={() => (lobbyDrawer = lobbyDrawer === 'agenda' ? null : 'agenda')}>
						{lobbyDrawer === 'agenda' ? 'Hide agenda' : 'Agenda'}
					</button>
					<button type="button" class="text-link" onclick={copyMeetLink}>{copiedLink ? 'Link copied ✓' : 'Copy link'}</button>
					{#if !data.isGuest}
						<a class="text-link" href="/meetings/{meetingId}">Back to meeting</a>
					{/if}
				</div>
			</div>
		</main>
		{#if lobbyDrawer}
			<div class="lobby-drawer-overlay">
				<MeetDrawer
					{meetingId}
					tab={lobbyDrawer}
					canManage={data.canManage}
					canAddSlides={data.canAddSlides}
					isGuest={data.isGuest}
					guestToken={data.guestToken}
					inviteToken={data.inviteToken}
					inLobby={true}
					{myVoterKey}
					localPeerId={myPeerId}
					{slides}
					{deck}
					peers={initialPeers}
					localName={displayName}
					localHand={false}
					{chat}
					{recordings}
					{agenda}
					{polls}
					onClose={() => (lobbyDrawer = null)}
					onPresentSlide={() => {}}
					onStopPresent={() => {}}
					onSlidesChanged={handleSlidesChanged}
					onSendChat={sendChat}
					onRecordingsChanged={(next) => (recordings = next)}
					onAgendaChanged={handleAgendaChanged}
					onPollsChanged={handlePollsChanged}
				/>
			</div>
		{/if}

	{:else}
		{@const spotlightTile = !deck.active && pinnedPeerId ? (allTiles.find((t) => t.id === pinnedPeerId) ?? null) : null}
		{@const filmstripTiles = deck.active ? allTiles : spotlightTile ? allTiles.filter((t) => t.id !== spotlightTile.id) : allTiles}

		<div class="call-body">
			<main class="stage-wrap">
				{#if statusNote || mediaError}
					<div class="stage-toast">{statusNote || mediaError}</div>
				{/if}
				{#if openPollUnanswered && drawer !== 'votes'}
					<button type="button" class="poll-banner" onclick={() => (drawer = 'votes')}>
						<span class="poll-banner-dot"></span>
						<span class="poll-banner-text">{openPollUnanswered.kind === 'question' ? 'Question' : 'Vote'}: {openPollUnanswered.prompt}</span>
						<span class="poll-banner-cta">Respond</span>
					</button>
				{/if}

				{#if deck.active && currentSlide}
					<div class="present-layout">
						<div class="present-main">
							<div class="present-canvas">
								<MeetSlideView
									{meetingId}
									slide={currentSlide}
									guestToken={data.guestToken}
									{deck}
									{isPresenter}
									{followSync}
									onScroll={handleSlideScroll}
									onVideoSync={handleSlideVideoSync}
								/>
							</div>

							<div class="present-bar">
								{#if isPresenter}
									<button type="button" class="pill-icon" aria-label="Previous slide" disabled={deck.slideIndex <= 0} onclick={() => stepSlide(-1)}>←</button>
									<select class="pill-select" aria-label="Jump to slide" value={deck.slideIndex} onchange={(e) => startPresentingSlide(Number(e.currentTarget.value))}>
										{#each slides as s, i}
											<option value={i}>{i + 1} / {slides.length} · {s.title}</option>
										{/each}
									</select>
									<button type="button" class="pill-icon" aria-label="Next slide" disabled={deck.slideIndex >= slides.length - 1} onclick={() => stepSlide(1)}>→</button>
									<span class="pill-div"></span>
									<button type="button" class="pill-stop" onclick={stopPresentingDeck}>Stop</button>
								{:else}
									<span class="pill-status">{deck.slideIndex + 1}/{slides.length} · {deck.presenterName || 'Presenting'}</span>
									<button type="button" class="pill-btn" onclick={() => (followSync = !followSync)}>{followSync ? 'Synced' : 'Re-sync'}</button>
									{#if data.canManage}
										<button type="button" class="pill-btn" onclick={() => startPresentingSlide(deck.slideIndex)}>Take control</button>
									{/if}
								{/if}
							</div>
						</div>

						<div class="filmstrip" aria-label="Participants">
							{#each filmstripTiles as t (t.id)}{@render videoTile(t, true, false)}{/each}
						</div>
					</div>

				{:else if spotlightTile}
					<div class="present-layout">
						<div class="present-main">
							{@render videoTile(spotlightTile, false, true)}
						</div>
						<div class="filmstrip" aria-label="Participants">
							{#each filmstripTiles as t (t.id)}{@render videoTile(t, true, false)}{/each}
						</div>
					</div>

				{:else}
					<div class="meet-grid" data-count={Math.min(allTiles.length, 9)}>
						{#each allTiles as t (t.id)}{@render videoTile(t, false, false)}{/each}
					</div>
				{/if}
			</main>

			{#if drawer}
				<MeetDrawer
					{meetingId}
					tab={drawer}
					canManage={data.canManage}
					canAddSlides={data.canAddSlides}
					isGuest={data.isGuest}
					guestToken={data.guestToken}
					inviteToken={data.inviteToken}
					{myVoterKey}
					localPeerId={myPeerId}
					{slides}
					{deck}
					peers={remotes}
					localName={displayName}
					localHand={handRaised}
					{chat}
					{recordings}
					{agenda}
					{polls}
					onClose={() => (drawer = null)}
					onPresentSlide={startPresentingSlide}
					onStopPresent={stopPresentingDeck}
					onSlidesChanged={handleSlidesChanged}
					onSendChat={sendChat}
					onRecordingsChanged={(next) => (recordings = next)}
					onAgendaChanged={handleAgendaChanged}
					onPollsChanged={handlePollsChanged}
				/>
			{/if}
		</div>

		<footer class="meet-bar">
			<div class="bar-left">
				{#if recording.active || recStatusNote}
					<div class="rec-pill" role="status">
						<span class="rec-dot" aria-hidden="true"></span>
						<span>REC {formatDuration(recElapsedSec)}</span>
						{#if recUploadedBytes > 0}<span class="rec-sep">·</span><span>{formatBytes(recUploadedBytes)}</span>{/if}
					</div>
				{:else}
					<span class="bar-clock">{nowClock}</span>
				{/if}
				<span class="bar-sep" aria-hidden="true">|</span>
				<span class="bar-title">{data.meeting.title}</span>
				<button type="button" class="bar-copy" title="Copy meeting link" onclick={copyMeetLink}>
					{copiedLink ? 'Copied' : 'Link'}
				</button>
			</div>

			<div class="bar-center">

				<div class="present-anchor">
					<button
						type="button"
						class="ctrl-circle"
						class:is-active={deck.active || screenOn}
						title="Present slides or screen"
						aria-label="Present"
						aria-expanded={presentMenuOpen}
						onclick={() => (presentMenuOpen = !presentMenuOpen)}
					>
						<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><path d="m12 12 0-5"/><path d="m9 10 3-3 3 3"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
					</button>
					{#if presentMenuOpen}
						<div class="present-menu" role="menu">
							<button type="button" role="menuitem" onclick={() => (deck.active && isPresenter ? stopPresentingDeck() : startPresentingSlide(deck.slideIndex || 0))}>
								{deck.active && isPresenter ? 'Stop slides' : `Present slides (${slides.length})`}
							</button>
							<button type="button" role="menuitem" onclick={toggleScreen}>
								{screenOn ? 'Stop screen share' : 'Share screen'}
							</button>
						</div>
					{/if}
				</div>

				{#if data.canManage}
					<button
						type="button"
						class="ctrl-circle"
						class:is-rec={recording.active}
						disabled={recBusy}
						title={recording.active ? 'Stop multi-track recording' : 'Record all cameras + slides to Cloudflare R2'}
						aria-label={recording.active ? 'Stop recording' : 'Start recording'}
						onclick={() => (recording.active ? stopHostMultiTrackRecording() : startHostMultiTrackRecording())}
					>
						{#if recording.active}
							<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
						{:else}
							<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor"/></svg>
						{/if}
					</button>
				{/if}

				<button
					type="button"
					class="ctrl-circle"
					class:is-active={handRaised}
					title={handRaised ? 'Lower hand' : 'Raise hand'}
					aria-label={handRaised ? 'Lower hand' : 'Raise hand'}
					onclick={() => ((handRaised = !handRaised), broadcastState())}
				>
					<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"/><path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"/><path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>
				</button>

				<button type="button" class="ctrl-leave" title="Leave call" aria-label="Leave call" onclick={leaveCall}>
					<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91"/><line x1="22" y1="2" x2="2" y2="22"/></svg>
				</button>
			</div>

			<div class="bar-right">
				<button type="button" class="drawer-toggle" class:is-open={drawer === 'agenda'} title="Agenda" aria-label="Agenda" onclick={() => toggleDrawer('agenda')}>
					<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>
				</button>

				<button type="button" class="drawer-toggle" class:is-open={drawer === 'votes'} title="Votes & Q&A" aria-label="Votes & Q&A" onclick={() => toggleDrawer('votes')}>
					<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/></svg>
					{#if openPoll}<span class="unread-dot"></span>{/if}
				</button>

				<button type="button" class="drawer-toggle" class:is-open={drawer === 'slides'} title="Slides" aria-label="Slides" onclick={() => toggleDrawer('slides')}>
					<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="14" x="3" y="3" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
					{#if slides.length}<span class="badge-num">{slides.length}</span>{/if}
				</button>

				<button type="button" class="drawer-toggle" class:is-open={drawer === 'people'} title="People" aria-label="People" onclick={() => toggleDrawer('people')}>
					<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
					<span class="badge-num">{totalCount}</span>
				</button>

				<button type="button" class="drawer-toggle" class:is-open={drawer === 'chat'} title="Chat" aria-label="Chat" onclick={() => toggleDrawer('chat')}>
					<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
					{#if unreadChat > 0}<span class="unread-dot"></span>{/if}
				</button>

				{#if !data.isGuest}
					<button type="button" class="drawer-toggle" class:is-open={drawer === 'recordings'} title="Recordings" aria-label="Recordings" onclick={() => toggleDrawer('recordings')}>
						<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg>
						{#if recordings.length}<span class="badge-num">{recordings.length}</span>{/if}
					</button>
				{/if}
			</div>
		</footer>
	{/if}
</div>

<style>
	.meet-root {
		height: 100dvh;
		width: 100vw;
		background: #11100f;
		color: var(--fg);
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	/* Lobby */
	.lobby-top {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 16px 24px;
	}
	.lobby-brand {
		display: inline-flex;
		align-items: center;
		gap: 10px;
		text-decoration: none;
		font: 700 1rem/1 var(--display);
		color: var(--fg);
	}
	.lobby-brand-sub {
		color: var(--muted);
		font-weight: 500;
	}
	.lobby-user {
		font-size: 0.86rem;
		color: var(--muted);
	}
	.lobby-main {
		flex: 1;
		min-height: 0;
		width: min(1040px, 100%);
		margin: 0 auto;
		padding: 20px 28px 40px;
		display: grid;
		grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
		gap: 44px;
		align-items: center;
	}
	.lobby-preview-col {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.lobby-preview {
		position: relative;
		aspect-ratio: 16 / 9;
		border-radius: 16px;
		overflow: hidden;
		background: #191614;
		border: 1px solid var(--line);
	}
	.lobby-cam-note {
		font-size: 0.86rem;
		color: var(--muted);
	}
	.lobby-warn {
		margin: 0;
		font-size: 0.82rem;
		color: var(--warn);
	}
	.lobby-devices {
		display: flex;
		gap: 8px;
		flex-wrap: wrap;
	}
	.lobby-devices select {
		flex: 1 1 180px;
		background: #1b1815;
		color: var(--fg);
		border: 1px solid var(--line);
		border-radius: 999px;
		padding: 7px 12px;
		font: 0.8rem/1.2 var(--sans);
	}
	.lobby-join-col {
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: 14px;
	}
	.lobby-join-col h1 {
		font-size: clamp(1.45rem, 2.4vw, 2rem);
		line-height: 1.2;
		margin: 0;
	}
	.lobby-peers {
		margin: 0;
		font-size: 0.92rem;
		color: var(--muted);
	}
	.guest-input {
		width: min(280px, 100%);
		background: #1b1815;
		color: var(--fg);
		border: 1px solid var(--line-strong);
		border-radius: 10px;
		padding: 10px 14px;
		font: 0.94rem/1.2 var(--sans);
		text-align: center;
	}
	.lobby-actions {
		display: flex;
		gap: 10px;
		flex-wrap: wrap;
		justify-content: center;
		margin-top: 4px;
	}
	.join-primary {
		border: 0;
		background: var(--primary);
		color: #fff;
		font: 600 0.95rem/1 var(--sans);
		padding: 13px 28px;
		border-radius: 999px;
		cursor: pointer;
	}
	.join-primary:hover:not(:disabled) { background: var(--primary-hover); }
	.join-primary:disabled { opacity: 0.45; cursor: not-allowed; }
	.join-secondary {
		border: 1px solid var(--line-strong);
		background: #1d1a17;
		color: var(--fg);
		font: 500 0.92rem/1 var(--sans);
		padding: 13px 22px;
		border-radius: 999px;
		cursor: pointer;
	}
	.join-secondary:hover { background: var(--surface-2); }
	.lobby-links {
		display: flex;
		gap: 16px;
		margin-top: 4px;
	}
	.text-link {
		border: 0;
		background: transparent;
		color: var(--muted);
		text-decoration: none;
		font: 500 0.84rem/1 var(--sans);
		cursor: pointer;
		padding: 4px 2px;
	}
	.text-link:hover { color: var(--fg); }

	/* Active Call */
	.call-body {
		flex: 1;
		min-height: 0;
		display: flex;
		overflow: hidden;
	}
	.stage-wrap {
		flex: 1;
		min-width: 0;
		min-height: 0;
		padding: 12px 14px 8px;
		display: flex;
		position: relative;
		overflow: hidden;
	}
	.rec-pill {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 5px 10px;
		border-radius: 999px;
		background: rgba(220, 38, 38, 0.16);
		border: 1px solid rgba(239, 68, 68, 0.45);
		font: 600 0.76rem/1 var(--mono);
		color: #fecaca;
		white-space: nowrap;
		flex-shrink: 0;
	}
	.rec-dot {
		width: 8px;
		height: 8px;
		border-radius: 999px;
		background: #ef4444;
		animation: pulse 1.3s ease-in-out infinite;
	}
	.rec-sep { opacity: 0.45; }
	@keyframes pulse {
		0%, 100% { opacity: 1; }
		50% { opacity: 0.3; }
	}
	.stage-toast {
		position: absolute;
		top: 22px;
		left: 50%;
		transform: translateX(-50%);
		z-index: 25;
		padding: 7px 14px;
		border-radius: 999px;
		background: rgba(28, 25, 22, 0.92);
		border: 1px solid var(--line-strong);
		font-size: 0.82rem;
		color: var(--warn);
	}

	/* Google Meet Participant Grid */
	.meet-grid {
		flex: 1;
		min-height: 0;
		display: grid;
		gap: 12px;
		align-content: center;
		justify-content: center;
		grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
	}
	.meet-grid[data-count='1'] {
		grid-template-columns: minmax(0, min(980px, 100%));
	}
	.meet-grid[data-count='2'] {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}
	.meet-grid[data-count='3'],
	.meet-grid[data-count='4'] {
		grid-template-columns: repeat(2, minmax(0, 1fr));
		grid-auto-rows: minmax(0, 1fr);
	}
	.meet-grid[data-count='5'],
	.meet-grid[data-count='6'] {
		grid-template-columns: repeat(3, minmax(0, 1fr));
		grid-auto-rows: minmax(0, 1fr);
	}

	/* Presenting Spotlight Layout */
	.present-layout {
		flex: 1;
		min-width: 0;
		min-height: 0;
		display: grid;
		grid-template-columns: minmax(0, 1fr) 224px;
		gap: 12px;
	}
	.present-main {
		position: relative;
		min-width: 0;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.present-canvas {
		flex: 1;
		min-height: 0;
		display: flex;
	}
	.filmstrip {
		display: flex;
		flex-direction: column;
		gap: 10px;
		overflow-y: auto;
		min-height: 0;
		padding-right: 2px;
	}
	.present-bar {
		flex: none;
		align-self: center;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 4px 8px;
		border-radius: 999px;
		background: #1a1715;
		border: 1px solid var(--line);
		max-width: 100%;
	}
	.pill-icon {
		width: 30px;
		height: 30px;
		border-radius: 999px;
		border: 0;
		background: transparent;
		color: var(--fg);
		font-size: 0.95rem;
		cursor: pointer;
	}
	.pill-icon:hover:not(:disabled) { background: var(--surface-2); }
	.pill-icon:disabled { opacity: 0.35; cursor: default; }
	.pill-select {
		max-width: 280px;
		border: 0;
		background: transparent;
		color: var(--fg);
		font: 500 0.82rem/1 var(--sans);
		padding: 4px 6px;
		cursor: pointer;
	}
	.pill-select option { background: #1c1916; color: var(--fg); }
	.pill-div { width: 1px; height: 18px; background: var(--line-strong); margin: 0 2px; }
	.pill-stop {
		border: 0;
		background: rgba(209, 18, 27, 0.22);
		color: #fca5a5;
		font: 600 0.78rem/1 var(--sans);
		padding: 6px 12px;
		border-radius: 999px;
		cursor: pointer;
	}
	.pill-stop:hover { background: var(--primary); color: #fff; }
	.pill-status { font-size: 0.8rem; color: var(--muted); padding: 0 6px; white-space: nowrap; }
	.pill-btn {
		border: 1px solid var(--line-strong);
		background: var(--surface-2);
		color: var(--fg);
		font: 500 0.76rem/1 var(--sans);
		padding: 5px 10px;
		border-radius: 999px;
		cursor: pointer;
	}

	/* Video Tile */
	.tile {
		position: relative;
		width: 100%;
		height: 100%;
		aspect-ratio: 16 / 9;
		max-height: calc(100dvh - 96px);
		background: #1a1715;
		border: 2px solid transparent;
		border-radius: 14px;
		overflow: hidden;
	}
	.tile.is-compact {
		height: auto;
		flex: none;
		border-radius: 11px;
	}
	.tile.is-spotlight {
		max-height: 100%;
		aspect-ratio: auto;
	}
	.tile.is-speaking {
		border-color: #22c55e;
	}
	.tile-video {
		width: 100%;
		height: 100%;
		object-fit: cover;
		display: block;
	}
	.tile.is-spotlight .tile-video {
		object-fit: contain;
		background: #080706;
	}
	.tile-video.is-mirror { transform: scaleX(-1); }
	.tile-audio-only { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
	.tile-avatar-wrap {
		width: 100%;
		height: 100%;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 8px;
	}
	.tile-avatar {
		width: 72px;
		height: 72px;
		border-radius: 999px;
		background: #2b2621;
		color: var(--fg);
		border: 1px solid var(--line-strong);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font: 700 1.4rem/1 var(--display);
	}
	.tile-avatar.is-lg { width: 88px; height: 88px; font-size: 1.75rem; }
	.tile-avatar.is-sm { width: 44px; height: 44px; font-size: 0.95rem; }
	.tile-bar {
		position: absolute;
		left: 10px;
		right: 10px;
		bottom: 8px;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		pointer-events: none;
	}
	.tile-name,
	.tile-pill {
		background: rgba(14, 13, 12, 0.78);
		color: #fff;
		font-size: 0.76rem;
		padding: 3px 8px;
		border-radius: 7px;
		white-space: nowrap;
	}
	.tile-name { overflow: hidden; text-overflow: ellipsis; max-width: 76%; }
	.tile-badges { display: flex; gap: 4px; }
	.tile-pill.muted { color: #fca5a5; }
	.tile-pill.hand { color: #fde68a; }
	.tile-pin {
		position: absolute;
		top: 8px;
		right: 8px;
		background: rgba(14, 13, 12, 0.78);
		color: #fff;
		border: 1px solid rgba(255, 255, 255, 0.16);
		border-radius: 8px;
		padding: 4px 9px;
		font-size: 0.74rem;
		cursor: pointer;
		opacity: 0;
	}
	.tile:hover .tile-pin,
	.tile:focus-within .tile-pin { opacity: 1; }

	/* Bottom Google Meet Control Bar */
	.meet-bar {
		flex: none;
		height: 68px;
		padding: 0 18px;
		background: #11100f;
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
		align-items: center;
		gap: 12px;
	}
	.bar-left {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		font-size: 0.86rem;
	}
	.bar-clock { white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--fg); font-weight: 500; }
	.bar-sep { color: var(--line-strong); }
	.bar-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--muted); max-width: 240px; }
	.bar-copy {
		flex: none;
		border: 1px solid var(--line);
		background: transparent;
		color: var(--muted);
		font: 500 0.75rem/1 var(--sans);
		padding: 5px 9px;
		border-radius: 999px;
		cursor: pointer;
	}
	.bar-copy:hover { color: var(--fg); border-color: var(--line-strong); }

	.bar-center {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 10px;
	}
	.ctrl-circle {
		width: 44px;
		height: 44px;
		border-radius: 999px;
		border: 0;
		background: #272320;
		color: var(--fg);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
		transition: background-color 0.14s, color 0.14s;
	}
	.ctrl-circle:hover { background: #342f2b; }
	.ctrl-circle.is-active { background: #22c55e; color: #0b180e; }
	.ctrl-circle.is-rec { background: #dc2626; color: #fff; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.28); }
	.ctrl-circle:disabled { opacity: 0.5; cursor: wait; }
	.ctrl-leave {
		width: 56px;
		height: 44px;
		border-radius: 999px;
		border: 0;
		background: var(--primary);
		color: #fff;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
	}
	.ctrl-leave:hover { background: var(--primary-hover); }

	.present-anchor { position: relative; }
	.present-menu {
		position: absolute;
		bottom: 54px;
		left: 50%;
		transform: translateX(-50%);
		background: #1e1b18;
		border: 1px solid var(--line-strong);
		border-radius: 12px;
		padding: 5px;
		min-width: 190px;
		box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
		display: flex;
		flex-direction: column;
		gap: 2px;
		z-index: 35;
	}
	.present-menu button {
		border: 0;
		background: transparent;
		color: var(--fg);
		text-align: left;
		padding: 9px 12px;
		border-radius: 8px;
		font: 500 0.84rem/1.2 var(--sans);
		cursor: pointer;
	}
	.present-menu button:hover { background: var(--surface-2); }

	.bar-right {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 4px;
	}
	.drawer-toggle {
		position: relative;
		height: 40px;
		min-width: 40px;
		padding: 0 10px;
		border-radius: 999px;
		border: 0;
		background: transparent;
		color: var(--muted);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 5px;
		cursor: pointer;
	}
	.drawer-toggle:hover { background: #221f1c; color: var(--fg); }
	.drawer-toggle.is-open { background: #2a2521; color: var(--accent); }
	.badge-num { font: 600 0.74rem/1 var(--sans); }
	.unread-dot {
		position: absolute;
		top: 8px;
		right: 8px;
		width: 7px;
		height: 7px;
		border-radius: 999px;
		background: var(--accent);
	}

	@media (max-width: 900px) {
		.lobby-main { grid-template-columns: 1fr; gap: 24px; padding: 12px 18px 28px; align-content: start; overflow-y: auto; }
		.present-layout { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) 104px; gap: 8px; }
		.filmstrip { flex-direction: row; overflow-x: auto; overflow-y: hidden; }
		.filmstrip :global(.tile.is-compact) { width: 164px; height: 100%; aspect-ratio: auto; }
		.meet-bar { display: flex; justify-content: space-between; padding: 0 8px; gap: 4px; height: 60px; }
		.bar-left { display: none; }
		.bar-center { gap: 4px; }
		.bar-right { gap: 1px; }
		.ctrl-circle { width: 34px; height: 34px; }
		.ctrl-leave { width: 40px; height: 34px; }
		.drawer-toggle { min-width: 30px; height: 34px; padding: 0 4px; }
		.drawer-toggle .badge-num { display: none; }
		.pill-select { max-width: 170px; }
		.tile-pin { opacity: 1; }
	}

	.lobby-req-pill {
		position: absolute;
		bottom: 12px;
		left: 12px;
		background: rgba(12, 11, 10, 0.72);
		backdrop-filter: blur(8px);
		border: 1px solid rgba(255, 255, 255, 0.14);
		color: #e4e4e7;
		font: 500 0.76rem/1 var(--sans);
		padding: 6px 10px;
		border-radius: 999px;
	}
	.lobby-drawer-overlay {
		position: fixed;
		top: 0;
		right: 0;
		bottom: 0;
		z-index: 40;
		display: flex;
		box-shadow: -12px 0 36px rgba(0, 0, 0, 0.5);
	}
	.poll-banner {
		position: absolute;
		bottom: 66px;
		left: 50%;
		transform: translateX(-50%);
		z-index: 20;
		display: inline-flex;
		align-items: center;
		gap: 10px;
		max-width: min(560px, calc(100% - 28px));
		padding: 8px 10px 8px 14px;
		border-radius: 999px;
		border: 1px solid rgba(220, 38, 38, 0.5);
		background: rgba(24, 22, 20, 0.94);
		backdrop-filter: blur(10px);
		color: #fff;
		font: 500 0.84rem/1.2 var(--sans);
		cursor: pointer;
	}
	.poll-banner-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--primary); flex: none; }
	.poll-banner-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.poll-banner-cta {
		flex: none; background: var(--primary); color: #fff; font-weight: 600;
		font-size: 0.76rem; padding: 5px 10px; border-radius: 999px;
	}
</style>
