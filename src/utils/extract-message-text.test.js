import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractMessageText } from "./extract-message-text.js";

describe("extractMessageText", () => {
    it("labels empty or non-object content by its type", () => {
        assert.equal(extractMessageText(null, "chat.photo"), "[chat.photo]");
        assert.equal(extractMessageText(undefined), "[attachment]");
        assert.equal(extractMessageText("plain", "webchat"), "[webchat]");
        assert.equal(extractMessageText(0, ""), "[attachment]");
        assert.equal(extractMessageText(42), "[attachment]");
    });

    it("takes the first readable field in a fixed order", () => {
        const all = {
            params: { message: "P" },
            description: "D",
            title: "T",
            text: "X",
            msg: "M",
            href: "H",
            content: "C",
        };
        const order = ["params", "description", "title", "text", "msg", "href", "content"];
        const want = ["P", "D", "T", "X", "M", "H", "C"];
        for (let i = 0; i < order.length; i++) {
            const c = { ...all };
            for (const k of order.slice(0, i)) delete c[k];
            assert.equal(extractMessageText(c, "x"), want[i], `after removing ${order.slice(0, i)}`);
        }
    });

    it("skips empty strings and a params object without message", () => {
        assert.equal(extractMessageText({ params: {}, description: "", title: "T" }), "T");
        assert.equal(extractMessageText({ params: { message: "" }, msg: "M" }), "M");
    });

    it("ignores a non-string content field", () => {
        const c = { content: { deep: 1 } };
        assert.equal(extractMessageText(c, "chat.todo"), '[chat.todo: {"content":{"deep":1}}]');
    });

    it("shows small unknown objects as JSON, with the type or 'object'", () => {
        assert.equal(extractMessageText({ a: 1 }, "chat.sticker"), '[chat.sticker: {"a":1}]');
        assert.equal(extractMessageText({ a: 1 }), '[object: {"a":1}]');
        assert.equal(extractMessageText([], "x"), "[x: []]");
    });

    it("falls back to the type label for large or unserializable objects", () => {
        const big = { blob: "z".repeat(300) };
        assert.equal(extractMessageText(big, "chat.file"), "[chat.file]");
        assert.equal(extractMessageText(big), "[attachment]");
        const cyc = {};
        cyc.self = cyc;
        assert.equal(extractMessageText(cyc, "loop"), "[loop]");
        // 199 characters of JSON still fit, 200 do not.
        const fits = { k: "a".repeat(191) };
        assert.equal(JSON.stringify(fits).length, 199);
        assert.equal(extractMessageText(fits, "t"), `[t: ${JSON.stringify(fits)}]`);
        const over = { k: "a".repeat(192) };
        assert.equal(extractMessageText(over, "t"), "[t]");
    });
});
