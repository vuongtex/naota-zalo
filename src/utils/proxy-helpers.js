/**
 * Showing proxy addresses without leaking their password.
 */

/** user:password@ right after the scheme; the password part is replaced. */
const CREDENTIALS = /(\/\/[^:]+:)[^@]+(@)/;

/**
 * Hide the password of a proxy URL so it can be printed.
 * "http://user:secret@host:8080" becomes "http://user:***@host:8080".
 * @param {string|null|undefined} proxyUrl
 * @returns {string} the masked URL, or "none" when there is no proxy
 */
export function maskProxy(proxyUrl) {
    return proxyUrl ? proxyUrl.replace(CREDENTIALS, "$1***$2") : "none";
}
