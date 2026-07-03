import WebSocket from "ws";
import { EventEmitter } from "node:events";
import { WISP_DEBUG, WATCHDOG_INTERVAL, dbg, truncate, redactToken, sanitizeUrl, readyStateName, since } from "../debug.js";

/**
 * Options for the {@link WispWebSocket} adapter
 *
 * @param origin The value to send as the `Origin` header during the upgrade
 *
 * @internal
 */
export interface WsAdapterOptions {
    origin?: string;
}

/**
 * Diagnostic counters exposed for the pool's debug watchdog.
 *
 * @internal
 */
export interface WsDebugStats {
    id: number;
    readyState: string;
    openedAt?: number;
    lastMessageAt?: number;
    lastPingAt?: number;
    lastPongAt?: number;
    framesIn: number;
    framesOut: number;
    bytesIn: number;
}

/**
 * A thin adapter that exposes a Socket.IO-like event API over a plain `ws`
 * WebSocket.
 *
 * The new backend speaks a simple JSON envelope rather than the Socket.IO /
 * Engine.IO framing:
 *
 * ```json
 * { "event": "console output", "args": ["...line..."] }
 * ```
 *
 * `args` is omitted entirely when an event carries no payload
 * (e.g. `{ "event": "auth success" }`).
 *
 * This class translates between that envelope and the `.on/.once/.off/.emit`
 * surface the rest of the codebase already uses, so the calling code barely
 * changes.
 *
 * @remarks
 * We *compose* an EventEmitter instead of extending one on purpose: extending
 * it would mean overriding `emit()`, which EventEmitter also calls internally
 * (e.g. the `newListener` event) — so every `.on()` would try to send a frame
 * to the server. Composition keeps "emit to the wire" and "fire local
 * listeners" cleanly separate.
 *
 * @internal
 */
export class WispWebSocket {
    private static nextId = 0;
    private readonly id = WispWebSocket.nextId++;
    private readonly tag = `[ws #${this.id}]`;

    private url: string;
    private origin?: string;
    private ws?: WebSocket;
    private emitter = new EventEmitter();
    private outgoingListener?: (...args: any[]) => void;

    // Diagnostic state (WISP_DEBUG watchdog / pool snapshots)
    private openedAt?: number;
    private lastMessageAt?: number;
    private lastPingAt?: number;
    private lastPongAt?: number;
    private framesIn = 0;
    private framesOut = 0;
    private bytesIn = 0;
    private watchdog?: ReturnType<typeof setInterval>;

    constructor(url: string, opts: WsAdapterOptions = {}) {
        this.url = url;
        this.origin = opts.origin;
        // The pool registers a handful of listeners per worker; silence the
        // default 10-listener warning.
        this.emitter.setMaxListeners(0);

        dbg(this.tag, `created url=${sanitizeUrl(url)} origin=${opts.origin}`);
    }

    /** Snapshot of connection liveness state, for the pool's debug watchdog. */
    get debugStats(): WsDebugStats {
        return {
            id: this.id,
            readyState: readyStateName(this.ws?.readyState),
            openedAt: this.openedAt,
            lastMessageAt: this.lastMessageAt,
            lastPingAt: this.lastPingAt,
            lastPongAt: this.lastPongAt,
            framesIn: this.framesIn,
            framesOut: this.framesOut,
            bytesIn: this.bytesIn,
        };
    }

    // Log-only liveness watchdog: periodically reports whether this socket
    // still looks alive. Directly instruments the "half-open TCP connection
    // that never fires close" failure mode. Never touches the socket.
    private startWatchdog() {
        if (!WISP_DEBUG) return;

        this.stopWatchdog();
        this.watchdog = setInterval(() => {
            dbg(this.tag, `alive-check: readyState=${readyStateName(this.ws?.readyState)}`
                + ` sinceLastFrame=${since(this.lastMessageAt)}`
                + ` sinceLastPing=${since(this.lastPingAt)}`
                + ` sinceLastPong=${since(this.lastPongAt)}`
                + ` framesIn=${this.framesIn} framesOut=${this.framesOut} bytesIn=${this.bytesIn}`);
        }, WATCHDOG_INTERVAL);
        this.watchdog.unref();
    }

    private stopWatchdog() {
        if (this.watchdog) {
            clearInterval(this.watchdog);
            this.watchdog = undefined;
        }
    }

    /**
     * Opens the underlying WebSocket and wires up frame translation.
     */
    connect(): this {
        const connectStartedAt = Date.now();

        if (this.ws) {
            // A previous ws instance still exists — if it's not CLOSED we may
            // be leaking a half-open socket.
            dbg(this.tag, `connect() called with existing ws, readyState=${readyStateName(this.ws.readyState)}`);
        }
        dbg(this.tag, `connecting to ${sanitizeUrl(this.url)}`);

        const ws = new WebSocket(this.url, this.origin ? { origin: this.origin } : undefined);
        this.ws = ws;
        this.startWatchdog();

        // Map ws lifecycle onto the Socket.IO-style events the pool listens for
        ws.on("open", () => {
            this.openedAt = Date.now();
            dbg(this.tag, `open after ${this.openedAt - connectStartedAt}ms`);
            this.emitter.emit("connect");
        });
        ws.on("close", (code, reason) => {
            const reasonStr = reason?.toString() || "";
            dbg(this.tag, `close: code=${code} reason=${reasonStr ? `"${reasonStr}"` : "<empty>"}`
                + ` lifetime=${this.openedAt ? `${Date.now() - this.openedAt}ms` : "never opened"}`
                + ` sinceLastFrame=${since(this.lastMessageAt)}`
                + ` sinceLastPong=${since(this.lastPongAt)}`
                + ` framesIn=${this.framesIn} framesOut=${this.framesOut}`);
            this.stopWatchdog();
            this.emitter.emit("disconnect", reasonStr || `code ${code}`);
        });
        ws.on("error", (err: Error) => {
            dbg(this.tag, `ws error: ${err} code=${(err as any).code} readyState=${readyStateName(ws.readyState)}`);
            this.emitter.emit("connect_error", err);
        });

        // Observation only: `ws` auto-pongs server pings. If server pings ever
        // stop arriving, the connection is likely half-dead.
        ws.on("ping", (data: Buffer) => {
            dbg(this.tag, `server ping (${data.length} bytes), previous ${since(this.lastPingAt)}`);
            this.lastPingAt = Date.now();
        });
        ws.on("pong", (data: Buffer) => {
            dbg(this.tag, `pong received (${data.length} bytes)`);
            this.lastPongAt = Date.now();
        });

        ws.on("unexpected-response", (_req, res) => {
            dbg(this.tag, `unexpected-response: status=${res.statusCode} ${res.statusMessage}`, () => res.headers);
        });
        ws.on("upgrade", (res) => {
            dbg(this.tag, `upgrade ok: status=${res.statusCode}`);
        });

        ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
            const previousMessageAt = this.lastMessageAt;
            this.lastMessageAt = Date.now();
            this.framesIn++;

            if (isBinary) {
                dbg(this.tag, `ignoring binary frame (${(data as Buffer).length ?? "?"} bytes)`);
                return;
            }

            const raw = data.toString();
            this.bytesIn += raw.length;

            let frame: { event?: string; args?: any[] };
            try {
                frame = JSON.parse(raw);
            } catch {
                dbg(this.tag, `ignoring unparseable frame: ${truncate(raw)}`);
                return; // ignore anything that isn't our JSON envelope
            }

            const event = frame.event;
            if (!event) {
                dbg(this.tag, `ignoring frame with no event: ${truncate(frame)}`);
                return;
            }
            const args = frame.args ?? [];

            dbg(this.tag, `frame in: event="${event}" args=${args.length}`
                + ` payload=${truncate(args[0])}`
                + ` gap=${previousMessageAt ? `${this.lastMessageAt - previousMessageAt}ms` : "first"}`);

            // EventEmitter throws if "error" is emitted with no listener; guard it.
            if (event === "error" && this.emitter.listenerCount("error") === 0) {
                console.error("[ws] server error frame:", ...args);
                return;
            }

            this.emitter.emit(event, ...args);
        });

        return this;
    }

    /**
     * Sends an event to the server as a `{ event, args }` JSON frame.
     *
     * @remarks
     * Unlike EventEmitter.emit, this does NOT fire local listeners — it writes
     * to the socket. Incoming frames fire local listeners via the internal
     * emitter.
     */
    emit(event: string, ...args: any[]): boolean {
        this.outgoingListener?.(event, ...args);

        const payload = event === "auth" ? redactToken(args[0]) : truncate(args[0]);
        dbg(this.tag, `frame out: event="${event}" args=${args.length} payload=${payload}`);

        const frame = JSON.stringify(args.length ? { event, args } : { event });
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(frame);
            this.framesOut++;
        } else {
            console.error(`[ws #${this.id}] dropped outgoing "${event}" — socket not open (readyState=${readyStateName(this.ws?.readyState)})`);
        }
        return true;
    }

    on(event: string, listener: (...args: any[]) => void): this {
        this.emitter.on(event, listener);
        return this;
    }

    once(event: string, listener: (...args: any[]) => void): this {
        this.emitter.once(event, listener);
        return this;
    }

    /**
     * Removes a specific listener, or — matching Socket.IO's behaviour — all
     * listeners for an event when no listener is given.
     */
    off(event: string, listener?: (...args: any[]) => void): this {
        if (listener) {
            this.emitter.off(event, listener);
        } else {
            this.emitter.removeAllListeners(event);
        }
        return this;
    }

    removeAllListeners(event?: string): this {
        this.emitter.removeAllListeners(event);
        return this;
    }

    /**
     * Registers a callback invoked for every outgoing emit (parity with
     * Socket.IO's `onAnyOutgoing`, used for logging).
     */
    onAnyOutgoing(listener: (...args: any[]) => void): this {
        this.outgoingListener = listener;
        return this;
    }

    disconnect(): this {
        dbg(this.tag, `client-initiated close, readyState=${readyStateName(this.ws?.readyState)}`);
        this.stopWatchdog();
        this.ws?.close();
        return this;
    }
}
