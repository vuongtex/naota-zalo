/**
 * The one live Zalo session of this process, built on zca-js.
 *
 * Commands and the MCP server ask getApi() for the signed-in API object. Signing in (saved
 * credentials or QR) replaces it; switching account clears it first. An account may have its own
 * proxy, which is applied both to the websocket and to HTTP requests.
 */

import fs from "fs";
import { HttpsProxyAgent } from "https-proxy-agent";
import { ProxyAgent } from "undici";
import { LoginQRCallbackEventType, Zalo } from "zca-js";
import { info } from "../utils/output.js";
import { getActive } from "./accounts.js";
import { loadCredentials } from "./credentials.js";

// ---------------------------------------------------------------------------
// Image size sniffing (zca-js asks for width/height before uploading a photo)
// ---------------------------------------------------------------------------

const HEADER_BYTES = 32;
/** JPEG markers C0..CF carry the frame size, except DHT (C4), JPG (C8) and DAC (CC). */
const NOT_FRAME = new Set([0xc4, 0xc8, 0xcc]);

const isPng = (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isGif = (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46;
const isJpeg = (b) => b[0] === 0xff && b[1] === 0xd8;
const isFrameMarker = (m) => m >= 0xc0 && m <= 0xcf && !NOT_FRAME.has(m);

/**
 * Walk JPEG segments from just after the SOI marker until a frame header shows up.
 * Reads small pieces through the open handle instead of loading the whole picture.
 */
async function jpegSize(handle, fileSize) {
    const piece = Buffer.alloc(9);
    let offset = 2;
    while (offset < fileSize - 9) {
        const { bytesRead } = await handle.read(piece, 0, 4, offset);
        if (bytesRead < 4 || piece[0] !== 0xff) return null;
        if (isFrameMarker(piece[1])) {
            // after the marker: length(2) precision(1) height(2) width(2)
            await handle.read(piece, 0, 7, offset + 2);
            return { height: piece.readUInt16BE(3), width: piece.readUInt16BE(5) };
        }
        offset += 2 + piece.readUInt16BE(2);
    }
    return null;
}

/**
 * Width, height and byte size of a PNG, GIF or JPEG file, or null when it is none of those or
 * the size cannot be found.
 */
async function readImageMetadata(filePath) {
    const { size } = await fs.promises.stat(filePath);
    const handle = await fs.promises.open(filePath, "r");
    let dims = null;
    try {
        const head = Buffer.alloc(HEADER_BYTES);
        await handle.read(head, 0, HEADER_BYTES, 0);
        if (isPng(head)) {
            dims = { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
        } else if (isGif(head)) {
            dims = { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
        } else if (isJpeg(head)) {
            dims = await jpegSize(handle, size);
        }
    } finally {
        await handle.close();
    }
    if (!dims || !dims.width || !dims.height) return null;
    return { width: dims.width, height: dims.height, size };
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

const session = { api: null, ownId: null };
let receiveOwnEvents = false;

function useSession(api, ownId) {
    session.api = api;
    session.ownId = ownId;
}

/** The signed-in API object; throws when nobody is signed in. */
export function getApi() {
    if (!session.api) throw new Error("Not logged in. Run: naota-zalo login");
    return session.api;
}

/** Zalo user id of the signed-in account (null when unknown or signed out). */
export function getOwnId() {
    return session.ownId;
}

/** Whether a session is in place. */
export function isLoggedIn() {
    return session.api !== null;
}

/**
 * Ask zca-js to also deliver events this account caused itself. By default zca-js drops them, and
 * with them the group "join" event raised when THIS account added a member (its sourceId is us).
 * The MCP server switches it on and filters its own messages; plain CLI commands leave it off.
 * Only instances created after the call are affected.
 * @param {boolean} on
 */
export function setSelfListen(on) {
    receiveOwnEvents = Boolean(on);
}

/**
 * Tests only: install an API object as though a sign-in had just finished.
 * @param {object|null} api
 * @param {string|null} [ownId]
 */
export function __setSessionForTests(api, ownId = null) {
    useSession(api, ownId);
}

/** Forget the current session (the saved credentials stay on disk). */
export function clearSession() {
    useSession(null, null);
}

/**
 * zca-js options for a new instance. With a proxy, the websocket goes through an HttpsProxyAgent,
 * and HTTP goes through a fetch wrapper with an undici dispatcher (Node's fetch has no `agent`).
 */
function zaloOptions(proxyUrl) {
    const options = {
        // zca-js prints INFO lines on stdout, which would break --json output
        logging: !process.env.ZALO_JSON_MODE,
        imageMetadataGetter: readImageMetadata,
        selfListen: receiveOwnEvents,
    };
    if (!proxyUrl) return options;
    options.agent = new HttpsProxyAgent(proxyUrl);
    const dispatcher = new ProxyAgent(proxyUrl);
    options.polyfill = (url, init = {}) => fetch(url, { ...init, dispatcher });
    return options;
}

/** Keep the API object a sign-in produced and report it with its owner id. */
function adopt(api) {
    const ownId = api.getOwnId?.() || null;
    useSession(api, ownId);
    return { api, ownId };
}

/**
 * Sign in with a saved session.
 * @param {object} creds {imei, cookie, userAgent, language?}
 * @param {string|null} proxyUrl
 * @returns {Promise<{api: object, ownId: string|null}>}
 */
export async function loginWithCredentials(creds, proxyUrl = null) {
    const zalo = new Zalo(zaloOptions(proxyUrl));
    return adopt(await zalo.login(creds));
}

/** Ways a QR sign-in ends without an account. NAOTA shows this text to the owner as it is. */
const QR_ENDED = {
    [LoginQRCallbackEventType.QRCodeDeclined]:
        "Bạn đã bấm Từ chối trên điện thoại. Bấm thử lại để lấy mã QR mới. (Sign-in was declined on the phone.)",
    [LoginQRCallbackEventType.QRCodeExpired]: "Mã QR đã hết hạn. Bấm thử lại để lấy mã mới. (The QR code expired.)",
};

/**
 * Sign in by QR scan. Rejects when the phone declines or the code expires.
 * @param {string|null} proxyUrl
 * @param {function|null} onQrGenerated receives the zca-js event each time a QR image is ready
 * @returns {Promise<{api: object, ownId: string|null}>}
 */
export async function loginWithQR(proxyUrl = null, onQrGenerated = null) {
    const zalo = new Zalo(zaloOptions(proxyUrl));
    let refuse;
    const refused = new Promise((_, reject) => {
        refuse = reject;
    });
    const onEvent = (event) => {
        if (event.type === LoginQRCallbackEventType.QRCodeGenerated) onQrGenerated?.(event);
        const reason = QR_ENDED[event.type];
        if (!reason) return;
        // zca-js only reports these two; after a decline its promise would stay pending for good.
        refuse(new Error(reason));
        event.actions?.abort?.();
    };
    return adopt(await Promise.race([zalo.loginQR(null, onEvent), refused]));
}

/**
 * The part of the live session worth saving to disk.
 * @returns {{imei: string, cookie: any, userAgent: string, language: string}}
 */
export function extractCredentials() {
    const { imei, cookie, userAgent, language } = getApi().getContext();
    return { imei, cookie, userAgent, language };
}

/**
 * Sign in the active account from its saved session, if there is one and nobody is signed in yet.
 * Runs before commands that need Zalo; a failure is ignored (the user can still sign in by hand).
 * @param {boolean} jsonMode keep quiet so stdout stays pure JSON
 */
export async function autoLogin(jsonMode = false) {
    if (session.api) return;
    const account = getActive();
    const saved = account ? loadCredentials(account.ownId) : null;
    if (!saved) return;
    try {
        await loginWithCredentials(saved, account.proxy || null);
    } catch {
        return;
    }
    if (!jsonMode) info(`Auto-login: ${account.name || account.ownId}`);
}
