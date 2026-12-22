import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mimeTypeFor, formatBytes, buildUploadForm, MAX_FILE_BYTES, MAX_IMAGE_BYTES } from "./upload-helpers.js";

describe("upload size caps", () => {
    it("are 1 MB for images and 5 MB for files", () => {
        assert.equal(MAX_IMAGE_BYTES, 1048576);
        assert.equal(MAX_FILE_BYTES, 5242880);
    });
});

describe("mimeTypeFor", () => {
    const table = {
        "photo.jpg": "image/jpeg",
        "photo.PNG": "image/png",
        "anim.gif": "image/gif",
        "report.pdf": "application/pdf",
        "sheet.xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "data.csv": "text/csv",
        "binary.xyz": "application/octet-stream",
        noext: "application/octet-stream",
        "": "application/octet-stream",
    };
    for (const [name, mime] of Object.entries(table)) {
        it(`${JSON.stringify(name)} → ${mime}`, () => assert.equal(mimeTypeFor(name), mime));
    }

    it("treats a missing name as unknown", () => {
        assert.equal(mimeTypeFor(undefined), "application/octet-stream");
    });
});

describe("formatBytes", () => {
    it("picks B, KB or MB", () => {
        assert.equal(formatBytes(512), "512 B");
        assert.equal(formatBytes(1023), "1023 B");
        assert.equal(formatBytes(2048), "2.0 KB");
        assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
    });
});

describe("buildUploadForm", () => {
    let dir;
    const opts = { maxBytes: MAX_FILE_BYTES };

    before(() => {
        dir = fs.mkdtempSync(join(tmpdir(), "zalo-upload-"));
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("puts the file in a part named file, with its base name and MIME type", async () => {
        const path = join(dir, "report.pdf");
        fs.writeFileSync(path, "%PDF-1.4 test");
        const part = buildUploadForm(path, opts).get("file");
        assert.equal(part.name, "report.pdf");
        assert.equal(part.type, "application/pdf");
        assert.equal(await part.text(), "%PDF-1.4 test");
    });

    it("rejects a missing path", () => {
        assert.throws(() => buildUploadForm(join(dir, "nope.pdf"), opts), /File not found/);
    });

    it("rejects a folder", () => {
        assert.throws(() => buildUploadForm(dir, opts), /Not a file/);
    });

    it("rejects an empty file", () => {
        const path = join(dir, "empty.txt");
        fs.writeFileSync(path, "");
        assert.throws(() => buildUploadForm(path, opts), /File is empty/);
    });

    it("rejects a file over the cap and names both sizes", () => {
        const path = join(dir, "big.txt");
        fs.writeFileSync(path, "x".repeat(2048));
        assert.throws(() => buildUploadForm(path, { maxBytes: 1024, label: "Image" }), {
            message: `Image too large: 2.0 KB (Zalo OA limit is 1.0 KB) — ${path}`,
        });
        assert.throws(() => buildUploadForm(path, { maxBytes: 1024 }), /^Error: File too large/);
    });
});
