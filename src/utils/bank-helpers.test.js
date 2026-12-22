import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveBankBin, BIN_TO_DISPLAY, BANK_NAME_TO_BIN, generateQrTransferImage } from "./bank-helpers.js";

describe("resolveBankBin: names", () => {
    const cases = [
        ["ocb", 970448],
        ["vcb", 970436],
        ["vietcombank", 970436],
        ["mb", 970422],
        ["ctg", 970415],
        ["OCB", 970448],
        ["Vietcombank", 970436],
        ["BIDV", 970418],
        ["mb bank", 970422],
        ["mb_bank", 970422],
    ];
    for (const [input, bin] of cases) {
        it(`"${input}" → ${bin}`, () => assert.equal(resolveBankBin(input), bin));
    }

    it("an unknown name gives null", () => {
        assert.equal(resolveBankBin("unknown"), null);
    });
});

describe("resolveBankBin: digits", () => {
    it("a known BIN comes back as a number", () => {
        assert.equal(resolveBankBin("970418"), 970418);
    });

    it("an unknown BIN gives null", () => {
        assert.equal(resolveBankBin("999999"), null);
    });
});

describe("bank tables", () => {
    it("BIN_TO_DISPLAY covers 50+ banks with the expected names", () => {
        assert.ok(Object.keys(BIN_TO_DISPLAY).length >= 50);
        assert.equal(BIN_TO_DISPLAY[970448], "OCB");
        assert.equal(BIN_TO_DISPLAY[970436], "Vietcombank");
        assert.equal(BIN_TO_DISPLAY[970418], "BIDV");
    });

    it("BANK_NAME_TO_BIN has 50+ short names, each pointing at a listed bank", () => {
        const names = Object.keys(BANK_NAME_TO_BIN);
        assert.ok(names.length >= 50);
        for (const name of names) assert.ok(BIN_TO_DISPLAY[BANK_NAME_TO_BIN[name]], name);
    });
});

describe("generateQrTransferImage", () => {
    it("returns null without any request for a bank SePay does not know", async () => {
        assert.equal(await generateQrTransferImage(546034, "123"), null);
        assert.equal(await generateQrTransferImage(999999, "123"), null);
    });
});
