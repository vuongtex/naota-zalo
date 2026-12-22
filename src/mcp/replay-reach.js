/**
 * Whether a replay after a connect can be believed when it says "nothing older".
 *
 * Zalo ends a replay with an empty page, and an empty page is also what comes back when it did not replay a kind
 * of conversation at all. The two look the same from outside. What tells them apart is overlap: a replay that went
 * back over an outage also brings again the last messages this machine already had from before it.
 */

/** Zalo replays about two weeks; a known message much older than the outage cannot be expected back. */
export const OVERLAP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Newest saved message of a kind from before an outage, or null when there is none recent enough to expect.
 * @param {Iterable<Array<{threadType: string, timestamp: number}>>} threads - saved messages, one list per thread
 * @param {string} kind - "dm" or "group"
 * @param {number} gapFrom - start of the outage (ms)
 * @returns {number|null}
 */
export function lastKnownBefore(threads, kind, gapFrom) {
    let newest = null;
    for (const list of threads) {
        for (let i = list.length - 1; i >= 0; i--) {
            const m = list[i];
            if (m.threadType !== kind) break; // a thread holds one kind only
            if (!Number.isFinite(m.timestamp) || m.timestamp >= gapFrom) continue;
            if (newest === null || m.timestamp > newest) newest = m.timestamp;
            break; // lists are oldest first
        }
    }
    return newest !== null && gapFrom - newest <= OVERLAP_WINDOW_MS ? newest : null;
}

/**
 * @param {{oldestTs: number|null, exhausted: boolean}} run
 * @param {number|null} anchor - from lastKnownBefore
 * @returns {boolean} false when the replay should have reached the anchor and did not
 */
export function reachedKnownPast(run, anchor) {
    return anchor === null || (run.oldestTs !== null && run.oldestTs <= anchor);
}
