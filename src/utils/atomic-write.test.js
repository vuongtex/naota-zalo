import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write.js";

const failure = (code) => Object.assign(new Error(code), { code });

describe("writeFileAtomic", () => {
    let dir;
    let file;
    beforeEach(() => {
        dir = fs.mkdtempSync(join(tmpdir(), "nz-atomic-"));
        file = join(dir, "accounts.json");
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("creates and replaces the file, owner-only, leaving nothing else behind", () => {
        writeFileAtomic(file, "một");
        writeFileAtomic(file, "hai");
        assert.equal(fs.readFileSync(file, "utf8"), "hai");
        assert.deepEqual(fs.readdirSync(dir), ["accounts.json"]);
        if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    });

    it("keeps the old content when the last step fails", () => {
        fs.writeFileSync(file, "old");
        const rename = () => {
            assert.equal(fs.readFileSync(file, "utf8"), "old");
            throw failure("EIO");
        };
        assert.throws(() => writeFileAtomic(file, "new", { rename }), /EIO/);
        assert.equal(fs.readFileSync(file, "utf8"), "old");
        assert.deepEqual(fs.readdirSync(dir), ["accounts.json"]);
    });

    it("waits out a file Windows reports as busy for a moment", () => {
        fs.writeFileSync(file, "old");
        let calls = 0;
        const rename = (from, to) => {
            if (++calls < 3) throw failure("EPERM");
            fs.renameSync(from, to);
        };
        writeFileAtomic(file, "new", { rename });
        assert.equal(calls, 3);
        assert.equal(fs.readFileSync(file, "utf8"), "new");
    });

    it("writes through a symbolic link", { skip: process.platform === "win32" }, () => {
        const real = join(dir, "real.json");
        fs.writeFileSync(real, "old");
        fs.symlinkSync(real, file);
        writeFileAtomic(file, "new");
        assert.equal(fs.readFileSync(real, "utf8"), "new");
        assert.ok(fs.lstatSync(file).isSymbolicLink());
    });
});
