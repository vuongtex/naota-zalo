/**
 * Back-off schedule for re-opening the Zalo listener socket.
 *
 * If a second Zalo web session takes over, the server drops ours with an ordinary
 * close code 1000 rather than the 3000 "duplicate" frame. Retrying at a fixed pace
 * would then fight the other session forever, so the wait grows with each close that
 * happens before the link has settled, up to a ceiling. Once the other session goes
 * away, the next attempt still succeeds on its own.
 */

/** Wait before the first retry, in ms. */
export const RECONNECT_BASE_MS = 5_000;

/** Longest wait between retries, in ms (5 minutes). */
export const RECONNECT_MAX_MS = 300_000;

/**
 * How long to wait before the next reconnect.
 * Zero or one quick close gives the base wait; each further quick close doubles it,
 * never above `max`. Non-numeric or negative counts are treated as zero.
 * @param {number} rapidCloses - quick closes in a row (closed before the link was stable)
 * @param {number} [base=RECONNECT_BASE_MS]
 * @param {number} [max=RECONNECT_MAX_MS]
 * @returns {number} milliseconds
 */
export function reconnectDelay(rapidCloses, base = RECONNECT_BASE_MS, max = RECONNECT_MAX_MS) {
    const closes = Number(rapidCloses) || 0;
    const doublings = closes > 1 ? closes - 1 : 0;
    return Math.min(max, base * Math.pow(2, doublings));
}
