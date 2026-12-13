import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingRoom } from '../src/lib/server/meeting-room.ts';

class FakeWebSocket {
	sent: unknown[] = [];
	attachment: unknown = null;
	closed = false;

	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	serializeAttachment(value: unknown) {
		this.attachment = value;
	}
	deserializeAttachment() {
		return this.attachment;
	}
	close() {
		this.closed = true;
	}
}

function makeRoom() {
	const sockets: FakeWebSocket[] = [];
	const ctx = {
		acceptWebSocket(ws: FakeWebSocket) {
			sockets.push(ws);
		},
		getWebSockets() {
			return sockets.filter((s) => !s.closed);
		}
	};

	const origPair = (globalThis as any).WebSocketPair;
	(globalThis as any).WebSocketPair = function () {
		const client = new FakeWebSocket();
		const server = new FakeWebSocket();
		return { 0: client, 1: server };
	};

	const origResponse = globalThis.Response;
	// Node's Response rejects status 101; allow 101 for Durable Object WebSocket upgrade unit testing.
	class UpgradeResponse extends origResponse {
		override readonly webSocket: WebSocket | null = null;
		constructor(body: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
			if (init?.status === 101) {
				super(null, { status: 200 });
				Object.defineProperty(this, 'status', { value: 101 });
				Object.defineProperty(this, 'webSocket', { value: init.webSocket ?? null });
			} else {
				super(body, init);
			}
		}
	}
	(globalThis as any).Response = UpgradeResponse;

	const room = new MeetingRoom(ctx as unknown as DurableObjectState);
	const restore = () => {
		(globalThis as any).WebSocketPair = origPair;
		(globalThis as any).Response = origResponse;
	};
	return { room, sockets, restore };
}

test('MeetingRoom relays welcome, peer-joined, offer/answer/ice, state, presence, and peer-left', async () => {
	const { room, sockets, restore } = makeRoom();
	try {
		const r1 = await room.fetch(
			new Request('https://hub/meeting-1/ws?mic=1&cam=1', {
				headers: { upgrade: 'websocket', 'x-member-id': '10', 'x-member-name': 'Evan Liu' }
			})
		);
		assert.equal(r1.status, 101);
		assert.equal(sockets.length, 1);
		const ws1 = sockets[0];
		const welcome1 = ws1.sent[0] as any;
		assert.equal(welcome1.type, 'welcome');
		assert.deepEqual(welcome1.peers, []);
		const id1 = welcome1.peerId as string;

		const r2 = await room.fetch(
			new Request('https://hub/meeting-1/ws?mic=0&cam=1', {
				headers: { upgrade: 'websocket', 'x-member-id': '20', 'x-member-name': 'Zahra Moosani' }
			})
		);
		assert.equal(r2.status, 101);
		const ws2 = sockets[1];
		const welcome2 = ws2.sent[0] as any;
		assert.equal(welcome2.type, 'welcome');
		assert.equal(welcome2.peers.length, 1);
		assert.equal(welcome2.peers[0].name, 'Evan Liu');
		const id2 = welcome2.peerId as string;

		// Peer 1 should have been notified that Peer 2 joined.
		assert.equal((ws1.sent[1] as any).type, 'peer-joined');
		assert.equal((ws1.sent[1] as any).peer.peerId, id2);
		assert.equal((ws1.sent[1] as any).peer.mic, false);

		// Presence endpoint reports both participants.
		const presRes = await room.fetch(new Request('https://hub/meeting-1/presence'));
		const pres = (await presRes.json()) as { count: number; peers: Array<{ name: string }> };
		assert.equal(pres.count, 2);
		assert.deepEqual(
			pres.peers.map((p) => p.name),
			['Evan Liu', 'Zahra Moosani']
		);

		// Offer relay from peer 1 -> peer 2.
		await room.webSocketMessage(ws1 as unknown as WebSocket, JSON.stringify({ type: 'offer', to: id2, sdp: { type: 'offer', sdp: 'v=0' } }));
		assert.deepEqual(ws2.sent.at(-1), { type: 'offer', from: id1, sdp: { type: 'offer', sdp: 'v=0' } });

		// State update broadcast.
		await room.webSocketMessage(ws2 as unknown as WebSocket, JSON.stringify({ type: 'state', mic: true, screen: true, hand: true }));
		assert.deepEqual(ws1.sent.at(-1), { type: 'peer-state', peerId: id2, mic: true, cam: true, screen: true, hand: true });

		// Disconnect notifies remaining peer.
		ws2.closed = true;
		await room.webSocketClose(ws2 as unknown as WebSocket);
		assert.deepEqual(ws1.sent.at(-1), { type: 'peer-left', peerId: id2 });
	} finally {
		restore();
	}
});
