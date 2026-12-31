import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Undo } from "zca-js";
import { MessageBuffer } from "./message-buffer.js";
import { normalizeUndo } from "./recalls.js";

/** The real zca-js event object for one recall. */
const recall = ({ uidFrom = "u1", idTo = "0", isGroup = false, content = {} } = {}) =>
    new Undo(
        "me",
        {
            msgId: "900",
            cliMsgId: "901",
            uidFrom,
            idTo,
            dName: "Lan",
            ts: "1761400000000",
            content: { globalMsgId: 555, cliMsgId: 777, deleteMsg: 1, srcId: 0, destId: 0, ...content },
        },
        isGroup,
    );

describe("normalizeUndo", () => {
    it("points at the message a contact took back", () => {
        assert.deepEqual(normalizeUndo(recall(), 5000), {
            id: "undo-555",
            threadId: "u1",
            threadType: "dm",
            senderId: "u1",
            senderName: "Lan",
            isSelf: false,
            text: null,
            timestamp: 5000,
            type: "undo",
            attachment: null,
            replyTo: null,
            undo: { targetMsgId: "555", targetCliMsgId: "777" },
        });
    });

    it("files a recall in a group, or by this account, under the right chat", () => {
        const group = normalizeUndo(recall({ idTo: "g1", isGroup: true }));
        assert.deepEqual([group.threadId, group.threadType, group.isSelf], ["g1", "group", false]);
        const mine = normalizeUndo(recall({ uidFrom: "0", idTo: "u1" }));
        assert.deepEqual([mine.threadId, mine.senderId, mine.isSelf], ["u1", "me", true]);
    });

    it("is nothing when no message is named", () => {
        assert.equal(normalizeUndo(recall({ content: { globalMsgId: 0, cliMsgId: "0" } })), null);
        assert.equal(normalizeUndo(null), null);
        assert.equal(normalizeUndo(recall({ content: { globalMsgId: 0 } })).id, "undo-777");
    });
});

describe("recalls in the live buffer", () => {
    const filled = () => {
        const buffer = new MessageBuffer();
        const now = Date.now();
        buffer.push("u1", { id: "555", threadType: "dm", text: "a", timestamp: now, type: "text" });
        buffer.push("u1", normalizeUndo(recall(), now));
        buffer.push("u1", { id: "556", threadType: "dm", text: "b", timestamp: now, type: "text" });
        return buffer;
    };
    const ids = (page) => page.messages.map((m) => m.id);

    it("stay hidden from a reader that did not ask, whose cursor still moves on", () => {
        const page = filled().read(undefined, 0, 20);
        assert.deepEqual([ids(page), page.cursor, page.hasMore], [["555", "556"], 3, false]);
        const small = filled().read("u1", 0, 1);
        assert.deepEqual([ids(small), small.cursor, small.hasMore], [["555"], 1, true]);
    });

    it("come in order for a reader that asked", () => {
        assert.deepEqual(ids(filled().read("u1", 0, 20, { recalls: true })), ["555", "undo-555", "556"]);
    });

    it("are not counted as messages of the chat", () => {
        assert.deepEqual(
            filled()
                .getStats(1)
                .map((s) => [s.unread, s.total]),
            [[1, 2]],
        );
    });
});
