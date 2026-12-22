/**
 * Saved Zalo sessions, one JSON file per signed-in account.
 *
 * Layout (kept stable so existing users stay signed in after an update):
 *   ~/.zalo-agent-cli/credentials/cred_<ownId>.json   pretty-printed, owner-only (0600)
 */

import fs from "fs";
import path from "path";
import os from "os";
import { writeFileAtomic } from "../utils/atomic-write.js";

export const CONFIG_DIR = path.join(os.homedir(), ".zalo-agent-cli");
export const CREDENTIALS_DIR = path.join(CONFIG_DIR, "credentials");

const OWNER_ONLY = 0o600;

/** Where the session of one account is stored. */
const fileOf = (ownId) => path.join(CREDENTIALS_DIR, "cred_" + ownId + ".json");

/**
 * Store the session of an account, replacing any earlier one.
 * @param {string} ownId Zalo user id of the account
 * @param {object} creds session fields ({imei, cookie, userAgent, language?})
 * @returns {string} the file that was written
 */
export function saveCredentials(ownId, creds) {
    fs.mkdirSync(CREDENTIALS_DIR, { recursive: true });
    const file = fileOf(ownId);
    writeFileAtomic(file, JSON.stringify(creds, null, 2), { mode: OWNER_ONLY });
    return file;
}

/**
 * Read the stored session of an account.
 * @param {string} ownId
 * @returns {object|null} null when nothing is stored or the file cannot be parsed
 */
export function loadCredentials(ownId) {
    const file = fileOf(ownId);
    if (!fs.existsSync(file)) return null;
    let parsed = null;
    try {
        parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
        parsed = null;
    }
    return parsed;
}

/**
 * Forget the stored session of an account.
 * @param {string} ownId
 * @returns {boolean} true when a file existed and was removed
 */
export function deleteCredentials(ownId) {
    const file = fileOf(ownId);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
}
