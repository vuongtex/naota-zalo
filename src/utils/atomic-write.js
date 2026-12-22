/**
 * Replace a small private file in one step, so a crash or a power cut leaves either the old content or the new
 * one, never half a file. Used for the saved sessions: a torn accounts.json would read as "no accounts".
 */

import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

// On Windows a rename onto a file another process has open for a moment (NAOTA, an antivirus) is refused.
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_TRIES = 10;
const RENAME_PAUSE_MS = 30;

const blockFor = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function renameOver(from, to, rename) {
    for (let attempt = 1; ; attempt++) {
        try {
            rename(from, to);
            return;
        } catch (e) {
            if (!BUSY.has(e.code) || attempt >= RENAME_TRIES) throw e;
            blockFor(RENAME_PAUSE_MS);
        }
    }
}

/** The real file behind a symbolic link, so the link itself survives the rename. */
function finalPath(path) {
    try {
        return fs.realpathSync(path);
    } catch {
        return path;
    }
}

/**
 * Write `text` to `path` atomically. The folder must exist. The temporary copy carries `mode` from its first
 * byte, so a session is never readable by others; it is removed when anything goes wrong.
 * @param {string} path
 * @param {string} text
 * @param {object} [opts]
 * @param {number} [opts.mode] - file permissions (owner-only by default)
 * @param {Function} [opts.rename] - tests only
 */
export function writeFileAtomic(path, text, { mode = 0o600, rename = fs.renameSync } = {}) {
    const target = finalPath(path);
    const staging = join(dirname(target), `.${basename(target)}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
    try {
        const fd = fs.openSync(staging, "wx", mode);
        try {
            fs.writeFileSync(fd, text, "utf8");
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        renameOver(staging, target, rename);
    } catch (e) {
        fs.rmSync(staging, { force: true });
        throw e;
    }
}
