/**
 * `oa login` from the redirect to the exit. The web server is a stand-in (no port opens), --callback-host keeps
 * the browser closed, the token request is faked, and the home folder is a throwaway one.
 */
import { after, afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";

const HOME = fs.mkdtempSync(join(tmpdir(), "nz-oalogin-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

let handle;
let closed;
http.createServer = (fn) => {
    handle = fn;
    return { listen: (_port, _host, ready) => ready?.(), close: () => closed++ };
};
syncBuiltinESMExports();

const { registerOACommands } = await import("./oa.js");
const oa = await import("../core/oa-client.js");
const realExit = process.exit;
const quiet = { log: console.log, error: console.error };
let exits;

const grant = (body) =>
    oa.setHttpClient(async () => ({ json: async () => body, text: async () => JSON.stringify(body) }));

async function openLogin() {
    const program = new Command().option("--json").exitOverride();
    registerOACommands(program);
    const argv = ["oa", "login", "--app-id", "A", "--secret", "S", "--callback-host", "https://vps.test"];
    await program.parseAsync(["node", "x", ...argv]);
}

async function visit(url) {
    const seen = { status: 0, html: "" };
    const res = { writeHead: (s) => (seen.status = s), end: (h) => (seen.html = h || "") };
    await handle({ url }, res);
    return seen;
}

beforeEach(() => {
    closed = 0;
    exits = [];
    mock.timers.enable({ apis: ["setTimeout"] });
    process.exit = (code) => exits.push(code);
    console.log = () => {};
    console.error = () => {};
});
afterEach(() => {
    mock.timers.reset();
    process.exit = realExit;
    process.exitCode = undefined;
    Object.assign(console, quiet);
    oa.setHttpClient();
});
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

test("a finished sign-in is not reported as timed out two minutes later", async () => {
    grant({ access_token: "AT", refresh_token: "RT", expires_in: "3600" });
    await openLogin();
    assert.equal((await visit("/callback?code=C&oa_id=1")).status, 200);
    assert.equal(oa.loadOAToken(), "AT");
    mock.timers.tick(10 * 60_000);
    assert.deepEqual(exits, []);
    assert.equal(closed, 1);
});

test("nobody coming back within two minutes still exits 1", async () => {
    await openLogin();
    mock.timers.tick(2 * 60_000);
    assert.deepEqual(exits, [1]);
});

test("a refused consent ends the wait with exit code 1, its reason shown as text", async () => {
    await openLogin();
    const page = await visit(`/callback?error_description=${encodeURIComponent("<script>x()</script>")}`);
    assert.equal(page.status, 400);
    assert.ok(!page.html.includes("<script>"), page.html);
    assert.equal(process.exitCode, 1);
    mock.timers.tick(10 * 60_000);
    assert.deepEqual(exits, []);
});

test("oa refresh keeps the stored refresh token when Zalo sends none", async () => {
    oa.saveOACreds({ appId: "A", secretKey: "S", accessToken: "old", refreshToken: "keep-me" });
    grant({ access_token: "fresh", expires_in: "3600" });
    const program = new Command().option("--json").exitOverride();
    registerOACommands(program);
    await program.parseAsync(["node", "x", "oa", "refresh"]);
    const { accessToken, refreshToken } = oa.loadOACreds();
    assert.deepEqual([accessToken, refreshToken], ["fresh", "keep-me"]);
});
