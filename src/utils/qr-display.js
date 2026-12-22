/**
 * Shows the login QR that Zalo sends during QR sign-in.
 *
 * The picture must be the PNG Zalo itself generated (event.data.image, base64).
 * Re-drawing the token text as a new QR (e.g. with qrcode-terminal) produces a
 * code the Zalo app does not accept as a login request.
 *
 * What happens with the picture:
 * - it is always written to <config dir>/qr.png (the QR web server and NAOTA read it there);
 * - with ZALO_JSON_MODE=1, one JSON line describes it for programs;
 * - otherwise it is drawn inline (iTerm2-style escape, also understood by
 *   Kitty/WezTerm) followed by the file path, an "open" hint and a data URL.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { resolve } from "node:path";
import { info } from "./output.js";
import { CONFIG_DIR } from "../core/credentials.js";

const QR_FILE = resolve(CONFIG_DIR, "qr.png");

/** The command people type on this OS to open a file with its default app. */
const OPENERS = { darwin: "open", win32: "start" };
const opener = () => OPENERS[platform()] ?? "xdg-open";

/** Write the PNG next to the credentials; a failure here must not break login. */
function savePng(base64) {
    try {
        mkdirSync(CONFIG_DIR, { recursive: true });
        writeFileSync(QR_FILE, Buffer.from(base64, "base64"));
    } catch {
        /* ignore: the picture is still printed */
    }
}

/** Human output: inline picture, then hints on stderr and the data URL on stdout. */
function showInTerminal(base64) {
    const normalized = Buffer.from(base64, "base64").toString("base64");
    process.stdout.write(`\x1b]1337;File=inline=1;width=30;preserveAspectRatio=1:${normalized}\x07\n`);
    info(`QR image saved: ${QR_FILE}`);
    info(`To open: ${opener()} "${QR_FILE}"`);
    info("Copy this URL and paste in any browser to view QR:");
    console.log(`data:image/png;base64,${base64}`);
}

/**
 * Handle a zca-js QR event. Runs synchronously, so it is safe inside the
 * zca-js callback.
 * @param {object} event - the QR event zca-js passes to the login callback
 */
export function displayQR(event) {
    const base64 = event.data?.image || "";

    if (base64) savePng(base64);

    // zca-js can also write the file itself; let it, without waiting or failing.
    event.actions?.saveToFile?.(QR_FILE).catch(() => {});

    if (!base64) return;
    if (process.env.ZALO_JSON_MODE === "1") {
        const line = { event: "qr", image: base64, file: QR_FILE, dataUrl: `data:image/png;base64,${base64}` };
        console.log(JSON.stringify(line));
        return;
    }
    showInTerminal(base64);
}

/** Where the QR PNG is written. */
export function getQRPath() {
    return QR_FILE;
}
