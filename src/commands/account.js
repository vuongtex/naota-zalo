/**
 * `account ...` commands: several Zalo accounts on one machine, each with an optional proxy of its
 * own, plus `export` to carry a saved session to another machine (servers, CI).
 */

import fs from "fs";
import path from "path";
import { addAccount, getAccount, getActive, listAccounts, removeAccount, setActive } from "../core/accounts.js";
import { loadCredentials, saveCredentials } from "../core/credentials.js";
import { clearSession, extractCredentials, loginWithCredentials, loginWithQR } from "../core/zalo-client.js";
import { error, info, output, success, warning } from "../utils/output.js";
import { maskProxy } from "../utils/proxy-helpers.js";
import { getQRPath, displayQR } from "../utils/qr-display.js";
import { startQrServer } from "../utils/qr-http-server.js";

/** Same account entry with the proxy password hidden. */
const masked = (entry) => ({ ...entry, proxy: maskProxy(entry.proxy) });

/** Print the account table (or the empty hint) on stdout: it is data, not a status line. */
function printTable(entries) {
    if (entries.length === 0) {
        console.log("  No accounts. Use: naota-zalo account login");
        return;
    }
    const row = (mark, id, name, proxy) => `  ${mark.padEnd(8)} ${id.padEnd(22)} ${name.padEnd(20)} ${proxy}`;
    console.log(row("Active", "Owner ID", "Name", "Proxy"));
    console.log(`  ${"─".repeat(75)}`);
    for (const entry of entries) {
        console.log(row(entry.active ? "  ★" : "   ", entry.ownId, entry.name || "", maskProxy(entry.proxy)));
    }
}

/**
 * Resolve what the user typed for `switch`: an exact owner id, or else the single account whose
 * id or name contains the text. Returns null when there is no match or more than one.
 */
function pickAccount(query) {
    const exact = getAccount(query);
    if (exact) return exact;
    const candidates = listAccounts().filter((a) => a.ownId.includes(query) || (a.name || "").includes(query));
    return candidates.length === 1 ? candidates[0] : null;
}

/** Display name for a new sign-in: profile name, else the given label, else the owner id. */
async function nameAfterSignIn(label, ownId) {
    try {
        const { getApi } = await import("../core/zalo-client.js");
        const me = await getApi().fetchAccountInfo();
        return me?.profile?.displayName || label || ownId;
    } catch {
        return label;
    }
}

export function registerAccountCommands(program) {
    const asJson = () => program.opts().json;
    const account = program.command("account").description("Handle several Zalo accounts, each with its own proxy");

    account
        .command("list")
        .description("Show every saved account and which one is active")
        .action(() => {
            const entries = listAccounts();
            output(entries.map(masked), asJson(), () => printTable(entries));
        });

    account
        .command("login")
        .description("Add a Zalo account by scanning a QR code")
        .option("-p, --proxy <url>", "Proxy reserved for this account")
        .option("-n, --name <label>", "Label to remember this account by", "")
        .option("--qr-url", "Serve the QR image on a local web page (headless machines, VPS)")
        .action(async (opts) => {
            const via = opts.proxy ? ` via ${maskProxy(opts.proxy)}` : "";
            if (opts.proxy) info(`Using proxy: ${maskProxy(opts.proxy)}`);
            info("Generating QR code... Scan with Zalo mobile app.");

            let qrPage = null;
            try {
                const { ownId } = await loginWithQR(opts.proxy, (event) => {
                    displayQR(event);
                    qrPage ??= startQrServer(getQRPath());
                });
                const name = await nameAfterSignIn(opts.name || "", ownId);
                saveCredentials(ownId, extractCredentials());
                addAccount(ownId, name, opts.proxy);
                success(`Account logged in: ${name} (${ownId})${via}`);
            } catch (e) {
                error(`Login failed: ${e.message}`);
            } finally {
                qrPage?.close();
            }
        });

    account
        .command("switch <ownerId>")
        .description("Make another account active and reconnect through its proxy")
        .action(async (ownerId) => {
            const target = pickAccount(ownerId);
            if (!target) {
                error(`Account not found: ${ownerId}`);
                return;
            }
            const id = target.ownId;
            const saved = loadCredentials(id);
            if (!saved) {
                error(`No credentials for ${id}. Re-login needed.`);
                return;
            }

            info(`Switching to ${id} (${target.name || ""})`);
            if (target.proxy) info(`Proxy: ${maskProxy(target.proxy)}`);
            clearSession();
            try {
                await loginWithCredentials(saved, target.proxy || null);
                setActive(id);
            } catch (e) {
                error(`Switch failed: ${e.message}`);
                return;
            }
            success(`Switched to ${id}`);
        });

    account
        .command("remove <ownerId>")
        .description("Forget an account and delete its saved session")
        .action((ownerId) => {
            if (!removeAccount(ownerId)) error(`Account not found: ${ownerId}`);
            else success(`Account ${ownerId} removed`);
        });

    account
        .command("info")
        .description("Show the account that is active now")
        .action(() => {
            const current = getActive();
            output(current ? masked(current) : null, asJson(), () => {
                if (!current) {
                    info("No active account.");
                    return;
                }
                const lines = [
                    `  Owner ID: ${current.ownId}`,
                    `  Name:     ${current.name || "-"}`,
                    `  Proxy:    ${maskProxy(current.proxy)}`,
                    "  Active:   yes",
                ];
                lines.forEach((line) => console.log(line));
            });
        });

    account
        .command("export [ownerId]")
        .description("Write an account's saved session to a file, to sign in on another machine")
        .option("-o, --output <path>", "File to write", "./zalo-creds.json")
        .action((ownerId, opts) => {
            const source = ownerId ? getAccount(ownerId) : getActive();
            if (!source) {
                error("No account found to export.");
                return;
            }
            const saved = loadCredentials(source.ownId);
            if (!saved) {
                error(`No credentials for ${source.ownId}.`);
                return;
            }

            const bundle = { ...saved, proxy: source.proxy || null, ownId: source.ownId, name: source.name || "" };
            const file = path.resolve(opts.output);
            fs.writeFileSync(file, JSON.stringify(bundle, null, 2), "utf-8");
            fs.chmodSync(file, 0o600);

            success(`Exported to ${file}`);
            warning("This file contains login credentials. Keep it secure and do not commit to git.");
            info(`Import on another machine: naota-zalo login --credentials ${opts.output}`);
        });
}
