/** A limit on how long one request to Zalo may take; zca-js itself waits without one. */

let abandoned = false;

/**
 * `promise`, or an error "<what> did not answer within N s" when it takes longer than `ms`.
 * @param {Promise} promise
 * @param {number} ms
 * @param {string} [what]
 */
export function within(promise, ms, what = "Zalo") {
    let timer;
    const late = new Promise((_, reject) => {
        timer = setTimeout(() => {
            abandoned = true;
            reject(new Error(`${what} did not answer within ${Math.max(1, Math.round(ms / 1000))} s`));
        }, ms);
    });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * For one-shot commands, after printing: a request given up on still holds its socket open and would keep the
 * process alive for minutes. Leaves shortly when there was one, does nothing otherwise.
 */
export function leaveIfAbandoned() {
    if (abandoned) setTimeout(() => process.exit(), 200).unref();
}
