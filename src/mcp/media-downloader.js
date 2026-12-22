/**
 * Saves Zalo attachments (pictures, voice, video, files) on this machine, one folder per
 * conversation:  {downloadDir}/{threadName}/{date}_{time}_{sender}_{msgId}.{ext}
 * Can also hand a saved file to the system viewer (open / xdg-open / explorer).
 */

import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { openExternal } from "../utils/open-external.js";
import { CONFIG_DIR } from "../core/credentials.js";

/** Where files go when the caller gives no folder. */
const DEFAULT_DIR = join(CONFIG_DIR, "media");

/** Message types that carry something worth saving. */
const MEDIA_TYPES = new Set(["image", "video", "audio", "voice", "gif", "file"]);

/** Extension per MIME type (parameters such as "; charset" are stripped first). */
const EXT_BY_MIME = new Map([
    ["image/jpeg", "jpg"],
    ["image/jpg", "jpg"],
    ["image/png", "png"],
    ["image/gif", "gif"],
    ["image/webp", "webp"],
    ["image/bmp", "bmp"],
    ["audio/mpeg", "mp3"],
    ["audio/mp3", "mp3"],
    ["audio/mp4", "m4a"],
    ["audio/aac", "aac"],
    ["audio/ogg", "ogg"],
    ["audio/wav", "wav"],
    ["audio/x-wav", "wav"],
    ["video/mp4", "mp4"],
    ["video/webm", "webm"],
    ["video/quicktime", "mov"],
]);

/** Extensions recognised at the end of the URL path. */
const URL_EXT = /\.(jpeg|jpg|png|gif|webp|bmp|mp3|m4a|aac|ogg|wav|mp4|webm|mov)(\?|$)/i;

/** Last resort: an extension from the message type alone. */
const EXT_BY_TYPE = { image: "jpg", audio: "mp3", voice: "mp3", video: "mp4", gif: "gif", file: "bin" };

/**
 * Make a string safe as a single path segment: characters that Windows or POSIX reject
 * become "_", and an empty result becomes "unknown".
 * @param {string} name
 * @returns {string}
 */
function safeSegment(name) {
    const raw = name || "unknown";
    const cleaned = raw.replace(/[/\\:*?"<>|]/g, "_").trim();
    return cleaned === "" ? "unknown" : cleaned;
}

/**
 * Choose the file extension: the response MIME type wins, then the URL, then the message type.
 * Only a lowercase ".jpeg" in the URL is shortened to "jpg".
 * @param {string} url
 * @param {string} [contentType]
 * @param {string} [msgType]
 * @returns {string}
 */
function pickExtension(url, contentType, msgType) {
    const mime = contentType ? contentType.split(";")[0].trim().toLowerCase() : "";
    if (EXT_BY_MIME.has(mime)) return EXT_BY_MIME.get(mime);
    const hit = URL_EXT.exec(url);
    if (hit) {
        const found = hit[1];
        return found === "jpeg" ? "jpg" : found.toLowerCase();
    }
    return EXT_BY_TYPE[msgType] || "bin";
}

/**
 * Whether messages of this normalized type have an attachment to download.
 * @param {string} type
 * @returns {boolean}
 */
export function isDownloadableMedia(type) {
    return MEDIA_TYPES.has(type);
}

/**
 * Folder for the conversation: the group's name for groups, "DM_<name>" for private chats.
 * @param {object} message - Normalized message
 * @param {string} [threadName] - Name from the thread cache
 * @returns {string}
 */
function folderFor(message, threadName) {
    if (message.threadType !== "group") {
        const who = threadName || message.senderName || message.senderId;
        return safeSegment(`DM_${who}`);
    }
    return safeSegment(threadName || message.threadId);
}

/**
 * File name built from the message: {YYYY-MM-DD}_{HH-mm}_{sender}_{last 8 of msgId}.{ext}.
 * The date part is the UTC calendar date, the time part is local hours and minutes.
 * @param {object} message
 * @param {string} ext
 * @returns {string}
 */
function fileNameFor(message, ext) {
    const when = new Date(message.timestamp);
    const day = when.toISOString().slice(0, 10);
    const two = (n) => String(n).padStart(2, "0");
    const clock = `${two(when.getHours())}-${two(when.getMinutes())}`;
    const sender = safeSegment(message.senderName || message.senderId);
    const id = message.id || "noId";
    return [day, clock, sender, id.slice(-8)].join("_") + "." + ext;
}

/**
 * Show a file in the system's default app. Used by the MCP tools.
 * @param {string} filePath
 */
export function openFile(filePath) {
    openExternal(filePath);
}

/**
 * Start saving a just-received message's attachment without waiting for it. When it
 * finishes, `message.attachment.localPath` is set; failures are only logged.
 * @param {object} message - Normalized message; gains attachment.localPath on success
 * @param {object} [options]
 * @param {string} [options.downloadDir] - Base folder
 * @param {string} [options.threadName] - Name from the thread cache
 */
export function autoDownloadMedia(message, options = {}) {
    if (!message.attachment?.url) return;
    const saving = downloadMedia(message, { ...options, autoOpen: false });
    saving.then(
        ({ path }) => {
            message.attachment.localPath = path;
            console.error(`[media-dl] Saved: ${path}`);
        },
        (err) => console.error(`[media-dl] Auto-download failed: ${err.message}`),
    );
}

/**
 * Fetch a message's attachment and write it into the conversation's folder.
 * @param {object} message - Normalized message with attachment.url
 * @param {object} [options]
 * @param {string} [options.downloadDir] - Base folder
 * @param {boolean} [options.autoOpen] - Open the file in the system viewer afterwards
 * @param {string} [options.threadName] - Name from the thread cache
 * @returns {Promise<{ success: boolean, path: string, folder: string, fileName: string, mediaType: string }>}
 */
export async function downloadMedia(message, options = {}) {
    const { url } = message.attachment || {};
    if (!url) throw new Error("Message has no attachment URL");

    const folder = folderFor(message, options.threadName);
    const targetDir = join(options.downloadDir || DEFAULT_DIR, folder);
    mkdirSync(targetDir, { recursive: true });

    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);

    const mediaType = message.type || "file";
    const fileName = fileNameFor(message, pickExtension(url, res.headers.get("content-type") || "", mediaType));
    const path = join(targetDir, fileName);
    writeFileSync(path, Buffer.from(await res.arrayBuffer()));

    if (options.autoOpen) openFile(path);
    return { success: true, path, folder, fileName, mediaType };
}
