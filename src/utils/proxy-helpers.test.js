import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { maskProxy } from "./proxy-helpers.js";

describe("maskProxy", () => {
    const masked = [
        ["http://user:secret@host:8080", "http://user:***@host:8080"],
        ["socks5://admin:p4ss@1.2.3.4:1080", "socks5://admin:***@1.2.3.4:1080"],
        ["http://nguoidung:matkhau-mau@proxy.example.com:12321", "http://nguoidung:***@proxy.example.com:12321"],
    ];
    for (const [raw, shown] of masked) {
        it(`hides the password in ${raw}`, () => assert.equal(maskProxy(raw), shown));
    }

    it("leaves a URL without credentials alone", () => {
        assert.equal(maskProxy("http://host:8080"), "http://host:8080");
    });

    for (const empty of [null, "", undefined]) {
        it(`gives "none" for ${JSON.stringify(empty) ?? "undefined"}`, () => assert.equal(maskProxy(empty), "none"));
    }
});
