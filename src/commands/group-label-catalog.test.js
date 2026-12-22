/**
 * Behaviour lock for the `group`, `label` and `catalog` commands in HUMAN mode (the contract snapshot only runs
 * them with --json against an empty fake), plus the data-shaping paths: batched group listing with a failed
 * batch, the accent-insensitive --query filter, chat history normalisation, the settings flags and error texts.
 *
 * Each scenario runs the real command against a scripted fake Zalo API and compares what was called and printed
 * with the record in EXPECTED (taken from the code before the rewrite). RECORD=1 prints a fresh record instead.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Command } from "commander";

process.env.TZ = "UTC";
// Some commands read the saved history: a throwaway home folder, set before any src module loads.
process.env.HOME = mkdtempSync(join(tmpdir(), "nz-glc-"));
process.env.USERPROFILE = process.env.HOME;

const { __setSessionForTests, clearSession } = await import("../core/zalo-client.js");
const { registerGroupCommands } = await import("./group.js");
const { registerLabelCommands } = await import("./label.js");
const { registerCatalogCommands } = await import("./catalog.js");

const manyIds = Array.from({ length: 53 }, (_, i) => String(1000 + i));

/** Canned answers by zca-js method name; anything not listed returns {}. */
const RICH = {
    getAllGroups: () => ({ gridVerMap: Object.fromEntries(manyIds.map((id) => [id, "1"])) }),
    getGroupInfo: (ids) => {
        const list = Array.isArray(ids) ? ids : [ids];
        if (list.includes("1050")) throw new Error("batch down");
        const map = {};
        for (const id of list) {
            map[id] = {
                name: id === "1001" ? "Đội Bán Hàng" : id === "1002" ? "Dien dan" : id === "1003" ? "" : `G${id}`,
                totalMember: id === "1003" ? 0 : Number(id) % 7,
                memberIds: { a1: 1, b2: 1 },
            };
        }
        return { gridInfoMap: map };
    },
    getCloudMessage: () => ({
        hasMore: 1,
        groupMsgs: [
            {
                isSelf: true,
                data: {
                    msgId: "m1",
                    cliMsgId: "c1",
                    uidFrom: "u1",
                    idTo: "g1",
                    msgType: "webchat",
                    content: "hello there ".repeat(10),
                    ts: "1767225600000",
                    mentions: [{ uid: "u2" }],
                    quote: { ownerId: "u3", msg: "q", globalMsgId: "gm", extra: 1 },
                },
            },
            {
                data: {
                    msgId: "m2",
                    uidFrom: "u2",
                    idTo: "g1",
                    msgType: "chat.photo",
                    content: { href: "x" },
                    ts: 1767229200000,
                },
            },
            { data: { msgId: "m3", uidFrom: "u4", content: { a: 1 }, ts: "1767232800000" } },
        ],
    }),
    getGroupMembersInfo: () => ({ profiles: { u1: { displayName: "An" }, u2: { zaloName: "Binh" }, u3: {} } }),
    getPendingGroupMembers: () => ({ users: [{ uid: "p1", dpn: "Chi" }, { uid: "p2" }] }),
    enableGroupLink: () => ({ link: "https://zalo.me/g/abc" }),
    getGroupLinkDetail: () => ({ enabled: 1, link: "https://zalo.me/g/abc", expiration_date: 1767225600000 }),
    getGroupBlockedMember: () => ({
        has_more: 1,
        blocked_members: [{ id: "b1", dName: "Dung" }, { id: "b2", zaloName: "Em" }, { id: "b3" }],
    }),
    getGroupInviteBoxList: () => ({
        total: 3,
        invitations: [{ groupInfo: { groupId: "g9", name: "Nhom" }, inviterInfo: { dName: "Giang" } }, {}],
    }),
    getListBoard: () => ({ items: [], count: 0 }),
};

function fakeApi(calls, mode) {
    return new Proxy(
        {},
        {
            get(_t, prop) {
                if (prop === "then" || typeof prop === "symbol") return undefined;
                return async (...args) => {
                    calls.push([prop, ...args.map((a) => (typeof a === "function" ? "<fn>" : a))]);
                    if (mode === "throw") throw new Error("boom");
                    if (mode === "empty") return null;
                    const fn = RICH[prop];
                    return fn ? fn(...args) : {};
                };
            },
        },
    );
}

async function run(argv, mode = "rich") {
    const program = new Command();
    program.name("naota-zalo").option("--json", "json").exitOverride();
    registerGroupCommands(program);
    registerLabelCommands(program);
    registerCatalogCommands(program);
    const calls = [];
    __setSessionForTests(fakeApi(calls, mode), "999");
    const out = [];
    const orig = { log: console.log, error: console.error };
    console.log = (...a) => out.push("O " + a.map(String).join(" "));
    console.error = (...a) => out.push("E " + a.map(String).join(" "));
    const RealDate = globalThis.Date;
    globalThis.Date = class extends RealDate {
        constructor(...a) {
            super(...(a.length ? a : [1767225600000]));
        }
        static now() {
            return 1767225600000;
        }
    };
    try {
        await program.parseAsync(["node", "naota-zalo", ...argv]);
    } finally {
        globalThis.Date = RealDate;
        console.log = orig.log;
        console.error = orig.error;
        clearSession();
    }
    // colour codes are stripped so chalk settings do not matter
    return { calls: JSON.parse(JSON.stringify(calls)), out: out.map((s) => s.replace(/\x1b\[[0-9;]*m/g, "")) };
}

const SCENARIOS = {
    "group list": ["group", "list"],
    "group list query": ["group", "list", "-q", "doi BAN"],
    "group list query d": ["group", "list", "--query", "Đien"],
    "group list json": ["--json", "group", "list", "-q", "g10"],
    "group list empty": ["group", "list"],
    "group create": ["group", "create", "Team", "u1", "u2"],
    "group info": ["group", "info", "g1"],
    "group history": ["group", "history", "g1", "-n", "3"],
    "group history json": ["--json", "group", "history", "g1", "-n", "3"],
    "group members": ["group", "members", "1001"],
    "group add-member": ["group", "add-member", "g1", "u1", "u2"],
    "group remove-member": ["group", "remove-member", "g1", "u1"],
    "group rename": ["group", "rename", "g1", "New"],
    "group avatar": ["group", "avatar", "g1", "pic.png"],
    "group add-admin": ["group", "add-admin", "g1", "u1"],
    "group remove-admin": ["group", "remove-admin", "g1", "u1"],
    "group transfer-owner": ["group", "transfer-owner", "g1", "u7"],
    "group block-member": ["group", "block-member", "g1", "u1"],
    "group unblock-member": ["group", "unblock-member", "g1", "u1"],
    "group upgrade-community": ["group", "upgrade-community", "g1"],
    "group leave": ["group", "leave", "g1"],
    "group join": ["group", "join", "https://zalo.me/g/x"],
    "group members-info": ["group", "members-info", "u1", "u2"],
    "group settings none": ["group", "settings", "g1"],
    "group settings some": ["group", "settings", "g1", "--block-name", "--no-sign-admin", "--join-appr", "--lock-msg"],
    "group settings all": [
        "group",
        "settings",
        "g1",
        "--block-name",
        "--sign-admin",
        "--msg-history",
        "--join-appr",
        "--lock-post",
        "--lock-poll",
        "--lock-msg",
        "--lock-view-member",
    ],
    "group pending": ["group", "pending", "g1"],
    "group approve": ["group", "approve", "g1", "u1", "u2"],
    "group reject-member": ["group", "reject-member", "g1", "u1"],
    "group enable-link": ["group", "enable-link", "g1"],
    "group disable-link": ["group", "disable-link", "g1"],
    "group link-info": ["group", "link-info", "g1"],
    "group blocked": ["group", "blocked", "g1", "-c", "10", "-p", "2"],
    "group blocked default": ["group", "blocked", "g1"],
    "group note-create": ["group", "note-create", "g1", "Title"],
    "group note-create pin": ["group", "note-create", "g1", "Title", "--pin"],
    "group note-edit": ["group", "note-edit", "g1", "n1", "T"],
    "group note-edit pin": ["group", "note-edit", "g1", "n1", "T", "--pin"],
    "group note-edit unpin": ["group", "note-edit", "g1", "n1", "T", "--unpin"],
    "group note-edit both": ["group", "note-edit", "g1", "n1", "T", "--unpin", "--pin"],
    "group note-list": ["group", "note-list", "g1", "-t", "note", "-c", "5", "--max-pages", "2"],
    "group invite-boxes": ["group", "invite-boxes"],
    "group join-invite": ["group", "join-invite", "g1"],
    "group delete-invite": ["group", "delete-invite", "g1", "g2"],
    "group delete-invite block": ["group", "delete-invite", "g1", "--block"],
    "group invite-to": ["group", "invite-to", "u1", "g1", "g2"],
    "group disperse": ["group", "disperse", "g1"],
    "label list": ["label", "list"],
    "label update": ["label", "update", '{"labelData":[],"version":2}'],
    "label update bad": ["label", "update", "{nope"],
    "catalog list": ["catalog", "list"],
    "catalog list opts": ["catalog", "list", "-l", "5", "-p", "3"],
    "catalog create": ["catalog", "create", "Shoes"],
    "catalog rename": ["catalog", "rename", "c1", "Hats"],
    "catalog delete": ["catalog", "delete", "c1"],
    "catalog products": ["catalog", "products", "c1"],
    "catalog products opts": ["catalog", "products", "c1", "--limit", "7", "--page", "1"],
    "catalog add-product": ["catalog", "add-product", "c1", "Tee", "100", "Nice"],
    "catalog add-product photos": ["catalog", "add-product", "c1", "Tee", "100", "Nice", "--photos", "a", "b"],
    "catalog update-product": ["catalog", "update-product", "c1", "p1", "Tee", "120", "Nicer"],
    "catalog update-product photos": ["catalog", "update-product", "c1", "p1", "Tee", "120", "N", "--photos", "z"],
    "catalog delete-product": ["catalog", "delete-product", "c1", "p1", "p2"],
    "catalog upload-photo": ["catalog", "upload-photo", "photo.jpg"],
};

function modeFor(name) {
    return name === "group list empty" ? "empty" : "rich";
}

// Paths are made machine-independent: the working folder and the path separator are masked.
function mask(v) {
    const here = JSON.stringify(process.cwd() + sep).slice(1, -1);
    return JSON.parse(JSON.stringify(v).split(here).join("<CWD>/"));
}

async function recordAll() {
    const rec = {};
    for (const [name, argv] of Object.entries(SCENARIOS)) {
        rec[name] = mask(await run(argv, modeFor(name)));
        if (!name.includes(" json") && !name.endsWith(" bad")) {
            rec[name + " [throw]"] = mask(await run(argv, "throw"));
        }
    }
    return rec;
}

const EXPECTED = {
    "group list": {
        calls: [
            ["getAllGroups"],
            [
                "getGroupInfo",
                [
                    "1000",
                    "1001",
                    "1002",
                    "1003",
                    "1004",
                    "1005",
                    "1006",
                    "1007",
                    "1008",
                    "1009",
                    "1010",
                    "1011",
                    "1012",
                    "1013",
                    "1014",
                    "1015",
                    "1016",
                    "1017",
                    "1018",
                    "1019",
                    "1020",
                    "1021",
                    "1022",
                    "1023",
                    "1024",
                    "1025",
                    "1026",
                    "1027",
                    "1028",
                    "1029",
                    "1030",
                    "1031",
                    "1032",
                    "1033",
                    "1034",
                    "1035",
                    "1036",
                    "1037",
                    "1038",
                    "1039",
                    "1040",
                    "1041",
                    "1042",
                    "1043",
                    "1044",
                    "1045",
                    "1046",
                    "1047",
                    "1048",
                    "1049",
                ],
            ],
            ["getGroupInfo", ["1050", "1051", "1052"]],
        ],
        out: [
            "E   ● 53 group(s) (53 total)",
            "O ",
            "O   THREAD_ID               MEMBERS  NAME",
            "O   -----------------------------------------------------------------",
            "O   1000                        6    G1000",
            "O   1001                        0    Đội Bán Hàng",
            "O   1002                        1    Dien dan",
            "O   1003                        0    ?",
            "O   1004                        3    G1004",
            "O   1005                        4    G1005",
            "O   1006                        5    G1006",
            "O   1007                        6    G1007",
            "O   1008                        0    G1008",
            "O   1009                        1    G1009",
            "O   1010                        2    G1010",
            "O   1011                        3    G1011",
            "O   1012                        4    G1012",
            "O   1013                        5    G1013",
            "O   1014                        6    G1014",
            "O   1015                        0    G1015",
            "O   1016                        1    G1016",
            "O   1017                        2    G1017",
            "O   1018                        3    G1018",
            "O   1019                        4    G1019",
            "O   1020                        5    G1020",
            "O   1021                        6    G1021",
            "O   1022                        0    G1022",
            "O   1023                        1    G1023",
            "O   1024                        2    G1024",
            "O   1025                        3    G1025",
            "O   1026                        4    G1026",
            "O   1027                        5    G1027",
            "O   1028                        6    G1028",
            "O   1029                        0    G1029",
            "O   1030                        1    G1030",
            "O   1031                        2    G1031",
            "O   1032                        3    G1032",
            "O   1033                        4    G1033",
            "O   1034                        5    G1034",
            "O   1035                        6    G1035",
            "O   1036                        0    G1036",
            "O   1037                        1    G1037",
            "O   1038                        2    G1038",
            "O   1039                        3    G1039",
            "O   1040                        4    G1040",
            "O   1041                        5    G1041",
            "O   1042                        6    G1042",
            "O   1043                        0    G1043",
            "O   1044                        1    G1044",
            "O   1045                        2    G1045",
            "O   1046                        3    G1046",
            "O   1047                        4    G1047",
            "O   1048                        5    G1048",
            "O   1049                        6    G1049",
            "O   1050                        0    ?",
            "O   1051                        0    ?",
            "O   1052                        0    ?",
        ],
    },
    "group list [throw]": {
        calls: [["getAllGroups"]],
        out: ["E   ✗ boom"],
    },
    "group list query": {
        calls: [
            ["getAllGroups"],
            [
                "getGroupInfo",
                [
                    "1000",
                    "1001",
                    "1002",
                    "1003",
                    "1004",
                    "1005",
                    "1006",
                    "1007",
                    "1008",
                    "1009",
                    "1010",
                    "1011",
                    "1012",
                    "1013",
                    "1014",
                    "1015",
                    "1016",
                    "1017",
                    "1018",
                    "1019",
                    "1020",
                    "1021",
                    "1022",
                    "1023",
                    "1024",
                    "1025",
                    "1026",
                    "1027",
                    "1028",
                    "1029",
                    "1030",
                    "1031",
                    "1032",
                    "1033",
                    "1034",
                    "1035",
                    "1036",
                    "1037",
                    "1038",
                    "1039",
                    "1040",
                    "1041",
                    "1042",
                    "1043",
                    "1044",
                    "1045",
                    "1046",
                    "1047",
                    "1048",
                    "1049",
                ],
            ],
            ["getGroupInfo", ["1050", "1051", "1052"]],
        ],
        out: [
            'E   ● 1 group(s) matching "doi BAN" (53 total)',
            "O ",
            "O   THREAD_ID               MEMBERS  NAME",
            "O   -----------------------------------------------------------------",
            "O   1001                        0    Đội Bán Hàng",
        ],
    },
    "group list query [throw]": {
        calls: [["getAllGroups"]],
        out: ["E   ✗ boom"],
    },
    "group list query d": {
        calls: [
            ["getAllGroups"],
            [
                "getGroupInfo",
                [
                    "1000",
                    "1001",
                    "1002",
                    "1003",
                    "1004",
                    "1005",
                    "1006",
                    "1007",
                    "1008",
                    "1009",
                    "1010",
                    "1011",
                    "1012",
                    "1013",
                    "1014",
                    "1015",
                    "1016",
                    "1017",
                    "1018",
                    "1019",
                    "1020",
                    "1021",
                    "1022",
                    "1023",
                    "1024",
                    "1025",
                    "1026",
                    "1027",
                    "1028",
                    "1029",
                    "1030",
                    "1031",
                    "1032",
                    "1033",
                    "1034",
                    "1035",
                    "1036",
                    "1037",
                    "1038",
                    "1039",
                    "1040",
                    "1041",
                    "1042",
                    "1043",
                    "1044",
                    "1045",
                    "1046",
                    "1047",
                    "1048",
                    "1049",
                ],
            ],
            ["getGroupInfo", ["1050", "1051", "1052"]],
        ],
        out: [
            'E   ● 1 group(s) matching "Đien" (53 total)',
            "O ",
            "O   THREAD_ID               MEMBERS  NAME",
            "O   -----------------------------------------------------------------",
            "O   1002                        1    Dien dan",
        ],
    },
    "group list query d [throw]": {
        calls: [["getAllGroups"]],
        out: ["E   ✗ boom"],
    },
    "group list json": {
        calls: [
            ["getAllGroups"],
            [
                "getGroupInfo",
                [
                    "1000",
                    "1001",
                    "1002",
                    "1003",
                    "1004",
                    "1005",
                    "1006",
                    "1007",
                    "1008",
                    "1009",
                    "1010",
                    "1011",
                    "1012",
                    "1013",
                    "1014",
                    "1015",
                    "1016",
                    "1017",
                    "1018",
                    "1019",
                    "1020",
                    "1021",
                    "1022",
                    "1023",
                    "1024",
                    "1025",
                    "1026",
                    "1027",
                    "1028",
                    "1029",
                    "1030",
                    "1031",
                    "1032",
                    "1033",
                    "1034",
                    "1035",
                    "1036",
                    "1037",
                    "1038",
                    "1039",
                    "1040",
                    "1041",
                    "1042",
                    "1043",
                    "1044",
                    "1045",
                    "1046",
                    "1047",
                    "1048",
                    "1049",
                ],
            ],
            ["getGroupInfo", ["1050", "1051", "1052"]],
        ],
        out: [
            'O [\n  {\n    "threadId": "1000",\n    "name": "G1000",\n    "memberCount": 6\n  },\n  {\n    "threadId": "1004",\n    "name": "G1004",\n    "memberCount": 3\n  },\n  {\n    "threadId": "1005",\n    "name": "G1005",\n    "memberCount": 4\n  },\n  {\n    "threadId": "1006",\n    "name": "G1006",\n    "memberCount": 5\n  },\n  {\n    "threadId": "1007",\n    "name": "G1007",\n    "memberCount": 6\n  },\n  {\n    "threadId": "1008",\n    "name": "G1008",\n    "memberCount": 0\n  },\n  {\n    "threadId": "1009",\n    "name": "G1009",\n    "memberCount": 1\n  },\n  {\n    "threadId": "1010",\n    "name": "G1010",\n    "memberCount": 2\n  },\n  {\n    "threadId": "1011",\n    "name": "G1011",\n    "memberCount": 3\n  },\n  {\n    "threadId": "1012",\n    "name": "G1012",\n    "memberCount": 4\n  },\n  {\n    "threadId": "1013",\n    "name": "G1013",\n    "memberCount": 5\n  },\n  {\n    "threadId": "1014",\n    "name": "G1014",\n    "memberCount": 6\n  },\n  {\n    "threadId": "1015",\n    "name": "G1015",\n    "memberCount": 0\n  },\n  {\n    "threadId": "1016",\n    "name": "G1016",\n    "memberCount": 1\n  },\n  {\n    "threadId": "1017",\n    "name": "G1017",\n    "memberCount": 2\n  },\n  {\n    "threadId": "1018",\n    "name": "G1018",\n    "memberCount": 3\n  },\n  {\n    "threadId": "1019",\n    "name": "G1019",\n    "memberCount": 4\n  },\n  {\n    "threadId": "1020",\n    "name": "G1020",\n    "memberCount": 5\n  },\n  {\n    "threadId": "1021",\n    "name": "G1021",\n    "memberCount": 6\n  },\n  {\n    "threadId": "1022",\n    "name": "G1022",\n    "memberCount": 0\n  },\n  {\n    "threadId": "1023",\n    "name": "G1023",\n    "memberCount": 1\n  },\n  {\n    "threadId": "1024",\n    "name": "G1024",\n    "memberCount": 2\n  },\n  {\n    "threadId": "1025",\n    "name": "G1025",\n    "memberCount": 3\n  },\n  {\n    "threadId": "1026",\n    "name": "G1026",\n    "memberCount": 4\n  },\n  {\n    "threadId": "1027",\n    "name": "G1027",\n    "memberCount": 5\n  },\n  {\n    "threadId": "1028",\n    "name": "G1028",\n    "memberCount": 6\n  },\n  {\n    "threadId": "1029",\n    "name": "G1029",\n    "memberCount": 0\n  },\n  {\n    "threadId": "1030",\n    "name": "G1030",\n    "memberCount": 1\n  },\n  {\n    "threadId": "1031",\n    "name": "G1031",\n    "memberCount": 2\n  },\n  {\n    "threadId": "1032",\n    "name": "G1032",\n    "memberCount": 3\n  },\n  {\n    "threadId": "1033",\n    "name": "G1033",\n    "memberCount": 4\n  },\n  {\n    "threadId": "1034",\n    "name": "G1034",\n    "memberCount": 5\n  },\n  {\n    "threadId": "1035",\n    "name": "G1035",\n    "memberCount": 6\n  },\n  {\n    "threadId": "1036",\n    "name": "G1036",\n    "memberCount": 0\n  },\n  {\n    "threadId": "1037",\n    "name": "G1037",\n    "memberCount": 1\n  },\n  {\n    "threadId": "1038",\n    "name": "G1038",\n    "memberCount": 2\n  },\n  {\n    "threadId": "1039",\n    "name": "G1039",\n    "memberCount": 3\n  },\n  {\n    "threadId": "1040",\n    "name": "G1040",\n    "memberCount": 4\n  },\n  {\n    "threadId": "1041",\n    "name": "G1041",\n    "memberCount": 5\n  },\n  {\n    "threadId": "1042",\n    "name": "G1042",\n    "memberCount": 6\n  },\n  {\n    "threadId": "1043",\n    "name": "G1043",\n    "memberCount": 0\n  },\n  {\n    "threadId": "1044",\n    "name": "G1044",\n    "memberCount": 1\n  },\n  {\n    "threadId": "1045",\n    "name": "G1045",\n    "memberCount": 2\n  },\n  {\n    "threadId": "1046",\n    "name": "G1046",\n    "memberCount": 3\n  },\n  {\n    "threadId": "1047",\n    "name": "G1047",\n    "memberCount": 4\n  },\n  {\n    "threadId": "1048",\n    "name": "G1048",\n    "memberCount": 5\n  },\n  {\n    "threadId": "1049",\n    "name": "G1049",\n    "memberCount": 6\n  }\n]',
        ],
    },
    "group list empty": {
        calls: [["getAllGroups"]],
        out: ["E   ● No groups found."],
    },
    "group list empty [throw]": {
        calls: [["getAllGroups"]],
        out: ["E   ✗ boom"],
    },
    "group create": {
        calls: [
            [
                "createGroup",
                {
                    members: ["u1", "u2"],
                    name: "Team",
                },
            ],
        ],
        out: ['E   ✓ Group "Team" created'],
    },
    "group create [throw]": {
        calls: [
            [
                "createGroup",
                {
                    members: ["u1", "u2"],
                    name: "Team",
                },
            ],
        ],
        out: ["E   ✗ boom"],
    },
    "group info": {
        calls: [["getGroupInfo", "g1"]],
        out: [
            'O {\n  "gridInfoMap": {\n    "g1": {\n      "name": "Gg1",\n      "totalMember": null,\n      "memberIds": {\n        "a1": 1,\n        "b2": 1\n      }\n    }\n  }\n}',
        ],
    },
    "group info [throw]": {
        calls: [["getGroupInfo", "g1"]],
        out: ["E   ✗ boom"],
    },
    "group history": {
        calls: [["getCloudMessage", "g1", null, {}]],
        out: [
            "E   ● 3 message(s) in group g1",
            "E   ● (more messages available)",
            "O ",
            "O   12:00:00 AM → u1: hello there hello there hello there hello there hello there hello there hello th",
            "O   1:00:00 AM ← u2: [chat.photo]",
            "O   2:00:00 AM ← u4: [attachment]",
        ],
    },
    "group history [throw]": {
        calls: [["getCloudMessage", "g1", null, {}]],
        out: [
            "E   ✗ Get history failed: Zalo refused (boom), and no message of this group is saved on this machine yet",
        ],
    },
    "group history json": {
        calls: [["getCloudMessage", "g1", null, {}]],
        out: [
            'O {\n  "groupId": "g1",\n  "count": 3,\n  "hasMore": true,\n  "complete": true,\n  "source": "zalo",\n  "messages": [\n    {\n      "msgId": "m1",\n      "cliMsgId": "c1",\n      "fromUid": "u1",\n      "groupId": "g1",\n      "msgType": "webchat",\n      "content": "hello there hello there hello there hello there hello there hello there hello there hello there hello there hello there ",\n      "timestamp": 1767225600000,\n      "isoTime": "2026-01-01T00:00:00.000Z",\n      "isSelf": true,\n      "mentions": [\n        {\n          "uid": "u2"\n        }\n      ],\n      "quote": {\n        "ownerId": "u3",\n        "msg": "q",\n        "msgId": "gm"\n      }\n    },\n    {\n      "msgId": "m2",\n      "fromUid": "u2",\n      "groupId": "g1",\n      "msgType": "chat.photo",\n      "content": {\n        "href": "x"\n      },\n      "timestamp": 1767229200000,\n      "isoTime": "2026-01-01T01:00:00.000Z",\n      "isSelf": false\n    },\n    {\n      "msgId": "m3",\n      "fromUid": "u4",\n      "content": {\n        "a": 1\n      },\n      "timestamp": 1767232800000,\n      "isoTime": "2026-01-01T02:00:00.000Z",\n      "isSelf": false\n    }\n  ]\n}',
        ],
    },
    "group members": {
        calls: [["getGroupInfo", "1001"]],
        out: ["E   ● 2 members", "O   a1", "O   b2"],
    },
    "group members [throw]": {
        calls: [["getGroupInfo", "1001"]],
        out: ["E   ✗ boom"],
    },
    "group add-member": {
        calls: [["addUserToGroup", ["u1", "u2"], "g1"]],
        out: ["E   ✓ Member(s) added"],
    },
    "group add-member [throw]": {
        calls: [["addUserToGroup", ["u1", "u2"], "g1"]],
        out: ["E   ✗ boom"],
    },
    "group remove-member": {
        calls: [["removeUserFromGroup", ["u1"], "g1"]],
        out: ["E   ✓ Member(s) removed"],
    },
    "group remove-member [throw]": {
        calls: [["removeUserFromGroup", ["u1"], "g1"]],
        out: ["E   ✗ boom"],
    },
    "group rename": {
        calls: [["changeGroupName", "New", "g1"]],
        out: ['E   ✓ Group renamed to "New"'],
    },
    "group rename [throw]": {
        calls: [["changeGroupName", "New", "g1"]],
        out: ["E   ✗ boom"],
    },
    "group avatar": {
        calls: [["changeGroupAvatar", "<CWD>/pic.png", "g1"]],
        out: ["E   ✓ Group avatar changed"],
    },
    "group avatar [throw]": {
        calls: [["changeGroupAvatar", "<CWD>/pic.png", "g1"]],
        out: ["E   ✗ Change avatar failed: boom"],
    },
    "group add-admin": {
        calls: [["addGroupDeputy", ["u1"], "g1"]],
        out: ["E   ✓ Admin(s) added"],
    },
    "group add-admin [throw]": {
        calls: [["addGroupDeputy", ["u1"], "g1"]],
        out: ["E   ✗ Add admin failed: boom"],
    },
    "group remove-admin": {
        calls: [["removeGroupDeputy", ["u1"], "g1"]],
        out: ["E   ✓ Admin(s) removed"],
    },
    "group remove-admin [throw]": {
        calls: [["removeGroupDeputy", ["u1"], "g1"]],
        out: ["E   ✗ Remove admin failed: boom"],
    },
    "group transfer-owner": {
        calls: [["changeGroupOwner", "u7", "g1"]],
        out: ["E   ✓ Ownership transferred to u7"],
    },
    "group transfer-owner [throw]": {
        calls: [["changeGroupOwner", "u7", "g1"]],
        out: ["E   ✗ Transfer owner failed: boom"],
    },
    "group block-member": {
        calls: [["addGroupBlockedMember", ["u1"], "g1"]],
        out: ["E   ✓ Member(s) blocked"],
    },
    "group block-member [throw]": {
        calls: [["addGroupBlockedMember", ["u1"], "g1"]],
        out: ["E   ✗ Block member failed: boom"],
    },
    "group unblock-member": {
        calls: [["removeGroupBlockedMember", ["u1"], "g1"]],
        out: ["E   ✓ Member(s) unblocked"],
    },
    "group unblock-member [throw]": {
        calls: [["removeGroupBlockedMember", ["u1"], "g1"]],
        out: ["E   ✗ Unblock member failed: boom"],
    },
    "group upgrade-community": {
        calls: [["upgradeGroupToCommunity", "g1"]],
        out: ["E   ✓ Group upgraded to community"],
    },
    "group upgrade-community [throw]": {
        calls: [["upgradeGroupToCommunity", "g1"]],
        out: ["E   ✗ Upgrade failed: boom"],
    },
    "group leave": {
        calls: [["leaveGroup", "g1"]],
        out: ["E   ✓ Left group"],
    },
    "group leave [throw]": {
        calls: [["leaveGroup", "g1"]],
        out: ["E   ✗ boom"],
    },
    "group join": {
        calls: [["joinGroupLink", "https://zalo.me/g/x"]],
        out: ["E   ✓ Joined group"],
    },
    "group join [throw]": {
        calls: [["joinGroupLink", "https://zalo.me/g/x"]],
        out: ["E   ✗ boom"],
    },
    "group members-info": {
        calls: [["getGroupMembersInfo", ["u1", "u2"]]],
        out: ["E   ● 3 member(s) info", "O   u1  An", "O   u2  Binh", "O   u3  ?"],
    },
    "group members-info [throw]": {
        calls: [["getGroupMembersInfo", ["u1", "u2"]]],
        out: ["E   ✗ Get members info failed: boom"],
    },
    "group settings none": {
        calls: [
            [
                "updateGroupSettings",
                {
                    blockName: false,
                    signAdminMsg: false,
                    enableMsgHistory: false,
                    joinAppr: false,
                    lockCreatePost: false,
                    lockCreatePoll: false,
                    lockSendMsg: false,
                    lockViewMember: false,
                },
                "g1",
            ],
        ],
        out: ["E   ✓ Group settings updated for g1"],
    },
    "group settings none [throw]": {
        calls: [
            [
                "updateGroupSettings",
                {
                    blockName: false,
                    signAdminMsg: false,
                    enableMsgHistory: false,
                    joinAppr: false,
                    lockCreatePost: false,
                    lockCreatePoll: false,
                    lockSendMsg: false,
                    lockViewMember: false,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Update settings failed: boom"],
    },
    "group settings some": {
        calls: [
            [
                "updateGroupSettings",
                {
                    blockName: true,
                    signAdminMsg: false,
                    enableMsgHistory: false,
                    joinAppr: true,
                    lockCreatePost: false,
                    lockCreatePoll: false,
                    lockSendMsg: true,
                    lockViewMember: false,
                },
                "g1",
            ],
        ],
        out: ["E   ✓ Group settings updated for g1"],
    },
    "group settings some [throw]": {
        calls: [
            [
                "updateGroupSettings",
                {
                    blockName: true,
                    signAdminMsg: false,
                    enableMsgHistory: false,
                    joinAppr: true,
                    lockCreatePost: false,
                    lockCreatePoll: false,
                    lockSendMsg: true,
                    lockViewMember: false,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Update settings failed: boom"],
    },
    "group settings all": {
        calls: [
            [
                "updateGroupSettings",
                {
                    blockName: true,
                    signAdminMsg: true,
                    enableMsgHistory: true,
                    joinAppr: true,
                    lockCreatePost: true,
                    lockCreatePoll: true,
                    lockSendMsg: true,
                    lockViewMember: true,
                },
                "g1",
            ],
        ],
        out: ["E   ✓ Group settings updated for g1"],
    },
    "group settings all [throw]": {
        calls: [
            [
                "updateGroupSettings",
                {
                    blockName: true,
                    signAdminMsg: true,
                    enableMsgHistory: true,
                    joinAppr: true,
                    lockCreatePost: true,
                    lockCreatePoll: true,
                    lockSendMsg: true,
                    lockViewMember: true,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Update settings failed: boom"],
    },
    "group pending": {
        calls: [["getPendingGroupMembers", "g1"]],
        out: ["E   ● 2 pending member(s)", "O   p1  Chi", "O   p2  ?"],
    },
    "group pending [throw]": {
        calls: [["getPendingGroupMembers", "g1"]],
        out: ["E   ✗ Get pending members failed: boom"],
    },
    "group approve": {
        calls: [
            [
                "reviewPendingMemberRequest",
                {
                    members: ["u1", "u2"],
                    isApprove: true,
                },
                "g1",
            ],
        ],
        out: ["E   ✓ Approved 2 member(s)"],
    },
    "group approve [throw]": {
        calls: [
            [
                "reviewPendingMemberRequest",
                {
                    members: ["u1", "u2"],
                    isApprove: true,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Approve members failed: boom"],
    },
    "group reject-member": {
        calls: [
            [
                "reviewPendingMemberRequest",
                {
                    members: ["u1"],
                    isApprove: false,
                },
                "g1",
            ],
        ],
        out: ["E   ✓ Rejected 1 member(s)"],
    },
    "group reject-member [throw]": {
        calls: [
            [
                "reviewPendingMemberRequest",
                {
                    members: ["u1"],
                    isApprove: false,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Reject members failed: boom"],
    },
    "group enable-link": {
        calls: [["enableGroupLink", "g1"]],
        out: ["E   ✓ Group link enabled", "E   ● Link: https://zalo.me/g/abc"],
    },
    "group enable-link [throw]": {
        calls: [["enableGroupLink", "g1"]],
        out: ["E   ✗ Enable link failed: boom"],
    },
    "group disable-link": {
        calls: [["disableGroupLink", "g1"]],
        out: ["E   ✓ Group link disabled"],
    },
    "group disable-link [throw]": {
        calls: [["disableGroupLink", "g1"]],
        out: ["E   ✗ Disable link failed: boom"],
    },
    "group link-info": {
        calls: [["getGroupLinkDetail", "g1"]],
        out: ["E   ● Enabled: yes", "E   ● Link: https://zalo.me/g/abc", "E   ● Expires: 2026-01-01T00:00:00.000Z"],
    },
    "group link-info [throw]": {
        calls: [["getGroupLinkDetail", "g1"]],
        out: ["E   ✗ Get link info failed: boom"],
    },
    "group blocked": {
        calls: [
            [
                "getGroupBlockedMember",
                {
                    page: 2,
                    count: 10,
                },
                "g1",
            ],
        ],
        out: ["E   ● 3 blocked member(s)", "O   b1  Dung", "O   b2  Em", "O   b3  ?", "E   ● (more pages available)"],
    },
    "group blocked [throw]": {
        calls: [
            [
                "getGroupBlockedMember",
                {
                    page: 2,
                    count: 10,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Get blocked members failed: boom"],
    },
    "group blocked default": {
        calls: [
            [
                "getGroupBlockedMember",
                {
                    page: 1,
                    count: 50,
                },
                "g1",
            ],
        ],
        out: ["E   ● 3 blocked member(s)", "O   b1  Dung", "O   b2  Em", "O   b3  ?", "E   ● (more pages available)"],
    },
    "group blocked default [throw]": {
        calls: [
            [
                "getGroupBlockedMember",
                {
                    page: 1,
                    count: 50,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Get blocked members failed: boom"],
    },
    "group note-create": {
        calls: [
            [
                "createNote",
                {
                    title: "Title",
                    pinAct: false,
                },
                "g1",
            ],
        ],
        out: ["E   ✓ Note created in group g1"],
    },
    "group note-create [throw]": {
        calls: [
            [
                "createNote",
                {
                    title: "Title",
                    pinAct: false,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Create note failed: boom"],
    },
    "group note-create pin": {
        calls: [
            [
                "createNote",
                {
                    title: "Title",
                    pinAct: true,
                },
                "g1",
            ],
        ],
        out: ["E   ✓ Note created in group g1"],
    },
    "group note-create pin [throw]": {
        calls: [
            [
                "createNote",
                {
                    title: "Title",
                    pinAct: true,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ Create note failed: boom"],
    },
    "group note-edit": {
        calls: [
            [
                "naotaEditNote",
                {
                    groupId: "g1",
                    noteId: "n1",
                    title: "T",
                    pinAct: 0,
                },
            ],
        ],
        out: ["E   ✓ Note n1 updated"],
    },
    "group note-edit [throw]": {
        calls: [
            [
                "naotaEditNote",
                {
                    groupId: "g1",
                    noteId: "n1",
                    title: "T",
                    pinAct: 0,
                },
            ],
        ],
        out: ["E   ✗ Edit note failed: boom"],
    },
    "group note-edit pin": {
        calls: [
            [
                "naotaEditNote",
                {
                    groupId: "g1",
                    noteId: "n1",
                    title: "T",
                    pinAct: 1,
                },
            ],
        ],
        out: ["E   ✓ Note n1 updated, pinned"],
    },
    "group note-edit pin [throw]": {
        calls: [
            [
                "naotaEditNote",
                {
                    groupId: "g1",
                    noteId: "n1",
                    title: "T",
                    pinAct: 1,
                },
            ],
        ],
        out: ["E   ✗ Edit note failed: boom"],
    },
    "group note-edit unpin": {
        calls: [
            [
                "naotaEditNote",
                {
                    groupId: "g1",
                    noteId: "n1",
                    title: "T",
                    pinAct: 2,
                },
            ],
        ],
        out: ["E   ✓ Note n1 updated, unpinned"],
    },
    "group note-edit unpin [throw]": {
        calls: [
            [
                "naotaEditNote",
                {
                    groupId: "g1",
                    noteId: "n1",
                    title: "T",
                    pinAct: 2,
                },
            ],
        ],
        out: ["E   ✗ Edit note failed: boom"],
    },
    "group note-edit both": {
        calls: [],
        out: ["E   ✗ Edit note failed: choose one of --pin, --unpin or --keep-pin"],
    },
    "group note-edit both [throw]": {
        calls: [],
        out: ["E   ✗ Edit note failed: choose one of --pin, --unpin or --keep-pin"],
    },
    "group note-list": {
        calls: [
            [
                "getListBoard",
                {
                    page: 1,
                    count: 5,
                },
                "g1",
            ],
        ],
        out: ["E   ● 0 item(s) on the board of group g1"],
    },
    "group note-list [throw]": {
        calls: [
            [
                "getListBoard",
                {
                    page: 1,
                    count: 5,
                },
                "g1",
            ],
        ],
        out: ["E   ✗ List notes failed: boom"],
    },
    "group invite-boxes": {
        calls: [["getGroupInviteBoxList"]],
        out: ["E   ● 2 invitation(s) (total: 3)", 'O   g9  "Nhom" from Giang', 'O   ?  "?" from ?'],
    },
    "group invite-boxes [throw]": {
        calls: [["getGroupInviteBoxList"]],
        out: ["E   ✗ Get invite boxes failed: boom"],
    },
    "group join-invite": {
        calls: [["joinGroupInviteBox", "g1"]],
        out: ["E   ✓ Joined group g1 via invitation"],
    },
    "group join-invite [throw]": {
        calls: [["joinGroupInviteBox", "g1"]],
        out: ["E   ✗ Join invite failed: boom"],
    },
    "group delete-invite": {
        calls: [["deleteGroupInviteBox", ["g1", "g2"], false]],
        out: ["E   ✓ Deleted 2 invitation(s)"],
    },
    "group delete-invite [throw]": {
        calls: [["deleteGroupInviteBox", ["g1", "g2"], false]],
        out: ["E   ✗ Delete invite failed: boom"],
    },
    "group delete-invite block": {
        calls: [["deleteGroupInviteBox", ["g1"], true]],
        out: ["E   ✓ Deleted 1 invitation(s) (blocked future)"],
    },
    "group delete-invite block [throw]": {
        calls: [["deleteGroupInviteBox", ["g1"], true]],
        out: ["E   ✗ Delete invite failed: boom"],
    },
    "group invite-to": {
        calls: [["inviteUserToGroups", "u1", ["g1", "g2"]]],
        out: ["E   ✓ Invited u1 to 2 group(s)"],
    },
    "group invite-to [throw]": {
        calls: [["inviteUserToGroups", "u1", ["g1", "g2"]]],
        out: ["E   ✗ Invite to groups failed: boom"],
    },
    "group disperse": {
        calls: [["disperseGroup", "g1"]],
        out: ["E   ✓ Group g1 dispersed"],
    },
    "group disperse [throw]": {
        calls: [["disperseGroup", "g1"]],
        out: ["E   ✗ Disperse group failed: boom"],
    },
    "label list": {
        calls: [["getLabels"]],
        out: ["O {}"],
    },
    "label list [throw]": {
        calls: [["getLabels"]],
        out: ["E   ✗ Get labels failed: boom"],
    },
    "label update": {
        calls: [
            [
                "updateLabels",
                {
                    labelData: [],
                    version: 2,
                },
            ],
        ],
        out: ["E   ✓ Labels updated"],
    },
    "label update [throw]": {
        calls: [
            [
                "updateLabels",
                {
                    labelData: [],
                    version: 2,
                },
            ],
        ],
        out: ["E   ✗ Update labels failed: boom"],
    },
    "label update bad": {
        calls: [],
        out: ["E   ✗ Invalid JSON: Expected property name or '}' in JSON at position 1 (line 1 column 2)"],
    },
    "catalog list": {
        calls: [
            [
                "getCatalogList",
                {
                    limit: 20,
                    page: 0,
                },
            ],
        ],
        out: ["O {}"],
    },
    "catalog list [throw]": {
        calls: [
            [
                "getCatalogList",
                {
                    limit: 20,
                    page: 0,
                },
            ],
        ],
        out: ["E   ✗ Get catalogs failed: boom"],
    },
    "catalog list opts": {
        calls: [
            [
                "getCatalogList",
                {
                    limit: 5,
                    page: 3,
                },
            ],
        ],
        out: ["O {}"],
    },
    "catalog list opts [throw]": {
        calls: [
            [
                "getCatalogList",
                {
                    limit: 5,
                    page: 3,
                },
            ],
        ],
        out: ["E   ✗ Get catalogs failed: boom"],
    },
    "catalog create": {
        calls: [["createCatalog", "Shoes"]],
        out: ['E   ✓ Catalog "Shoes" created'],
    },
    "catalog create [throw]": {
        calls: [["createCatalog", "Shoes"]],
        out: ["E   ✗ Create catalog failed: boom"],
    },
    "catalog rename": {
        calls: [
            [
                "updateCatalog",
                {
                    catalogId: "c1",
                    catalogName: "Hats",
                },
            ],
        ],
        out: ['E   ✓ Catalog renamed to "Hats"'],
    },
    "catalog rename [throw]": {
        calls: [
            [
                "updateCatalog",
                {
                    catalogId: "c1",
                    catalogName: "Hats",
                },
            ],
        ],
        out: ["E   ✗ Rename catalog failed: boom"],
    },
    "catalog delete": {
        calls: [["deleteCatalog", "c1"]],
        out: ["E   ✓ Catalog c1 deleted"],
    },
    "catalog delete [throw]": {
        calls: [["deleteCatalog", "c1"]],
        out: ["E   ✗ Delete catalog failed: boom"],
    },
    "catalog products": {
        calls: [
            [
                "getProductCatalogList",
                {
                    catalogId: "c1",
                    limit: 100,
                    page: 0,
                },
            ],
        ],
        out: ["O {}"],
    },
    "catalog products [throw]": {
        calls: [
            [
                "getProductCatalogList",
                {
                    catalogId: "c1",
                    limit: 100,
                    page: 0,
                },
            ],
        ],
        out: ["E   ✗ Get products failed: boom"],
    },
    "catalog products opts": {
        calls: [
            [
                "getProductCatalogList",
                {
                    catalogId: "c1",
                    limit: 7,
                    page: 1,
                },
            ],
        ],
        out: ["O {}"],
    },
    "catalog products opts [throw]": {
        calls: [
            [
                "getProductCatalogList",
                {
                    catalogId: "c1",
                    limit: 7,
                    page: 1,
                },
            ],
        ],
        out: ["E   ✗ Get products failed: boom"],
    },
    "catalog add-product": {
        calls: [
            [
                "createProductCatalog",
                {
                    catalogId: "c1",
                    productName: "Tee",
                    price: "100",
                    description: "Nice",
                },
            ],
        ],
        out: ['E   ✓ Product "Tee" added to catalog'],
    },
    "catalog add-product [throw]": {
        calls: [
            [
                "createProductCatalog",
                {
                    catalogId: "c1",
                    productName: "Tee",
                    price: "100",
                    description: "Nice",
                },
            ],
        ],
        out: ["E   ✗ Add product failed: boom"],
    },
    "catalog add-product photos": {
        calls: [
            [
                "createProductCatalog",
                {
                    catalogId: "c1",
                    productName: "Tee",
                    price: "100",
                    description: "Nice",
                    product_photos: ["a", "b"],
                },
            ],
        ],
        out: ['E   ✓ Product "Tee" added to catalog'],
    },
    "catalog add-product photos [throw]": {
        calls: [
            [
                "createProductCatalog",
                {
                    catalogId: "c1",
                    productName: "Tee",
                    price: "100",
                    description: "Nice",
                    product_photos: ["a", "b"],
                },
            ],
        ],
        out: ["E   ✗ Add product failed: boom"],
    },
    "catalog update-product": {
        calls: [
            [
                "updateProductCatalog",
                {
                    catalogId: "c1",
                    productId: "p1",
                    productName: "Tee",
                    price: "120",
                    description: "Nicer",
                    createTime: 1767225600000,
                },
            ],
        ],
        out: ["E   ✓ Product p1 updated"],
    },
    "catalog update-product [throw]": {
        calls: [
            [
                "updateProductCatalog",
                {
                    catalogId: "c1",
                    productId: "p1",
                    productName: "Tee",
                    price: "120",
                    description: "Nicer",
                    createTime: 1767225600000,
                },
            ],
        ],
        out: ["E   ✗ Update product failed: boom"],
    },
    "catalog update-product photos": {
        calls: [
            [
                "updateProductCatalog",
                {
                    catalogId: "c1",
                    productId: "p1",
                    productName: "Tee",
                    price: "120",
                    description: "N",
                    createTime: 1767225600000,
                    product_photos: ["z"],
                },
            ],
        ],
        out: ["E   ✓ Product p1 updated"],
    },
    "catalog update-product photos [throw]": {
        calls: [
            [
                "updateProductCatalog",
                {
                    catalogId: "c1",
                    productId: "p1",
                    productName: "Tee",
                    price: "120",
                    description: "N",
                    createTime: 1767225600000,
                    product_photos: ["z"],
                },
            ],
        ],
        out: ["E   ✗ Update product failed: boom"],
    },
    "catalog delete-product": {
        calls: [
            [
                "deleteProductCatalog",
                {
                    catalogId: "c1",
                    productIds: ["p1", "p2"],
                },
            ],
        ],
        out: ["E   ✓ Deleted 2 product(s)"],
    },
    "catalog delete-product [throw]": {
        calls: [
            [
                "deleteProductCatalog",
                {
                    catalogId: "c1",
                    productIds: ["p1", "p2"],
                },
            ],
        ],
        out: ["E   ✗ Delete product failed: boom"],
    },
    "catalog upload-photo": {
        calls: [
            [
                "uploadProductPhoto",
                {
                    file: "<CWD>/photo.jpg",
                },
            ],
        ],
        out: ["E   ● Photo uploaded. Use the URL with: catalog add-product --photos <url>"],
    },
    "catalog upload-photo [throw]": {
        calls: [
            [
                "uploadProductPhoto",
                {
                    file: "<CWD>/photo.jpg",
                },
            ],
        ],
        out: ["E   ✗ Upload photo failed: boom"],
    },
};

// Node 22 adds " (line 1 column 2)" to JSON.parse errors, Node 20 does not: compare without it.
const sameOnEveryNode = (v) => JSON.parse(JSON.stringify(v ?? null).replace(/ \(line \d+ column \d+\)/g, ""));
if (process.env.RECORD === "1") {
    const rec = await recordAll();
    process.stdout.write(JSON.stringify(rec, null, 1));
} else {
    test("group/label/catalog behave exactly as recorded", async () => {
        const rec = await recordAll();
        for (const name of Object.keys(EXPECTED))
            assert.deepEqual(sameOnEveryNode(rec[name]), sameOnEveryNode(EXPECTED[name]), name);
        assert.deepEqual(Object.keys(rec).sort(), Object.keys(EXPECTED).sort());
    });
}
