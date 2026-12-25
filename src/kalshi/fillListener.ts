import { EventEmitter } from 'node:events';
import type { KeyObject } from 'node:crypto';
import WebSocket from 'ws';
import { isKalshiAuthFailure } from './authFailure.js';
import { buildAuthHeaders, loadPrivateKey } from './sign.js';
import { normalizeWsFill } from './normalize.js';
import { userLog, type Log } from '../log.js';
import type { NormalizedFill, WsFillMsg } from './types.js';

export interface FillListenerOptions {
  wsUrl: string; // e.g. wss://external-api-ws.kalshi.com/trade-api/ws/v2
  apiKeyId: string;
  privateKeyPem: string;
  /** Name of the user this listener's fills belong to (tags NormalizedFill). */
  userName: string;
  /** Force-reconnect if nothing (incl. pongs) received for this long. */
  silenceTimeoutMs?: number;
  pingIntervalMs?: number;
  maxBackoffMs?: number;
  /** Injectable for tests. */
  wsFactory?: (url: string, headers: Record<string, string>) => WebSocket;
}

export interface DisconnectInfo {
  code?: number;
  reason?: string;
  downSinceMs: number;
}

/**
 * Resilient subscription to Kalshi's private `fill` channel.
 *
 * Events:
 *  - 'fill' (fill: NormalizedFill)        deduped on trade_id (session-level; DB is authoritative)
 *  - 'connected' ()                        after the `subscribed` ack
 *  - 'disconnected' (info: DisconnectInfo)
 *  - 'error' (err: Error)                  non-fatal, informational
 */
export class FillListener extends EventEmitter {
  private readonly opts: Required<Omit<FillListenerOptions, 'wsFactory'>> & Pick<FillListenerOptions, 'wsFactory'>;
  private readonly key: KeyObject;
  private readonly log: Log;
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private silenceTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private downSinceMs: number | null = null;
  private readonly seenTradeIds = new Set<string>();
  private msgId = 1;

  constructor(opts: FillListenerOptions) {
    super();
    this.opts = {
      silenceTimeoutMs: 30_000,
      pingIntervalMs: 10_000,
      maxBackoffMs: 60_000,
      ...opts,
    };
    this.key = loadPrivateKey(opts.privateKeyPem);
    this.log = userLog(opts.userName);
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.removeAllListeners();
    try {
      this.ws?.close(1000, 'shutdown');
    } catch {
      /* already closed */
    }
    this.ws = null;
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private connect(): void {
    if (this.stopped) return;
    const wsPath = new URL(this.opts.wsUrl).pathname; // /trade-api/ws/v2
    const headers = buildAuthHeaders(this.key, this.opts.apiKeyId, 'GET', wsPath);
    this.log.info('ws connecting', { url: this.opts.wsUrl, attempt: this.reconnectAttempt });

    const ws = this.opts.wsFactory
      ? this.opts.wsFactory(this.opts.wsUrl, headers as unknown as Record<string, string>)
      : new WebSocket(this.opts.wsUrl, { headers: headers as unknown as Record<string, string> });
    this.ws = ws;

    ws.on('open', () => {
      this.log.info('ws open, subscribing to fill channel');
      ws.send(JSON.stringify({ id: this.msgId++, cmd: 'subscribe', params: { channels: ['fill'] } }));
      this.armSilenceTimer();
      this.armPingTimer();
    });

    ws.on('message', (data) => {
      this.armSilenceTimer();
      let parsed: { type?: string; msg?: unknown; sid?: number; id?: number };
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        this.log.warn('ws unparseable message', { data: data.toString().slice(0, 200) });
        return;
      }
      switch (parsed.type) {
        case 'subscribed': {
          this.log.info('ws subscribed to fill channel');
          this.reconnectAttempt = 0;
          if (this.downSinceMs !== null) {
            const downMs = Date.now() - this.downSinceMs;
            this.downSinceMs = null;
            this.emit('connected', { wasDownMs: downMs });
          } else {
            this.emit('connected', { wasDownMs: 0 });
          }
          break;
        }
        case 'fill': {
          const msg = parsed.msg as WsFillMsg;
          if (this.seenTradeIds.has(msg.trade_id)) {
            this.log.debug('ws duplicate fill ignored', { trade_id: msg.trade_id });
            return;
          }
          this.seenTradeIds.add(msg.trade_id);
          if (this.seenTradeIds.size > 10_000) {
            // bound memory; evict one entry so the window stays intact
            this.seenTradeIds.delete(this.seenTradeIds.values().next().value!);
          }
          let fill: NormalizedFill;
          try {
            fill = normalizeWsFill(msg, this.opts.userName);
          } catch (err) {
            this.log.error('ws fill normalization failed', { error: String(err), fill: msg });
            return;
          }
          this.emit('fill', fill);
          break;
        }
        case 'error': {
          this.log.warn('ws server error', { error: JSON.stringify(parsed.msg) });
          this.emit('error', new Error(`ws server error: ${JSON.stringify(parsed.msg)}`));
          break;
        }
        default:
          // ok/pong/other channel acks - silence timer already reset
          break;
      }
    });

    ws.on('pong', () => this.armSilenceTimer());

    ws.on('error', (err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      this.log.warn('ws error', { error: error.message });
      // A 401 is the key, not a dropped socket. Stop before 'close' schedules another try.
      if (isKalshiAuthFailure(error)) {
        this.stopped = true;
        try {
          ws.terminate();
        } catch {
          /* already closed */
        }
      }
      this.emit('error', error);
    });

    ws.on('close', (code, reasonBuf) => {
      this.clearTimers();
      if (this.downSinceMs === null) this.downSinceMs = Date.now();
      const info: DisconnectInfo = { code, reason: reasonBuf?.toString(), downSinceMs: this.downSinceMs };
      this.log.warn('ws closed', { code, reason: info.reason });
      this.emit('disconnected', info);
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const base = Math.min(1000 * 2 ** this.reconnectAttempt, this.opts.maxBackoffMs);
    const delay = Math.round(base / 2 + Math.random() * (base / 2));
    this.reconnectAttempt++;
    this.log.info('ws reconnect scheduled', { delayMs: delay, attempt: this.reconnectAttempt });
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private armSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      this.log.warn('ws silence timeout, forcing reconnect', { timeoutMs: this.opts.silenceTimeoutMs });
      try {
        this.ws?.terminate();
      } catch {
        /* ignore */
      }
    }, this.opts.silenceTimeoutMs);
  }

  private armPingTimer(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        try {
          this.ws.ping();
        } catch {
          /* closing */
        }
      }
    }, this.opts.pingIntervalMs);
  }

  private clearTimers(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.silenceTimer = null;
    this.pingTimer = null;
  }
}
