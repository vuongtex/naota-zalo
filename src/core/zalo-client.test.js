/**
 * Characterization of the Zalo session wrapper without any network: "zca-js" is swapped for an
 * in-memory stand-in through a module resolve hook, and HOME points at a temp folder before any
 * src module loads (the real ~/.zalo-agent-cli is never touched).
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const HOME = mkdtempSync(join(tmpdir(), "nz-client-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.FORCE_COLOR = "0";
delete process.env.ZALO_JSON_MODE;

// Stand-in for zca-js. It records every instance and defers behaviour to globalThis.__zcaStub.
const FAKE_ZCA = `
export const LoginQRCallbackEventType = { QRCodeGenerated: 0, QRCodeExpired: 1, QRCodeScanned: 2, QRCodeDeclined: 3 };
export class Zalo {
    constructor(opts) { this.opts = opts; globalThis.__zcaStub.made.push(this); }
    async login(c) { this.loginArg = c; return globalThis.__zcaStub.onLogin(c); }
    async loginQR(o, cb) { this.qrArg = o; return globalThis.__zcaStub.onQR(cb); }
}`;
const HOOKS = `
export async function resolve(spec, ctx, next) {
    if (spec === "zca-js") return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(FAKE_ZCA))}, shortCircuit: true };
    return next(spec, ctx);
}`;
register("data:text/javascript," + encodeURIComponent(HOOKS));

const stub = { made: [], onLogin: null, onQR: null };
globalThis.__zcaStub = stub;

let zc;
let accounts;
let credentials;
let stderr;

function fakeApi(ownId, ctx = {}) {
    return { getOwnId: () => ownId, getContext: () => ctx };
}

before(async () => {
    credentials = await import("./credentials.js");
    assert.ok(resolve(credentials.CONFIG_DIR).startsWith(resolve(HOME)));
    accounts = await import("./accounts.js");
    zc = await import("./zalo-client.js");
});

beforeEach(() => {
    rmSync(join(HOME, ".zalo-agent-cli"), { recursive: true, force: true });
    stub.made.length = 0;
    stub.onLogin = async () => fakeApi("u1");
    stub.onQR = async () => fakeApi("u1");
    zc.clearSession();
    zc.setSelfListen(false);
    delete process.env.ZALO_JSON_MODE;
    stderr = [];
    console.error = (...a) => stderr.push(a.join(" "));
});

test("getApi throws the not-logged-in message until a session exists", () => {
    assert.throws(() => zc.getApi(), { message: "Not logged in. Run: naota-zalo login" });
    assert.equal(zc.isLoggedIn(), false);
    assert.equal(zc.getOwnId(), null);
    const api = fakeApi("x");
    zc.__setSessionForTests(api, "x");
    assert.equal(zc.getApi(), api);
    assert.equal(zc.getOwnId(), "x");
    assert.equal(zc.isLoggedIn(), true);
    zc.__setSessionForTests(api);
    assert.equal(zc.getOwnId(), null);
    zc.clearSession();
    assert.equal(zc.isLoggedIn(), false);
});

test("loginWithCredentials builds a Zalo with the expected options and stores the session", async () => {
    const c = { imei: "i", cookie: [], userAgent: "ua" };
    const res = await zc.loginWithCredentials(c);
    assert.equal(stub.made.length, 1);
    const opts = stub.made[0].opts;
    assert.deepEqual(Object.keys(opts).sort(), ["imageMetadataGetter", "logging", "selfListen"]);
    assert.equal(opts.logging, true);
    assert.equal(opts.selfListen, false);
    assert.equal(typeof opts.imageMetadataGetter, "function");
    assert.equal(stub.made[0].loginArg, c);
    assert.equal(res.ownId, "u1");
    assert.equal(res.api, zc.getApi());
    assert.equal(zc.getOwnId(), "u1");
});

test("JSON mode turns zca-js logging off; setSelfListen applies to later instances", async () => {
    process.env.ZALO_JSON_MODE = "1";
    zc.setSelfListen("yes");
    await zc.loginWithCredentials({});
    assert.equal(stub.made[0].opts.logging, false);
    assert.equal(stub.made[0].opts.selfListen, true);
});

test("a proxy adds a websocket agent and a fetch polyfill", async () => {
    await zc.loginWithCredentials({}, "http://user:pw@127.0.0.1:9");
    const opts = stub.made[0].opts;
    assert.equal(opts.agent?.constructor?.name, "HttpsProxyAgent");
    assert.equal(typeof opts.polyfill, "function");
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = (url, init) => {
        calls.push([url, init]);
        return "R";
    };
    try {
        assert.equal(opts.polyfill("https://x/y", { method: "POST" }), "R");
        assert.equal(opts.polyfill("https://x/z"), "R");
    } finally {
        globalThis.fetch = realFetch;
    }
    assert.equal(calls[0][0], "https://x/y");
    assert.equal(calls[0][1].method, "POST");
    assert.equal(calls[0][1].dispatcher?.constructor?.name, "ProxyAgent");
    assert.equal(calls[1][1].dispatcher, calls[0][1].dispatcher, "one dispatcher per instance");
    assert.deepEqual(Object.keys(calls[1][1]), ["dispatcher"]);
});

test("an api without getOwnId leaves ownId null", async () => {
    stub.onLogin = async () => ({});
    const res = await zc.loginWithCredentials({});
    assert.equal(res.ownId, null);
    assert.equal(zc.isLoggedIn(), true);
});

test("loginWithQR passes null options and forwards only QR-generated events", async () => {
    const seen = [];
    stub.onQR = async (cb) => {
        cb({ type: 2, data: "scan" });
        cb({ type: 0, data: { image: "AAA" } });
        cb({ type: 4 });
        return fakeApi("q9");
    };
    const res = await zc.loginWithQR(null, (e) => seen.push(e));
    assert.equal(stub.made[0].qrArg, null);
    assert.deepEqual(seen, [{ type: 0, data: { image: "AAA" } }]);
    assert.equal(res.ownId, "q9");
    assert.equal(zc.getOwnId(), "q9");
    // no callback given: events are simply ignored
    stub.onQR = async (cb) => {
        cb({ type: 0 });
        return fakeApi("q8");
    };
    await zc.loginWithQR();
    assert.equal(zc.getOwnId(), "q8");
});

test("a decline on the phone or an expired code ends the QR sign-in instead of waiting for good", async () => {
    for (const [type, words] of [
        [3, /Từ chối.*declined/],
        [1, /hết hạn.*expired/],
    ]) {
        let aborted = 0;
        // zca-js reports the event and then never settles its own promise.
        stub.onQR = (cb) => {
            setImmediate(() => cb({ type, actions: { abort: () => aborted++ } }));
            return new Promise(() => {});
        };
        const outcome = await Promise.race([
            zc.loginWithQR().then(
                () => "signed in",
                (e) => e.message,
            ),
            new Promise((r) => setTimeout(r, 500, "still waiting")),
        ]);
        assert.match(outcome, words);
        assert.equal(aborted, 1);
        assert.equal(zc.isLoggedIn(), false);
    }
});

test("extractCredentials picks imei, cookie, userAgent and language from the context", () => {
    assert.throws(() => zc.extractCredentials(), { message: "Not logged in. Run: naota-zalo login" });
    zc.__setSessionForTests(fakeApi("z", { imei: "I", cookie: "C", userAgent: "U", language: "vi", secretKey: "S" }));
    assert.deepEqual(zc.extractCredentials(), { imei: "I", cookie: "C", userAgent: "U", language: "vi" });
});

test("autoLogin does nothing without an active account or its credentials", async () => {
    await zc.autoLogin();
    assert.equal(stub.made.length, 0);
    accounts.addAccount("a1", "Alice");
    await zc.autoLogin();
    assert.equal(stub.made.length, 0);
    assert.equal(zc.isLoggedIn(), false);
});

test("autoLogin logs in the active account with its proxy and prints a line", async () => {
    accounts.addAccount("a1", "Alice", "http://127.0.0.1:9");
    credentials.saveCredentials("a1", { imei: "I" });
    await zc.autoLogin();
    assert.deepEqual(stub.made[0].loginArg, { imei: "I" });
    assert.ok(stub.made[0].opts.agent);
    assert.deepEqual(stderr, ["  ● Auto-login: Alice"]);
    // already logged in: no second instance
    await zc.autoLogin();
    assert.equal(stub.made.length, 1);
});

test("autoLogin falls back to ownId, stays quiet in JSON mode, and swallows failures", async () => {
    accounts.addAccount("a1", "");
    credentials.saveCredentials("a1", { imei: "I" });
    await zc.autoLogin(false);
    assert.deepEqual(stderr, ["  ● Auto-login: a1"]);
    assert.equal(stub.made[0].opts.agent, undefined);
    zc.clearSession();
    stderr.length = 0;
    await zc.autoLogin(true);
    assert.deepEqual(stderr, []);
    zc.clearSession();
    stub.onLogin = async () => {
        throw new Error("boom");
    };
    await zc.autoLogin();
    assert.equal(zc.isLoggedIn(), false);
    assert.deepEqual(stderr, []);
});

test("imageMetadataGetter reads PNG, GIF and JPEG sizes and returns null otherwise", async () => {
    await zc.loginWithCredentials({});
    const getMeta = stub.made[0].opts.imageMetadataGetter;
    const put = (name, buf) => {
        const p = join(HOME, name);
        writeFileSync(p, buf);
        return p;
    };

    const png = Buffer.alloc(40);
    Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(png, 0);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    assert.deepEqual(await getMeta(put("a.png", png)), { width: 640, height: 480, size: 40 });

    const gif = Buffer.alloc(32);
    gif.write("GIF89a", 0, "latin1");
    gif.writeUInt16LE(30, 6);
    gif.writeUInt16LE(20, 8);
    assert.deepEqual(await getMeta(put("a.gif", gif)), { width: 30, height: 20, size: 32 });

    // JPEG: SOI, an APP0 segment of length 16, then SOF0 with height 100 and width 200
    const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14)]);
    const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x03]);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(20)]);
    assert.deepEqual(await getMeta(put("a.jpg", jpg)), { width: 200, height: 100, size: jpg.length });

    // progressive SOF2 is recognised too
    const sof2 = Buffer.from(sof);
    sof2[1] = 0xc2;
    const jpg2 = Buffer.concat([Buffer.from([0xff, 0xd8]), sof2, Buffer.alloc(20)]);
    assert.deepEqual(await getMeta(put("b.jpg", jpg2)), { width: 200, height: 100, size: jpg2.length });

    // DHT (0xC4) is not a frame header and is skipped
    const dht = Buffer.concat([Buffer.from([0xff, 0xc4, 0x00, 0x04]), Buffer.alloc(2)]);
    const jpg3 = Buffer.concat([Buffer.from([0xff, 0xd8]), dht, sof, Buffer.alloc(20)]);
    assert.deepEqual(await getMeta(put("c.jpg", jpg3)), { width: 200, height: 100, size: jpg3.length });

    // broken marker stops the scan
    const bad = Buffer.concat([Buffer.from([0xff, 0xd8, 0x00, 0x00]), Buffer.alloc(30)]);
    assert.equal(await getMeta(put("bad.jpg", bad)), null);

    assert.equal(await getMeta(put("x.bin", Buffer.alloc(64, 1))), null);
    const zeroPng = Buffer.alloc(40);
    Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(zeroPng, 0);
    assert.equal(await getMeta(put("z.png", zeroPng)), null);

    await assert.rejects(() => getMeta(join(HOME, "missing.png")));
});
