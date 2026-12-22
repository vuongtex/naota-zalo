/**
 * Characterization of bank-helpers: the exported bank tables must match the
 * recorded JSON snapshot exactly, and the SePay request built by
 * generateQrTransferImage must stay the same for every known BIN.
 *
 * The SePay part needs node-fetch replaced, so this file re-runs itself in a
 * child process with --experimental-test-module-mocks (probe mode). No
 * network request is ever made.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const SNAPSHOT = fileURLToPath(new URL("./bank-helpers.snapshot.json", import.meta.url));

async function probe() {
    const { mock } = await import("node:test");
    const calls = [];
    mock.module("node-fetch", {
        defaultExport: async (url, opts) => {
            calls.push({ url, opts });
            if (url.includes("acc=fail")) return { ok: false };
            if (url.includes("acc=throw")) throw new Error("boom");
            return { ok: true, arrayBuffer: async () => new TextEncoder().encode("PNG-BYTES").buffer };
        },
    });
    const mod = await import("./bank-helpers.js");
    const candidates = new Set(Object.keys(mod.BIN_TO_DISPLAY).map(Number));
    for (const extra of [970449, 111111, 0]) candidates.add(extra);

    const sepay = {};
    for (const bin of [...candidates].sort((a, b) => a - b)) {
        calls.length = 0;
        const path = await mod.generateQrTransferImage(bin, "123");
        if (path) sepay[bin] = new URL(calls[0].url).searchParams.get("bank");
        else if (calls.length) sepay[bin] = "FETCHED_BUT_NULL";
    }

    calls.length = 0;
    const full = await mod.generateQrTransferImage(970436, "0011", 50000, "hello world", "print");
    const fullCall = calls[0];
    const fileText = full ? readFileSync(full, "utf8") : null;

    calls.length = 0;
    await mod.generateQrTransferImage(970436, "0011", 0, "");
    const zeroAmountUrl = calls[0].url;

    const failed = await mod.generateQrTransferImage(970436, "fail");
    const thrown = await mod.generateQrTransferImage(970436, "throw");

    return {
        sepay,
        fullUrl: fullCall.url,
        fullOpts: fullCall.opts,
        fullFileName: full
            ? full
                  .replace(/\\/g, "/")
                  .split("/")
                  .slice(-2)
                  .map((part, i) => (i === 0 ? part.replace(/^(qr_transfer_).*$/, "$1*") : part))
            : null,
        fileText,
        zeroAmountUrl,
        failed,
        thrown,
    };
}

if (process.env.BANK_HELPERS_PROBE === "1") {
    console.log(JSON.stringify(await probe()));
} else {
    const { describe, it } = await import("node:test");
    const assert = (await import("node:assert/strict")).default;
    const { BANK_NAME_TO_BIN, BIN_TO_DISPLAY, resolveBankBin } = await import("./bank-helpers.js");

    const runProbe = () =>
        JSON.parse(
            execFileSync(process.execPath, ["--experimental-test-module-mocks", SELF], {
                encoding: "utf8",
                env: { ...process.env, BANK_HELPERS_PROBE: "1", NODE_NO_WARNINGS: "1" },
            }),
        );

    describe("bank-helpers snapshot", () => {
        const snap = JSON.parse(readFileSync(SNAPSHOT, "utf8"));

        it("BANK_NAME_TO_BIN matches the snapshot exactly (keys, values, order)", () => {
            assert.deepEqual(Object.entries(BANK_NAME_TO_BIN), snap.nameToBinEntries);
        });

        it("BIN_TO_DISPLAY matches the snapshot exactly (keys, values, order)", () => {
            assert.deepEqual(Object.entries(BIN_TO_DISPLAY), snap.binToDisplayEntries);
        });

        it("resolveBankBin answers every recorded input the same way", () => {
            for (const [input, expected] of snap.resolveCases) {
                assert.equal(resolveBankBin(input), expected, `input ${JSON.stringify(input)}`);
            }
        });

        it("SePay requests are unchanged", { skip: !existsSync(SNAPSHOT) }, () => {
            assert.deepEqual(runProbe(), snap.probe);
        });
    });
}
