/**
 * Building upload bodies for the Zalo OA media API.
 *
 * The OA API decides what kind of media it received from the part's file
 * name and Content-Type, so both have to be right or the upload is refused.
 */

import fs from "node:fs";
import { basename, extname } from "node:path";

const KB = 1024;
const MB = KB * KB;

/** Largest image the OA API accepts. */
export const MAX_IMAGE_BYTES = 1 * MB;
/** Largest file (document) the OA API accepts. */
export const MAX_FILE_BYTES = 5 * MB;

const OFFICE = "application/vnd.openxmlformats-officedocument";
const MIME_BY_EXT = new Map([
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".png", "image/png"],
    [".gif", "image/gif"],
    [".webp", "image/webp"],
    [".bmp", "image/bmp"],
    [".pdf", "application/pdf"],
    [".doc", "application/msword"],
    [".docx", `${OFFICE}.wordprocessingml.document`],
    [".xls", "application/vnd.ms-excel"],
    [".xlsx", `${OFFICE}.spreadsheetml.sheet`],
    [".ppt", "application/vnd.ms-powerpoint"],
    [".pptx", `${OFFICE}.presentationml.presentation`],
    [".csv", "text/csv"],
    [".txt", "text/plain"],
    [".zip", "application/zip"],
]);

/**
 * MIME type for a file name, judged by its extension (case does not matter).
 * @param {string} filename
 * @returns {string} "application/octet-stream" when the extension is unknown
 */
export function mimeTypeFor(filename) {
    const ext = extname(filename || "").toLowerCase();
    return MIME_BY_EXT.get(ext) ?? "application/octet-stream";
}

/** Human-readable size used in error messages: "512 B", "2.0 KB", "5.0 MB". */
export function formatBytes(bytes) {
    if (bytes < KB) return `${bytes} B`;
    const [unit, divisor] = bytes < MB ? ["KB", KB] : ["MB", MB];
    return `${(bytes / divisor).toFixed(1)} ${unit}`;
}

/** Throw a clear message when the path is not a usable, small enough file. */
function checkUploadable(filePath, maxBytes, label) {
    let info;
    try {
        info = fs.statSync(filePath);
    } catch {
        throw new Error(`File not found: ${filePath}`);
    }
    if (!info.isFile()) throw new Error(`Not a file: ${filePath}`);
    if (info.size === 0) throw new Error(`File is empty: ${filePath}`);
    if (info.size <= maxBytes) return;
    const sizes = `${formatBytes(info.size)} (Zalo OA limit is ${formatBytes(maxBytes)})`;
    throw new Error(`${label} too large: ${sizes} — ${filePath}`);
}

/**
 * Load a local file into a FormData with one part named `file`, ready for the
 * OA upload endpoint. Path and size are checked first so the user gets a
 * readable error instead of a bare API error code.
 * @param {string} filePath
 * @param {{ maxBytes: number, label?: string }} opts
 * @returns {FormData}
 */
export function buildUploadForm(filePath, { maxBytes, label = "File" }) {
    checkUploadable(filePath, maxBytes, label);
    const name = basename(filePath);
    const form = new FormData();
    form.append("file", new Blob([fs.readFileSync(filePath)], { type: mimeTypeFor(name) }), name);
    return form;
}
