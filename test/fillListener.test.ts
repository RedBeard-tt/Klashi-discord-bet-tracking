import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import WebSocket from 'ws';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FillListener } from '../src/kalshi/fillListener.js';
import type { NormalizedFill } from '../src/kalshi/types.js';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;

function wsFillJson(tradeId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'fill',
    sid: 1,
    msg: {
      trade_id: tradeId,
      order_id: 'order-1',
      market_ticker: 'KXNFLGAME-26SEP08-DET',
      is_taker: true,
      side: 'yes',
      yes_price_dollars: '0.750',
      count_fp: '10.00',
      fee_cost: '0.07',
      action: 'buy',
      ts: 1671899397,
      ts_ms: 1671899397000,
      post_position_fp: '10.00',
      purchased_side: 'yes',
      ...overrides,
    },
  });
}

describe('FillListener', () => {
  let server: WebSocketServer;
  let port: number;
  let sockets: ServerSocket[];
  let listener: FillListener | null = null;

  beforeEach(async () => {
    sockets = [];
    server = new WebSocketServer({ port: 0 });
    await once(server, 'listening');
    port = (server.address() as { port: number }).port;
    server.on('connection', (socket, req) => {
      sockets.push(socket);
      // assert auth headers present on the handshake
      expect(req.headers['kalshi-access-key']).toBe('key-id');
      expect(req.headers['kalshi-access-signature']).toBeTruthy();
      expect(req.headers['kalshi-access-timestamp']).toMatch(/^\d+$/);
      socket.on('message', (data) => {
        const cmd = JSON.parse(data.toString());
        if (cmd.cmd === 'subscribe' && cmd.params.channels.includes('fill')) {
          socket.send(JSON.stringify({ id: cmd.id, type: 'subscribed', msg: { channel: 'fill', sid: 1 } }));
        }
      });
    });
  });

  afterEach(async () => {
    listener?.stop();
    listener = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeListener(): FillListener {
    listener = new FillListener({
      wsUrl: `ws://127.0.0.1:${port}/trade-api/ws/v2`,
      apiKeyId: 'key-id',
      privateKeyPem: pem,
      userName: 'Alice',
      silenceTimeoutMs: 60_000,
      pingIntervalMs: 60_000,
      maxBackoffMs: 50, // fast reconnect in tests
    });
    return listener;
  }

  it('connects, subscribes, and emits normalized fills', async () => {
    const l = makeListener();
    const connected = once(l, 'connected');
    l.start();
    await connected;

    const fillP = once(l, 'fill');
    sockets[0]!.send(wsFillJson('trade-a'));
    const [fill] = (await fillP) as [NormalizedFill];

    expect(fill.tradeId).toBe('trade-a');
    expect(fill.countCc).toBe(1000);
    expect(fill.yesPriceMicro).toBe(750_000);
    expect(fill.sidePriceMicro).toBe(750_000);
    expect(fill.feeMicro).toBe(70_000);
    expect(fill.source).toBe('ws');
  });

  it('dedupes fills by trade_id within a session', async () => {
    const l = makeListener();
    const connected = once(l, 'connected');
    l.start();
    await connected;

    const fills: NormalizedFill[] = [];
    l.on('fill', (f: NormalizedFill) => fills.push(f));
    sockets[0]!.send(wsFillJson('dup-1'));
    sockets[0]!.send(wsFillJson('dup-1'));
    sockets[0]!.send(wsFillJson('dup-2'));
    await new Promise((r) => setTimeout(r, 200));

    expect(fills.map((f) => f.tradeId)).toEqual(['dup-1', 'dup-2']);
  });

  it('computes NO-side price correctly', async () => {
    const l = makeListener();
    const connected = once(l, 'connected');
    l.start();
    await connected;

    const fillP = once(l, 'fill');
    sockets[0]!.send(wsFillJson('no-side', { side: 'no', purchased_side: 'no' }));
    const [fill] = (await fillP) as [NormalizedFill];
    expect(fill.side).toBe('no');
    expect(fill.sidePriceMicro).toBe(250_000); // $1 - 0.75
  });

  it('reconnects and resubscribes after a server-side disconnect', async () => {
    const l = makeListener();
    const connected1 = once(l, 'connected');
    l.start();
    await connected1;

    const disconnected = once(l, 'disconnected');
    const connected2 = once(l, 'connected');
    sockets[0]!.terminate(); // forced drop

    await disconnected;
    await connected2; // proves reconnect + resubscribe happened

    const fillP = once(l, 'fill');
    sockets[1]!.send(wsFillJson('after-reconnect'));
    const [fill] = (await fillP) as [NormalizedFill];
    expect(fill.tradeId).toBe('after-reconnect');
  });

  it('silence watchdog forces a reconnect', async () => {
    listener = new FillListener({
      wsUrl: `ws://127.0.0.1:${port}/trade-api/ws/v2`,
      apiKeyId: 'key-id',
      privateKeyPem: pem,
      userName: 'Alice',
      silenceTimeoutMs: 150, // very aggressive for the test
      pingIntervalMs: 60_000, // never ping, so silence triggers
      maxBackoffMs: 50,
    });
    const l = listener;
    const connected1 = once(l, 'connected');
    l.start();
    await connected1;

    // no traffic from server -> watchdog should terminate and reconnect
    const disconnected = once(l, 'disconnected');
    const connected2 = once(l, 'connected');
    await disconnected;
    await connected2;
    expect(sockets.length).toBeGreaterThanOrEqual(2);
  });

  it('does not reconnect after Kalshi rejects the key', async () => {
    class FakeSocket extends EventEmitter {
      readyState = WebSocket.OPEN;
      close() {}
      terminate() {
        this.emit('close', 1006, Buffer.from(''));
      }
      ping() {}
      send() {}
    }

    let built = 0;
    const sockets: FakeSocket[] = [];
    listener = new FillListener({
      wsUrl: 'ws://127.0.0.1:9/trade-api/ws/v2',
      apiKeyId: 'key-id',
      privateKeyPem: pem,
      userName: 'Alice',
      maxBackoffMs: 20,
      silenceTimeoutMs: 60_000,
      pingIntervalMs: 60_000,
      wsFactory: () => {
        built++;
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    listener.on('error', () => undefined);
    listener.start();
    sockets[0]!.emit('error', new Error('Unexpected server response: 401'));
    await new Promise((r) => setTimeout(r, 80));
    expect(built).toBe(1);
  });
});
