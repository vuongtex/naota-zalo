/**
 * Sign-in commands: `login` (QR scan or an exported credentials file), `logout`, `status`, `whoami`.
 *
 * NAOTA drives `login --json` and reads its stdout line by line: a {"event":"qr",...} line from
 * displayQR, then {"event":"login_success",...} or {"event":"login_error",...}. Keep those lines.
 */

import fs from "fs";
import { addAccount, getActive, removeAccount } from "../core/accounts.js";
import { deleteCredentials, saveCredentials } from "../core/credentials.js";
import {
    clearSession,
    extractCredentials,
    getApi,
    getOwnId,
    isLoggedIn,
    loginWithCredentials,
    loginWithQR,
} from "../core/zalo-client.js";
import { error, info, output, success } from "../utils/output.js";
import { maskProxy } from "../utils/proxy-helpers.js";
import { getQRPath, displayQR } from "../utils/qr-display.js";
import { startQrServer } from "../utils/qr-http-server.js";
import { intOption } from "../utils/int-option.js";

const DEFAULT_QR_PORT = 18927;

/**
 * Name to store for a freshly signed-in account: the Zalo profile name when the profile can be
 * fetched, otherwise the given fallback, otherwise the owner id.
 */
async function profileName(fallback, ownId) {
    let name = fallback;
    try {
        const profile = (await getApi().fetchAccountInfo())?.profile;
        name = profile?.displayName || name || ownId;
    } catch {
        // profile lookup is best effort
    }
    return name;
}

/** Persist the live session and register the account (it becomes active when new). */
function remember(ownId, name, proxy) {
    saveCredentials(ownId, extractCredentials());
    addAccount(ownId, name, proxy);
}

/** `login --credentials <file>`: sign in without a QR scan, e.g. on a server. Exits 1 on failure. */
async function loginFromFile(opts) {
    try {
        const exported = JSON.parse(fs.readFileSync(opts.credentials, "utf-8"));
        const proxy = opts.proxy || exported.proxy || null;
        if (proxy) info(`Using proxy: ${maskProxy(proxy)}`);
        const { ownId } = await loginWithCredentials(exported, proxy);
        const name = await profileName(opts.name || exported.name || "", ownId);
        remember(ownId, name, proxy);
        success(`Logged in as ${name} (${ownId})`);
    } catch (e) {
        error(`Login from credentials failed: ${e.message}`);
        process.exit(1);
    }
}

/** `login`: QR sign-in. A local page serving the QR image is opened on the first QR. */
async function loginByQr(opts, jsonMode) {
    if (opts.proxy) info(`Using proxy: ${maskProxy(opts.proxy)}`);
    if (!jsonMode) info("Generating QR code... Scan with Zalo mobile app.");

    let qrPage = null;
    const onQr = (event) => {
        displayQR(event);
        qrPage ??= startQrServer(getQRPath(), opts.qrPort || DEFAULT_QR_PORT);
    };

    try {
        const { ownId } = await loginWithQR(opts.proxy, onQr);
        const name = await profileName(opts.name || "", ownId);
        remember(ownId, name, opts.proxy);
        if (jsonMode) console.log(JSON.stringify({ event: "login_success", ownId, name }));
        else success(`Logged in as ${name} (${ownId})`);
    } catch (e) {
        if (jsonMode) console.log(JSON.stringify({ event: "login_error", message: e.message }));
        else error(`Login failed: ${e.message}`);
        process.exit(1);
    } finally {
        qrPage?.close();
    }
}

export function registerLoginCommands(program) {
    const jsonWanted = () => program.opts().json;

    program
        .command("login")
        .description("Sign in to Zalo by scanning a QR code, or from an exported credentials file")
        .option("-p, --proxy <url>", "Proxy to use (http, https or socks5://[user:pass@]host:port)")
        .option("-n, --name <label>", "Label to remember this account by", "")
        .option("--qr-url", "Serve the QR image on a local web page (headless machines, VPS)")
        .option("-q, --qr-port <port>", "Port of the local QR page (18927 when not set)", intOption)
        .option("--credentials <path>", "Sign in from an exported credentials file instead of a QR scan")
        .action(async (opts) => {
            if (opts.credentials) await loginFromFile(opts);
            else await loginByQr(opts, jsonWanted());
        });

    program
        .command("logout")
        .description("Sign out the current account; its saved session stays for auto sign-in")
        .option("--purge", "Delete the saved session too (a new QR scan is then required)")
        .action((opts) => {
            const current = getActive();
            clearSession();
            if (!opts.purge || !current) {
                success("Logged out (credentials kept — will auto-login on next command)");
                if (current) info(`To fully remove: naota-zalo account remove ${current.ownId}`);
                return;
            }
            deleteCredentials(current.ownId);
            removeAccount(current.ownId);
            try {
                fs.unlinkSync(getQRPath());
            } catch {
                // no QR image left over
            }
            success(`Logged out and purged credentials for ${current.name || current.ownId}`);
        });

    program
        .command("status")
        .description("Tell whether a Zalo session is active and which account is selected")
        .action(() => {
            const current = getActive();
            const report = {
                loggedIn: isLoggedIn(),
                ownId: getOwnId(),
                activeAccount: current
                    ? { ownId: current.ownId, name: current.name, proxy: maskProxy(current.proxy) }
                    : null,
            };
            output(report, jsonWanted(), () => {
                const label = current && (current.name || current.ownId);
                if (!report.loggedIn) {
                    info("Not logged in");
                    if (current) info(`Active account: ${label} (will auto-login on next command)`);
                    return;
                }
                success(`Logged in as ${report.ownId}`);
                if (current) info(`Account: ${label} | Proxy: ${maskProxy(current.proxy)}`);
            });
        });

    program
        .command("whoami")
        .description("Print the Zalo profile of the signed-in account")
        .action(async () => {
            try {
                const me = await getApi().fetchAccountInfo();
                output(me, jsonWanted(), () => {
                    const profile = me?.profile || {};
                    info(`Name: ${profile.displayName || "?"}`);
                    info(`ID: ${profile.userId || getOwnId()}`);
                    info(`Phone: ${profile.phoneNumber || "?"}`);
                });
            } catch (e) {
                error(e.message);
            }
        });
}
