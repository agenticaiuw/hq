import { EMPTY_DECK_STATE, EMPTY_RECORDING_STATE, type ChatMsg, type DeckSyncState, type MeetPoll, type RecordingSyncState } from '../meet.ts';

/** Cloudflare Durable Object for real-time WebRTC signaling, presence, synchronized slide decks, multi-track recording state, and chat. */
export type PeerState = {
	peerId: string;
	memberId: number;
	name: string;
	mic: boolean;
	cam: boolean;
	screen: boolean;
	hand: boolean;
	joinedAt: string;
};

type ClientMessage =
	| { type: 'ping' }
	| { type: 'state'; mic?: boolean; cam?: boolean; screen?: boolean; hand?: boolean }
	| { type: 'offer'; to: string; sdp: RTCSessionDescriptionInit }
	| { type: 'answer'; to: string; sdp: RTCSessionDescriptionInit }
	| { type: 'ice'; to: string; candidate: RTCIceCandidateInit }
	| { type: 'deck'; active?: boolean; slideIndex?: number; scrollRatio?: number; videoTime?: number; videoPlaying?: boolean }
	| { type: 'deck-reload' }
	| { type: 'recording'; active: boolean; sessionId?: string | null; startedAt?: string; startedEpochMs?: number }
	| { type: 'chat'; text: string };

const MAX_CHAT = 60;

export class MeetingRoom implements DurableObject {
	private ctx: DurableObjectState;
	private deck: DeckSyncState = { ...EMPTY_DECK_STATE };
	private recording: RecordingSyncState = { ...EMPTY_RECORDING_STATE };
	private chat: ChatMsg[] = [];
	private agenda: string | null = null;
	private polls: MeetPoll[] = [];
	private hydrated = false;

	constructor(ctx: DurableObjectState) {
		this.ctx = ctx;
	}

	private async ensureHydrated() {
		if (this.hydrated) return;
		this.hydrated = true;
		if (!this.ctx.storage?.get) return;
		try {
			const [deck, recording, chat, agenda, polls] = await Promise.all([
				this.ctx.storage.get<DeckSyncState>('deck'),
				this.ctx.storage.get<RecordingSyncState>('recording'),
				this.ctx.storage.get<ChatMsg[]>('chat'),
				this.ctx.storage.get<string>('agenda'),
				this.ctx.storage.get<MeetPoll[]>('polls')
			]);
			if (deck) this.deck = { ...EMPTY_DECK_STATE, ...deck };
			if (recording) this.recording = { ...EMPTY_RECORDING_STATE, ...recording };
			if (Array.isArray(chat)) this.chat = chat.slice(-MAX_CHAT);
			if (typeof agenda === 'string') this.agenda = agenda;
			if (Array.isArray(polls)) this.polls = polls.slice(-40);
		} catch {}
	}

	private async persistRoomState() {
		if (!this.ctx.storage?.put) return;
		try {
			await this.ctx.storage.put({ deck: this.deck, recording: this.recording, chat: this.chat, ...(this.agenda !== null ? { agenda: this.agenda } : {}), polls: this.polls });
		} catch {}
	}

	async fetch(request: Request): Promise<Response> {
		await this.ensureHydrated();
		const url = new URL(request.url);
		if (url.pathname.endsWith('/presence')) {
			const peers = this.allPeers();
			return Response.json({ count: peers.length, peers, deck: this.deck, recording: this.recording, agenda: this.agenda, polls: this.polls });
		}
		if (url.pathname.endsWith('/live-state') && request.method === 'POST') {
			const body = (await request.json().catch(() => null)) as { agenda?: string; polls?: MeetPoll[]; deckReload?: boolean } | null;
			if (body) {
				if (typeof body.agenda === 'string') this.agenda = body.agenda.slice(0, 60_000);
				if (Array.isArray(body.polls)) this.polls = body.polls.slice(-40);
				await this.persistRoomState();
				if (body.deckReload) this.broadcast({ type: 'deck-reload' });
				if (typeof body.agenda === 'string' || Array.isArray(body.polls)) {
					this.broadcast({ type: 'live-sync', ...(typeof body.agenda === 'string' ? { agenda: this.agenda } : {}), ...(Array.isArray(body.polls) ? { polls: this.polls } : {}) });
				}
			}
			return Response.json({ ok: true, agenda: this.agenda, polls: this.polls });
		}
		if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected WebSocket upgrade', { status: 426 });

		const peerId = crypto.randomUUID();
		const peer: PeerState = {
			peerId,
			memberId: Number(request.headers.get('x-member-id') || '0'),
			name: (request.headers.get('x-member-name') || 'Member').slice(0, 100),
			mic: true,
			cam: true,
			screen: false,
			hand: false,
			joinedAt: new Date().toISOString()
		};
		const existing = this.allPeers();
		if (existing.length === 0) {
			// Reset stale ephemeral locks when a fresh room starts empty.
			if (this.deck.presenterPeerId) this.deck = { ...EMPTY_DECK_STATE };
			if (this.recording.active) this.recording = { ...EMPTY_RECORDING_STATE };
			await this.persistRoomState();
		}
		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment(peer);
		this.send(server, {
			type: 'welcome',
			peerId,
			peers: existing,
			deck: this.deck,
			recording: this.recording,
			chat: this.chat,
			agenda: this.agenda,
			polls: this.polls
		});
		this.broadcast({ type: 'peer-joined', peer }, server);
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
		await this.ensureHydrated();
		const sender = this.peerOf(ws);
		if (!sender || typeof raw !== 'string') return;
		let msg: ClientMessage;
		try {
			msg = JSON.parse(raw) as ClientMessage;
		} catch {
			return;
		}
		if (!msg || typeof msg.type !== 'string') return;
		if (msg.type === 'ping') return this.send(ws, { type: 'pong' });
		if (msg.type === 'state') {
			const next: PeerState = {
				...sender,
				mic: true,
				cam: true,
				screen: typeof msg.screen === 'boolean' ? msg.screen : sender.screen,
				hand: typeof msg.hand === 'boolean' ? msg.hand : sender.hand
			};
			ws.serializeAttachment(next);
			this.broadcast({ type: 'peer-state', peerId: next.peerId, mic: next.mic, cam: next.cam, screen: next.screen, hand: next.hand }, ws);
			return;
		}
		if (msg.type === 'deck') {
			const active = typeof msg.active === 'boolean' ? msg.active : this.deck.active;
			const slideIndex = typeof msg.slideIndex === 'number' && Number.isFinite(msg.slideIndex) ? Math.max(0, Math.floor(msg.slideIndex)) : this.deck.slideIndex;
			const scrollRatio = typeof msg.scrollRatio === 'number' && Number.isFinite(msg.scrollRatio) ? Math.min(1, Math.max(0, msg.scrollRatio)) : this.deck.scrollRatio;
			const videoTime = typeof msg.videoTime === 'number' && Number.isFinite(msg.videoTime) ? Math.max(0, msg.videoTime) : this.deck.videoTime;
			const videoPlaying = typeof msg.videoPlaying === 'boolean' ? msg.videoPlaying : this.deck.videoPlaying;
			this.deck = active
				? {
						active: true,
						slideIndex,
						scrollRatio,
						videoTime,
						videoPlaying,
						presenterPeerId: sender.peerId,
						presenterName: sender.name,
						updatedAt: Date.now()
					}
				: { ...EMPTY_DECK_STATE, updatedAt: Date.now() };
			await this.persistRoomState();
			this.broadcast({ type: 'deck-state', deck: this.deck }, ws);
			return;
		}
		if (msg.type === 'deck-reload') {
			this.broadcast({ type: 'deck-reload' });
			return;
		}
		if (msg.type === 'recording') {
			if (msg.active && typeof msg.sessionId === 'string' && msg.sessionId) {
				this.recording = {
					active: true,
					sessionId: msg.sessionId.slice(0, 80),
					startedAt: typeof msg.startedAt === 'string' && msg.startedAt ? msg.startedAt : new Date().toISOString(),
					startedEpochMs: typeof msg.startedEpochMs === 'number' && Number.isFinite(msg.startedEpochMs) ? Math.floor(msg.startedEpochMs) : Date.now(),
					by: sender.name,
					peerId: sender.peerId
				};
			} else {
				this.recording = { ...EMPTY_RECORDING_STATE };
			}
			await this.persistRoomState();
			this.broadcast({ type: 'recording-state', recording: this.recording });
			return;
		}
		if (msg.type === 'chat' && typeof msg.text === 'string') {
			const text = msg.text.trim().slice(0, 1000);
			if (!text) return;
			const entry: ChatMsg = { id: crypto.randomUUID(), peerId: sender.peerId, name: sender.name, text, at: new Date().toISOString() };
			this.chat = [...this.chat.slice(-(MAX_CHAT - 1)), entry];
			await this.persistRoomState();
			this.broadcast({ type: 'chat', msg: entry });
			return;
		}
		if ((msg.type === 'offer' || msg.type === 'answer' || msg.type === 'ice') && typeof msg.to === 'string' && msg.to) {
			const target = this.ctx.getWebSockets().find((s) => this.peerOf(s)?.peerId === msg.to);
			if (!target) return;
			this.send(target, msg.type === 'ice' ? { type: 'ice', from: sender.peerId, candidate: msg.candidate } : { type: msg.type, from: sender.peerId, sdp: msg.sdp });
		}
	}

	async webSocketClose(ws: WebSocket) {
		await this.disconnect(ws);
	}

	async webSocketError(ws: WebSocket) {
		await this.disconnect(ws);
		try {
			ws.close(1011, 'Socket error');
		} catch {}
	}

	private async disconnect(ws: WebSocket) {
		await this.ensureHydrated();
		const peer = this.peerOf(ws);
		if (!peer) return;
		this.broadcast({ type: 'peer-left', peerId: peer.peerId }, ws);
		let dirty = false;
		if (this.deck.presenterPeerId === peer.peerId) {
			this.deck = { ...this.deck, presenterPeerId: null, videoPlaying: false, updatedAt: Date.now() };
			if (this.allPeers().filter((p) => p.peerId !== peer.peerId).length === 0) this.deck = { ...EMPTY_DECK_STATE };
			this.broadcast({ type: 'deck-state', deck: this.deck }, ws);
			dirty = true;
		}
		if (this.recording.active && this.recording.peerId === peer.peerId) {
			this.recording = { ...EMPTY_RECORDING_STATE };
			this.broadcast({ type: 'recording-state', recording: this.recording }, ws);
			dirty = true;
		}
		if (dirty) await this.persistRoomState();
	}

	private peerOf(ws: WebSocket): PeerState | null {
		try {
			const att = ws.deserializeAttachment() as PeerState | null;
			return att && typeof att.peerId === 'string' ? att : null;
		} catch {
			return null;
		}
	}

	private allPeers(): PeerState[] {
		return this.ctx.getWebSockets().map((ws) => this.peerOf(ws)).filter((p): p is PeerState => !!p);
	}

	private broadcast(payload: unknown, exclude?: WebSocket) {
		const text = JSON.stringify(payload);
		for (const ws of this.ctx.getWebSockets()) {
			if (ws === exclude) continue;
			try { ws.send(text); } catch {}
		}
	}

	private send(ws: WebSocket, payload: unknown) {
		try { ws.send(JSON.stringify(payload)); } catch {}
	}
}
