/** A write that dies half way must not cost the saved sessions. Throwaway home folder, no network. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = fs.mkdtempSync(join(tmpdir(), "nz-write-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const accounts = await import("./accounts.js");
const credentials = await import("./credentials.js");
const oa = await import("./oa-client.js");
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

/** Run `action` on a disk that takes only the first bytes of any write, then fails. */
function onFullDisk(action) {
    const real = fs.writeFileSync;
    fs.writeFileSync = (target, text, ...rest) => {
        real(target, String(text).slice(0, 5), ...rest);
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    };
    try {
        assert.throws(action, /ENOSPC/);
    } finally {
        fs.writeFileSync = real;
    }
}

test("accounts.json, cred_<id>.json and oa-credentials.json survive a failed write", () => {
    accounts.addAccount("a1", "Alice");
    credentials.saveCredentials("a1", { imei: "first" });
    oa.saveOACreds({ accessToken: "T1" });

    onFullDisk(() => accounts.addAccount("b2", "Bob"));
    onFullDisk(() => credentials.saveCredentials("a1", { imei: "second" }));
    onFullDisk(() => oa.saveOACreds({ accessToken: "T2" }));

    assert.deepEqual(
        accounts.listAccounts().map((a) => a.ownId),
        ["a1"],
    );
    assert.deepEqual(credentials.loadCredentials("a1"), { imei: "first" });
    assert.equal(oa.loadOAToken(), "T1");
});
