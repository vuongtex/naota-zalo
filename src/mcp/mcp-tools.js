/**
 * The zalo_* tools this MCP server offers. registerTools() adds all fifteen:
 *   reading:   zalo_get_messages, zalo_get_history, zalo_search_history, zalo_list_threads,
 *              zalo_search_threads, zalo_get_group_joins, zalo_get_labels, zalo_view_media
 *   acting:    zalo_send_message, zalo_send_typing, zalo_send_file, zalo_add_reaction, zalo_mark_read
 *   groups:    zalo_list_join_requests, zalo_review_join_requests
 *
 * Every handler answers with one JSON text block; a failure becomes "Error: <reason>" with isError set,
 * and is logged to stderr, never thrown back at the transport.
 */

import { z } from "zod";
import { downloadMedia, openFile } from "./media-downloader.js";
import { parseTimeBoundary } from "./history-store.js";
import { ADMIN_HINT, pendingFromApi, reviewOutcomes } from "./join-requests.js";
import { createLabelReader, labelsOfThread } from "./labels.js";
import { REACTIONS, reactToMessage } from "./reactions.js";
import { MAX_FILES_PER_SEND, sendFileFromOutbox } from "./send-file.js";
import { buildQuote } from "./reply-quote.js";
import { OUTBOX_DIR } from "../core/send-files.js";
import { getApi, isLoggedIn } from "../core/zalo-client.js";

/**
 * Formatting codes zca-js understands in `sendMessage({ msg, styles })` (its TextStyle values):
 * bold, italic, underline, strikethrough, four colours (red, orange, yellow, green),
 * small and big size, bullet list and numbered list.
 */
export const STYLE_CODES = [
    "b",
    "i",
    "u",
    "s",
    "c_db342e",
    "c_f27806",
    "c_f7b503",
    "c_15a85f",
    "f_13",
    "f_18",
    "lst_1",
    "lst_2",
];

/** Upper bound on style ranges accepted in one message. */
const STYLE_LIMIT = 100;

/** zca-js ThreadType: 0 is a person, 1 a group. Tools default to a person. */
const DM = 0;

const THREAD_KIND_HINT = "threadType: 0=DM(User), 1=Group.";

/** Shown on every read whose coverage may have holes; NAOTA's agents rely on this wording. */
const SYNC_HINT =
    " Every result carries `sync`: if `sync.complete` is false, the connection was down during part of the period and a message from then may be missing here, so do not conclude the contact did not reply (or approved): keep any step that waits on a reply on hold and tell the owner.";

// ---------- schema pieces shared by several tools ----------

const threadKind = (note = "Thread type: 0=DM(User), 1=Group") =>
    z.number().int().min(0).max(1).default(DM).describe(note);

const optionalText = (note) => z.string().optional().nullable().describe(note);

const timeBound = (note) => z.union([z.string(), z.number()]).optional().nullable().describe(note);

const kindFilter = () =>
    z.enum(["group", "dm", "all"]).default("all").describe("Which threads: 'dm', 'group', or 'all'");

const FROM_NOTE = "'YYYY-MM-DD', ISO datetime, or epoch ms";
const TO_NOTE = "'YYYY-MM-DD' (inclusive), ISO datetime, or epoch ms";

// ---------- result wrappers ----------

const reply = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
const refuse = (reason) => ({ content: [{ type: "text", text: `Error: ${reason}` }], isError: true });

/** Put each message's thread display name on it, when the name cache knows the thread. */
function nameThreads(messages, nameCache) {
    if (!nameCache) return messages;
    messages.forEach((m) => {
        const known = nameCache.get(m.threadId);
        if (known) m.threadName = known.name;
    });
    return messages; // same array, for chaining
}

/**
 * Add the fifteen zalo_* tools to an MCP server.
 * `api` is the zca-js instance of the session that started the server; `buffer` holds live messages,
 * `filter` is the watched-thread filter (unused by the tools themselves), `config` the MCP config.
 * The remaining stores are optional: `nameCache` (thread names), `historyStore` (recorded history),
 * `joinLog` (group joins) and `syncLog` (live-connection coverage, reported as `sync` on reads).
 * Missing stores make the tools that need them answer with an error instead of crashing.
 */
export function registerTools(server, api, buffer, filter, config, nameCache, historyStore, joinLog, syncLog) {
    const pollDefault = config.limits?.maxMessagesPerPoll ?? 20;
    const media = config.media || {};

    // Which zca-js instance to talk to right now. A reconnect logs in again and moves the listener to a
    // fresh instance (see src/commands/mcp.js); the `api` handed to us belongs to the session that dropped,
    // and sending through it could look successful while Zalo never delivers the message.
    const currentApi = () => {
        if (isLoggedIn()) return getApi();
        return api;
    };

    // Coverage report for a read window (1.5.0): could every message of that period be here?
    // Left out entirely when no sync log is wired in (tests, older setups).
    const coverage = (from, to) => (syncLog ? syncLog.status(from, to) : undefined);

    const firstTimestamp = (list) => {
        if (list.length === 0) return null;
        return list[0].timestamp ?? null;
    };

    /**
     * Register one tool with shared error handling.
     * @param {string} name
     * @param {{ title: string, description: string, input: object }} spec
     * @param {(args: object) => Promise<object>|object} run - returns a ready MCP result
     * @param {(e: Error) => string} [explain] - error text for the caller (default: the message)
     */
    function tool(name, { title, description, input }, run, explain = (e) => e.message) {
        server.registerTool(name, { title, description, inputSchema: z.object(input) }, async (args) => {
            try {
                return await run(args);
            } catch (e) {
                console.error(`[mcp-tools] ${name} error:`, e.message);
                return refuse(explain(e));
            }
        });
    }

    const withAdminHint = (e) => `${e.message}. ${ADMIN_HINT}`;

    tool(
        "zalo_get_messages",
        {
            title: "Get Zalo Messages",
            description:
                "Read new messages from watched Zalo threads (direct chats and groups) out of the live buffer, " +
                "everything since the last read. For incremental polling pass back the 'since' cursor the previous " +
                "response returned. A message with isSelf: true was sent from this account (typed on the phone, or " +
                "sent by you), so never answer it as though a contact wrote it. A message with recovered: true came " +
                "in through Zalo's replay after the connection had been down." +
                SYNC_HINT,
            input: {
                threadId: z.string().optional().describe("Only this thread; omit to read every watched thread."),
                since: z.number().int().min(0).default(0).describe("Cursor returned by the previous read"),
                limit: z.number().int().min(1).max(100).default(pollDefault).describe("Most messages to return"),
                recalls: z
                    .boolean()
                    .optional()
                    .describe(
                        'Also return an entry of type "undo" each time someone takes a message back; ' +
                            "undo.targetMsgId is the message that was taken back",
                    ),
            },
        },
        ({ threadId, since, limit, recalls }) => {
            const page = recalls
                ? buffer.read(threadId, since, limit, { recalls })
                : buffer.read(threadId, since, limit);
            page.sync = coverage(null, null);
            nameThreads(page.messages, nameCache);
            return reply(page);
        },
    );

    tool(
        "zalo_send_message",
        {
            title: "Send Zalo Message",
            description:
                `Send a text message into a Zalo thread (direct chat or group). ${THREAD_KIND_HINT} ` +
                "To format part of the text pass `styles`, a list of { start, len, st }: start and len count " +
                "UTF-16 units (the way JavaScript measures strings), and st is one of b (bold), i (italic), " +
                "u (underline), s (strikethrough), c_db342e (red), c_f27806 (orange), c_f7b503 (yellow), " +
                "c_15a85f (green), f_13 (small), f_18 (big), lst_1 (bullet list), lst_2 (numbered list). " +
                "To answer an earlier message as a quote-reply (Zalo then shows that message above yours) pass " +
                "`replyToMsgId`: the `id` of a TEXT message in the same thread, as read with zalo_get_messages / " +
                "zalo_get_history.",
            input: {
                threadId: z.string().describe("Thread to send into"),
                text: z.string().min(1).describe("The message text"),
                threadType: threadKind(),
                styles: z
                    .array(
                        z.object({
                            start: z.number().int().min(0),
                            len: z.number().int().min(1),
                            st: z.enum(STYLE_CODES),
                        }),
                    )
                    .max(STYLE_LIMIT)
                    .optional()
                    .describe("Formatting ranges [{ start, len, st }], counted in UTF-16 units"),
                replyToMsgId: z
                    .string()
                    .optional()
                    .describe("Id of an earlier text message of this thread to quote-reply to"),
            },
        },
        async ({ threadId, text, threadType, styles, replyToMsgId }) => {
            // Zalo refuses the whole message when one range runs past the end, so such ranges are dropped.
            const fitting = (styles ?? []).filter((r) => r.start + r.len <= text.length);
            let payload = text;
            if (fitting.length > 0) payload = { msg: text, styles: fitting };
            if (replyToMsgId) {
                // Throws before sending when the message cannot be quoted: better no reply than one without its quote.
                const quote = buildQuote(threadId, replyToMsgId, { buffer, historyStore });
                const base = typeof payload === "string" ? { msg: payload } : payload;
                payload = { ...base, quote };
            }
            const sent = await currentApi().sendMessage(payload, threadId, Number(threadType));
            return reply({ success: true, messageId: sent?.message?.msgId ?? sent?.msgId ?? null });
        },
    );

    tool(
        "zalo_send_typing",
        {
            title: "Show Typing in a Zalo Chat",
            description:
                "Make the other side of a Zalo thread see 'typing...', the way a person composing a reply shows up. " +
                "The indicator disappears by itself after a few seconds, so repeat the call every few seconds for " +
                `as long as you are still writing. ${THREAD_KIND_HINT}`,
            input: {
                threadId: z.string().describe("Thread to show the indicator in"),
                threadType: threadKind(),
            },
        },
        async ({ threadId, threadType }) => {
            await currentApi().sendTypingEvent(threadId, Number(threadType));
            return reply({ success: true });
        },
    );

    tool(
        "zalo_send_file",
        {
            title: "Send Zalo File",
            description:
                "Send one or more files (xlsx, pdf, docx, zip, mp4, images...) into a Zalo thread, optionally with " +
                `a caption. Only files located in ${OUTBOX_DIR} can be sent, so copy a file there first. ` +
                "If Zalo has not confirmed the upload after about a minute the call fails with a clear error and " +
                `nothing is sent. ${THREAD_KIND_HINT}`,
            input: {
                threadId: z.string().describe("Thread to send into"),
                paths: z
                    .array(z.string())
                    .min(1)
                    .max(MAX_FILES_PER_SEND)
                    .describe("Absolute paths of files in the outbox folder"),
                caption: z.string().default("").describe("Text that goes with the files"),
                mentions: z
                    .array(z.string())
                    .optional()
                    .describe(
                        "Tag people in the caption, each as pos:userId:len (e.g. 0:USER_ID:5); userId -1 tags @All. " +
                            "Only in a group and with exactly one jpg, png or webp picture; otherwise the files are " +
                            "sent untagged and the result says tagged: false with a note",
                    ),
                threadType: threadKind(),
            },
        },
        // Upload confirmations reach the listener of the current session, so send through that instance.
        async (args) => reply(await sendFileFromOutbox(currentApi(), args)),
    );

    tool(
        "zalo_add_reaction",
        {
            title: "React to a Zalo Message",
            description:
                "Add an emoji reaction to a message in a Zalo thread, or remove this account's reaction with " +
                'reaction: "none". The contact can see it. When contacts react, their reactions show up in ' +
                'zalo_get_messages as entries of type "reaction": reaction.targetMsgId is the message they reacted ' +
                `to, and reaction.removed means they withdrew it. ${THREAD_KIND_HINT}`,
            input: {
                threadId: z.string().describe("Thread that holds the message"),
                msgId: z
                    .string()
                    .describe("The message to react to (`id` from zalo_get_messages, `msgId` from history)"),
                reaction: z
                    .string()
                    .describe(
                        `A name (${Object.keys(REACTIONS).join(", ")}), the emoji itself (❤️ 👍 😆 ...), or "none" to take it off`,
                    ),
                cliMsgId: z
                    .string()
                    .optional()
                    .describe("cliMsgId of the message; optional, found in the buffer or history when left out"),
                threadType: threadKind(),
            },
        },
        async (args) => reply(await reactToMessage(currentApi(), args, { buffer, historyStore })),
    );

    tool(
        "zalo_list_threads",
        {
            title: "List Zalo Threads",
            description:
                "List every Zalo thread that currently has messages in the buffer, with its unread count. " +
                "Handy for finding out which conversations are active.",
            input: { type: kindFilter() },
        },
        ({ type }) => {
            const rows = [];
            for (const stat of buffer.getStats(0)) {
                const kind = buffer.getThreadType(stat.threadId) ?? "unknown";
                if (type !== "all" && kind !== type) continue;
                const known = nameCache?.get(stat.threadId);
                const row = { ...stat, threadType: kind };
                // The cache stores "?" for a group whose name has not been fetched yet; that is not a name.
                row.name = known?.name && known.name !== "?" ? known.name : null;
                if (known?.memberCount !== undefined) row.memberCount = known.memberCount;
                rows.push(row);
            }
            return reply({ threads: rows, total: rows.length });
        },
    );

    tool(
        "zalo_search_threads",
        {
            title: "Search Zalo Threads",
            description:
                "Find groups or direct chats by name, with fuzzy matching that understands Vietnamese. " +
                "Use it to look up a thread ID from a name.",
            input: {
                query: z.string().min(1).describe("Words to look for (fuzzy; ignores case and accents)"),
                type: kindFilter(),
                limit: z.number().int().min(1).max(50).default(10).describe("Most results to return"),
            },
        },
        ({ query, type, limit }) => {
            if (!nameCache?.ready) return refuse("Thread name cache not initialized yet. Try again shortly.");
            const results = nameCache.search(query, type, limit);
            return reply({ results, total: results.length });
        },
    );

    tool(
        "zalo_mark_read",
        {
            title: "Mark Zalo Messages Read",
            description:
                "Drop buffered messages up to and including a cursor. Pass the cursor that zalo_get_messages returned.",
            input: {
                cursor: z.number().int().min(0).describe("A cursor from an earlier zalo_get_messages response"),
            },
        },
        ({ cursor }) => reply({ success: true, discarded: buffer.markRead(cursor) }),
    );

    tool(
        "zalo_get_history",
        {
            title: "Get Zalo Message History",
            description:
                "Message history of one Zalo direct chat or group, served from what this MCP server has recorded: " +
                "every (re)connect seeds it with the Zalo server's backfill of the recent window (about 2 weeks), " +
                "and new messages are added as they arrive. Messages come oldest→newest; each carries 'replyTo' " +
                "(the message it answers) and 'mentions' when there are any. Filter with 'senderId' (one person) " +
                "and 'since'/'until' (a date range). To go further back, pass the 'cursor' of the previous " +
                "response as 'lastMsgId'. Older archives outside Zalo's replay window cannot be fetched through " +
                "any API." +
                SYNC_HINT,
            input: {
                threadId: z.string().describe("Thread whose history to read"),
                threadType: threadKind("Thread type: 0=DM(User), 1=Group (only labels the response)"),
                senderId: optionalText("Only messages from this user id"),
                since: timeBound(`Only messages at or after this time: ${FROM_NOTE}`),
                until: timeBound(`Only messages at or before this time: ${TO_NOTE}`),
                limit: z.number().int().min(1).max(200).default(50).describe("Most messages to fetch"),
                lastMsgId: optionalText("Paging cursor: the previous response's 'cursor', to go further back"),
            },
        },
        ({ threadId, threadType, senderId, since, until, limit, lastMsgId }) => {
            if (!historyStore) return refuse("History store unavailable — restart the MCP server.");
            const from = parseTimeBoundary(since);
            const to = parseTimeBoundary(until, true);
            const page = historyStore.query({
                threadId,
                senderId: senderId || null,
                since: from,
                until: to,
                limit,
                before: lastMsgId || null,
            });
            nameThreads(page.messages, nameCache);
            // The window reported on is the range asked for. With no `since`, a partial page counts from its
            // oldest message, and the full thread counts from the start of recording, so an outage before the
            // only message we hold (when the contact's answer may have come) still shows up.
            let windowStart = from;
            if (windowStart === null || windowStart === undefined) {
                windowStart = lastMsgId || page.hasMore ? firstTimestamp(page.messages) : null;
            }
            return reply({
                threadId,
                threadType: threadType === 0 ? "dm" : "group",
                count: page.messages.length,
                messages: page.messages,
                cursor: page.cursor,
                hasMore: page.hasMore,
                sync: coverage(windowStart, to),
            });
        },
    );

    tool(
        "zalo_search_history",
        {
            title: "Search Zalo Message History",
            description:
                "Search recorded message history ACROSS every thread (or just one), by sender and/or date range. " +
                "Good for 'everything person X wrote' (their direct chat plus their messages in all groups) or " +
                "'all messages between two dates'. Messages come oldest→newest with 'replyTo' and 'mentions'. " +
                "Give at least one of senderId / since / until (or a threadId) to narrow it down. Coverage is the " +
                "same as zalo_get_history (about a 2-week replay window plus live messages since the server started)." +
                SYNC_HINT,
            input: {
                senderId: optionalText("Only messages from this user id"),
                threadId: optionalText("Only this thread; omit to search all threads"),
                since: timeBound(`Only messages at or after this time: ${FROM_NOTE}`),
                until: timeBound(`Only messages at or before this time: ${TO_NOTE}`),
                limit: z.number().int().min(1).max(200).default(50).describe("Most messages to return"),
                before: optionalText("Paging cursor: the previous response's 'cursor', to go further back"),
            },
        },
        ({ senderId, threadId, since, until, limit, before }) => {
            if (!historyStore) return refuse("History store unavailable — restart the MCP server.");
            // Decide "was a filter given" on the parsed boundaries, so a real epoch-0 time still counts.
            const from = parseTimeBoundary(since);
            const to = parseTimeBoundary(until, true);
            const noFilter = !senderId && !threadId && from === null && to === null;
            if (noFilter) return refuse("Provide at least one filter: senderId, threadId, since, or until.");
            const page = historyStore.query({
                threadId: threadId || null,
                senderId: senderId || null,
                since: from,
                until: to,
                limit,
                before: before || null,
            });
            nameThreads(page.messages, nameCache);
            return reply({
                count: page.messages.length,
                messages: page.messages,
                cursor: page.cursor,
                hasMore: page.hasMore,
                sync: coverage(from, to),
            });
        },
    );

    tool(
        "zalo_get_group_joins",
        {
            title: "Get Zalo Group Joins",
            description:
                "Who joined a Zalo group and exactly WHEN, newest last. Built from Zalo's live join events while " +
                "this MCP server is connected (joined by link, approved, or added by someone) and saved to disk, " +
                "so it survives restarts. Zalo's member list carries no join date, which means people who joined " +
                "before recording began, or while the server was offline, are missing. Each join also shows up in " +
                "the live feed (zalo_get_messages) as a message of type 'group.join' from the newcomer.",
            input: {
                threadId: optionalText("Group ID; omit for every group"),
                userId: optionalText("Only this member"),
                since: timeBound(`Only joins at or after this time: ${FROM_NOTE}`),
                until: timeBound(`Only joins at or before this time: ${TO_NOTE}`),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(500)
                    .default(50)
                    .describe("Most joins to return (latest first kept)"),
            },
        },
        ({ threadId, userId, since, until, limit }) => {
            if (!joinLog) return refuse("Join log unavailable - restart the MCP server.");
            const found = joinLog.query({
                threadId: threadId || null,
                userId: userId || null,
                since: parseTimeBoundary(since),
                until: parseTimeBoundary(until, true),
                limit,
            });
            const joins = found.joins.map((j) => ({
                threadId: j.groupId,
                groupName: j.groupName || nameCache?.get(j.groupId)?.name || null,
                userId: j.userId,
                userName: j.userName,
                addedBy: j.addedBy,
                addedByMe: j.addedByMe,
                time: j.time,
                timeISO: new Date(j.time).toISOString(),
            }));
            return reply({ count: joins.length, total: found.total, joins });
        },
    );

    tool(
        "zalo_list_join_requests",
        {
            title: "List Zalo Group Join Requests",
            description:
                "Who is waiting to be approved into a Zalo group (only for groups where joining needs approval), " +
                "with each applicant's userId and display name. " +
                ADMIN_HINT +
                " Fresh requests also arrive in zalo_get_messages as 'group.join_request' messages.",
            input: { threadId: z.string().describe("Group ID") },
        },
        async ({ threadId }) => {
            const pending = pendingFromApi(await currentApi().getPendingGroupMembers(threadId));
            return reply({
                threadId,
                groupName: nameCache?.get(threadId)?.name || null,
                count: pending.requests.length,
                requests: pending.requests,
                time: pending.time,
            });
        },
        withAdminHint,
    );

    tool(
        "zalo_review_join_requests",
        {
            title: "Approve or Reject Zalo Group Join Requests",
            description:
                "Let in, or turn away, people waiting to join a Zalo group; take the userIds from " +
                "zalo_list_join_requests. You get one outcome per person: done, not_pending (no longer waiting), " +
                "already_member, no_permission, or error_<code>. " +
                ADMIN_HINT,
            input: {
                threadId: z.string().describe("Group ID"),
                userIds: z.array(z.string()).min(1).max(100).describe("Applicants to decide on"),
                action: z.enum(["approve", "reject"]).describe("approve admits them, reject declines them"),
            },
        },
        async ({ threadId, userIds, action }) => {
            const unique = new Set();
            for (const raw of userIds) {
                const id = String(raw).trim();
                if (id) unique.add(id);
            }
            const members = [...unique];
            if (members.length === 0) return refuse("No userIds given.");
            const answer = await currentApi().reviewPendingMemberRequest(
                { members, isApprove: action === "approve" },
                threadId,
            );
            const results = reviewOutcomes(answer, members);
            const done = results.reduce((n, r) => n + (r.outcome === "done" ? 1 : 0), 0);
            return reply({ threadId, action, done, results });
        },
        withAdminHint,
    );

    const labelReader = createLabelReader({ getLabels: () => currentApi().getLabels() });
    tool(
        "zalo_get_labels",
        {
            title: "Get Zalo Chat Labels",
            description:
                "The labels (tags) the owner gave chats in the Zalo app, such as Family, Friends or Customer. " +
                "With a threadId you get only that chat's labels (an empty list when it has none). Without one " +
                "you get every label and the chats under it (threadId plus threadType, 0=DM(User), 1=Group). " +
                "Results are cached for one minute; pass refresh: true right after the owner edited labels.",
            input: {
                threadId: z.string().optional().describe("Only this chat's labels; omit for all labels."),
                refresh: z.boolean().default(false).describe("Ask Zalo now instead of using the one-minute cache"),
            },
        },
        async ({ threadId, refresh }) => {
            const { labels, version, cached } = await labelReader({ refresh });
            if (!threadId) return reply({ count: labels.length, labels, version, cached });
            return reply({ threadId, labels: labelsOfThread(labels, threadId), version, cached });
        },
    );

    tool(
        "zalo_view_media",
        {
            title: "View Zalo Media",
            description:
                "Open a Zalo image, audio or video file in the system's viewer. Media is downloaded automatically " +
                "as it arrives, sorted into one folder per thread with the date and sender in the file name. " +
                "A file that has not been downloaded yet is fetched first and then opened.",
            input: {
                messageId: z.string().describe("ID of a zalo_get_messages message that has a media attachment"),
                threadId: z.string().optional().describe("Thread to look in; omit to look in all threads."),
                open: z
                    .boolean()
                    .default(media.autoOpen ?? true)
                    .describe("Show the file in the system viewer"),
            },
        },
        async ({ messageId, threadId, open }) => {
            const message = buffer.read(threadId, 0, 9999).messages.find((m) => m.id === messageId);
            if (!message) return refuse(`Message ${messageId} not found in buffer`);
            if (!message.attachment?.url) return refuse(`Message ${messageId} has no media attachment`);

            // Prefer the copy auto-download already saved; fetch it now only when there is none.
            let file = message.attachment.localPath;
            if (!file) {
                const saved = await downloadMedia(message, {
                    downloadDir: media.downloadDir || undefined,
                    autoOpen: false,
                    threadName: nameCache?.get(message.threadId)?.name || null,
                });
                file = saved.path;
            }
            if (open) openFile(file);
            return reply({ success: true, path: file, mediaType: message.type });
        },
    );
}
