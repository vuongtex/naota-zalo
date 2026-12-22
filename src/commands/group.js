/**
 * `group` - everything about Zalo groups: finding them, reading their chat, membership and admins, invite links,
 * invitations, settings, the board of notes, and closing a group down.
 */

import { resolve } from "path";
import { getApi } from "../core/zalo-client.js";
import { success, error, info, output } from "../utils/output.js";
import { readGroupMessages } from "../core/group-messages.js";
import { leaveIfAbandoned } from "../utils/deadline.js";
import { describeItem, editNote, listBoard, pinActFrom, PIN_ACT } from "../core/group-notes.js";
import { intOption } from "../utils/int-option.js";

/** zca-js getGroupInfo accepts at most this many ids per request. */
const INFO_CHUNK = 50;

/** Lower-case, strip Vietnamese tone marks and turn đ/Đ into d/D, so "Đội" matches "doi". */
function foldName(text) {
    return text
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[đĐ]/g, (ch) => (ch === "đ" ? "d" : "D"))
        .toLowerCase();
}

/** Fetch names and sizes for every group id, a chunk at a time; a chunk that fails still lists its ids. */
async function describeGroups(api, ids) {
    const rows = [];
    for (let start = 0; start < ids.length; start += INFO_CHUNK) {
        const chunk = ids.slice(start, start + INFO_CHUNK);
        let byId;
        try {
            byId = (await api.getGroupInfo(chunk))?.gridInfoMap || {};
        } catch {
            rows.push(...chunk.map((threadId) => ({ threadId, name: "?", memberCount: 0 })));
            continue;
        }
        for (const [threadId, g] of Object.entries(byId)) {
            rows.push({ threadId, name: g?.name || "?", memberCount: g?.totalMember || 0 });
        }
    }
    return rows;
}

/** One history entry in the flat shape callers store. Entries may or may not be wrapped in `data`. */
function flattenGroupMessage(entry) {
    const body = entry.data || entry;
    const when = Number(body.ts);
    const flat = {
        msgId: body.msgId,
        cliMsgId: body.cliMsgId,
        fromUid: body.uidFrom,
        groupId: body.idTo,
        msgType: body.msgType,
        content: body.content,
        timestamp: when,
        isoTime: new Date(when).toISOString(),
        isSelf: entry.isSelf ?? false,
    };
    if (body.mentions) flat.mentions = body.mentions;
    if (body.quote) flat.quote = { ownerId: body.quote.ownerId, msg: body.quote.msg, msgId: body.quote.globalMsgId };
    return flat;
}

/** The same flat shape for a message taken from the history saved on this machine. */
function flattenSaved(m, groupId) {
    const isText = m.type === "text";
    const link = m.attachment?.url || (/^https?:/.test(m.text || "") ? m.text : null);
    return {
        msgId: m.msgId,
        cliMsgId: m.cliMsgId,
        fromUid: m.senderId,
        groupId,
        msgType: isText ? "webchat" : m.type,
        content: isText || !link ? m.text : { href: link, title: m.attachment?.description || "" },
        timestamp: m.timestamp,
        isoTime: new Date(m.timestamp).toISOString(),
        isSelf: m.isSelf === true,
    };
}

/** `group settings` flag -> zca-js setting key. An absent flag means "off", as before. */
const SETTING_FLAGS = [
    [
        "blockName",
        "blockName",
        "block-name",
        "Members may not change the group name or avatar",
        "Members may change the name and avatar",
    ],
    ["signAdminMsg", "signAdmin", "sign-admin", "Mark messages sent by admins", "Do not mark admin messages"],
    [
        "enableMsgHistory",
        "msgHistory",
        "msg-history",
        "New members can read recent messages",
        "New members see no earlier messages",
    ],
    [
        "joinAppr",
        "joinAppr",
        "join-appr",
        "New members need approval to join",
        "Anyone with access joins without approval",
    ],
    [
        "lockCreatePost",
        "lockPost",
        "lock-post",
        "Members may not create notes or reminders",
        "Members may create notes and reminders",
    ],
    ["lockCreatePoll", "lockPoll", "lock-poll", "Members may not create polls", "Members may create polls"],
    ["lockSendMsg", "lockMsg", "lock-msg", "Members may not send messages", "Members may send messages"],
    [
        "lockViewMember",
        "lockViewMember",
        "lock-view-member",
        "Hide the full member list (communities only)",
        "Show the full member list",
    ],
];

export function registerGroupCommands(program) {
    const groups = program.command("group").description("Work with Zalo groups");
    const asJson = () => program.opts().json;

    /**
     * Register one subcommand. `call(api, ...args)` makes the Zalo request; `say(result, ...args)` prints the
     * human view (none: raw JSON); `failure` prefixes the error line (none: the bare error message).
     */
    const define = ({ spec, about, failure, call, say, setup }) => {
        const cmd = groups.command(spec).description(about);
        if (setup) setup(cmd);
        cmd.action(async (...args) => {
            try {
                const result = await call(getApi(), ...args);
                output(result, asJson(), say && (() => say(result, ...args)));
            } catch (err) {
                error(failure ? `${failure}: ${err.message}` : err.message);
            }
            leaveIfAbandoned();
        });
    };

    /** Commands of the form `<verb> <groupId> <userIds...>` that end in one fixed success line. */
    const memberAction = (spec, about, failure, method, done) =>
        define({
            spec,
            about,
            failure,
            call: (api, groupId, userIds) => api[method](userIds, groupId),
            say: () => success(done),
        });

    groups
        .command("list")
        .description("Show every group with its id and member count")
        .option("-q, --query <text>", "Keep only groups whose name contains this text (case and accents ignored)")
        .action(async (opts) => {
            try {
                const api = getApi();
                const known = Object.keys((await api.getAllGroups())?.gridVerMap || {});
                if (!known.length) {
                    info("No groups found.");
                    return;
                }
                const everything = await describeGroups(api, known);
                const needle = opts.query ? foldName(opts.query) : null;
                const shown = needle ? everything.filter((g) => foldName(g.name).includes(needle)) : everything;

                output(shown, asJson(), () => {
                    const matching = opts.query ? ` matching "${opts.query}"` : "";
                    info(`${shown.length} group(s)${matching} (${known.length} total)`);
                    console.log();
                    console.log("  THREAD_ID               MEMBERS  NAME");
                    console.log(`  ${"-".repeat(65)}`);
                    for (const row of shown) {
                        console.log(
                            `  ${row.threadId.padEnd(22)}  ${String(row.memberCount).padStart(5)}    ${row.name}`,
                        );
                    }
                });
            } catch (err) {
                error(err.message);
            }
        });

    define({
        spec: "create <name> <memberIds...>",
        about: "Start a new group with these members",
        call: (api, name, memberIds) => api.createGroup({ members: memberIds, name }),
        say: (_r, name) => success(`Group "${name}" created`),
    });

    define({
        spec: "info <groupId>",
        about: "Print everything Zalo returns about a group",
        call: (api, groupId) => api.getGroupInfo(groupId),
    });

    define({
        spec: "history <groupId>",
        about: "Read the latest messages of a group",
        failure: "Get history failed",
        setup: (cmd) => cmd.option("-n, --count <n>", "How many recent messages to fetch", "20"),
        call: async (api, groupId, opts) => {
            const page = await readGroupMessages(api, groupId, Number(opts.count));
            const messages = page.items.map((m) =>
                m.raw ? flattenGroupMessage(m.raw) : flattenSaved(m.saved, groupId),
            );
            const { hasMore, complete, source, note } = page;
            return { groupId, count: messages.length, hasMore, complete, source, ...(note ? { note } : {}), messages };
        },
        say: (page, groupId) => {
            info(`${page.count} message(s) in group ${groupId}`);
            if (page.hasMore) info("(more messages available)");
            if (page.note) info(page.note);
            console.log();
            for (const m of page.messages) {
                const clock = new Date(m.timestamp).toLocaleTimeString();
                const arrow = m.isSelf ? "→" : "←";
                const body = typeof m.content === "string" ? m.content.slice(0, 80) : `[${m.msgType || "attachment"}]`;
                console.log(`  ${clock} ${arrow} ${m.fromUid}: ${body}`);
            }
        },
    });

    define({
        spec: "members <groupId>",
        about: "Print the member ids of a group",
        call: async (api, groupId) => (await api.getGroupInfo(groupId))?.gridInfoMap?.[groupId]?.memberIds || {},
        say: (memberMap) => {
            const ids = Object.keys(memberMap);
            info(`${ids.length} members`);
            for (const id of ids) console.log(`  ${id}`);
        },
    });

    memberAction(
        "add-member <groupId> <userIds...>",
        "Bring users into a group",
        null,
        "addUserToGroup",
        "Member(s) added",
    );
    memberAction(
        "remove-member <groupId> <userIds...>",
        "Take users out of a group",
        null,
        "removeUserFromGroup",
        "Member(s) removed",
    );

    define({
        spec: "rename <groupId> <name>",
        about: "Change the name of a group",
        call: (api, groupId, name) => api.changeGroupName(name, groupId),
        say: (_r, _g, name) => success(`Group renamed to "${name}"`),
    });

    define({
        spec: "avatar <groupId> <imagePath>",
        about: "Set a new picture for a group",
        failure: "Change avatar failed",
        call: (api, groupId, imagePath) => api.changeGroupAvatar(resolve(imagePath), groupId),
        say: () => success("Group avatar changed"),
    });

    memberAction(
        "add-admin <groupId> <userIds...>",
        "Make members deputies (group admins)",
        "Add admin failed",
        "addGroupDeputy",
        "Admin(s) added",
    );
    memberAction(
        "remove-admin <groupId> <userIds...>",
        "Turn deputies back into ordinary members",
        "Remove admin failed",
        "removeGroupDeputy",
        "Admin(s) removed",
    );

    define({
        spec: "transfer-owner <groupId> <userId>",
        about: "Hand the group over to another member as owner",
        failure: "Transfer owner failed",
        call: (api, groupId, userId) => api.changeGroupOwner(userId, groupId),
        say: (_r, _g, userId) => success(`Ownership transferred to ${userId}`),
    });

    memberAction(
        "block-member <groupId> <userIds...>",
        "Stop users from coming back into the group",
        "Block member failed",
        "addGroupBlockedMember",
        "Member(s) blocked",
    );
    memberAction(
        "unblock-member <groupId> <userIds...>",
        "Lift a block so the users may rejoin",
        "Unblock member failed",
        "removeGroupBlockedMember",
        "Member(s) unblocked",
    );

    define({
        spec: "upgrade-community <groupId>",
        about: "Turn the group into a Zalo Community (needs a verified account aged 18+)",
        failure: "Upgrade failed",
        call: (api, groupId) => api.upgradeGroupToCommunity(groupId),
        say: () => success("Group upgraded to community"),
    });

    define({
        spec: "leave <groupId>",
        about: "Quit a group yourself",
        call: (api, groupId) => api.leaveGroup(groupId),
        say: () => success("Left group"),
    });

    define({
        spec: "join <link>",
        about: "Enter a group through its invite link",
        call: (api, link) => api.joinGroupLink(link),
        say: () => success("Joined group"),
    });

    define({
        spec: "members-info <userIds...>",
        about: "Look up the profiles of group members by user id",
        failure: "Get members info failed",
        call: (api, userIds) => api.getGroupMembersInfo(userIds),
        say: (res) => {
            const people = Object.entries(res?.profiles || {});
            info(`${people.length} member(s) info`);
            for (const [uid, p] of people) console.log(`  ${uid}  ${p.displayName || p.zaloName || "?"}`);
        },
    });

    define({
        spec: "settings <groupId>",
        about: "Change group rules with on/off flags such as --block-name, --sign-admin or --join-appr",
        failure: "Update settings failed",
        setup: (cmd) => {
            for (const [, , flag, on, off] of SETTING_FLAGS) cmd.option(`--${flag}`, on).option(`--no-${flag}`, off);
        },
        call: (api, groupId, opts) => {
            const wanted = {};
            for (const [key, optName] of SETTING_FLAGS) wanted[key] = opts[optName] ?? false;
            return api.updateGroupSettings(wanted, groupId);
        },
        say: (_r, groupId) => success(`Group settings updated for ${groupId}`),
    });

    define({
        spec: "pending <groupId>",
        about: "Show people waiting for approval to join (admins only)",
        failure: "Get pending members failed",
        call: (api, groupId) => api.getPendingGroupMembers(groupId),
        say: (res) => {
            const waiting = res?.users || [];
            info(`${waiting.length} pending member(s)`);
            for (const u of waiting) console.log(`  ${u.uid}  ${u.dpn || "?"}`);
        },
    });

    // approve and reject-member are the same request with the verdict flipped.
    for (const [spec, about, failure, verdict, verb] of [
        [
            "approve <groupId> <userIds...>",
            "Let waiting people into the group (admins only)",
            "Approve members failed",
            true,
            "Approved",
        ],
        [
            "reject-member <groupId> <userIds...>",
            "Turn down waiting join requests (admins only)",
            "Reject members failed",
            false,
            "Rejected",
        ],
    ]) {
        define({
            spec,
            about,
            failure,
            call: (api, groupId, userIds) =>
                api.reviewPendingMemberRequest({ members: userIds, isApprove: verdict }, groupId),
            say: (_r, _g, userIds) => success(`${verb} ${userIds.length} member(s)`),
        });
    }

    define({
        spec: "enable-link <groupId>",
        about: "Switch the invite link on and generate a fresh one",
        failure: "Enable link failed",
        call: (api, groupId) => api.enableGroupLink(groupId),
        say: (res) => {
            success("Group link enabled");
            if (res?.link) info(`Link: ${res.link}`);
        },
    });

    define({
        spec: "disable-link <groupId>",
        about: "Switch the invite link off",
        failure: "Disable link failed",
        call: (api, groupId) => api.disableGroupLink(groupId),
        say: () => success("Group link disabled"),
    });

    define({
        spec: "link-info <groupId>",
        about: "Show whether the invite link is on, the link itself and when it expires",
        failure: "Get link info failed",
        call: (api, groupId) => api.getGroupLinkDetail(groupId),
        say: (res) => {
            info(`Enabled: ${res?.enabled === 1 ? "yes" : "no"}`);
            if (res?.link) info(`Link: ${res.link}`);
            if (res?.expiration_date) info(`Expires: ${new Date(res.expiration_date).toISOString()}`);
        },
    });

    define({
        spec: "blocked <groupId>",
        about: "Show who is blocked from the group",
        failure: "Get blocked members failed",
        setup: (cmd) =>
            cmd
                .option("-c, --count <n>", "How many entries per page", intOption, 50)
                .option("-p, --page <n>", "Which page, counted from 1", intOption, 1),
        call: (api, groupId, opts) => api.getGroupBlockedMember({ page: opts.page, count: opts.count }, groupId),
        say: (res) => {
            const list = res?.blocked_members || [];
            info(`${list.length} blocked member(s)`);
            for (const m of list) console.log(`  ${m.id}  ${m.dName || m.zaloName || "?"}`);
            if (res?.has_more) info("(more pages available)");
        },
    });

    define({
        spec: "note-create <groupId> <title>",
        about: "Write a new note on the group board",
        failure: "Create note failed",
        setup: (cmd) => cmd.option("--pin", "Also pin it to the top of the chat"),
        call: (api, groupId, title, opts) => api.createNote({ title, pinAct: opts.pin || false }, groupId),
        say: (_r, groupId) => success(`Note created in group ${groupId}`),
    });

    // Not built with define(): the pin flags are checked before the session is touched.
    groups
        .command("note-edit <groupId> <noteId> <title>")
        .description("Change the text of a group note; its pin is left alone unless --pin or --unpin is given")
        .option("--pin", "Pin the note")
        .option("--unpin", "Remove the note from the pinned bar")
        .option("--keep-pin", "Do not touch the pin (same as giving no pin flag)")
        .action(async (groupId, noteId, title, opts) => {
            try {
                const act = pinActFrom(opts);
                const saved = await editNote(getApi(), groupId, noteId, title, act);
                const suffix = { [PIN_ACT.pin]: ", pinned", [PIN_ACT.unpin]: ", unpinned" }[act] || "";
                output(saved, asJson(), () => success(`Note ${noteId} updated${suffix}`));
            } catch (err) {
                error(`Edit note failed: ${err.message}`);
            }
        });

    define({
        spec: "note-list <groupId>",
        about: "Show what is on a group board: notes, pinned messages and polls",
        failure: "List notes failed",
        setup: (cmd) =>
            cmd
                .option("-t, --type <type>", "Which kind to show: note, pin, poll or all", "all")
                .option("-c, --count <n>", "Page size requested from Zalo", intOption, 20)
                .option("--max-pages <n>", "Give up after this many pages", intOption, 10),
        call: async (api, groupId, opts) => {
            const board = await listBoard(api, groupId, {
                type: opts.type,
                count: opts.count,
                maxPages: opts.maxPages,
            });
            return { groupId, type: opts.type, ...board };
        },
        say: (res, groupId) => {
            info(`${res.items.length} item(s) on the board of group ${groupId}`);
            for (const rec of res.items) console.log(`  ${describeItem(rec)}`);
            if (res.truncated) info("(stopped at --max-pages; there may be more)");
        },
    });

    define({
        spec: "invite-boxes",
        about: "Show the group invitations you have received",
        failure: "Get invite boxes failed",
        call: (api) => api.getGroupInviteBoxList(),
        say: (res) => {
            const invites = res?.invitations || [];
            info(`${invites.length} invitation(s) (total: ${res?.total || 0})`);
            for (const { groupInfo, inviterInfo } of invites) {
                console.log(
                    `  ${groupInfo?.groupId || "?"}  "${groupInfo?.name || "?"}" from ${inviterInfo?.dName || "?"}`,
                );
            }
        },
    });

    define({
        spec: "join-invite <groupId>",
        about: "Accept an invitation waiting in your invite box",
        failure: "Join invite failed",
        call: (api, groupId) => api.joinGroupInviteBox(groupId),
        say: (_r, groupId) => success(`Joined group ${groupId} via invitation`),
    });

    define({
        spec: "delete-invite <groupIds...>",
        about: "Throw away invitations from the invite box",
        failure: "Delete invite failed",
        setup: (cmd) => cmd.option("--block", "Refuse any later invitation from these groups"),
        call: (api, groupIds, opts) => api.deleteGroupInviteBox(groupIds, opts.block || false),
        say: (_r, groupIds, opts) =>
            success(`Deleted ${groupIds.length} invitation(s)${opts.block ? " (blocked future)" : ""}`),
    });

    define({
        spec: "invite-to <userId> <groupIds...>",
        about: "Send one user an invitation to several groups",
        failure: "Invite to groups failed",
        call: (api, userId, groupIds) => api.inviteUserToGroups(userId, groupIds),
        say: (_r, userId, groupIds) => success(`Invited ${userId} to ${groupIds.length} group(s)`),
    });

    define({
        spec: "disperse <groupId>",
        about: "Dissolve a group for everyone - this cannot be undone",
        failure: "Disperse group failed",
        call: (api, groupId) => api.disperseGroup(groupId),
        say: (_r, groupId) => success(`Group ${groupId} dispersed`),
    });
}
