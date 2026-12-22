/**
 * Registry of signed-in Zalo accounts, kept in ~/.zalo-agent-cli/accounts.json.
 *
 * The file is a JSON array of {ownId, name, proxy, active}. Each account has at most one proxy of
 * its own, and exactly one entry is flagged active (the one commands use by default).
 */

import fs from "fs";
import { writeFileAtomic } from "../utils/atomic-write.js";
import { CONFIG_DIR, deleteCredentials } from "./credentials.js";

const REGISTRY = `${CONFIG_DIR}/accounts.json`;

/** Current registry contents; an absent or unreadable file counts as empty. */
function readRegistry() {
    if (!fs.existsSync(REGISTRY)) return [];
    try {
        return JSON.parse(fs.readFileSync(REGISTRY, "utf-8"));
    } catch {
        return [];
    }
}

/** Replace the registry on disk in one step (owner-only permissions). */
function writeRegistry(list) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileAtomic(REGISTRY, JSON.stringify(list, null, 2));
}

const byId = (ownId) => (entry) => entry.ownId === ownId;

/** Every registered account, in registration order. */
export function listAccounts() {
    return readRegistry();
}

/** The account flagged active, or null. */
export function getActive() {
    return readRegistry().find((entry) => entry.active) || null;
}

/**
 * Make one account the active one and clear the flag on all others.
 * Nothing is written when the id is unknown.
 * @returns {boolean} whether the account exists
 */
export function setActive(ownId) {
    const list = readRegistry();
    if (!list.some(byId(ownId))) return false;
    list.forEach((entry) => {
        entry.active = entry.ownId === ownId;
    });
    writeRegistry(list);
    return true;
}

/**
 * Record an account after a sign-in. A known account gets its name (when a new one is given) and
 * proxy refreshed without touching which account is active; an unknown one is appended and
 * becomes the active account.
 */
export function addAccount(ownId, name = "", proxy = null) {
    const list = readRegistry();
    const known = list.find(byId(ownId));
    if (!known) {
        list.forEach((entry) => {
            entry.active = false;
        });
        list.push({ ownId, name, proxy, active: true });
    } else {
        known.name = name || known.name || "";
        known.proxy = proxy;
    }
    writeRegistry(list);
}

/**
 * Drop an account from the registry and delete its saved session. When the dropped account was the
 * active one, the first account left takes over.
 * @returns {boolean} false when the id was not registered
 */
export function removeAccount(ownId) {
    const all = readRegistry();
    const kept = all.filter((entry) => entry.ownId !== ownId);
    if (kept.length === all.length) return false;
    const someoneActive = kept.some((entry) => entry.active);
    if (kept.length > 0 && !someoneActive) kept[0].active = true;
    writeRegistry(kept);
    deleteCredentials(ownId);
    return true;
}

/** One registered account, or null. */
export function getAccount(ownId) {
    return readRegistry().find(byId(ownId)) || null;
}

/** The proxy URL configured for an account, or null when it has none (or is unknown). */
export function getProxyFor(ownId) {
    return getAccount(ownId)?.proxy || null;
}
