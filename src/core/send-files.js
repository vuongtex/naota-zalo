/**
 * Sending attachments with a deadline.
 *
 * zca-js uploads an image and gets its URL back in the HTTP reply. Every other file (xlsx, pdf,
 * docx, zip, mp4...) goes to `asyncfile/upload`, and Zalo only reports the finished file
 * (`file_done`) over the live WebSocket. zca-js waits for that event with no deadline, so a
 * process without an open listener (every one-shot CLI command) hangs forever on a file.
 *
 * Opening a second listener is not a fix either: Zalo keeps one Web connection per account and
 * evicts the older one, and the MCP server exits when it is evicted. So files are sent from the
 * process that already holds the connection (MCP tool `zalo_send_file`), and every send here has
 * a deadline that turns a missing confirmation into a clear error.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { basename, extname, resolve, sep } from "node:path";
import { CONFIG_DIR } from "./credentials.js";

/** Extensions zca-js uploads as images or GIFs: their URL comes back in the HTTP reply. */
const NO_CONFIRM_EXTS = new Set(["jpg", "jpeg", "png", "webp", "gif"]);

/** How long to wait for Zalo to confirm a file upload. Callers on a 120 s budget need room to spare. */
export const UPLOAD_CONFIRM_TIMEOUT_MS = 60_000;

/** Files the MCP tool may send must sit here (see `zalo_send_file`). */
export const OUTBOX_DIR = resolve(CONFIG_DIR, "outbox");

/**
 * Whether Zalo confirms this file only over the live connection.
 * @param {string} path
 * @returns {boolean}
 */
export function needsLiveConfirm(path) {
    return !NO_CONFIRM_EXTS.has(extname(String(path)).slice(1).toLowerCase());
}

/**
 * Whether the listener's WebSocket is open right now.
 * @param {object} api - zca-js API instance
 * @returns {boolean}
 */
export function isListening(api) {
    return api?.listener?.ws?.readyState === 1;
}

/** `pos:uid:len` items, the syntax of `msg send --mention` (uid -1 = @All). */
export const parseMentions = (specs) =>
    (specs ?? []).map((spec) => {
        const [pos, uid, len] = String(spec).split(":");
        return { pos: Number(pos), uid, len: Number(len) };
    });

/**
 * Why these mentions cannot go out with this send, or null when they can. One jpg, png or webp picture carries them
 * under itself; for several pictures, or any other file, zca-js sends the caption first as a message of its own, and
 * that one carries them. When they cannot go out, the files are sent untagged and the caller is told.
 * @param {Array<{ pos: number, uid: string, len: number }>} mentions
 * @param {string} [msg] - the caption
 * @param {number} type - 0 = user, 1 = group
 * @returns {string|null}
 */
export function mentionProblem(mentions, msg, type) {
    if (type !== 1) return "Nobody was tagged: Zalo only tags people in groups.";
    if (!msg) return "Nobody was tagged: tags need a caption holding the names.";
    const fits = (m) => m.uid && m.pos >= 0 && m.len > 0 && m.pos + m.len <= msg.length;
    // zca-js drops a bad tag silently, or refuses the send once the picture is already uploaded.
    if (!mentions.every(fits) || mentions.reduce((sum, m) => sum + m.len, 0) > msg.length) {
        return "Nobody was tagged: each tag is pos:userId:len and must lie inside the caption.";
    }
    return null;
}

/**
 * Resolve `paths` and check each is a regular file inside `root`. Throws on the first bad one.
 * @param {string[]} paths
 * @param {string} root
 * @returns {string[]} absolute paths
 */
export function filesInside(paths, root) {
    let base;
    try {
        base = fs.realpathSync(root);
    } catch {
        throw new Error(`${root} does not exist; copy the files to send there first`);
    }
    return paths.map((p) => {
        let full;
        try {
            full = fs.realpathSync(resolve(String(p)));
        } catch {
            throw new Error(`File not found: ${p}`);
        }
        if (full !== base && !full.startsWith(base + sep)) {
            throw new Error(`${basename(String(p))} is outside ${root}; only files placed there can be sent`);
        }
        if (!fs.statSync(full).isFile()) throw new Error(`Not a file: ${p}`);
        return full;
    });
}

// One attachment send at a time per process.
let queue = Promise.resolve();
// Which send an upload belongs to. It follows the call itself, so an upload that starts late is never taken for a part
// of the next send.
const sends = new AsyncLocalStorage();
const wrapped = new WeakSet();

const LATE = "the deadline had passed; send cancelled";

/**
 * Wrap `api.uploadAttachment` once. sendMessage calls it as a property of `api`, the only hook zca-js leaves: it runs
 * after a caption sent on its own and before the files are posted. So it tells how far a send got, and it stops a send
 * whose deadline has passed from going on.
 */
function guardUploads(api) {
    if (wrapped.has(api)) return;
    const original = api.uploadAttachment;
    api.uploadAttachment = async (...args) => {
        const send = sends.getStore();
        if (!send) return original.apply(api, args);
        if (send.cancelled) throw new Error(LATE);
        send.uploading = true;
        const res = await original.apply(api, args);
        if (send.cancelled) throw new Error(LATE);
        send.uploaded = true;
        return res;
    };
    wrapped.add(api);
}

/** The pictures zca-js can put a caption under, one at a time. It compares the extension as written. */
const CAPTION_EXTS = [".jpg", ".jpeg", ".png", ".webp"];

/**
 * What reached the chat when a send stopped before the end, or null when nothing did (or when the error itself tells
 * all there is to know: Zalo's answer to the one message sent).
 *
 * zca-js sends the caption first, as a message of its own, unless it goes under a single picture. After that it posts
 * all files at once and reports the first failure, so the other files may be there. GIFs never pass the upload hook,
 * so with only GIFs nobody knows how far it got.
 *
 * NAOTA reads the "Caption: x. Files: y." part, so keep its wording.
 * @returns {string|null}
 */
function partlySent(send, msg, paths, timedOut) {
    const captionApart = Boolean(msg) && !(paths.length === 1 && CAPTION_EXTS.includes(extname(paths[0])));
    if (!timedOut && !captionApart && paths.length === 1) return null;
    const onlyGifs = paths.every((p) => extname(p) === ".gif");
    const files = onlyGifs || send.uploaded ? "unknown" : "not delivered";
    let caption = files;
    if (captionApart) {
        if (send.uploading) caption = "delivered";
        else caption = onlyGifs || timedOut ? "unknown" : "not delivered";
    }
    if (files === "not delivered" && caption === "not delivered") return null;
    const next =
        caption === "delivered" && files === "not delivered"
            ? "Send only the files again, without the caption."
            : "Check the chat before sending anything again.";
    return `Send aborted halfway. ${msg ? `Caption: ${caption}. ` : ""}Files: ${files}. ${next}`;
}

/**
 * Send files with an optional caption, failing after `timeoutMs` instead of hanging.
 *
 * On timeout the send is cancelled: if Zalo confirms the upload later, the files are NOT sent,
 * so a caller told "failed" never ends up with the file delivered behind its back. When a part did
 * arrive, or may have, the error says which (see partlySent).
 *
 * @param {object} api - zca-js API instance
 * @param {{ msg?: string, paths: string[], mentions?: Array<object> }} content - mentions: see mentionProblem
 * @param {string} threadId
 * @param {number} type - 0 = user, 1 = group
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<object>} the sendMessage result
 */
export function sendAttachments(api, content, threadId, type, opts = {}) {
    const run = queue.then(() => sendOnce(api, content, threadId, type, opts));
    queue = run.catch(() => {});
    return run;
}

async function sendOnce(
    api,
    { msg = "", paths, mentions },
    threadId,
    type,
    { timeoutMs = UPLOAD_CONFIRM_TIMEOUT_MS } = {},
) {
    const waiting = paths.filter(needsLiveConfirm);
    if (waiting.length && !isListening(api)) {
        throw new Error(
            "Zalo confirms file uploads only over the live connection, and it is not open in this process. " +
                "Send files with the MCP tool zalo_send_file (the MCP server keeps that connection open).",
        );
    }

    guardUploads(api);
    const send = { cancelled: false, uploading: false, uploaded: false };

    let timer;
    const message = { msg, attachments: paths };
    if (mentions?.length) message.mentions = mentions;
    const sending = sends
        .run(send, () => api.sendMessage(message, threadId, type))
        .catch((err) => {
            const part = partlySent(send, msg, paths, false);
            throw part ? new Error(`${part} Cause: ${err?.message ?? err}`, { cause: err }) : err;
        });
    // The race below may settle first; a late rejection must not crash the process.
    sending.catch(() => {});
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
            send.cancelled = true;
            const names = (waiting.length ? waiting : paths).map((p) => basename(p)).join(", ");
            const seconds = Math.round(timeoutMs / 1000);
            const part = partlySent(send, msg, paths, true);
            reject(
                new Error(
                    part
                        ? `${part} Cause: Zalo did not finish the send of ${names} within ${seconds}s.`
                        : `Zalo did not confirm the upload of ${names} within ${seconds}s. ` +
                              "Nothing was sent. Check the connection and try again.",
                ),
            );
        }, timeoutMs);
    });
    try {
        return await Promise.race([sending, deadline]);
    } finally {
        clearTimeout(timer);
    }
}
