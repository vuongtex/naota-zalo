/**
 * Behaviour of the `msg` and `quick-msg` commands that the contract snapshot does not reach:
 * markdown/style parsing of `msg send`, auto-react, the listener-driven `msg history`, and a few
 * success/validation branches. Everything runs in-process against fake APIs; no network, and the
 * home folder is a throwaway temp dir so the real ~/.zalo-agent-cli is never touched.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";

const HOME = mkdtempSync(join(tmpdir(), "nz-msg-test-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.FORCE_COLOR = "0";

let Command, registerMsgCommands, registerQuickMsgCommands, setSession, clearSession;

before(async () => {
    ({ Command } = await import("commander"));
    ({ registerMsgCommands } = await import("./msg.js"));
    ({ registerQuickMsgCommands } = await import("./quick-msg.js"));
    ({ __setSessionForTests: setSession, clearSession } = await import("../core/zalo-client.js"));
});

/** Recording fake: every method call is logged, return values come from `replies[name]`. */
function recordingApi(replies = {}, listener = null) {
    const calls = [];
    const api = new Proxy(
        {},
        {
            get(_t, name) {
                if (name === "then" || typeof name === "symbol") return undefined;
                if (name === "listener") return listener;
                return async (...args) => {
                    calls.push([name, ...args]);
                    const r = replies[name];
                    return typeof r === "function" ? r(...args) : (r ?? { ok: name });
                };
            },
        },
    );
    return { api, calls };
}

/** Run one CLI line; capture stdout/stderr lines and process.exit codes (exit does not stop the code). */
async function run(api, argv) {
    const program = new Command();
    program.name("naota-zalo").option("--json", "json").exitOverride();
    registerMsgCommands(program);
    registerQuickMsgCommands(program);
    setSession(api, "999");
    const out = [];
    const exits = [];
    const saved = { log: console.log, error: console.error, exit: process.exit };
    console.log = (...a) => out.push(["out", a.join(" ")]);
    console.error = (...a) => out.push(["err", a.join(" ").replace(/\x1b\[[0-9;]*m/g, "")]);
    process.exit = (c) => {
        exits.push(c ?? 0);
    };
    try {
        await program.parseAsync(["node", "naota-zalo", ...argv]);
    } finally {
        console.log = saved.log;
        console.error = saved.error;
        process.exit = saved.exit;
        clearSession();
    }
    return { out, exits };
}

describe("msg send", () => {
    it("plain text goes out as a bare string with a cliMsgId added", async () => {
        const { api, calls } = recordingApi({ sendMessage: { message: null } });
        const { out } = await run(api, ["--json", "msg", "send", "u1", "hello"]);
        assert.deepEqual(calls, [["sendMessage", "hello", "u1", 0]]);
        const printed = JSON.parse(out[0][1]);
        assert.equal(printed.message, null);
        assert.match(printed.cliMsgId, /^\d+$/);
    });

    it("--md turns markup into plain text plus style ranges, in pattern order", async () => {
        const { api, calls } = recordingApi();
        await run(api, [
            "msg",
            "send",
            "g1",
            "**Hi** *there* __u__ ~~s~~ {red:R} {big:B} {small:S} {green:G}",
            "-t",
            "1",
            "--md",
        ]);
        assert.deepEqual(calls[0], [
            "sendMessage",
            {
                msg: "Hi there u s R B S G",
                styles: [
                    { start: 0, len: 2, st: "b" },
                    { start: 3, len: 5, st: "i" },
                    { start: 9, len: 1, st: "u" },
                    { start: 11, len: 1, st: "s" },
                    { start: 13, len: 1, st: "c_db342e" },
                    { start: 15, len: 1, st: "f_18" },
                    { start: 17, len: 1, st: "f_13" },
                    { start: 19, len: 1, st: "c_15a85f" },
                ],
            },
            "g1",
            1,
        ]);
    });

    it("--md keeps offsets computed on the string as it shrinks, including repeats and nesting", async () => {
        const { api, calls } = recordingApi();
        await run(api, ["msg", "send", "u1", "a **b** c **dd** *e **f***", "--md"]);
        const { msg, styles } = calls[0][1];
        assert.equal(msg, "a b c dd e f");
        assert.deepEqual(styles, [
            { start: 2, len: 1, st: "b" },
            { start: 6, len: 2, st: "b" },
            // the inner bold is located before the italic markers around it are removed
            { start: 12, len: 1, st: "b" },
            { start: 9, len: 3, st: "i" },
        ]);
    });

    it("--md with no markup still sends a string", async () => {
        const { api, calls } = recordingApi();
        await run(api, ["msg", "send", "u1", "nothing here", "--md"]);
        assert.deepEqual(calls[0], ["sendMessage", "nothing here", "u1", 0]);
    });

    it("--style specs append after markdown styles; unknown style names are dropped", async () => {
        const { api, calls } = recordingApi();
        await run(api, [
            "msg",
            "send",
            "u1",
            "**ab** cd",
            "--md",
            "--style",
            "3:2:italic",
            "0:1:nope",
            "1:1:yellow",
            "0:2:u",
            "0:2:strikethrough",
            "0:2:orange",
        ]);
        assert.deepEqual(calls[0][1], {
            msg: "ab cd",
            styles: [
                { start: 0, len: 2, st: "b" },
                { start: 3, len: 2, st: "i" },
                { start: 1, len: 1, st: "c_f7b503" },
                { start: 0, len: 2, st: "u" },
                { start: 0, len: 2, st: "s" },
                { start: 0, len: 2, st: "c_f27806" },
            ],
        });
    });

    it("--style alone (no --md) leaves the text untouched", async () => {
        const { api, calls } = recordingApi();
        await run(api, ["msg", "send", "u1", "**raw**", "--style", "0:3:bold"]);
        assert.deepEqual(calls[0][1], { msg: "**raw**", styles: [{ start: 0, len: 3, st: "b" }] });
    });

    it("--mention parses pos:uid:len, mentions come before styles", async () => {
        const { api, calls } = recordingApi();
        await run(api, ["msg", "send", "g1", "@An hi", "-t", "1", "--mention", "0:U1:3", "4:-1:2", "--md"]);
        assert.deepEqual(calls[0][1], {
            msg: "@An hi",
            mentions: [
                { pos: 0, uid: "U1", len: 3 },
                { pos: 4, uid: "-1", len: 2 },
            ],
        });
        assert.deepEqual(Object.keys(calls[0][1]), ["msg", "mentions"]);
    });

    it("--react reacts on the sent message and prints both success lines", async () => {
        const { api, calls } = recordingApi({ sendMessage: { message: { msgId: 777 } } });
        const { out } = await run(api, ["msg", "send", "g1", "yo", "-t", "1", "--react", "/-heart"]);
        assert.equal(calls[1][0], "addReaction");
        assert.equal(calls[1][1], "/-heart");
        const dest = calls[1][2];
        assert.equal(dest.threadId, "g1");
        assert.equal(dest.type, 1);
        assert.equal(dest.data.msgId, "777");
        assert.match(dest.data.cliMsgId, /^\d+$/);
        assert.deepEqual(out, [
            ["err", "  ✓ Message sent"],
            ["err", "  ✓ Auto-reacted with '/-heart'"],
        ]);
    });

    it("--react is skipped when the reply has no msgId", async () => {
        const { api, calls } = recordingApi({ sendMessage: {} });
        await run(api, ["msg", "send", "u1", "yo", "--react", ":>"]);
        assert.equal(calls.length, 1);
    });

    it("a failing send prints the error message", async () => {
        const { api } = recordingApi({
            sendMessage: () => {
                throw new Error("boom");
            },
        });
        const { out } = await run(api, ["msg", "send", "u1", "yo"]);
        assert.deepEqual(out, [["err", "  ✗ boom"]]);
    });
});

describe("other msg commands", () => {
    it("send-card auto-detects the phone from getUserInfo", async () => {
        const { api, calls } = recordingApi({
            getUserInfo: { changed_profiles: { U9: { phoneNumber: "0909" } } },
        });
        const { out } = await run(api, ["msg", "send-card", "t1", "U9"]);
        assert.deepEqual(calls[1], ["sendCard", { userId: "U9", phoneNumber: "0909" }, "t1", 0]);
        assert.deepEqual(out, [
            ["err", "  ● Auto-detected phone: 0909"],
            ["err", "  ✓ Card sent"],
        ]);
    });

    it("send-bank resolves the bank and sends the card", async () => {
        const { api, calls } = recordingApi();
        const { out } = await run(api, ["msg", "send-bank", "t1", "0123", "-b", "vcb", "-n", "NGUYEN A"]);
        const payload = calls[0][1];
        assert.equal(calls[0][0], "sendBankCard");
        assert.equal(payload.numAccBank, "0123");
        assert.equal(payload.nameAccBank, "NGUYEN A");
        assert.ok(payload.binBank);
        assert.match(out[0][1], /^ {2}● Bank: .+ \(BIN \d+\)$/);
        assert.match(out[1][1], /^ {2}✓ Bank card sent: .+ \/ 0123$/);
    });

    it("send-qr-transfer rejects content over 50 chars before any network work", async () => {
        const { api, calls } = recordingApi();
        const { out } = await run(api, ["msg", "send-qr-transfer", "t1", "0123", "-b", "vcb", "-m", "x".repeat(51)]);
        assert.deepEqual(calls, []);
        assert.deepEqual(out, [["err", "  ✗ Content too long (51 chars). VietQR max is 50."]]);
    });

    it("sticker sends the first search hit with fallbacks for field names", async () => {
        const { api, calls } = recordingApi({ searchSticker: [{ stickerId: 5, cateId: 6 }] });
        const { out } = await run(api, ["msg", "sticker", "t1", "cat", "-t", "1"]);
        assert.deepEqual(calls[1], ["sendSticker", { id: 5, cateId: 6, type: 7 }, "t1", 1]);
        assert.deepEqual(out, [["err", "  ✓ Sticker sent"]]);
    });

    it("sticker prefers snake_case fields and keeps a given type", async () => {
        const { api, calls } = recordingApi({ searchSticker: [{ sticker_id: 1, id: 2, cate_id: 3, type: 9 }] });
        await run(api, ["msg", "sticker", "t1", "cat"]);
        assert.deepEqual(calls[1][1], { id: 1, cateId: 3, type: 9 });
    });

    it("sticker-list prints a count and one id per line", async () => {
        const { api } = recordingApi({ getStickers: [11, 22] });
        const { out } = await run(api, ["msg", "sticker-list", "hi"]);
        assert.deepEqual(out, [
            ["err", '  ● 2 sticker(s) found for "hi"'],
            ["out", "  11"],
            ["out", "  22"],
        ]);
    });

    it("react falls back to msgId as cliMsgId", async () => {
        const { api, calls } = recordingApi();
        await run(api, ["msg", "react", "m1", "t1", ":>"]);
        assert.deepEqual(calls[0], [
            "addReaction",
            ":>",
            { data: { msgId: "m1", cliMsgId: "m1" }, threadId: "t1", type: 0 },
        ]);
    });

    it("undo without --cli-msg-id refuses", async () => {
        const { api, calls } = recordingApi();
        const { out } = await run(api, ["msg", "undo", "m1", "t1"]);
        assert.deepEqual(calls, []);
        assert.deepEqual(out, [
            ["err", "  ✗ cliMsgId is required for undo. Get it from: listen --json or send --json output."],
        ]);
    });

    it("send-voice/send-link/send-video wrap failures with their prefix", async () => {
        const fail = () => {
            throw new Error("x");
        };
        const { api } = recordingApi({ sendVoice: fail, sendLink: fail, sendVideo: fail });
        const a = await run(api, ["msg", "send-voice", "t1", "http://v"]);
        const b = await run(api, ["msg", "send-link", "t1", "http://l"]);
        const c = await run(api, ["msg", "send-video", "t1", "http://v", "--thumb", "http://t"]);
        assert.deepEqual(a.out[1], ["err", "  ✗ Send voice failed: x"]);
        assert.deepEqual(b.out[1], ["err", "  ✗ Send link failed: x"]);
        assert.deepEqual(c.out[1], ["err", "  ✗ Send video failed: x"]);
    });

    it("send-image of a picture goes through sendMessage with the caption", async () => {
        const png = join(HOME, "p.png");
        writeFileSync(png, "x");
        const { api, calls } = recordingApi({ sendMessage: { attachment: [] } }, new EventEmitter());
        const { out } = await run(api, ["msg", "send-image", "t1", png, "-m", "cap"]);
        assert.equal(calls[0][0], "sendMessage");
        assert.equal(calls[0][1].msg, "cap");
        assert.equal(calls[0][2], "t1");
        assert.deepEqual(out, [["err", "  ✓ Image(s) sent to t1"]]);
    });

    it("send-image --mention tags on one or several pictures and says so when it cannot", async () => {
        const send = async (...rest) => {
            const { api, calls } = recordingApi({ sendMessage: () => ({ attachment: [] }) }, new EventEmitter());
            const { out } = await run(api, ["msg", "send-image", "g1", ...rest, "--mention", "0:U1:3", "4:-1:3"]);
            return { content: calls[0][1], out };
        };
        const one = await send("a.png", "-t", "1", "-m", "@An @All");
        assert.deepEqual(one.content.mentions, [
            { pos: 0, uid: "U1", len: 3 },
            { pos: 4, uid: "-1", len: 3 },
        ]);
        assert.deepEqual(one.out, [["err", "  ✓ Image(s) sent to g1"]]);

        const two = await send("a.png", "b.png", "-t", "1", "-m", "@An @All");
        assert.equal(two.content.attachments.length, 2);
        assert.deepEqual(two.content.mentions, one.content.mentions);
        assert.deepEqual(two.out, one.out);

        const person = await send("a.png", "-m", "@An @All");
        assert.equal("mentions" in person.content, false);
        assert.deepEqual(person.out, [
            ["err", "  ✓ Image(s) sent to g1"],
            ["err", "  ⚠ Nobody was tagged: Zalo only tags people in groups."],
        ]);
    });

    it("send-file --listen reports a listener that closes instead of connecting", async () => {
        const pdf = join(HOME, "d.pdf");
        writeFileSync(pdf, "x");
        const listener = new EventEmitter();
        listener.start = (opts) => {
            listener.startOpts = opts;
            setImmediate(() => listener.emit("closed", 1006));
        };
        listener.stop = () => {};
        const { api, calls } = recordingApi({}, listener);
        const { out } = await run(api, ["msg", "send-file", "t1", pdf, "--listen"]);
        assert.deepEqual(listener.startOpts, { retryOnClose: false });
        assert.deepEqual(calls, []);
        assert.deepEqual(out, [["err", "  ✗ Zalo live connection closed (code 1006)"]]);
    });
});

/** A listener that connects on start and answers each requestOldMessages with the next page. */
function historyListener(pages, { failWith = null } = {}) {
    const l = new EventEmitter();
    l.requests = [];
    l.stopped = 0;
    l.start = (opts) => {
        l.startOpts = opts;
        setImmediate(() => (failWith ? l.emit("error", failWith) : l.emit("connected")));
    };
    l.stop = () => {
        l.stopped++;
    };
    l.requestOldMessages = (type, lastId) => {
        l.requests.push([type, lastId]);
        const page = pages.shift();
        if (page !== undefined) setImmediate(() => l.emit("old_messages", page));
    };
    return l;
}

const m = (threadId, uidFrom, msgId, ts, content, extra = {}) => ({
    threadId,
    data: {
        uidFrom,
        msgId,
        ts: String(ts),
        content,
        dName: extra.dName,
        msgType: extra.msgType,
        actionId: extra.actionId,
    },
});

describe("msg history", () => {
    it("pages by actionId, filters to the thread, sorts by time and prints JSON", async () => {
        const pages = [
            [
                m("T", "A", "1", 300, "third", { actionId: "a1", dName: "An" }),
                m("OTHER", "B", "2", 100, "skip"),
                m("X", "T", "3", 200, "from T as sender", { actionId: "a3" }),
            ],
            [m("T", "A", "4", 50, { title: "Pic" }, { msgType: "chat.photo", actionId: "a4" })],
            [],
        ];
        const listener = historyListener(pages);
        const { api } = recordingApi({}, listener);
        const { out, exits } = await run(api, ["--json", "msg", "history", "T", "-n", "3"]);
        assert.deepEqual(listener.startOpts, { retryOnClose: false });
        assert.deepEqual(listener.requests, [
            [0, null],
            [0, "a3"],
        ]);
        const res = JSON.parse(out[0][1]);
        assert.equal(res.threadId, "T");
        assert.equal(res.threadType, "dm");
        assert.equal(res.count, 3);
        assert.equal(res.complete, true);
        assert.deepEqual(
            res.messages.map((x) => [x.msgId, x.timestamp, x.type, x.senderName]),
            [
                ["4", 50, "chat.photo", null],
                ["3", 200, "text", null],
                ["1", 300, "text", "An"],
            ],
        );
        assert.deepEqual(Object.keys(res.messages[0]), [
            "msgId",
            "threadId",
            "senderId",
            "senderName",
            "text",
            "timestamp",
            "type",
        ]);
        assert.equal(typeof res.messages[0].text, "string");
        assert.equal(listener.stopped, 1);
        assert.deepEqual(exits, [0]);
        assert.equal(listener.listenerCount("old_messages"), 0);
    });

    it("stops at the limit and when the next id repeats", async () => {
        const pages = [
            [m("T", "A", "1", 1, "a", { actionId: "z" }), m("T", "A", "2", 2, "b", { actionId: "z" })],
            [m("T", "A", "3", 3, "c", { actionId: "z" })],
        ];
        const listener = historyListener(pages);
        const { api } = recordingApi({}, listener);
        const { out } = await run(api, ["--json", "msg", "history", "T", "-n", "1"]);
        assert.equal(JSON.parse(out[0][1]).count, 1);
        assert.equal(JSON.parse(out[0][1]).threadType, "dm");
        assert.equal(listener.requests.length, 1);

        const l2 = historyListener([
            [m("T", "A", "1", 1, "a", { actionId: "z" })],
            [m("T", "A", "2", 2, "b", { actionId: "z" })],
            [m("T", "A", "9", 9, "never")],
        ]);
        const r2 = await run(recordingApi({}, l2).api, ["--json", "msg", "history", "T"]);
        assert.deepEqual(l2.requests, [
            [0, null],
            [0, "z"],
        ]);
        assert.equal(JSON.parse(r2.out[0][1]).count, 2);
    });

    it("no answer from Zalo is an error, not an empty chat", async () => {
        const listener = historyListener([]);
        const { api } = recordingApi({}, listener);
        const { out, exits } = await run(api, ["--json", "msg", "history", "T", "--timeout", "20"]);
        assert.match(out[0][1], /✗ History fetch failed: Zalo sent no old messages in time/);
        assert.equal(listener.listenerCount("old_messages"), 0);
        assert.deepEqual(exits, [1]);
    });

    it("a replay that stops short is filled from the saved history and says so", async () => {
        const file = join(HOME, ".zalo-agent-cli", "history.jsonl");
        mkdirSync(join(HOME, ".zalo-agent-cli"), { recursive: true });
        const old = { msgId: "0", threadId: "T", threadType: "dm", senderId: "A", text: "old", type: "text" };
        writeFileSync(file, JSON.stringify({ ...old, timestamp: 10 }) + "\n");
        try {
            const listener = historyListener([[m("T", "A", "1", 300, "new", { actionId: "a1" })]]);
            const { api } = recordingApi({}, listener);
            const { out } = await run(api, ["--json", "msg", "history", "T", "--timeout", "20"]);
            const res = JSON.parse(out[0][1]);
            assert.deepEqual(
                res.messages.map((x) => x.text),
                ["old", "new"],
            );
            assert.equal(res.complete, false);
            assert.match(res.note, /did not answer in time/);
        } finally {
            rmSync(file);
        }
    });

    it("a group is read without opening a WebSocket", async () => {
        const listener = historyListener([]);
        const page = { groupMsgs: [m("7", "A", "1", 300, "hi", { dName: "An" })], hasMore: 0 };
        const { api, calls } = recordingApi({ getCloudMessage: page }, listener);
        const { out, exits } = await run(api, ["--json", "msg", "history", "7", "-t", "1", "-n", "1"]);
        const res = JSON.parse(out[0][1]);
        assert.equal(listener.startOpts, undefined);
        assert.equal(calls[0][0], "getCloudMessage");
        assert.deepEqual([res.threadType, res.complete, res.messages[0].text], ["group", true, "hi"]);
        assert.deepEqual(exits, [0]);
    });

    it("a limit that is no count is refused", async () => {
        const { out, exits } = await run(recordingApi().api, ["msg", "history", "T", "-n", "many"]);
        assert.match(out[0][1], /--limit must be a whole number/);
        assert.deepEqual(exits, [1]);
    });

    it("human mode: big-limit warning, header and one line per message", async () => {
        const listener = historyListener([[m("T", "A", "1", 5000, "x".repeat(250), { dName: "" })], []]);
        const { api } = recordingApi({}, listener);
        const { out } = await run(api, ["msg", "history", "T", "-n", "101"]);
        assert.deepEqual(out[0], [
            "err",
            "  ● Warning: fetching up to 101 messages. Large history may use significant memory and bandwidth.",
        ]);
        assert.deepEqual(out[1], ["err", "  ✓ 1 message(s) from T"]);
        assert.match(out[2][1], /older messages may be missing/);
        assert.deepEqual(out[3], ["out", `  [${new Date(5000).toLocaleString()}] A: ${"x".repeat(200)}`]);
    });

    it("missing (or zero) timestamp and name show as ?", async () => {
        const listener = historyListener([[{ threadId: "T", data: { msgId: "1", content: "hey", ts: "0" } }], []]);
        const { out } = await run(recordingApi({}, listener).api, ["msg", "history", "T"]);
        assert.deepEqual(out[2], ["out", "  [?] ?: hey"]);
    });

    it("a listener error is reported and exits 1", async () => {
        const listener = historyListener([], { failWith: new Error("ws down") });
        const { api } = recordingApi({}, listener);
        const { out, exits } = await run(api, ["--json", "msg", "history", "T"]);
        assert.deepEqual(out, [["err", "  ✗ History fetch failed: ws down"]]);
        assert.deepEqual(exits, [1]);
    });
});

describe("quick-msg", () => {
    it("add/update/remove call the API with the right shapes and print a line", async () => {
        const { api, calls } = recordingApi();
        const a = await run(api, ["quick-msg", "add", "hi", "Hello there"]);
        const b = await run(api, ["quick-msg", "update", "7", "hi", "Hey"]);
        const c = await run(api, ["quick-msg", "remove", "1", "2"]);
        assert.deepEqual(calls, [
            ["addQuickMessage", { keyword: "hi", title: "Hello there" }],
            ["updateQuickMessage", { keyword: "hi", title: "Hey" }, 7],
            ["removeQuickMessage", [1, 2]],
        ]);
        assert.deepEqual(a.out, [["err", '  ✓ Quick message added: "hi" → "Hello there"']]);
        assert.deepEqual(b.out, [["err", "  ✓ Quick message 7 updated"]]);
        assert.deepEqual(c.out, [["err", "  ✓ Removed 2 quick message(s)"]]);
    });

    it("list prints JSON even without --json, and failures carry a prefix", async () => {
        const { api } = recordingApi({ getQuickMessageList: { items: [1] } });
        const { out } = await run(api, ["quick-msg", "list"]);
        assert.deepEqual(JSON.parse(out[0][1]), { items: [1] });
        const bad = recordingApi({
            getQuickMessageList: () => {
                throw new Error("no");
            },
        });
        const r = await run(bad.api, ["quick-msg", "list"]);
        assert.deepEqual(r.out, [["err", "  ✗ Get quick messages failed: no"]]);
    });
});
