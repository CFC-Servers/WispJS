/**
 * Shared WISP_DEBUG diagnostics helpers.
 *
 * Everything here is logging-only. `dbg` is a no-op unless the WISP_DEBUG env
 * var is exactly "true", and payload thunks are never evaluated when disabled,
 * so instrumentation callsites are effectively free in production.
 *
 * @internal
 */

export const WISP_DEBUG = process.env.WISP_DEBUG === "true";

/** How often (ms) the debug-only liveness watchdogs log a snapshot. */
export const WATCHDOG_INTERVAL = (() => {
    const parsed = parseInt(process.env.WISP_DEBUG_WATCHDOG_INTERVAL ?? "");
    return Number.isFinite(parsed) ? parsed : 30000;
})();

/**
 * Logs a timestamped, tagged debug line when WISP_DEBUG is enabled.
 *
 * @param tag Component tag, e.g. `[ws #2]`, `[worker #1]`, `[pool]`, `[socket]`, `[api]`
 * @param msg The message
 * @param data Optional thunk producing extra payload — only evaluated when debugging is on
 */
export function dbg(tag: string, msg: string, data?: () => unknown): void {
    if (!WISP_DEBUG) return;

    if (data) {
        console.debug(`${new Date().toISOString()} ${tag} ${msg}`, data());
    } else {
        console.debug(`${new Date().toISOString()} ${tag} ${msg}`);
    }
}

/**
 * Stringifies and clips a value so huge payloads (e.g. console output lines)
 * don't flood the logs.
 */
export function truncate(value: unknown, max: number = 300): string {
    let str: string;

    if (typeof value === "string") {
        str = value;
    } else {
        try {
            // JSON.stringify returns undefined for undefined/functions/symbols
            str = JSON.stringify(value) ?? String(value);
        } catch {
            str = String(value);
        }
    }

    if (str.length <= max) return str;
    return `${str.slice(0, max)}…(+${str.length - max} chars)`;
}

/** Shows just enough of a token to correlate refreshes without leaking it. */
export function redactToken(token?: string): string {
    if (!token) return "<none>";
    return `${token.slice(0, 8)}…(len ${token.length})`;
}

/** Redacts the query string of a URL (websocket URLs may carry credentials). */
export function sanitizeUrl(url?: string): string {
    if (!url) return "<none>";

    const queryIdx = url.indexOf("?");
    if (queryIdx === -1) return url;
    return `${url.slice(0, queryIdx)}?<redacted>`;
}

/** Maps a ws readyState to its name. */
export function readyStateName(state?: number): string {
    switch (state) {
        case 0: return "CONNECTING";
        case 1: return "OPEN";
        case 2: return "CLOSING";
        case 3: return "CLOSED";
        default: return "NONE";
    }
}

/** Formats "how long ago" a timestamp was, for liveness reporting. */
export function since(ts?: number): string {
    if (!ts) return "never";
    return `${Date.now() - ts}ms ago`;
}
