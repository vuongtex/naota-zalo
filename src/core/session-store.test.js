/**
 * Characterization of the on-disk session store: credentials/cred_<ownId>.json and accounts.json.
 * Customers' saved Zalo sessions live in these files, so their names and JSON layout must never drift.
 *
 * The home folder is pointed at a throwaway temp folder BEFORE any src module loads, so the real
 * ~/.zalo-agent-cli is never read or written.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, rmSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const HOME = mkdtempSync(join(tmpdir(), "nz-store-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

let creds;
let accounts;
const dir = join(HOME, ".zalo-agent-cli");
const accountsFile = join(dir, "accounts.json");
const credFile = (id) => join(dir, "credentials", `cred_${id}.json`);
const readJson = (p) => JSON.parse(readFileSync(p, "utf-8"));

before(async () => {
    creds = await import("./credentials.js");
    accounts = await import("./accounts.js");
    assert.ok(resolve(creds.CONFIG_DIR).startsWith(resolve(HOME)), "config folder must be inside the sandbox");
});

beforeEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

test("config paths sit under the home folder", () => {
    assert.equal(creds.CONFIG_DIR, dir);
    assert.equal(creds.CREDENTIALS_DIR, join(dir, "credentials"));
});

test("saveCredentials writes pretty JSON to cred_<ownId>.json and returns the path", () => {
    const data = { imei: "i-1", cookie: [{ k: "v" }], userAgent: "UA", language: "vi" };
    const path = creds.saveCredentials("123", data);
    assert.equal(path, credFile("123"));
    assert.equal(readFileSync(path, "utf-8"), JSON.stringify(data, null, 2));
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("loadCredentials returns the object, or null when missing or broken", () => {
    assert.equal(creds.loadCredentials("nope"), null);
    creds.saveCredentials("7", { imei: "x" });
    assert.deepEqual(creds.loadCredentials("7"), { imei: "x" });
    writeFileSync(credFile("7"), "{not json", "utf-8");
    assert.equal(creds.loadCredentials("7"), null);
});

test("deleteCredentials reports whether a file was removed", () => {
    assert.equal(creds.deleteCredentials("9"), false);
    creds.saveCredentials("9", { imei: "x" });
    assert.equal(creds.deleteCredentials("9"), true);
    assert.equal(existsSync(credFile("9")), false);
});

test("listAccounts and getActive on an empty or broken registry", () => {
    assert.deepEqual(accounts.listAccounts(), []);
    assert.equal(accounts.getActive(), null);
    mkdirSync(dir, { recursive: true });
    writeFileSync(accountsFile, "garbage", "utf-8");
    assert.deepEqual(accounts.listAccounts(), []);
});

test("addAccount appends a new active entry and deactivates the others", () => {
    accounts.addAccount("a1", "Alice");
    assert.deepEqual(readJson(accountsFile), [{ ownId: "a1", name: "Alice", proxy: null, active: true }]);
    accounts.addAccount("b2", "", "http://u:p@h:1");
    const raw = readFileSync(accountsFile, "utf-8");
    assert.equal(
        raw,
        JSON.stringify(
            [
                { ownId: "a1", name: "Alice", proxy: null, active: false },
                { ownId: "b2", name: "", proxy: "http://u:p@h:1", active: true },
            ],
            null,
            2,
        ),
    );
    if (process.platform !== "win32") assert.equal(statSync(accountsFile).mode & 0o777, 0o600);
    assert.equal(accounts.getActive().ownId, "b2");
});

test("addAccount on an existing entry updates name and proxy but keeps active flags", () => {
    accounts.addAccount("a1", "Alice", "http://p:1");
    accounts.addAccount("b2", "Bob");
    accounts.addAccount("a1", "", undefined);
    assert.deepEqual(accounts.getAccount("a1"), { ownId: "a1", name: "Alice", proxy: null, active: false });
    accounts.addAccount("a1", "Alicia", "http://q:2");
    assert.deepEqual(accounts.getAccount("a1"), { ownId: "a1", name: "Alicia", proxy: "http://q:2", active: false });
    assert.equal(accounts.getActive().ownId, "b2");
    // an entry with no name keeps "" rather than undefined
    mkdirSync(dir, { recursive: true });
    writeFileSync(accountsFile, JSON.stringify([{ ownId: "c3", active: true }]), "utf-8");
    accounts.addAccount("c3");
    assert.deepEqual(readJson(accountsFile), [{ ownId: "c3", active: true, name: "", proxy: null }]);
});

test("setActive switches the flag and returns false (without writing) for an unknown id", () => {
    accounts.addAccount("a1", "A");
    accounts.addAccount("b2", "B");
    assert.equal(accounts.setActive("a1"), true);
    assert.deepEqual(
        accounts.listAccounts().map((a) => [a.ownId, a.active]),
        [
            ["a1", true],
            ["b2", false],
        ],
    );
    const before = readFileSync(accountsFile, "utf-8");
    assert.equal(accounts.setActive("zz"), false);
    assert.equal(readFileSync(accountsFile, "utf-8"), before);
});

test("removeAccount drops the entry, its credentials, and promotes the first remaining", () => {
    accounts.addAccount("a1", "A");
    accounts.addAccount("b2", "B");
    creds.saveCredentials("b2", { imei: "x" });
    assert.equal(accounts.removeAccount("zz"), false);
    assert.equal(accounts.removeAccount("b2"), true);
    assert.equal(existsSync(credFile("b2")), false);
    assert.deepEqual(accounts.listAccounts(), [{ ownId: "a1", name: "A", proxy: null, active: true }]);
    assert.equal(accounts.removeAccount("a1"), true);
    assert.equal(readFileSync(accountsFile, "utf-8"), "[]");
});

test("removing an inactive account leaves the active one alone", () => {
    accounts.addAccount("a1", "A");
    accounts.addAccount("b2", "B");
    accounts.removeAccount("a1");
    assert.deepEqual(accounts.getActive(), { ownId: "b2", name: "B", proxy: null, active: true });
});

test("getAccount and getProxyFor", () => {
    accounts.addAccount("a1", "A", "socks5://h:9");
    accounts.addAccount("b2", "B");
    assert.equal(accounts.getAccount("nobody"), null);
    assert.equal(accounts.getProxyFor("a1"), "socks5://h:9");
    assert.equal(accounts.getProxyFor("b2"), null);
    assert.equal(accounts.getProxyFor("nobody"), null);
});
