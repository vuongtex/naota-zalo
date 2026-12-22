import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { ZaloNotifier } from "./notifier.js";

const GROUP = "alerts_group_1";

/** Fake zca-js api that remembers every sendMessage call. */
function fakeApi({ fail = false } = {}) {
    const sent = [];
    return {
        sent,
        sendMessage: async (text, threadId, threadType) => {
            sent.push({ text, threadId, threadType });
            if (fail) throw new Error("network down");
        },
    };
}

function notifyConfig(extra = {}) {
    return { notify: { enabled: true, thread: GROUP, on: ["dm"], cooldown: "1m", ...extra } };
}

function dm(text, extra = {}) {
    return { threadType: "dm", senderId: "uid_7", senderName: "Lan", text, ...extra };
}

/** Let the async flush run past its await. */
async function settle() {
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("ZaloNotifier", () => {
    beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
    afterEach(() => mock.timers.reset());

    describe("when it stays quiet", () => {
        it("sends nothing while notify.enabled is false", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig({ enabled: false }));
            n.onMessage(dm("hi"));
            mock.timers.tick(60_000);
            n.destroy();
            assert.equal(api.sent.length, 0);
        });

        it("sends nothing without a notify thread", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig({ thread: null }));
            n.onMessage(dm("hi"));
            mock.timers.tick(60_000);
            assert.equal(api.sent.length, 0);
        });

        it("sends nothing when the config has no notify section", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, {});
            n.onMessage(dm("hi"));
            mock.timers.tick(10 * 60_000);
            assert.equal(api.sent.length, 0);
        });

        it("holds back while an agent is connected and resumes after it leaves", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig());
            n.setAgentConnected(true);
            n.onMessage(dm("dropped"));
            mock.timers.tick(60_000);
            assert.equal(api.sent.length, 0);

            n.setAgentConnected(false);
            n.onMessage(dm("kept"));
            mock.timers.tick(60_000);
            assert.equal(api.sent.length, 1);
            assert.ok(!api.sent[0].text.includes("dropped"));
            assert.ok(api.sent[0].text.includes("kept"));
        });

        it("skips thread types that are not listed in notify.on", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig({ on: ["dm"] }));
            n.onMessage(dm("from group", { threadType: "group" }));
            mock.timers.tick(60_000);
            assert.equal(api.sent.length, 0);
        });

        it("accepts group messages when notify.on lists group", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig({ on: ["dm", "group"] }));
            n.onMessage(dm("from group", { threadType: "group" }));
            mock.timers.tick(60_000);
            assert.equal(api.sent.length, 1);
        });
    });

    describe("batching", () => {
        it("waits for the full cooldown, then sends one message to the group (type 1)", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig({ cooldown: "2m" }));
            n.onMessage(dm("a"));
            mock.timers.tick(60_000);
            n.onMessage(dm("b"));
            mock.timers.tick(59_999);
            assert.equal(api.sent.length, 0);
            mock.timers.tick(1);
            assert.equal(api.sent.length, 1);
            assert.equal(api.sent[0].threadId, GROUP);
            assert.equal(api.sent[0].threadType, 1);
        });

        it("defaults to a 5 minute window", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, { notify: { enabled: true, thread: GROUP } });
            n.onMessage(dm("x"));
            mock.timers.tick(299_999);
            assert.equal(api.sent.length, 0);
            mock.timers.tick(1);
            assert.match(api.sent[0].text, /trong 5 phút:/);
        });

        it("starts a separate batch after a flush", async () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig());
            n.onMessage(dm("first"));
            mock.timers.tick(60_000);
            await settle();
            n.onMessage(dm("second"));
            mock.timers.tick(60_000);
            assert.equal(api.sent.length, 2);
            assert.ok(api.sent[1].text.startsWith("🔔 1 tin nhắn mới"));
            assert.ok(!api.sent[1].text.includes("first"));
        });

        it("keeps going after a failed send and logs it to stderr", async () => {
            const api = fakeApi({ fail: true });
            const logged = [];
            const restore = console.error;
            console.error = (...args) => logged.push(args);
            try {
                const n = new ZaloNotifier(api, notifyConfig());
                n.onMessage(dm("one"));
                mock.timers.tick(60_000);
                await settle();
                n.onMessage(dm("two"));
                mock.timers.tick(60_000);
                await settle();
            } finally {
                console.error = restore;
            }
            assert.equal(api.sent.length, 2);
            assert.ok(api.sent[1].text.startsWith("🔔 1 tin nhắn mới"));
            assert.deepEqual(logged[0], ["Notifier send failed:", "network down"]);
        });
    });

    describe("message text", () => {
        it("formats a single text message exactly", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig());
            n.onMessage(dm("xin chao"));
            mock.timers.tick(60_000);
            assert.equal(api.sent[0].text, "🔔 1 tin nhắn mới [1 text] trong 1 phút:\n- Lan: 💬 xin chao");
        });

        it("quotes three messages, counts the rest, and tallies types in first-seen order", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig());
            n.onMessage(dm("[photo]", { type: "image", senderName: "An" }));
            n.onMessage(dm("plain", { senderName: "Binh" }));
            n.onMessage(dm("[clip]", { type: "voice", senderName: undefined, senderId: "uid_9" }));
            n.onMessage(dm("more", { type: "text" }));
            n.onMessage(dm("[photo2]", { type: "image" }));
            mock.timers.tick(60_000);
            assert.equal(
                api.sent[0].text,
                "🔔 5 tin nhắn mới [2 ảnh, 2 text, 1 voice] trong 1 phút:\n" +
                    "- An: 📷 [ảnh]\n" +
                    "- Binh: 💬 plain\n" +
                    "- uid_9: 🎤 [voice]\n" +
                    "...và 2 tin nhắn khác",
            );
        });

        it("uses the right icon and label for every known type", () => {
            const expected = {
                file: "📎 [file]",
                link: "🔗 [link]",
                video: "🎬 [video]",
                audio: "🎵 [audio]",
                gif: "🎞️ [gif]",
            };
            for (const [type, tail] of Object.entries(expected)) {
                const api = fakeApi();
                const n = new ZaloNotifier(api, notifyConfig());
                n.onMessage(dm("ignored", { type }));
                mock.timers.tick(60_000);
                assert.ok(api.sent[0].text.endsWith(`- Lan: ${tail}`), `${type}: ${api.sent[0].text}`);
                assert.ok(api.sent[0].text.includes(`[1 ${type}]`));
            }
        });

        it("falls back to the speech icon and raw type name for unknown types", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig());
            n.onMessage(dm("x", { type: "sticker" }));
            mock.timers.tick(60_000);
            assert.equal(api.sent[0].text, "🔔 1 tin nhắn mới [1 sticker] trong 1 phút:\n- Lan: 💬 [sticker]");
        });

        it("cuts text previews to 50 characters and tolerates missing text", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig());
            n.onMessage(dm("y".repeat(80)));
            n.onMessage(dm(undefined));
            mock.timers.tick(60_000);
            const lines = api.sent[0].text.split("\n");
            assert.equal(lines[1], `- Lan: 💬 ${"y".repeat(50)}`);
            assert.equal(lines[2], "- Lan: 💬 ");
        });

        it("describes the window in hours from 60 minutes up", () => {
            const cases = { "30s": "1 phút", "10ms": "0 phút", "59m": "59 phút", "60m": "1h", "90m": "2h", "2h": "2h" };
            for (const [cooldown, words] of Object.entries(cases)) {
                const api = fakeApi();
                const n = new ZaloNotifier(api, notifyConfig({ cooldown }));
                n.onMessage(dm("t"));
                mock.timers.tick(3 * 60 * 60_000);
                assert.ok(api.sent[0].text.includes(` trong ${words}:\n`), `${cooldown}: ${api.sent[0].text}`);
            }
        });
    });

    describe("destroy", () => {
        it("sends the waiting batch immediately and cancels the timer", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig({ cooldown: "1h" }));
            n.onMessage(dm("urgent"));
            n.destroy();
            assert.equal(api.sent.length, 1);
            mock.timers.tick(2 * 60 * 60_000);
            assert.equal(api.sent.length, 1);
        });

        it("does nothing when nothing is waiting", () => {
            const api = fakeApi();
            const n = new ZaloNotifier(api, notifyConfig());
            n.destroy();
            mock.timers.tick(60_000);
            assert.equal(api.sent.length, 0);
        });
    });
});
