/**
 * displayQR: the PNG is saved, JSON mode prints one machine-readable line,
 * human mode prints the full data URL. The home folder is redirected to a
 * temporary one before the module loads, so the real config dir is untouched.
 */

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const fakeHome = mkdtempSync(join(tmpdir(), "qr-display-home-"));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
const { displayQR, getQRPath } = await import("./qr-display.js");

// 1x1 white PNG
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

describe("displayQR", () => {
    let logs;
    let writes;
    let restore;

    before(() => assert.ok(getQRPath().startsWith(fakeHome)));
    after(() => rmSync(fakeHome, { recursive: true, force: true }));

    beforeEach(() => {
        logs = [];
        writes = [];
        const { log } = console;
        const write = process.stdout.write;
        console.log = (...a) => logs.push(a.join(" "));
        // Binary chunks belong to the test runner (it reports through stdout): let them through.
        process.stdout.write = (chunk, ...rest) => {
            if (typeof chunk !== "string") return write.call(process.stdout, chunk, ...rest);
            writes.push(chunk);
            return true;
        };
        restore = () => {
            console.log = log;
            process.stdout.write = write;
        };
    });

    afterEach(() => {
        restore();
        delete process.env.ZALO_JSON_MODE;
        rmSync(getQRPath(), { force: true });
    });

    it("JSON mode prints exactly one event line with every field", () => {
        process.env.ZALO_JSON_MODE = "1";
        displayQR({ data: { image: PNG_B64 } });
        assert.equal(logs.length, 1);
        assert.deepEqual(JSON.parse(logs[0]), {
            event: "qr",
            image: PNG_B64,
            file: getQRPath(),
            dataUrl: `data:image/png;base64,${PNG_B64}`,
        });
        assert.ok(getQRPath().endsWith("qr.png"));
    });

    it("JSON mode writes no terminal image escape", () => {
        process.env.ZALO_JSON_MODE = "1";
        displayQR({ data: { image: PNG_B64 } });
        assert.ok(!writes.some((w) => w.includes("\x1b]1337")));
    });

    it("the PNG lands on disk with the decoded bytes", () => {
        process.env.ZALO_JSON_MODE = "1";
        displayQR({ data: { image: PNG_B64 } });
        assert.ok(existsSync(getQRPath()));
        assert.equal(readFileSync(getQRPath()).toString("base64"), PNG_B64);
    });

    it("an event without an image prints nothing", () => {
        process.env.ZALO_JSON_MODE = "1";
        displayQR({ data: {} });
        assert.equal(logs.length, 0);
        assert.equal(existsSync(getQRPath()), false);
    });

    it("human mode draws the picture inline and prints the whole data URL", () => {
        displayQR({ data: { image: PNG_B64 } });
        assert.deepEqual(writes, [`\x1b]1337;File=inline=1;width=30;preserveAspectRatio=1:${PNG_B64}\x07\n`]);
        const url = logs.find((l) => l.startsWith("data:image/png;base64,"));
        assert.equal(url, `data:image/png;base64,${PNG_B64}`);
        assert.ok(!url.includes("..."));
    });

    it("hands the path to zca-js saveToFile when it is offered", async () => {
        process.env.ZALO_JSON_MODE = "1";
        const asked = [];
        displayQR({ data: {}, actions: { saveToFile: async (p) => asked.push(p) } });
        displayQR({ data: {}, actions: { saveToFile: () => Promise.reject(new Error("x")) } });
        await new Promise((r) => setImmediate(r));
        assert.deepEqual(asked, [getQRPath()]);
    });
});
