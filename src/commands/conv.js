/**
 * `conv` command group: find thread ids, and change per-conversation state on Zalo
 * (mute, seen/unseen, hide behind a PIN, auto-delete timer, delete history).
 * NAOTA's inbox calls `conv delete` to remove a personal-account chat on Zalo itself.
 */

import { getApi } from "../core/zalo-client.js";
import { findLastMessage } from "../core/last-message.js";
import { leaveIfAbandoned } from "../utils/deadline.js";
import { success, error, info, output } from "../utils/output.js";

const THREAD_TYPE_FLAG = ["-t, --type <n>", "0 for a person, 1 for a group", "0"];

/** Accepted `auto-delete` words and their lifetime in milliseconds. */
const AUTO_DELETE_MS = { off: 0, "1d": 86_400_000, "7d": 604_800_000, "14d": 1_209_600_000 };

// zca-js MuteAction values.
const MUTE = 1;
const UNMUTE = 3;

/** getGroupInfo is asked about this many groups per request. */
const GROUP_CHUNK = 50;

/** Runs `body`; a thrown error is printed, prefixed with `failText` when one is given. */
function guarded(failText, body) {
    return async (...args) => {
        try {
            await body(...args);
        } catch (e) {
            error(failText ? `${failText}: ${e.message}` : e.message);
        }
        leaveIfAbandoned();
    };
}

/** One row of `conv recent`; key order is the JSON order callers see. */
function chatRow(threadId, name, isGroup, extra) {
    return { threadId, name, type: isGroup ? "Group" : "User", typeFlag: isGroup ? 1 : 0, ...extra };
}

/** Friends the account has talked to, newest first, as conversation rows. */
async function friendRows(api, limit) {
    const all = await api.getAllFriends();
    const active = (Array.isArray(all) ? all : []).filter((f) => f.lastActionTime > 0);
    active.sort((x, y) => y.lastActionTime - x.lastActionTime);
    return active.slice(0, limit).map((f) =>
        chatRow(f.userId, f.displayName || f.zaloName || "?", false, {
            lastActive: new Date(f.lastActionTime * 1000).toLocaleString(),
        }),
    );
}

/**
 * Groups the account is in, as conversation rows. Only the first `limit` ids are considered, but they are
 * fetched in whole chunks, so the last chunk may bring in a few more. A chunk that errors is left out.
 */
async function groupRows(api, limit) {
    const ids = Object.keys((await api.getAllGroups())?.gridVerMap || {});
    const rows = [];
    const stop = Math.min(ids.length, limit);
    for (let start = 0; start < stop; start += GROUP_CHUNK) {
        let found;
        try {
            found = (await api.getGroupInfo(ids.slice(start, start + GROUP_CHUNK)))?.gridInfoMap || {};
        } catch {
            continue;
        }
        for (const gid of Object.keys(found)) {
            const g = found[gid];
            rows.push(chatRow(gid, g?.name || "?", true, { memberCount: g?.totalMember || 0 }));
        }
    }
    return rows;
}

function printConversationTable(rows) {
    if (!rows.length) {
        error("No conversations found.");
        return;
    }
    info(`${rows.length} conversation(s):`);
    console.log();
    console.log("  THREAD_ID               TYPE    NAME");
    console.log(`  ${"-".repeat(60)}`);
    for (const row of rows) {
        const kind = row.type === "Group" ? `Group(${row.memberCount})` : "User";
        console.log(`  ${row.threadId.padEnd(22)}  ${kind.padEnd(12)}  ${row.name}`);
    }
    console.log();
    info("Use thread_id with messaging commands:");
    info('  naota-zalo msg send <thread_id> "Hello"           (User)');
    info('  naota-zalo msg send <thread_id> "Hello" -t 1      (Group)');
}

export function registerConvCommands(program) {
    const asJson = () => program.opts().json;
    const conv = program.command("conv").description("Look up and manage chats");

    /** A command that only fetches a list and prints the raw reply. */
    const listing = (name, about, method, failText = null) =>
        conv
            .command(name)
            .description(about)
            .action(guarded(failText, async () => output(await getApi()[method](), asJson())));

    conv.command("recent")
        .description("Recent chats with their thread ids, people and groups")
        .option("-n, --limit <n>", "Cap on rows for each kind", "20")
        .option("--friends-only", "Leave groups out")
        .option("--groups-only", "Leave people out")
        .action(
            guarded(null, async (opts) => {
                const api = getApi();
                const cap = Number(opts.limit);
                const people = opts.groupsOnly ? [] : await friendRows(api, cap);
                const rows = people.concat(opts.friendsOnly ? [] : await groupRows(api, cap));
                output(rows, asJson(), () => printConversationTable(rows));
            }),
        );

    listing("pinned", "Show the pinned chats", "getPinConversations");
    listing("archived", "Show the archived chats", "getArchivedChatList");

    conv.command("mute <threadId>")
        .description("Silence notifications from a chat")
        .option(...THREAD_TYPE_FLAG)
        .option("-d, --duration <secs>", "How long, in seconds; -1 keeps it muted", "-1")
        .action(
            guarded(null, async (threadId, opts) => {
                const reply = await getApi().setMute(
                    { duration: Number(opts.duration), action: MUTE },
                    threadId,
                    Number(opts.type),
                );
                output(reply, asJson(), () => success("Conversation muted"));
            }),
        );

    conv.command("unmute <threadId>")
        .description("Turn notifications from a chat back on")
        .option(...THREAD_TYPE_FLAG)
        .action(
            guarded(null, async (threadId, opts) => {
                const reply = await getApi().setMute({ action: UNMUTE }, threadId, Number(opts.type));
                output(reply, asJson(), () => success("Conversation unmuted"));
            }),
        );

    conv.command("read <threadId>")
        .description("Send a seen receipt for a chat")
        .option(...THREAD_TYPE_FLAG)
        .action(
            guarded(null, async (threadId, opts) => {
                const reply = await getApi().sendSeenEvent(threadId, Number(opts.type));
                output(reply, asJson(), () => success("Marked as read"));
            }),
        );

    conv.command("unread <threadId>")
        .description("Flag a chat as not yet read")
        .option(...THREAD_TYPE_FLAG)
        .action(
            guarded(null, async (threadId, opts) => {
                const reply = await getApi().addUnreadMark(threadId, Number(opts.type));
                output(reply, asJson(), () => success("Marked as unread"));
            }),
        );

    listing(
        "hidden",
        "Show the chats hidden behind the PIN",
        "getHiddenConversations",
        "Get hidden conversations failed",
    );

    for (const [name, hide, about, failText, doneWord] of [
        ["hide", true, "Move chats behind the hidden-chat PIN", "Hide failed", "Hidden"],
        ["unhide", false, "Bring hidden chats back to the main list", "Unhide failed", "Unhidden"],
    ]) {
        conv.command(`${name} <threadIds...>`)
            .description(about)
            .option(...THREAD_TYPE_FLAG)
            .action(
                guarded(failText, async (threadIds, opts) => {
                    const reply = await getApi().setHiddenConversations(hide, threadIds, Number(opts.type));
                    output(reply, asJson(), () => success(`${doneWord} ${threadIds.length} conversation(s)`));
                }),
            );
    }

    conv.command("hidden-pin <pin>")
        .description("Choose the 4-digit PIN that guards hidden chats")
        .action(
            guarded("Update PIN failed", async (pin) => {
                const reply = await getApi().updateHiddenConversPin(pin);
                output(reply, asJson(), () => success("Hidden conversation PIN updated"));
            }),
        );

    conv.command("hidden-pin-reset")
        .description("Clear the hidden-chat PIN")
        .action(
            guarded("Reset PIN failed", async () => {
                const reply = await getApi().resetHiddenConversPin();
                output(reply, asJson(), () => success("Hidden conversation PIN reset"));
            }),
        );

    listing(
        "auto-delete-status",
        "Show the disappearing-message timers",
        "getAutoDeleteChat",
        "Get auto-delete status failed",
    );

    conv.command("auto-delete <threadId> <ttl>")
        .description("Make messages in a chat disappear after off, 1d, 7d or 14d")
        .option(...THREAD_TYPE_FLAG)
        .action(
            guarded("Set auto-delete failed", async (threadId, ttl, opts) => {
                const ms = AUTO_DELETE_MS[ttl];
                if (ms === undefined) {
                    error(`Invalid TTL "${ttl}". Valid: off, 1d, 7d, 14d`);
                    return;
                }
                const reply = await getApi().updateAutoDeleteChat(ms, threadId, Number(opts.type));
                output(reply, asJson(), () => success(`Auto-delete set to ${ttl} for ${threadId}`));
            }),
        );

    conv.command("delete <threadId>")
        .description("Erase a chat's message history on Zalo")
        .option(...THREAD_TYPE_FLAG)
        .action(
            guarded(null, async (threadId, opts) => {
                const type = Number(opts.type);
                if (type !== 0 && type !== 1) throw new Error(`Invalid thread type "${opts.type}". Use 0 or 1.`);
                const api = getApi();
                const last = await findLastMessage(api, threadId, type);
                if (!last) {
                    throw new Error(
                        "Conversation not deleted: Zalo needs its last message and none is known on this machine. " +
                            "Delete it in the Zalo app, or try again after a new message arrives.",
                    );
                }
                const reply = await api.deleteChat(last, threadId, type);
                output(reply, asJson(), () => success("Conversation deleted"));
            }),
        );
}
