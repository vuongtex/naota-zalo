import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as norm from "./message-normalize.js";

const { threadTypeLabel, resolveContent, extractReplyTo, extractMentions, normalizeMessage, toHistoryMessage } = norm;

/** A zca-js message event as the listener hands it over; `data` fields can be overridden. */
function event(data = {}, { type = 1, threadId = "g1", isSelf } = {}) {
    const ev = {
        type,
        threadId,
        data: {
            msgId: "m1",
            msgType: "webchat",
            content: "hello",
            uidFrom: "u1",
            dName: "Minh",
            ts: "1710000000000",
            ...data,
        },
    };
    if (isSelf !== undefined) ev.isSelf = isSelf;
    return ev;
}

const QUOTE = { ownerId: "u9", fromD: "Khach Mau", msg: "q", globalMsgId: 7 };
const QUOTED = { senderId: "u9", senderName: "Khach Mau", text: "q", msgId: "7" };

describe("threadTypeLabel", () => {
    it("0 is a DM, anything else a group", () => {
        assert.equal(threadTypeLabel(0), "dm");
        assert.equal(threadTypeLabel(1), "group");
        assert.equal(threadTypeLabel(undefined), "group");
        assert.equal(threadTypeLabel("0"), "group");
    });
});

describe("resolveContent", () => {
    it("a string is text as-is", () => {
        assert.deepEqual(resolveContent("chào", "webchat"), { isText: true, text: "chào", type: "text" });
        assert.deepEqual(resolveContent("", "x"), { isText: true, text: "", type: "text" });
    });

    it("an object is flattened and keeps Zalo's type, or 'attachment'", () => {
        assert.deepEqual(resolveContent({ title: "Ảnh" }, "chat.photo"), {
            isText: false,
            text: "Ảnh",
            type: "chat.photo",
        });
        assert.deepEqual(resolveContent(null), { isText: false, text: "[attachment]", type: "attachment" });
    });
});

describe("extractReplyTo", () => {
    it("renames the quote fields and stringifies the id", () => {
        const ev = event({
            quote: { ownerId: "u9", fromD: "Khach Mau", msg: "Tin nhắn mẫu", globalMsgId: 1000000000001 },
        });
        assert.deepEqual(extractReplyTo(ev), {
            senderId: "u9",
            senderName: "Khach Mau",
            text: "Tin nhắn mẫu",
            msgId: "1000000000001",
        });
    });

    it("is null without a quote, or without data", () => {
        assert.equal(extractReplyTo(event()), null);
        assert.equal(extractReplyTo({}), null);
    });

    it("an id of 0 survives", () => {
        assert.equal(extractReplyTo(event({ quote: { ...QUOTE, globalMsgId: 0 } })).msgId, "0");
    });

    it("missing parts come back as null", () => {
        assert.deepEqual(extractReplyTo(event({ quote: { ownerId: "u9" } })), {
            senderId: "u9",
            senderName: null,
            text: null,
            msgId: null,
        });
    });
});

describe("extractMentions", () => {
    it("lists the mentioned uids in order", () => {
        const ev = event({
            mentions: [
                { uid: "u1", pos: 0, len: 3 },
                { uid: "u2", pos: 5, len: 4 },
            ],
        });
        assert.deepEqual(extractMentions(ev), ["u1", "u2"]);
    });

    it("is null when nobody is mentioned", () => {
        assert.equal(extractMentions(event()), null);
        assert.equal(extractMentions(event({ mentions: [] })), null);
        assert.equal(extractMentions(event({ mentions: "u1" })), null);
        assert.equal(extractMentions({}), null);
    });
});

describe("normalizeMessage (live buffer)", () => {
    it("a text message, field by field and in order", () => {
        const out = normalizeMessage(event({ content: "hi there" }), 1234);
        assert.deepEqual(Object.keys(out), [
            "id",
            "cliMsgId",
            "threadId",
            "threadType",
            "senderId",
            "senderName",
            "isSelf",
            "text",
            "timestamp",
            "type",
            "attachment",
            "replyTo",
        ]);
        assert.deepEqual(out, {
            id: "m1",
            cliMsgId: null,
            threadId: "g1",
            threadType: "group",
            senderId: "u1",
            senderName: "Minh",
            isSelf: false,
            text: "hi there",
            timestamp: 1234,
            type: "text",
            attachment: null,
            replyTo: null,
        });
    });

    it("a media message carries an attachment with link and title", () => {
        const out = normalizeMessage(
            event({ content: { href: "https://f/a.jpg", title: "Ảnh SP" }, msgType: "chat.photo" }, { type: 0 }),
            5,
        );
        assert.equal(out.threadType, "dm");
        assert.equal(out.type, "chat.photo");
        assert.equal(out.text, "Ảnh SP");
        assert.deepEqual(out.attachment, { type: "chat.photo", url: "https://f/a.jpg", description: "Ảnh SP" });
        const bare = normalizeMessage(event({ content: { params: { message: "x" } }, msgType: "chat.x" }), 5);
        assert.deepEqual(bare.attachment, { type: "chat.x", url: null, description: null });
    });

    it("empty sender fields become null", () => {
        const out = normalizeMessage(event({ uidFrom: "", dName: undefined }), 1);
        assert.equal(out.senderId, null);
        assert.equal(out.senderName, null);
    });

    it("isSelf is true only when zca-js says exactly true", () => {
        assert.equal(normalizeMessage(event({ content: "em gửi báo giá" }, { isSelf: true }), 1).isSelf, true);
        assert.equal(toHistoryMessage(event({}, { isSelf: true })).isSelf, true);
        assert.equal(normalizeMessage(event({}, { isSelf: "true" }), 1).isSelf, false);
    });

    it("a reply carries replyTo", () => {
        assert.deepEqual(normalizeMessage(event({ quote: QUOTE }), 1).replyTo, QUOTED);
    });

    it("the receive time defaults to now", () => {
        const t0 = Date.now();
        const ts = normalizeMessage(event()).timestamp;
        assert.ok(ts >= t0 && ts <= Date.now());
    });
});

describe("toHistoryMessage (history store)", () => {
    it("uses Zalo's own time and carries replyTo and mentions", () => {
        const out = toHistoryMessage(event({ quote: QUOTE, mentions: [{ uid: "u2", pos: 0, len: 3 }] }));
        assert.deepEqual(Object.keys(out), [
            "msgId",
            "cliMsgId",
            "threadId",
            "threadType",
            "senderId",
            "senderName",
            "isSelf",
            "text",
            "timestamp",
            "type",
            "replyTo",
            "mentions",
        ]);
        assert.equal(out.msgId, "m1");
        assert.equal(out.timestamp, 1710000000000);
        assert.deepEqual(out.replyTo, QUOTED);
        assert.deepEqual(out.mentions, ["u2"]);
    });

    it("cliMsgId is kept as a string on both shapes, null when missing", () => {
        const ev = event({ cliMsgId: 4242 });
        assert.equal(normalizeMessage(ev, 1).cliMsgId, "4242");
        assert.equal(toHistoryMessage(ev).cliMsgId, "4242");
        assert.equal(normalizeMessage(event({ cliMsgId: 0 }), 1).cliMsgId, "0");
        assert.equal(normalizeMessage(event(), 1).cliMsgId, null);
        assert.equal(toHistoryMessage(event()).cliMsgId, null);
    });

    it("without ts the given fallback is used; ts 0 is kept", () => {
        const ev = event();
        delete ev.data.ts;
        assert.equal(toHistoryMessage(ev, 999).timestamp, 999);
        assert.equal(toHistoryMessage(event({ ts: 0 }), 999).timestamp, 0);
    });

    it("tolerates an event with no data", () => {
        const out = toHistoryMessage({ threadId: "t", type: 0 }, 3);
        assert.deepEqual(out, {
            msgId: undefined,
            cliMsgId: null,
            threadId: "t",
            threadType: "dm",
            senderId: null,
            senderName: null,
            isSelf: false,
            text: "[attachment]",
            timestamp: 3,
            type: "attachment",
            replyTo: null,
            mentions: null,
        });
    });
});

describe("a shared location", () => {
    const POINT = { content: { params: { latitude: 10.7769, longitude: 106.7009 } } };
    const at = (params, msgType = "chat.location.new") =>
        norm.locationParams({ title: "12 Nguyễn Huệ", params }, msgType);

    it("keeps coordinates Zalo sent only in params, in the live and the history entry", () => {
        const content = { title: "12 Nguyễn Huệ", params: '{"latitude":10.7769,"longitude":106.7009}' };
        const msg = event({ msgType: "chat.location.new", content });
        for (const entry of [normalizeMessage(msg), toHistoryMessage(msg)]) {
            assert.equal(entry.text, "12 Nguyễn Huệ");
            assert.deepEqual(entry.content, POINT.content);
        }
    });

    it("reads an object, short names and numbers sent as text", () => {
        assert.deepEqual(at({ lat: "10.7769", lng: "106.7009" }), POINT);
        assert.deepEqual(at({ lat: 10.7769, long: 106.7009 }), POINT);
    });

    it("adds nothing without a usable point, or for another kind of message", () => {
        const scaled = { latitude: 10776900, longitude: 106700900 };
        for (const bad of [
            undefined,
            null,
            "",
            "not json",
            {},
            { lat: 1 },
            { lat: "", lng: "" },
            { lat: 0, lng: 0 },
            scaled,
        ])
            assert.deepEqual(at(bad), {});
        assert.deepEqual(at({ lat: 1, lng: 2 }, "chat.photo"), {});
        assert.equal("content" in normalizeMessage(event()), false);
    });
});
