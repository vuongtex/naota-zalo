/**
 * Characterization of the temporary QR web server used during QR login.
 * Servers are started on port 0 (any free port) or on a port we just
 * reserved ourselves, and are always closed again.
 */

import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { startQrServer } from "./qr-http-server.js";

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
    "base64",
);

/** Swap console.log / console.error for recorders while fn runs. */
function recordConsole() {
    const saved = { log: console.log, error: console.error };
    const out = [];
    const err = [];
    console.log = (...a) => out.push(a.join(" "));
    console.error = (...a) => err.push(a.join(" "));
    return { out, err, restore: () => Object.assign(console, saved) };
}

const waitFor = async (check, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = check();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("timed out");
};

function get(port, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path }, (res) => {
            const parts = [];
            res.on("data", (c) => parts.push(c));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
        }).on("error", reject);
    });
}

describe("startQrServer", () => {
    let dir;
    let handle;
    let rec;

    before(() => {
        dir = mkdtempSync(join(tmpdir(), "qr-srv-"));
    });
    after(() => rmSync(dir, { recursive: true, force: true }));
    afterEach(() => {
        rec?.restore();
        rec = null;
        handle?.close();
        handle = null;
        delete process.env.ZALO_JSON_MODE;
    });

    it("JSON mode announces the bound port and the returned url uses the port argument", async () => {
        process.env.ZALO_JSON_MODE = "1";
        rec = recordConsole();
        handle = startQrServer(join(dir, "none.png"), 4321, [0]);
        assert.deepEqual(Object.keys(handle), ["url", "close"]);
        assert.equal(handle.url, "http://localhost:4321/qr");
        const line = await waitFor(() => rec.out[0]);
        const evt = JSON.parse(line);
        assert.ok(evt.port > 0);
        assert.deepEqual(evt, {
            event: "qr_server",
            port: evt.port,
            localUrl: `http://localhost:${evt.port}/qr`,
            imageUrl: `http://localhost:${evt.port}/qr.png`,
            publicUrl: null,
            publicImageUrl: null,
        });
        assert.deepEqual(rec.err, []);
    });

    it("default url uses port 18927", () => {
        // Bind to a free port so nothing fixed is touched; only the url text is checked.
        process.env.ZALO_JSON_MODE = "1";
        rec = recordConsole();
        handle = startQrServer(join(dir, "none.png"), undefined, [0]);
        assert.equal(handle.url, "http://localhost:18927/qr");
    });

    it("a requested port is the one really opened", async () => {
        const probe = http.createServer().listen(0, "127.0.0.1");
        await once(probe, "listening");
        const { port } = probe.address();
        probe.close();
        await once(probe, "close");
        process.env.ZALO_JSON_MODE = "1";
        rec = recordConsole();
        handle = startQrServer(join(dir, "none.png"), port);
        assert.equal(JSON.parse(await waitFor(() => rec.out[0])).port, port);
    });

    it("human mode prints the four hint lines on stderr", async () => {
        rec = recordConsole();
        handle = startQrServer(join(dir, "none.png"), 18927, [0]);
        await waitFor(() => rec.err.length >= 4);
        const port = rec.err[0].match(/localhost:(\d+)\/qr/)[1];
        const plain = rec.err.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
        assert.deepEqual(plain, [
            `  ● QR available at: http://localhost:${port}/qr`,
            `  ● On VPS, open: http://<your-server-ip>:${port}/qr`,
            `  ● If firewall blocks, run: sudo ufw allow ${port}/tcp`,
            `  ● Or copy QR file: scp user@vps:~/.zalo-agent-cli/qr.png ./qr.png`,
        ]);
        assert.deepEqual(rec.out, []);
    });

    it("serves the routes", async () => {
        const png = join(dir, "qr.png");
        process.env.ZALO_JSON_MODE = "1";
        rec = recordConsole();
        handle = startQrServer(png, 18927, [0]);
        const { port } = JSON.parse(await waitFor(() => rec.out[0]));

        // No image yet: waiting page on / and /qr, 404 on /qr.png
        for (const path of ["/", "/qr"]) {
            const r = await get(port, path);
            assert.equal(r.status, 200);
            assert.equal(r.headers["content-type"], "text/html");
            const html = r.body.toString();
            assert.match(html, /<meta http-equiv="refresh" content="2">/);
            assert.match(html, /<title>Waiting for QR\.\.\.<\/title>/);
            assert.match(html, /QR code generating\.\.\. auto-refreshing in 2s/);
        }
        const missing = await get(port, "/qr.png");
        assert.equal(missing.status, 404);
        assert.equal(missing.headers["content-type"], "text/plain");
        assert.equal(missing.body.toString(), "QR not generated yet");

        writeFileSync(png, PNG);
        const page = await get(port, "/qr");
        assert.equal(page.status, 200);
        assert.equal(page.headers["content-type"], "text/html");
        const html = page.body.toString();
        assert.ok(html.startsWith("<!DOCTYPE html>"));
        assert.ok(html.includes(`src="data:image/png;base64,${PNG.toString("base64")}"`));
        assert.match(html, /<title>Naota Zalo — QR Login<\/title>/);
        assert.match(html, /<h1>Naota Zalo<\/h1>/);
        assert.match(html, /Open <strong>Zalo app<\/strong> > <strong>QR Scanner<\/strong> to scan/);
        assert.match(html, /Login Successful!/);
        assert.match(html, /You can close this page now\./);
        assert.match(html, /The CLI is ready to use\./);
        assert.match(html, /fetch\(["']\/status["']\)/);
        assert.match(html, /\.loggedIn/);
        assert.match(html, /qr-view/);
        assert.match(html, /success-view/);
        assert.match(html, /\b2000\)/);

        const img = await get(port, "/qr.png");
        assert.equal(img.status, 200);
        assert.equal(img.headers["content-type"], "image/png");
        assert.equal(img.headers["content-length"], String(PNG.length));
        assert.equal(img.headers["cache-control"], "no-cache, no-store");
        assert.deepEqual(img.body, PNG);

        const status = await get(port, "/status");
        assert.equal(status.status, 200);
        assert.equal(status.headers["content-type"], "application/json");
        assert.deepEqual(JSON.parse(status.body.toString()), { loggedIn: false });

        const other = await get(port, "/qr?x=1");
        assert.equal(other.status, 404);
        assert.equal(other.body.toString(), "Not found");
    });

    it("moves to the next port when one is taken", async () => {
        const blocker = http.createServer();
        await new Promise((r) => blocker.listen(0, "0.0.0.0", r));
        const busy = blocker.address().port;
        try {
            process.env.ZALO_JSON_MODE = "1";
            rec = recordConsole();
            handle = startQrServer(join(dir, "none.png"), 18927, [busy, 0]);
            const evt = JSON.parse(await waitFor(() => rec.out[0]));
            assert.notEqual(evt.port, busy);
            const plain = rec.err.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
            assert.deepEqual(plain, [`  ● Port ${busy} unavailable, trying 0...`]);
        } finally {
            blocker.close();
        }
    });

    it("gives up quietly when every port is taken", async () => {
        const blocker = http.createServer();
        await new Promise((r) => blocker.listen(0, "0.0.0.0", r));
        const busy = blocker.address().port;
        try {
            rec = recordConsole();
            handle = startQrServer(join(dir, "none.png"), 18927, [busy]);
            await new Promise((r) => setTimeout(r, 100));
            assert.deepEqual(rec.out, []);
            assert.deepEqual(rec.err, []);
            handle.close();
            handle.close();
        } finally {
            blocker.close();
        }
    });
});
