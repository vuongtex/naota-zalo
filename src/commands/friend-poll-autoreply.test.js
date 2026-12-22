/**
 * Characterization of the `friend`, `auto-reply` and `poll` command groups in human (non --json) mode
 * and on their error paths, which the contract snapshot does not exercise. Each case drives the real
 * commander tree against a scripted fake Zalo API and compares what was called and printed.
 * Run with RECORD=1 to print fresh results instead of comparing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import { registerFriendCommands } from "./friend.js";
import { registerAutoReplyCommands } from "./auto-reply.js";
import { registerPollCommands } from "./poll.js";
import { __setSessionForTests, clearSession } from "../core/zalo-client.js";

const boom = (message, code) => {
    const e = new Error(message);
    if (code !== undefined) e.code = code;
    throw e;
};

// [label, argv, { method: value | (…args) => value }]
const CASES = [
    [
        "friend list obj",
        ["friend", "list"],
        { getAllFriends: { changed_profiles: { a: { displayName: "A" }, b: { zaloName: "B" }, c: {} } } },
    ],
    ["friend list fail", ["friend", "list"], { getAllFriends: () => boom("nope") }],
    ["friend list json", ["--json", "friend", "list"], { getAllFriends: [{ userId: "1" }] }],
    ["friend online", ["friend", "online"], { getFriendOnlines: { onlines: [1] } }],
    ["friend online fail", ["friend", "online"], { getFriendOnlines: () => boom("x") }],
    [
        "friend search hit",
        ["friend", "search", "an"],
        {
            getAllFriends: [
                { userId: "1", displayName: "Lan" },
                { userId: "2", zaloName: "ANH" },
                { userId: "3", displayName: "Bo" },
            ],
        },
    ],
    ["friend search miss", ["friend", "search", "zz"], { getAllFriends: [{ userId: "1", displayName: "Lan" }] }],
    ["friend search nonarray", ["friend", "search", "zz"], { getAllFriends: { a: 1 } }],
    [
        "friend search json",
        ["--json", "friend", "search", "la"],
        { getAllFriends: [{ userId: "1", displayName: "Lan" }] },
    ],
    ["friend search fail", ["friend", "search", "a"], { getAllFriends: () => boom("bad") }],
    ["friend find null", ["friend", "find", "84901"], { findUser: null }],
    ["friend find null json", ["--json", "friend", "find", "84901"], { findUser: {} }],
    ["friend find uid", ["friend", "find", "84901"], { findUser: { uid: "7", displayName: "Hoa" } }],
    ["friend find data", ["friend", "find", "84901"], { findUser: { data: { uid: "8", zalo_name: "zn" } } }],
    [
        "friend find data2",
        ["friend", "find", "84901"],
        { findUser: { data: { uid: "8", display_name: "dn", zaloName: "Z" } } },
    ],
    ["friend find json", ["--json", "friend", "find", "84901"], { findUser: { uid: "7" } }],
    ["friend find fail", ["friend", "find", "84901"], { findUser: () => boom("net") }],
    [
        "friend info",
        ["friend", "info", "5"],
        { getUserInfo: { changed_profiles: { 5: { zaloName: "N", phoneNumber: "84", avatar: "u" } } } },
    ],
    ["friend info empty", ["friend", "info", "5"], { getUserInfo: {} }],
    ["friend info fail", ["friend", "info", "5"], { getUserInfo: () => boom("e") }],
    ["friend add", ["friend", "add", "5", "-m", "hi"], { sendFriendRequest: { ok: 1 } }],
    ["friend add default", ["friend", "add", "5"], { sendFriendRequest: { ok: 1 } }],
    ["friend add 225", ["friend", "add", "5"], { sendFriendRequest: () => boom("Already (225)") }],
    ["friend add 215", ["friend", "add", "5"], { sendFriendRequest: () => boom("x", 215) }],
    ["friend add 222", ["friend", "add", "5"], { sendFriendRequest: () => boom("x", "222") }],
    ["friend add -1", ["friend", "add", "5"], { sendFriendRequest: () => boom("bad (-1)") }],
    ["friend add other", ["friend", "add", "5"], { sendFriendRequest: () => boom("weird (999)") }],
    ["friend add nocode", ["friend", "add", "5"], { sendFriendRequest: () => boom("plain") }],
    ["friend accept", ["friend", "accept", "5"], { acceptFriendRequest: 1 }],
    ["friend accept fail", ["friend", "accept", "5"], { acceptFriendRequest: () => boom("e") }],
    ["friend remove", ["friend", "remove", "5"], { removeFriend: 1 }],
    ["friend remove fail", ["friend", "remove", "5"], { removeFriend: () => boom("e") }],
    ["friend block", ["friend", "block", "5"], { blockUser: 1 }],
    ["friend block json", ["--json", "friend", "block", "5"], { blockUser: { s: 1 } }],
    ["friend block fail", ["friend", "block", "5"], { blockUser: () => boom("e") }],
    ["friend unblock", ["friend", "unblock", "5"], { unblockUser: 1 }],
    ["friend unblock fail", ["friend", "unblock", "5"], { unblockUser: () => boom("e") }],
    ["friend last-online", ["friend", "last-online", "5"], { getLastOnline: { t: 1 } }],
    ["friend last-online fail", ["friend", "last-online", "5"], { getLastOnline: () => boom("e") }],
    ["friend find-username null", ["friend", "find-username", "abc"], { findUserByUsername: null }],
    ["friend find-username", ["friend", "find-username", "abc"], { findUserByUsername: { uid: "1", zaloName: "Z" } }],
    ["friend find-username empty", ["friend", "find-username", "abc"], { findUserByUsername: {} }],
    ["friend find-username fail", ["friend", "find-username", "abc"], { findUserByUsername: () => boom("e") }],
    ["friend alias", ["friend", "alias", "5", "Bo"], { changeFriendAlias: 1 }],
    ["friend alias fail", ["friend", "alias", "5", "Bo"], { changeFriendAlias: () => boom("e") }],
    ["friend alias-list", ["friend", "alias-list"], { getAliasList: { items: [{ userId: "1", alias: "a" }] } }],
    ["friend alias-list opts", ["friend", "alias-list", "-c", "5", "-p", "2"], { getAliasList: {} }],
    ["friend alias-list fail", ["friend", "alias-list"], { getAliasList: () => boom("e") }],
    ["friend alias-remove", ["friend", "alias-remove", "5"], { removeFriendAlias: 1 }],
    ["friend alias-remove fail", ["friend", "alias-remove", "5"], { removeFriendAlias: () => boom("e") }],
    ["friend reject", ["friend", "reject", "5"], { rejectFriendRequest: 1 }],
    ["friend reject fail", ["friend", "reject", "5"], { rejectFriendRequest: () => boom("e") }],
    ["friend undo-request", ["friend", "undo-request", "5"], { undoFriendRequest: 1 }],
    ["friend undo-request fail", ["friend", "undo-request", "5"], { undoFriendRequest: () => boom("e") }],
    ["friend sent-requests", ["friend", "sent-requests"], { getSentFriendRequest: { 1: { displayName: "A" }, 2: {} } }],
    ["friend sent-requests null", ["friend", "sent-requests"], { getSentFriendRequest: null }],
    ["friend sent-requests 112", ["friend", "sent-requests"], { getSentFriendRequest: () => boom("code 112 none") }],
    ["friend sent-requests fail", ["friend", "sent-requests"], { getSentFriendRequest: () => boom("e") }],
    [
        "friend request-status",
        ["friend", "request-status", "5"],
        { getFriendRequestStatus: { is_friend: 1, is_requested: 0, is_requesting: false } },
    ],
    ["friend request-status fail", ["friend", "request-status", "5"], { getFriendRequestStatus: () => boom("e") }],
    ["friend close", ["friend", "close"], { getCloseFriends: [{ userId: "1", displayName: "A" }, { uid: "2" }, {}] }],
    ["friend close obj", ["friend", "close"], { getCloseFriends: { a: 1 } }],
    ["friend close fail", ["friend", "close"], { getCloseFriends: () => boom("e") }],
    [
        "friend recommendations",
        ["friend", "recommendations"],
        {
            getFriendRecommendations: {
                recommItems: [
                    { dataInfo: { userId: "1", displayName: "A", recommType: 2 } },
                    { dataInfo: { userId: "2", zaloName: "B", recommType: 1 } },
                    {},
                ],
            },
        },
    ],
    ["friend recommendations none", ["friend", "recommendations"], { getFriendRecommendations: null }],
    ["friend recommendations fail", ["friend", "recommendations"], { getFriendRecommendations: () => boom("e") }],
    [
        "friend find-phones",
        ["friend", "find-phones", "849", "848"],
        { getMultiUsersByPhones: { 849: { uid: "1", displayName: "A" }, 848: {} } },
    ],
    ["friend find-phones fail", ["friend", "find-phones", "849"], { getMultiUsersByPhones: () => boom("e") }],
    ["friend no session", ["friend", "list"], null],

    ["ar list", ["auto-reply", "list"], { getAutoReplyList: { item: [] } }],
    ["ar list fail", ["auto-reply", "list"], { getAutoReplyList: () => boom("e") }],
    ["ar create", ["auto-reply", "create", "hello"], { createAutoReply: 1 }],
    [
        "ar create full",
        [
            "auto-reply",
            "create",
            "hello",
            "--no-enable",
            "--start",
            "5",
            "--end",
            "9",
            "--scope",
            "2",
            "--uids",
            "a",
            "b",
        ],
        { createAutoReply: 1 },
    ],
    ["ar create enable", ["auto-reply", "create", "hi", "--enable"], { createAutoReply: 1 }],
    ["ar create fail", ["auto-reply", "create", "hi"], { createAutoReply: () => boom("e") }],
    ["ar update", ["auto-reply", "update", "7", "txt"], { updateAutoReply: 1 }],
    ["ar update off", ["auto-reply", "update", "7", "txt", "--no-enable", "--uids", "x"], { updateAutoReply: 1 }],
    ["ar update on", ["auto-reply", "update", "7", "txt", "--enable", "--scope", "1"], { updateAutoReply: 1 }],
    ["ar update fail", ["auto-reply", "update", "7", "txt"], { updateAutoReply: () => boom("e") }],
    ["ar delete", ["auto-reply", "delete", "7"], { deleteAutoReply: 1 }],
    ["ar delete fail", ["auto-reply", "delete", "7"], { deleteAutoReply: () => boom("e") }],

    ["poll create short", ["poll", "create", "g1", "Q?", "only"], {}],
    [
        "poll create",
        ["poll", "create", "g1", "Q?", "a", "b"],
        {
            createPoll: {
                poll_id: 3,
                options: [
                    { option_id: 1, content: "a" },
                    { option_id: 2, content: "b" },
                ],
            },
        },
    ],
    [
        "poll create flags",
        [
            "poll",
            "create",
            "g1",
            "Q?",
            "a",
            "b",
            "--multi",
            "--add-options",
            "--anonymous",
            "--hide-preview",
            "--expire",
            "2",
        ],
        { createPoll: { poll_id: 3 } },
    ],
    ["poll create fail", ["poll", "create", "g1", "Q?", "a", "b"], { createPoll: () => boom("e") }],
    [
        "poll info",
        ["poll", "info", "3"],
        {
            getPollDetail: {
                question: "Q",
                poll_id: 3,
                closed: true,
                num_vote: 4,
                allow_multi_choices: 1,
                is_anonymous: 0,
                expired_time: 0,
                options: [
                    { option_id: 1, votes: 3, content: "a", voted: true },
                    { option_id: 22, votes: 1, content: "b" },
                ],
            },
        },
    ],
    ["poll info open", ["poll", "info", "3"], { getPollDetail: { question: "Q", closed: false, expired_time: -1 } }],
    [
        "poll info expires",
        ["poll", "info", "3"],
        { getPollDetail: { question: "Q", expired_time: 1767225600000, options: [] } },
    ],
    ["poll info fail", ["poll", "info", "3"], { getPollDetail: () => boom("e") }],
    [
        "poll vote",
        ["poll", "vote", "3", "1", "2"],
        {
            votePoll: {
                options: [
                    { option_id: 1, content: "a", votes: 2, voted: 1 },
                    { option_id: 2, content: "b", votes: 0 },
                ],
            },
        },
    ],
    ["poll vote bare", ["poll", "vote", "3", "1"], { votePoll: {} }],
    ["poll vote fail", ["poll", "vote", "3", "1"], { votePoll: () => boom("e") }],
    ["poll unvote", ["poll", "unvote", "3"], { votePoll: 1 }],
    ["poll unvote fail", ["poll", "unvote", "3"], { votePoll: () => boom("e") }],
    [
        "poll add-option",
        ["poll", "add-option", "3", "x", "y", "--vote"],
        { addPollOptions: { options: [{ option_id: 9, content: "x", votes: 1 }] } },
    ],
    ["poll add-option plain", ["poll", "add-option", "3", "x"], { addPollOptions: {} }],
    ["poll add-option fail", ["poll", "add-option", "3", "x"], { addPollOptions: () => boom("e") }],
    ["poll lock", ["poll", "lock", "3"], { lockPoll: 1 }],
    ["poll lock fail", ["poll", "lock", "3"], { lockPoll: () => boom("e") }],
    ["poll share", ["poll", "share", "3"], { sharePoll: 1 }],
    ["poll share fail", ["poll", "share", "3"], { sharePoll: () => boom("e") }],
];

function scriptedApi(script, calls) {
    return new Proxy(
        {},
        {
            get(_t, name) {
                if (typeof name === "symbol" || name === "then") return undefined;
                return async (...args) => {
                    calls.push([name, ...args]);
                    const v = script[name];
                    return typeof v === "function" ? v(...args) : (v ?? { unscripted: name });
                };
            },
        },
    );
}

async function runCase(argv, script) {
    const program = new Command();
    program.name("naota-zalo").option("--json").exitOverride();
    registerFriendCommands(program);
    registerAutoReplyCommands(program);
    registerPollCommands(program);
    const calls = [];
    if (script) __setSessionForTests(scriptedApi(script, calls), "999");
    else clearSession();
    const lines = [];
    const keep = { log: console.log, error: console.error };
    const strip = (a) =>
        a
            .map(String)
            .join(" ")
            .replace(/\x1b\[[0-9;]*m/g, "");
    console.log = (...a) => lines.push(["out", strip(a)]);
    console.error = (...a) => lines.push(["err", strip(a)]);
    try {
        await program.parseAsync(["node", "naota-zalo", ...argv]);
    } finally {
        console.log = keep.log;
        console.error = keep.error;
        clearSession();
    }
    return { calls, lines };
}

const EXPECTED = {
    "friend list obj": {
        calls: [["getAllFriends"]],
        lines: [
            ["err", "  ● 3 friends"],
            ["out", "  a  A"],
            ["out", "  b  B"],
            ["out", "  c  ?"],
        ],
    },
    "friend list fail": { calls: [["getAllFriends"]], lines: [["err", "  ✗ nope"]] },
    "friend list json": { calls: [["getAllFriends"]], lines: [["out", '[\n  {\n    "userId": "1"\n  }\n]']] },
    "friend online": { calls: [["getFriendOnlines"]], lines: [["out", '{\n  "onlines": [\n    1\n  ]\n}']] },
    "friend online fail": { calls: [["getFriendOnlines"]], lines: [["err", "  ✗ x"]] },
    "friend search hit": {
        calls: [["getAllFriends"]],
        lines: [
            ["err", '  ● 2 friend(s) matching "an":'],
            ["out", ""],
            ["out", "  1  Lan"],
            ["out", "  2  ANH"],
            ["out", ""],
            ["err", "  ● Use the ID above as thread_id for messaging commands."],
            ["err", '  ● Example: naota-zalo msg send <thread_id> "Hello"'],
        ],
    },
    "friend search miss": {
        calls: [["getAllFriends"]],
        lines: [["err", '  ✗ No friends matching "zz". Use "friend list" to see all.']],
    },
    "friend search nonarray": {
        calls: [["getAllFriends"]],
        lines: [["err", '  ✗ No friends matching "zz". Use "friend list" to see all.']],
    },
    "friend search json": {
        calls: [["getAllFriends"]],
        lines: [["out", '[\n  {\n    "userId": "1",\n    "displayName": "Lan"\n  }\n]']],
    },
    "friend search fail": { calls: [["getAllFriends"]], lines: [["err", "  ✗ bad"]] },
    "friend find null": {
        calls: [["findUser", "84901"]],
        lines: [
            [
                "err",
                '  ✗ No Zalo user found for "84901". User may not exist, has disabled phone search, or phone is not registered on Zalo.',
            ],
        ],
    },
    "friend find null json": {
        calls: [["findUser", "84901"]],
        lines: [
            [
                "err",
                '  ✗ No Zalo user found for "84901". User may not exist, has disabled phone search, or phone is not registered on Zalo.',
            ],
        ],
    },
    "friend find uid": {
        calls: [["findUser", "84901"]],
        lines: [
            ["err", "  ● User ID: 7"],
            ["err", "  ● Name: Hoa"],
        ],
    },
    "friend find data": {
        calls: [["findUser", "84901"]],
        lines: [
            ["err", "  ● User ID: 8"],
            ["err", "  ● Name: zn"],
        ],
    },
    "friend find data2": {
        calls: [["findUser", "84901"]],
        lines: [
            ["err", "  ● User ID: 8"],
            ["err", "  ● Name: Z"],
        ],
    },
    "friend find json": { calls: [["findUser", "84901"]], lines: [["out", '{\n  "uid": "7"\n}']] },
    "friend find fail": { calls: [["findUser", "84901"]], lines: [["err", "  ✗ Find user failed: net"]] },
    "friend info": {
        calls: [["getUserInfo", "5"]],
        lines: [
            ["err", "  ● Name: N"],
            ["err", "  ● Phone: 84"],
            ["err", "  ● Avatar: u"],
        ],
    },
    "friend info empty": {
        calls: [["getUserInfo", "5"]],
        lines: [
            ["err", "  ● Name: ?"],
            ["err", "  ● Phone: ?"],
            ["err", "  ● Avatar: ?"],
        ],
    },
    "friend info fail": { calls: [["getUserInfo", "5"]], lines: [["err", "  ✗ e"]] },
    "friend add": { calls: [["sendFriendRequest", "hi", "5"]], lines: [["err", "  ✓ Friend request sent to 5"]] },
    "friend add default": { calls: [["sendFriendRequest", "", "5"]], lines: [["err", "  ✓ Friend request sent to 5"]] },
    "friend add 225": {
        calls: [["sendFriendRequest", "", "5"]],
        lines: [["err", '  ✗ Already friends with 5. Use "friend list" to verify.']],
    },
    "friend add 215": {
        calls: [["sendFriendRequest", "", "5"]],
        lines: [["err", "  ✗ User 5 may have blocked you or is unreachable."]],
    },
    "friend add 222": {
        calls: [["sendFriendRequest", "", "5"]],
        lines: [["err", '  ✗ User 5 already sent you a friend request. Use "friend accept 5" instead.']],
    },
    "friend add -1": {
        calls: [["sendFriendRequest", "", "5"]],
        lines: [["err", '  ✗ Invalid userId "5". Use "friend find <phone>" to get the correct userId first.']],
    },
    "friend add other": {
        calls: [["sendFriendRequest", "", "5"]],
        lines: [["err", "  ✗ Friend request failed (code 999): weird (999)"]],
    },
    "friend add nocode": {
        calls: [["sendFriendRequest", "", "5"]],
        lines: [["err", "  ✗ Friend request failed (code null): plain"]],
    },
    "friend accept": { calls: [["acceptFriendRequest", "5"]], lines: [["err", "  ✓ Accepted friend request from 5"]] },
    "friend accept fail": {
        calls: [["acceptFriendRequest", "5"]],
        lines: [["err", "  ✗ Accept friend request failed for 5: e"]],
    },
    "friend remove": { calls: [["removeFriend", "5"]], lines: [["err", "  ✓ Removed friend 5"]] },
    "friend remove fail": { calls: [["removeFriend", "5"]], lines: [["err", "  ✗ Remove friend failed for 5: e"]] },
    "friend block": { calls: [["blockUser", "5"]], lines: [["err", "  ✓ Blocked user 5"]] },
    "friend block json": { calls: [["blockUser", "5"]], lines: [["out", '{\n  "s": 1\n}']] },
    "friend block fail": { calls: [["blockUser", "5"]], lines: [["err", "  ✗ Block user failed for 5: e"]] },
    "friend unblock": { calls: [["unblockUser", "5"]], lines: [["err", "  ✓ Unblocked user 5"]] },
    "friend unblock fail": { calls: [["unblockUser", "5"]], lines: [["err", "  ✗ Unblock user failed for 5: e"]] },
    "friend last-online": { calls: [["getLastOnline", "5"]], lines: [["out", '{\n  "t": 1\n}']] },
    "friend last-online fail": { calls: [["getLastOnline", "5"]], lines: [["err", "  ✗ e"]] },
    "friend find-username null": {
        calls: [["findUserByUsername", "abc"]],
        lines: [
            ["err", "  ● User ID: ?"],
            ["err", "  ● Name: ?"],
        ],
    },
    "friend find-username": {
        calls: [["findUserByUsername", "abc"]],
        lines: [
            ["err", "  ● User ID: 1"],
            ["err", "  ● Name: Z"],
        ],
    },
    "friend find-username empty": {
        calls: [["findUserByUsername", "abc"]],
        lines: [
            ["err", "  ● User ID: ?"],
            ["err", "  ● Name: ?"],
        ],
    },
    "friend find-username fail": {
        calls: [["findUserByUsername", "abc"]],
        lines: [["err", "  ✗ Find username failed: e"]],
    },
    "friend alias": { calls: [["changeFriendAlias", "Bo", "5"]], lines: [["err", '  ✓ Alias set to "Bo" for 5']] },
    "friend alias fail": { calls: [["changeFriendAlias", "Bo", "5"]], lines: [["err", "  ✗ Set alias failed: e"]] },
    "friend alias-list": {
        calls: [["getAliasList", 100, 1]],
        lines: [
            ["err", "  ● 1 alias(es)"],
            ["out", "  1  a"],
        ],
    },
    "friend alias-list opts": { calls: [["getAliasList", null, null]], lines: [["err", "  ● 0 alias(es)"]] },
    "friend alias-list fail": { calls: [["getAliasList", 100, 1]], lines: [["err", "  ✗ Get alias list failed: e"]] },
    "friend alias-remove": { calls: [["removeFriendAlias", "5"]], lines: [["err", "  ✓ Alias removed for 5"]] },
    "friend alias-remove fail": { calls: [["removeFriendAlias", "5"]], lines: [["err", "  ✗ Remove alias failed: e"]] },
    "friend reject": { calls: [["rejectFriendRequest", "5"]], lines: [["err", "  ✓ Rejected friend request from 5"]] },
    "friend reject fail": {
        calls: [["rejectFriendRequest", "5"]],
        lines: [["err", "  ✗ Reject friend request failed: e"]],
    },
    "friend undo-request": {
        calls: [["undoFriendRequest", "5"]],
        lines: [["err", "  ✓ Friend request to 5 cancelled"]],
    },
    "friend undo-request fail": {
        calls: [["undoFriendRequest", "5"]],
        lines: [["err", "  ✗ Undo friend request failed: e"]],
    },
    "friend sent-requests": {
        calls: [["getSentFriendRequest"]],
        lines: [
            ["err", "  ● 2 sent request(s)"],
            ["out", "  1  A"],
            ["out", "  2  ?"],
        ],
    },
    "friend sent-requests null": {
        calls: [["getSentFriendRequest"]],
        lines: [
            ["err", "  ● 1 sent request(s)"],
            ["out", "  unscripted  ?"],
        ],
    },
    "friend sent-requests 112": { calls: [["getSentFriendRequest"]], lines: [["err", "  ● No sent friend requests"]] },
    "friend sent-requests fail": {
        calls: [["getSentFriendRequest"]],
        lines: [["err", "  ✗ Get sent requests failed: e"]],
    },
    "friend request-status": {
        calls: [["getFriendRequestStatus", "5"]],
        lines: [
            ["err", "  ● is_friend: 1"],
            ["err", "  ● is_requested: 0"],
            ["err", "  ● is_requesting: false"],
        ],
    },
    "friend request-status fail": {
        calls: [["getFriendRequestStatus", "5"]],
        lines: [["err", "  ✗ Get request status failed: e"]],
    },
    "friend close": {
        calls: [["getCloseFriends"]],
        lines: [
            ["err", "  ● 3 close friend(s)"],
            ["out", "  1  A"],
            ["out", "  2  ?"],
            ["out", "  ?  ?"],
        ],
    },
    "friend close obj": { calls: [["getCloseFriends"]], lines: [["err", "  ● 0 close friend(s)"]] },
    "friend close fail": { calls: [["getCloseFriends"]], lines: [["err", "  ✗ Get close friends failed: e"]] },
    "friend recommendations": {
        calls: [["getFriendRecommendations"]],
        lines: [
            ["err", "  ● 3 recommendation(s)"],
            ["out", "  1  A  [request]"],
            ["out", "  2  B  [suggest]"],
            ["out", "  undefined  ?  [suggest]"],
        ],
    },
    "friend recommendations none": {
        calls: [["getFriendRecommendations"]],
        lines: [["err", "  ● 0 recommendation(s)"]],
    },
    "friend recommendations fail": {
        calls: [["getFriendRecommendations"]],
        lines: [["err", "  ✗ Get recommendations failed: e"]],
    },
    "friend find-phones": {
        calls: [["getMultiUsersByPhones", ["849", "848"]]],
        lines: [
            ["err", "  ● 2 user(s) found"],
            ["out", "  848  ?  ?"],
            ["out", "  849  1  A"],
        ],
    },
    "friend find-phones fail": {
        calls: [["getMultiUsersByPhones", ["849"]]],
        lines: [["err", "  ✗ Find by phone failed: e"]],
    },
    "friend no session": { calls: [], lines: [["err", "  ✗ Not logged in. Run: naota-zalo login"]] },
    "ar list": { calls: [["getAutoReplyList"]], lines: [["out", '{\n  "item": []\n}']] },
    "ar list fail": { calls: [["getAutoReplyList"]], lines: [["err", "  ✗ Get auto-reply list failed: e"]] },
    "ar create": {
        calls: [["createAutoReply", { content: "hello", isEnable: true, startTime: 0, endTime: 0, scope: 0 }]],
        lines: [["err", "  ✓ Auto-reply created"]],
    },
    "ar create full": {
        calls: [
            [
                "createAutoReply",
                { content: "hello", isEnable: false, startTime: 5, endTime: 9, scope: 2, uids: ["a", "b"] },
            ],
        ],
        lines: [["err", "  ✓ Auto-reply created"]],
    },
    "ar create enable": {
        calls: [["createAutoReply", { content: "hi", isEnable: true, startTime: 0, endTime: 0, scope: 0 }]],
        lines: [["err", "  ✓ Auto-reply created"]],
    },
    "ar create fail": {
        calls: [["createAutoReply", { content: "hi", isEnable: true, startTime: 0, endTime: 0, scope: 0 }]],
        lines: [["err", "  ✗ Create auto-reply failed: e"]],
    },
    "ar update": {
        calls: [["updateAutoReply", { id: 7, content: "txt", isEnable: true, startTime: 0, endTime: 0, scope: 0 }]],
        lines: [["err", "  ✓ Auto-reply 7 updated"]],
    },
    "ar update off": {
        calls: [
            [
                "updateAutoReply",
                { id: 7, content: "txt", isEnable: false, startTime: 0, endTime: 0, scope: 0, uids: ["x"] },
            ],
        ],
        lines: [["err", "  ✓ Auto-reply 7 updated"]],
    },
    "ar update on": {
        calls: [["updateAutoReply", { id: 7, content: "txt", isEnable: true, startTime: 0, endTime: 0, scope: 1 }]],
        lines: [["err", "  ✓ Auto-reply 7 updated"]],
    },
    "ar update fail": {
        calls: [["updateAutoReply", { id: 7, content: "txt", isEnable: true, startTime: 0, endTime: 0, scope: 0 }]],
        lines: [["err", "  ✗ Update auto-reply failed: e"]],
    },
    "ar delete": { calls: [["deleteAutoReply", 7]], lines: [["err", "  ✓ Auto-reply 7 deleted"]] },
    "ar delete fail": { calls: [["deleteAutoReply", 7]], lines: [["err", "  ✗ Delete auto-reply failed: e"]] },
    "poll create short": { calls: [], lines: [["err", "  ✗ A poll requires at least 2 options."]] },
    "poll create": {
        calls: [
            [
                "createPoll",
                {
                    question: "Q?",
                    options: ["a", "b"],
                    allowMultiChoices: false,
                    allowAddNewOption: false,
                    isAnonymous: false,
                    hideVotePreview: false,
                    expiredTime: 0,
                },
                "g1",
            ],
        ],
        lines: [
            ["err", '  ✓ Poll created: "Q?"'],
            ["err", "  ● Poll ID: 3"],
            ["out", "  [1] a"],
            ["out", "  [2] b"],
        ],
    },
    "poll create flags": {
        calls: [
            [
                "createPoll",
                {
                    question: "Q?",
                    options: ["a", "b"],
                    allowMultiChoices: true,
                    allowAddNewOption: true,
                    isAnonymous: true,
                    hideVotePreview: true,
                    expiredTime: 120000,
                },
                "g1",
            ],
        ],
        lines: [
            ["err", '  ✓ Poll created: "Q?"'],
            ["err", "  ● Poll ID: 3"],
        ],
    },
    "poll create fail": {
        calls: [
            [
                "createPoll",
                {
                    question: "Q?",
                    options: ["a", "b"],
                    allowMultiChoices: false,
                    allowAddNewOption: false,
                    isAnonymous: false,
                    hideVotePreview: false,
                    expiredTime: 0,
                },
                "g1",
            ],
        ],
        lines: [["err", "  ✗ Create poll failed: e"]],
    },
    "poll info": {
        calls: [["getPollDetail", 3]],
        lines: [
            ["err", "  ● Question: Q"],
            ["err", "  ● Poll ID: 3"],
            ["err", "  ● Status: Closed"],
            ["err", "  ● Total votes: 4"],
            ["err", "  ● Multi-choice: Yes"],
            ["err", "  ● Anonymous: No"],
            ["out", ""],
            ["out", "  ID    VOTES  OPTION"],
            ["out", "  --------------------------------------------------"],
            ["out", "  1      3      a ✓"],
            ["out", "  22     1      b"],
        ],
    },
    "poll info open": {
        calls: [["getPollDetail", 3]],
        lines: [
            ["err", "  ● Question: Q"],
            ["err", "  ● Poll ID: undefined"],
            ["err", "  ● Status: Open"],
            ["err", "  ● Total votes: undefined"],
            ["err", "  ● Multi-choice: No"],
            ["err", "  ● Anonymous: No"],
            ["out", ""],
            ["out", "  ID    VOTES  OPTION"],
            ["out", "  --------------------------------------------------"],
        ],
    },
    "poll info expires": {
        calls: [["getPollDetail", 3]],
        lines: [
            ["err", "  ● Question: Q"],
            ["err", "  ● Poll ID: undefined"],
            ["err", "  ● Status: Open"],
            ["err", "  ● Total votes: undefined"],
            ["err", "  ● Multi-choice: No"],
            ["err", "  ● Anonymous: No"],
            // Local time of the machine running the test, so the zone (CI runs in UTC) does not matter.
            ["err", `  ● Expires: ${new Date(1767225600000).toLocaleString()}`],
            ["out", ""],
            ["out", "  ID    VOTES  OPTION"],
            ["out", "  --------------------------------------------------"],
        ],
    },
    "poll info fail": { calls: [["getPollDetail", 3]], lines: [["err", "  ✗ Get poll failed: e"]] },
    "poll vote": {
        calls: [["votePoll", 3, [1, 2]]],
        lines: [
            ["err", "  ✓ Voted on poll 3"],
            ["out", "  [1] a: 2 vote(s) ✓"],
            ["out", "  [2] b: 0 vote(s)"],
        ],
    },
    "poll vote bare": { calls: [["votePoll", 3, [1]]], lines: [["err", "  ✓ Voted on poll 3"]] },
    "poll vote fail": { calls: [["votePoll", 3, [1]]], lines: [["err", "  ✗ Vote failed: e"]] },
    "poll unvote": { calls: [["votePoll", 3, []]], lines: [["err", "  ✓ Removed vote from poll 3"]] },
    "poll unvote fail": { calls: [["votePoll", 3, []]], lines: [["err", "  ✗ Unvote failed: e"]] },
    "poll add-option": {
        calls: [
            [
                "addPollOptions",
                {
                    pollId: 3,
                    options: [
                        { content: "x", voted: true },
                        { content: "y", voted: true },
                    ],
                    votedOptionIds: [],
                },
            ],
        ],
        lines: [
            ["err", "  ✓ Added 2 option(s) to poll 3"],
            ["out", "  [9] x: 1 vote(s)"],
        ],
    },
    "poll add-option plain": {
        calls: [["addPollOptions", { pollId: 3, options: [{ content: "x", voted: false }], votedOptionIds: [] }]],
        lines: [["err", "  ✓ Added 1 option(s) to poll 3"]],
    },
    "poll add-option fail": {
        calls: [["addPollOptions", { pollId: 3, options: [{ content: "x", voted: false }], votedOptionIds: [] }]],
        lines: [["err", "  ✗ Add option failed: e"]],
    },
    "poll lock": { calls: [["lockPoll", 3]], lines: [["err", "  ✓ Poll 3 locked"]] },
    "poll lock fail": { calls: [["lockPoll", 3]], lines: [["err", "  ✗ Lock poll failed: e"]] },
    "poll share": { calls: [["sharePoll", 3]], lines: [["err", "  ✓ Poll 3 shared"]] },
    "poll share fail": { calls: [["sharePoll", 3]], lines: [["err", "  ✗ Share poll failed: e"]] },
};

if (process.env.RECORD) {
    test("record", async () => {
        const all = {};
        for (const [label, argv, script] of CASES) all[label] = await runCase(argv, script);
        process.stdout.write(JSON.stringify(all) + "\n");
    });
} else {
    for (const [label, argv, script] of CASES) {
        test(label, async () => {
            const got = JSON.parse(JSON.stringify(await runCase(argv, script)));
            assert.deepEqual(got, EXPECTED[label]);
        });
    }
}
