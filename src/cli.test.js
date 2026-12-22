/**
 * End-to-end checks of the CLI entry point. Every run gets its own empty home
 * folder (HOME and USERPROFILE), so no real Zalo session is ever loaded and
 * nothing goes to the network.
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const ENTRY = resolve(import.meta.dirname, "index.js");
const PKG = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8"));
const homes = [];

const DISCLAIMER =
    "This tool uses unofficial Zalo APIs (zca-js) — your account may be banned. Use at your own risk. | Tool này dùng API Zalo không chính thức (zca-js) — account có thể bị ban. Tự chịu trách nhiệm.";

/** Run the CLI in a throwaway home; returns { status, stdout, stderr }. */
function cli(args, { timeout = 30000 } = {}) {
    const home = mkdtempSync(join(tmpdir(), "naota-zalo-cli-"));
    homes.push(home);
    const r = spawnSync(process.execPath, [ENTRY, ...args], {
        encoding: "utf-8",
        timeout,
        env: { ...process.env, HOME: home, USERPROFILE: home, FORCE_COLOR: "0" },
    });
    return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

/** Like cli() but the command must succeed; returns stdout. */
function ok(...args) {
    const r = cli(args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
}

const expectAll = (text, patterns) => {
    for (const p of patterns) assert.match(text, p);
};

after(() => {
    for (const h of homes) rmSync(h, { recursive: true, force: true });
});

describe("CLI entry point", () => {
    it("--version prints the package version", () => {
        assert.equal(ok("--version").trim(), PKG.version);
        assert.match(ok("-V").trim(), /^\d+\.\d+\.\d+$/);
    });

    it("root help shows the program name, --json and every command group", () => {
        const help = ok("--help");
        assert.match(help, /Usage: naota-zalo /);
        expectAll(help, [/--json/, /login/, /msg/, /friend/, /group/, /conv/, /account/]);
    });

    it("msg help lists its subcommands", () => {
        expectAll(ok("msg", "--help"), [
            /send /,
            /send-image/,
            /send-file/,
            /send-card/,
            /send-bank/,
            /send-qr-transfer/,
            /sticker/,
            /react/,
            /delete/,
            /forward/,
        ]);
    });

    it("friend, group, conv and account help list their subcommands", () => {
        expectAll(ok("friend", "--help"), [/list/, /find/, /info/, /block/]);
        expectAll(ok("group", "--help"), [/create/, /members/, /rename/]);
        expectAll(ok("conv", "--help"), [/mute/, /pinned/, /archived/]);
        expectAll(ok("account", "--help"), [/login/, /switch/, /export/, /remove/]);
    });

    it("login help shows its flags and logout shows --purge", () => {
        expectAll(ok("login", "--help"), [/--proxy/, /--credentials/, /--qr-url/, /--qr-port/]);
        assert.match(ok("logout", "--help"), /--purge/);
    });

    it("account list on an empty home reports no accounts", () => {
        assert.match(ok("account", "list"), /No accounts/);
    });

    it("ordinary commands print the disclaimer on stderr and a blank line on stdout first", () => {
        const r = cli(["account", "list"]);
        assert.equal(r.status, 0);
        assert.ok(r.stderr.includes(`  ⚠ ${DISCLAIMER}\n`), r.stderr);
        assert.ok(r.stdout.startsWith("\n"), JSON.stringify(r.stdout));
    });

    it("--json skips the disclaimer and the blank line", () => {
        const r = cli(["--json", "account", "list"]);
        assert.ok(!r.stderr.includes(DISCLAIMER));
        assert.ok(!r.stdout.startsWith("\n"), JSON.stringify(r.stdout));
    });

    it("oa commands skip the disclaimer", () => {
        const r = cli(["oa", "whoami"]);
        assert.ok(!r.stderr.includes(DISCLAIMER), r.stderr);
        assert.ok(!r.stdout.startsWith("\n"), JSON.stringify(r.stdout));
    });

    it("mcp start without a session keeps stdout empty", () => {
        const r = cli(["mcp", "start"], { timeout: 8000 });
        assert.notEqual(r.status, 0, "mcp start must fail without a session");
        assert.equal(r.stdout, "");
        assert.match(r.stderr, /Not logged in/);
        assert.doesNotMatch(r.stderr, /Update available/);
        assert.ok(!r.stderr.includes(DISCLAIMER));
        assert.doesNotMatch(r.stdout, /[●•]/);
    });
});
