/**
 * Human-mode (no --json) behaviour of the profile, conv and reminder commands.
 * The contract snapshot only runs commands with --json against an empty fake, so the readable output,
 * the validation messages and the calls made with realistic data are pinned here instead.
 * Expected values live in human-output.snap.json (recorded once from the pre-rewrite code).
 * Set UPDATE_SNAP=1 to re-record. No network, no real ~/.zalo-agent-cli: the API is a scripted fake.
 */
process.env.TZ = "UTC";

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";

// `conv delete` reads the saved history, so the home folder is a throwaway one before any src module loads.
const HOME = mkdtempSync(join(tmpdir(), "nz-human-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
mkdirSync(join(HOME, ".zalo-agent-cli"));
const saved = (over) => ({ msgId: "m1", cliMsgId: "c1", threadId: "t1", threadType: "dm", senderId: "u1", ...over });
writeFileSync(
    join(HOME, ".zalo-agent-cli", "history.jsonl"),
    [
        saved({ timestamp: 1000 }),
        saved({ msgId: "m2", cliMsgId: "c2", timestamp: 2000 }),
        saved({ msgId: "g1", cliMsgId: "gc1", threadType: "group", threadId: "g9", timestamp: 3000 }),
    ]
        .map((m) => JSON.stringify(m) + "\n")
        .join(""),
);

const { __setSessionForTests, clearSession } = await import("../core/zalo-client.js");
const { registerProfileCommands } = await import("./profile.js");
const { registerConvCommands } = await import("./conv.js");
const { registerReminderCommands } = await import("./reminder.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const SNAP = join(HERE, "human-output.snap.json");
const NOW = 1767225600000; // 2026-01-01T00:00:00Z

function scriptedApi(replies, failing, calls) {
    return new Proxy(
        {},
        {
            get(_t, name) {
                if (name === "then" || typeof name === "symbol") return undefined;
                return async (...args) => {
                    calls.push([name, ...args]);
                    if (failing.includes(name)) throw new Error(`${name} exploded`);
                    const r = replies[name];
                    return typeof r === "function" ? r(...args) : r;
                };
            },
        },
    );
}

async function run(argv, replies = {}, failing = []) {
    const program = new Command();
    program.name("naota-zalo").option("--json", "json").exitOverride();
    registerProfileCommands(program);
    registerConvCommands(program);
    registerReminderCommands(program);
    const calls = [];
    __setSessionForTests(scriptedApi(replies, failing, calls), "999");
    const out = [];
    const saved = { log: console.log, error: console.error };
    console.log = (...a) => out.push(["out", a.map(String).join(" ")]);
    console.error = (...a) => out.push(["err", a.map(String).join(" ")]);
    const RealDate = globalThis.Date;
    globalThis.Date = class extends RealDate {
        constructor(...a) {
            super(...(a.length ? a : [NOW]));
        }
        static now() {
            return NOW;
        }
    };
    try {
        await program.parseAsync(["node", "naota-zalo", ...argv]);
    } finally {
        globalThis.Date = RealDate;
        Object.assign(console, saved);
        clearSession();
    }
    // Colour codes go; the working folder becomes <CWD> and the rest of that path uses "/" on every OS.
    const cwd = process.cwd();
    const cleanText = (s) => {
        const plain = s.replace(/\x1b\[[0-9;]*m/g, "");
        if (!plain.startsWith(cwd)) return plain;
        return "<CWD>" + plain.slice(cwd.length).replace(/\\/g, "/");
    };
    const clean = (v) => {
        if (typeof v === "string") return cleanText(v);
        if (Array.isArray(v)) return v.map(clean);
        if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
        return v;
    };
    return { calls: clean(JSON.parse(JSON.stringify(calls))), out: clean(out) };
}

const profileInfo = {
    profile: {
        displayName: "Vuong",
        userId: "u1",
        phoneNumber: "0900",
        gender: 1,
        sdob: "05/04/1990",
        status: "hello",
        avatar: "http://a",
    },
};

const CASES = {
    "profile me": [["profile", "me"], { fetchAccountInfo: profileInfo }],
    "profile me empty": [["profile", "me"], { fetchAccountInfo: { profile: { gender: 0 } } }],
    "profile me fails": [["profile", "me"], {}, ["fetchAccountInfo"]],
    "profile avatar": [["profile", "avatar", "pic.jpg"], { changeAccountAvatar: { ok: 1 } }],
    "profile avatar fails": [["profile", "avatar", "pic.jpg"], {}, ["changeAccountAvatar"]],
    "profile bio view": [["profile", "bio"], { fetchAccountInfo: profileInfo }],
    "profile bio view empty": [["profile", "bio"], { fetchAccountInfo: {} }],
    "profile bio set ok": [["profile", "bio", "new"], { fetchAccountInfo: { profile: { status: "new" } } }],
    "profile bio set lag": [["profile", "bio", "new"], { fetchAccountInfo: { profile: { status: "old" } } }],
    "profile bio set json": [["--json", "profile", "bio", "new"], { fetchAccountInfo: {} }],
    "profile bio fails": [["profile", "bio", "x"], {}, ["updateProfileBio"]],
    "profile update none": [["profile", "update"], {}],
    "profile update name": [["profile", "update", "-n", "Moi"], { fetchAccountInfo: profileInfo, updateProfile: {} }],
    "profile update gender0": [["profile", "update", "-g", "0"], { fetchAccountInfo: {}, updateProfile: {} }],
    "profile update dob bad sdob": [
        ["profile", "update", "-d", "1999-01-02"],
        { fetchAccountInfo: { profile: { sdob: "1990", zaloName: "Z", gender: 1 } }, updateProfile: {} },
    ],
    "profile update fails": [["profile", "update", "-n", "a"], { fetchAccountInfo: {} }, ["updateProfile"]],
    "profile settings": [
        ["profile", "settings"],
        {
            getSettings: {
                show_online_status: true,
                display_seen_status: false,
                view_birthday: 2,
                receive_message: 1,
                accept_stranger_call: 9,
                add_friend_via_phone: 1,
            },
        },
    ],
    "profile settings fails": [["profile", "settings"], {}, ["getSettings"]],
    "profile avatars": [["profile", "avatars"], { getAvatarList: { photos: [] } }],
    "profile avatars opts": [["profile", "avatars", "-c", "10", "-p", "2"], { getAvatarList: {} }],
    "profile avatars fails": [["profile", "avatars"], {}, ["getAvatarList"]],
    "profile full-avatar": [["profile", "full-avatar", "f1"], { getFullAvatar: { avatar: "http://big" } }],
    "profile full-avatar none": [["profile", "full-avatar", "f1"], { getFullAvatar: null }],
    "profile full-avatar fails": [["profile", "full-avatar", "f1"], {}, ["getFullAvatar"]],
    "profile avatar-url": [["profile", "avatar-url", "a", "b"], { getAvatarUrlProfile: { a: 1 } }],
    "profile avatar-url fails": [["profile", "avatar-url", "a"], {}, ["getAvatarUrlProfile"]],
    "profile delete-avatar": [["profile", "delete-avatar", "p1", "p2"], { deleteAvatar: {} }],
    "profile delete-avatar fails": [["profile", "delete-avatar", "p1"], {}, ["deleteAvatar"]],
    "profile reuse-avatar": [["profile", "reuse-avatar", "p1"], { reuseAvatar: {} }],
    "profile reuse-avatar fails": [["profile", "reuse-avatar", "p1"], {}, ["reuseAvatar"]],
    "profile set ok": [["profile", "set", "accept-call", "4"], { updateSettings: {} }],
    "profile set unknown": [["profile", "set", "nope", "1"], {}],
    "profile set bad value": [["profile", "set", "receive-msg", "0"], {}],
    "profile set fails": [["profile", "set", "recommend", "1"], {}, ["updateSettings"]],

    "conv recent": [
        ["conv", "recent", "-n", "2"],
        {
            getAllFriends: [
                { userId: "a", displayName: "A", lastActionTime: 100 },
                { userId: "b", zaloName: "B", lastActionTime: 300 },
                { userId: "c", lastActionTime: 200 },
                { userId: "d", lastActionTime: 0 },
            ],
            getAllGroups: { gridVerMap: { g1: 1, g2: 1, g3: 1 } },
            getGroupInfo: { gridInfoMap: { g1: { name: "G1", totalMember: 5 }, g2: {} } },
        },
    ],
    "conv recent json": [
        ["--json", "conv", "recent"],
        { getAllFriends: { not: "array" }, getAllGroups: {}, getGroupInfo: {} },
    ],
    "conv recent empty": [["conv", "recent"], { getAllFriends: [], getAllGroups: { gridVerMap: {} } }],
    "conv recent groups batch fails": [
        ["conv", "recent", "--groups-only"],
        { getAllGroups: { gridVerMap: { g1: 1 } } },
        ["getGroupInfo"],
    ],
    "conv recent many groups": [
        ["conv", "recent", "--groups-only", "-n", "120"],
        {
            getAllGroups: { gridVerMap: Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`g${i}`, 1])) },
            getGroupInfo: (ids) => ({
                gridInfoMap: { [ids[0]]: { name: `first of ${ids.length}`, totalMember: ids.length } },
            }),
        },
    ],
    "conv recent friends-only": [["conv", "recent", "--friends-only"], { getAllFriends: [] }],
    "conv recent fails": [["conv", "recent"], {}, ["getAllFriends"]],
    "conv pinned": [["conv", "pinned"], { getPinConversations: { conversations: ["x"] } }],
    "conv pinned fails": [["conv", "pinned"], {}, ["getPinConversations"]],
    "conv archived": [["conv", "archived"], { getArchivedChatList: [] }],
    "conv archived fails": [["conv", "archived"], {}, ["getArchivedChatList"]],
    "conv mute": [["conv", "mute", "t1"], { setMute: {} }],
    "conv mute opts": [["conv", "mute", "t1", "-t", "1", "-d", "3600"], { setMute: {} }],
    "conv mute fails": [["conv", "mute", "t1"], {}, ["setMute"]],
    "conv unmute": [["conv", "unmute", "t1", "-t", "1"], { setMute: {} }],
    "conv unmute fails": [["conv", "unmute", "t1"], {}, ["setMute"]],
    "conv read": [["conv", "read", "t1"], { sendSeenEvent: {} }],
    "conv read fails": [["conv", "read", "t1"], {}, ["sendSeenEvent"]],
    "conv unread": [["conv", "unread", "t1", "-t", "1"], { addUnreadMark: {} }],
    "conv unread fails": [["conv", "unread", "t1"], {}, ["addUnreadMark"]],
    "conv hidden": [["conv", "hidden"], { getHiddenConversations: { pin: "x" } }],
    "conv hidden fails": [["conv", "hidden"], {}, ["getHiddenConversations"]],
    "conv hide": [["conv", "hide", "a", "b", "-t", "1"], { setHiddenConversations: {} }],
    "conv hide fails": [["conv", "hide", "a"], {}, ["setHiddenConversations"]],
    "conv unhide": [["conv", "unhide", "a"], { setHiddenConversations: {} }],
    "conv unhide fails": [["conv", "unhide", "a"], {}, ["setHiddenConversations"]],
    "conv hidden-pin": [["conv", "hidden-pin", "1234"], { updateHiddenConversPin: {} }],
    "conv hidden-pin fails": [["conv", "hidden-pin", "1234"], {}, ["updateHiddenConversPin"]],
    "conv hidden-pin-reset": [["conv", "hidden-pin-reset"], { resetHiddenConversPin: {} }],
    "conv hidden-pin-reset fails": [["conv", "hidden-pin-reset"], {}, ["resetHiddenConversPin"]],
    "conv auto-delete-status": [["conv", "auto-delete-status"], { getAutoDeleteChat: { a: 1 } }],
    "conv auto-delete-status fails": [["conv", "auto-delete-status"], {}, ["getAutoDeleteChat"]],
    "conv auto-delete 7d": [["conv", "auto-delete", "t1", "7d", "-t", "1"], { updateAutoDeleteChat: {} }],
    "conv auto-delete off": [["conv", "auto-delete", "t1", "off"], { updateAutoDeleteChat: {} }],
    "conv auto-delete bad": [["conv", "auto-delete", "t1", "2d"], {}],
    "conv auto-delete fails": [["conv", "auto-delete", "t1", "1d"], {}, ["updateAutoDeleteChat"]],
    "conv delete": [["conv", "delete", "g9", "-t", "1"], { deleteChat: { ok: true } }],
    "conv delete json": [["--json", "conv", "delete", "t1"], { deleteChat: { ok: true } }],
    "conv delete fails": [["conv", "delete", "t1"], {}, ["deleteChat"]],

    "reminder create default": [["reminder", "create", "t1", "Hop"], { createReminder: { reminderId: "r1" } }],
    "reminder create full": [
        [
            "reminder",
            "create",
            "t1",
            "Hop",
            "-t",
            "1",
            "--time",
            "2026-03-04 05:06",
            "--emoji",
            "X",
            "--repeat",
            "weekly",
        ],
        { createReminder: { id: "r2" } },
    ],
    "reminder create iso": [
        ["reminder", "create", "t1", "Hop", "--time", "2026-03-04T05:06:00Z"],
        { createReminder: {} },
    ],
    "reminder create bad repeat": [["reminder", "create", "t1", "Hop", "--repeat", "yearly"], {}],
    "reminder create bad time": [["reminder", "create", "t1", "Hop", "--time", "soon"], {}],
    "reminder create fails": [["reminder", "create", "t1", "Hop"], {}, ["createReminder"]],
    "reminder list": [
        ["reminder", "list", "t1", "-t", "1", "-n", "5"],
        {
            getListReminder: [
                { reminderId: "r1", params: { title: "A" }, startTime: NOW, repeat: 1, emoji: "E" },
                { id: "r2", startTime: NOW + 60000, repeat: 7 },
                {},
            ],
        },
    ],
    "reminder list empty": [["reminder", "list", "t1"], { getListReminder: { not: "array" } }],
    "reminder list swallowed": [["reminder", "list", "t1"], {}, ["getListReminder"]],
    "reminder list json": [["--json", "reminder", "list", "t1"], { getListReminder: [{ id: 1 }] }],
    "reminder info": [
        ["reminder", "info", "r1"],
        {
            getReminder: {
                id: "r9",
                emoji: "E",
                params: { title: "T" },
                createTime: NOW,
                startTime: NOW,
                repeat: 3,
                creatorId: "c1",
                responseMem: { acceptMember: 2, rejectMember: 1 },
            },
        },
    ],
    "reminder info sparse": [["reminder", "info", "r1"], { getReminder: {} }],
    "reminder info fails": [["reminder", "info", "r1"], {}, ["getReminder"]],
    "reminder responses": [
        ["reminder", "responses", "r1"],
        { getReminderResponses: { acceptMember: ["a", "b"], rejectMember: ["c"] } },
    ],
    "reminder responses empty": [["reminder", "responses", "r1"], { getReminderResponses: {} }],
    "reminder responses fails": [["reminder", "responses", "r1"], {}, ["getReminderResponses"]],
    "reminder edit min": [["reminder", "edit", "r1", "t1", "New"], { editReminder: {} }],
    "reminder edit full": [
        [
            "reminder",
            "edit",
            "r1",
            "t1",
            "New",
            "-t",
            "1",
            "--time",
            "2026-05-06 07:08",
            "--emoji",
            "E",
            "--repeat",
            "none",
        ],
        { editReminder: {} },
    ],
    "reminder edit bad time": [["reminder", "edit", "r1", "t1", "New", "--time", "x"], {}],
    "reminder edit bad repeat": [["reminder", "edit", "r1", "t1", "New", "--repeat", "x"], {}],
    "reminder edit fails": [["reminder", "edit", "r1", "t1", "New"], {}, ["editReminder"]],
    "reminder remove": [["reminder", "remove", "r1", "t1", "-t", "1"], { removeReminder: {} }],
    "reminder remove fails": [["reminder", "remove", "r1", "t1"], {}, ["removeReminder"]],
};

async function recordAll() {
    const got = {};
    for (const [name, [argv, replies, failing]] of Object.entries(CASES)) {
        got[name] = await run(argv, replies, failing);
    }
    return got;
}

test("profile/conv/reminder human output, validation and API calls match the recording", async () => {
    const got = await recordAll();
    if (process.env.UPDATE_SNAP === "1" || !existsSync(SNAP)) {
        writeFileSync(SNAP, JSON.stringify(got, null, 2) + "\n");
    }
    const want = JSON.parse(readFileSync(SNAP, "utf8"));
    for (const name of Object.keys(want)) {
        assert.deepEqual(got[name], want[name], name);
    }
    assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort());
});

test("not logged in: every command reports the session error", async () => {
    const program = new Command();
    program.name("naota-zalo").option("--json", "json").exitOverride();
    registerConvCommands(program);
    clearSession();
    const lines = [];
    const saved = console.error;
    console.error = (...a) => lines.push(a.join(" "));
    try {
        await program.parseAsync(["node", "naota-zalo", "conv", "delete", "t1"]);
    } finally {
        console.error = saved;
    }
    assert.match(lines.join("\n"), /Not logged in/);
});
