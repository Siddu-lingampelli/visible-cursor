import { EventEmitter } from 'node:events';

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  sessionId?: string;
}

/**
 * Lightweight, persistent Chrome DevTools Protocol (CDP) WebSocket client.
 * Supports browser-level flattened sessions (`sessionId` routing) for fast tab switching
 * and zero subprocess overhead.
 */
export class CdpClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private closed = false;

  constructor(private readonly wsUrl: string) {
    super();
  }

  /** Opens the WebSocket connection to Chrome CDP. */
  async connect(timeoutMs = 10_000): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.close();
        reject(new Error(`Timed out connecting to CDP at ${this.wsUrl}`));
      }, timeoutMs);

      const cleanupListeners = () => {
        clearTimeout(timer);
      };

      ws.addEventListener('open', () => {
        cleanupListeners();
        this.closed = false;
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.addEventListener('error', () => {
        cleanupListeners();
        const err = new Error(`CDP WebSocket error for ${this.wsUrl}`);
        if (!settled) {
          settled = true;
          reject(err);
          return;
        }
        if (!this.closed && this.listenerCount('error') > 0) {
          this.emit('error', err);
        }
      });

      ws.addEventListener('close', () => {
        cleanupListeners();
        const wasClosed = this.closed;
        this.closed = true;
        this.rejectAllPending(new Error('CDP WebSocket closed'));
        if (!settled) {
          settled = true;
          reject(new Error('CDP WebSocket closed before opening'));
          return;
        }
        if (!wasClosed) {
          this.emit('close');
        }
      });

      ws.addEventListener('message', (event) => {
        this.handleMessage(String(event.data));
      });
    });
  }

  get isOpen(): boolean {
    return !this.closed && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /** Sends a CDP command optionally scoped to a flattened target `sessionId`. */
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000
  ): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open when calling ${method}`));
    }

    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out (${timeoutMs}ms): ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Closes the underlying WebSocket connection. */
  async close(): Promise<void> {
    this.closed = true;
    this.rejectAllPending(new Error('CDP client closed'));
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      this.ws.close();
    }
    this.ws = null;
  }

  private handleMessage(raw: string): void {
    let msg: CdpMessage;
    try {
      msg = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const call = this.pending.get(msg.id);
      if (!call) return;
      this.pending.delete(msg.id);
      clearTimeout(call.timer);

      if (msg.error) {
        const message = msg.error.message ?? 'Unknown CDP error';
        call.reject(new Error(`CDP error (${msg.error.code ?? -1}): ${message}`));
      } else {
        call.resolve(msg.result ?? {});
      }
      return;
    }

    if (msg.method) {
      this.emit('cdpEvent', msg.method, msg.params ?? {}, msg.sessionId);
      this.emit(msg.method, msg.params ?? {}, msg.sessionId);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, call] of this.pending.entries()) {
      clearTimeout(call.timer);
      call.reject(err);
      this.pending.delete(id);
    }
  }
}
