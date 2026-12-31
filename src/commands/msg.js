/**
 * `msg` command group: everything that puts a message into a chat (text with formatting, pictures,
 * files, contact and bank cards, VietQR, stickers, voice, links, video) plus the follow-up actions on
 * a message (react, delete, recall, forward) and reading old messages over the live connection.
 */

import { resolve } from "path";
import { getApi } from "../core/zalo-client.js";
import {
    isListening,
    mentionProblem,
    needsLiveConfirm,
    parseMentions,
    sendAttachments,
    UPLOAD_CONFIRM_TIMEOUT_MS,
} from "../core/send-files.js";
import { readGroupMessages } from "../core/group-messages.js";
import { storedMessages } from "../core/stored-messages.js";
import { extractMessageText } from "../utils/extract-message-text.js";
import { success, error, info, warning, output } from "../utils/output.js";
import { intOption } from "../utils/int-option.js";

/** How long `--listen` waits for its own WebSocket to come up, in seconds. */
const OWN_SOCKET_WAIT_S = 15;
/** How long `msg history` waits for its WebSocket to come up, in milliseconds. */
const HISTORY_CONNECT_MS = 10000;

const REACTION_CODES = ":> (haha), /-heart (heart), /-strong (like), :o (wow), :-(( (cry), :-h (angry)";

const LISTEN_HELP =
    "Open a live WebSocket just for this send (non-image files need one). Zalo allows one Web session per " +
    "account, so this kicks out any other, including a running MCP server; if one is running, use its zalo_send_file tool";

/** Adds the shared `-t, --type` option (0 = person, 1 = group) to a sub-command. */
const withThreadType = (cmd, about = "Conversation kind: 0=User, 1=Group") => cmd.option("-t, --type <n>", about, "0");

/**
 * Wraps a command body so a failure prints as one red line, optionally prefixed
 * (`"<prefix>: <reason>"`). `after` runs once that line is out.
 */
function guarded(prefix, body, after) {
    return async (...args) => {
        try {
            await body(...args);
        } catch (e) {
            error(prefix ? `${prefix}: ${e.message}` : e.message);
            if (after) after();
        }
    };
}

// ---------------------------------------------------------------------------------------------
// Text formatting: names accepted by --style / {name:...} and the zca-js TextStyle code of each.
// ---------------------------------------------------------------------------------------------

const STYLE_CODE = Object.fromEntries(
    [
        [["bold", "b"], "b"],
        [["italic", "i"], "i"],
        [["underline", "u"], "u"],
        [["strikethrough", "s"], "s"],
        [["red"], "c_db342e"],
        [["orange"], "c_f27806"],
        [["yellow"], "c_f7b503"],
        [["green"], "c_15a85f"],
        [["small"], "f_13"],
        [["big"], "f_18"],
    ].flatMap(([names, code]) => names.map((n) => [n, code])),
);

/**
 * Markup passes, applied one after another over the text as it shrinks. Each entry gives the
 * pattern and how to read [style code, inner text] out of a hit. `**` has to run before `*`.
 */
const MARKUP_PASSES = [
    [/\*\*(.+?)\*\*/g, (hit) => ["b", hit[1]]],
    [/\*(.+?)\*/g, (hit) => ["i", hit[1]]],
    [/__(.+?)__/g, (hit) => ["u", hit[1]]],
    [/~~(.+?)~~/g, (hit) => ["s", hit[1]]],
    [/\{(red|orange|yellow|green|big|small):(.+?)\}/g, (hit) => [STYLE_CODE[hit[1]], hit[2]]],
];

/**
 * `--md`: unwrap `**b** *i* __u__ ~~s~~ {red|orange|yellow|green|big|small:text}` and return the bare
 * text with one `{ start, len, st }` range per unwrapped span. Each offset is taken on the text as it
 * stood when that span was unwrapped; later passes do not move ranges found earlier.
 */
function markdownToStyles(text) {
    const ranges = [];
    let current = text;
    for (const [pattern, read] of MARKUP_PASSES) {
        // exec() on a /g pattern resumes at lastIndex and resets it to 0 when nothing is left.
        pattern.lastIndex = 0;
        let hit;
        while ((hit = pattern.exec(current))) {
            const [st, inner] = read(hit);
            current = current.slice(0, hit.index) + inner + current.slice(hit.index + hit[0].length);
            ranges.push({ start: hit.index, len: inner.length, st });
            pattern.lastIndex = hit.index + inner.length;
        }
    }
    return { plain: current, styles: ranges };
}

/** `--style start:len:name` items to ranges; names missing from STYLE_CODE are ignored. */
function styleSpecsToRanges(specs) {
    const ranges = [];
    for (const spec of specs) {
        const [start, len, name] = spec.split(":");
        const st = STYLE_CODE[name];
        if (st) ranges.push({ start: Number(start), len: Number(len), st });
    }
    return ranges;
}

/** What `sendMessage` receives: the bare string, or an object once mentions or styles exist. */
function messagePayload(text, mentions, styles) {
    if (!mentions.length && !styles.length) return text;
    const payload = { msg: text };
    if (mentions.length) payload.mentions = mentions;
    if (styles.length) payload.styles = styles;
    return payload;
}

// ---------------------------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------------------------

/**
 * Start this process's own listener and resolve once it reports `connected`. Zalo keeps a single Web
 * connection per account, so this evicts any other session (an `mcp start` exits when that happens);
 * it is only meant for a machine where no MCP server runs.
 */
function connectOwnSocket(api) {
    return new Promise((ok, fail) => {
        const deadline = setTimeout(
            () => fail(new Error(`Zalo live connection did not open within ${OWN_SOCKET_WAIT_S}s`)),
            OWN_SOCKET_WAIT_S * 1000,
        );
        api.listener.once("connected", () => {
            clearTimeout(deadline);
            ok();
        });
        api.listener.once("closed", (code) => {
            clearTimeout(deadline);
            fail(new Error(`Zalo live connection closed (code ${code})`));
        });
        api.listener.start({ retryOnClose: false });
    });
}

/**
 * zca-js keeps a 5-minute upload callback alive after a send that timed out, which would hold the
 * process open; quit a moment later unless nothing else is pending.
 */
const quitShortly = () => setTimeout(() => process.exit(), 200).unref();

/** send-image and send-file share this: one zca-js call, with a deadline on upload confirmation. */
async function sendLocalFiles(threadId, paths, opts) {
    const api = getApi();
    const files = paths.map((p) => resolve(p));
    const seconds = Number(opts.timeout);
    const timeoutMs = seconds > 0 ? seconds * 1000 : UPLOAD_CONFIRM_TIMEOUT_MS;
    const openHere = Boolean(opts.listen) && files.some(needsLiveConfirm) && !isListening(api);
    if (openHere) await connectOwnSocket(api);
    try {
        const mentions = parseMentions(opts.mention);
        const content = { msg: opts.caption, paths: files };
        const note = mentions.length ? mentionProblem(mentions, content, Number(opts.type)) : null;
        if (!note) content.mentions = mentions;
        const result = await sendAttachments(api, content, threadId, Number(opts.type), { timeoutMs });
        if (mentions.length) Object.assign(result, note ? { tagged: false, note } : { tagged: true });
        return result;
    } finally {
        if (openHere) api.listener.stop();
    }
}

/** Loaded on demand: only the bank commands need it (and its fetch dependency). */
const bankHelpers = () => import("../utils/bank-helpers.js");

// ---------------------------------------------------------------------------------------------
// History over the live connection
// ---------------------------------------------------------------------------------------------

/** Start the listener for `msg history`; rejects on timeout or on a listener `error`. */
function startHistoryListener(api) {
    return new Promise((ok, fail) => {
        const deadline = setTimeout(() => fail(new Error("Listener connection timeout")), HISTORY_CONNECT_MS);
        api.listener.on("connected", () => {
            clearTimeout(deadline);
            ok();
        });
        api.listener.on("error", (err) => {
            clearTimeout(deadline);
            fail(err);
        });
        api.listener.start({ retryOnClose: false });
    });
}

/** Ask for one page of older messages; resolves with null when nothing arrives within `waitMs`. */
function requestPage(api, threadType, beforeId, waitMs) {
    return new Promise((done) => {
        let timer = null;
        const onPage = (messages) => {
            clearTimeout(timer);
            api.listener.removeListener("old_messages", onPage);
            done(messages);
        };
        timer = setTimeout(() => {
            api.listener.removeListener("old_messages", onPage);
            done(null);
        }, waitMs);
        api.listener.on("old_messages", onPage);
        api.listener.requestOldMessages(threadType, beforeId);
    });
}

/** Flatten a raw zca-js message into the row printed by `msg history`. */
function historyRow(raw) {
    const d = raw.data;
    const isText = typeof d?.content === "string";
    return {
        msgId: d?.msgId,
        threadId: raw.threadId,
        senderId: d?.uidFrom || null,
        senderName: d?.dName || null,
        text: isText ? d.content : extractMessageText(d?.content, d?.msgType),
        timestamp: d?.ts ? Number(d.ts) : null,
        type: isText ? "text" : d?.msgType || "attachment",
    };
}

/** The same row for a message taken from the history saved on this machine. */
const savedRow = ({ msgId, threadId, senderId, senderName, text, timestamp, type }) => ({
    msgId,
    threadId,
    senderId: senderId || null,
    senderName: senderName || null,
    text,
    timestamp,
    type,
});

/** Old messages come back for every chat: keep those in the thread or sent by that user id. */
function belongsTo(raw, threadId) {
    const want = String(threadId);
    return String(raw.threadId || "") === want || String(raw.data?.uidFrom || "") === want;
}

/**
 * Page backwards until `limit` rows are kept, a page is empty, or the cursor stops moving. `answered` is false
 * when Zalo left a request unanswered, so what is there may stop short.
 */
async function collectHistory(api, threadId, threadType, limit, waitMs) {
    const rows = [];
    let cursor = null;
    let more = true;
    let answered = true;
    while (more && rows.length < limit) {
        const page = await requestPage(api, threadType, cursor, waitMs);
        if (page === null) answered = false;
        if (!page || page.length === 0) break;
        for (const raw of page) {
            if (rows.length >= limit) break;
            if (belongsTo(raw, threadId)) rows.push(historyRow(raw));
        }
        const tail = page[page.length - 1]?.data;
        const next = tail?.actionId || tail?.msgId;
        if (!next || next === cursor) more = false;
        cursor = next;
    }
    return { rows: rows.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)), answered };
}

/** A direct chat, over a WebSocket of its own; what Zalo leaves out is filled from the saved history. */
async function directHistory(api, threadId, limit, waitMs) {
    await startHistoryListener(api);
    const { rows, answered } = await collectHistory(api, threadId, 0, limit, waitMs);
    api.listener.stop();
    if (answered && rows.length >= limit) return { messages: rows, complete: true };
    const seen = new Set(rows.map((r) => String(r.msgId)));
    const saved = storedMessages(threadId, 0).filter((m) => !seen.has(String(m.msgId)));
    const merged = rows.concat(saved.map(savedRow));
    if (!answered && merged.length === 0) {
        throw new Error("Zalo sent no old messages in time, and none of this chat are saved on this machine yet");
    }
    merged.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const note = answered
        ? "Zalo only replays about two weeks, from after this account signed in here; older messages may be missing."
        : "Zalo did not answer in time; older or missed messages may be missing here.";
    return { messages: merged.slice(-limit), complete: false, note };
}

/** A group, through Zalo's cloud message service: no WebSocket, so a running MCP server keeps its connection. */
async function groupHistory(api, threadId, limit) {
    const { items, complete, note } = await readGroupMessages(api, threadId, limit);
    return { messages: items.map((m) => (m.raw ? historyRow(m.raw) : savedRow(m.saved))), complete, note };
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export function registerMsgCommands(program) {
    const json = () => program.opts().json;
    const msg = program.command("msg").description("Send messages and act on them");

    withThreadType(msg.command("send <threadId> <message>").description("Send a text message, optionally formatted"))
        .option(
            "--mention <specs...>",
            "Tag people in a group message, each as pos:userId:len (e.g. 0:USER_ID:5); userId -1 tags @All.",
        )
        .option("--style <specs...>", "Style ranges as start:len:style (e.g. 0:5:bold 6:5:italic)")
        .option("--md", "Read inline markup: **bold** *italic* __underline__ ~~strike~~ {red:text}")
        .option("--react <icon>", `React to the message right after sending it. Codes: ${REACTION_CODES}`)
        .action(
            guarded(null, async (threadId, message, opts) => {
                const mentions = parseMentions(opts.mention);
                const formatted = opts.md ? markdownToStyles(message) : { plain: message, styles: [] };
                const styles = opts.style ? formatted.styles.concat(styleSpecsToRanges(opts.style)) : formatted.styles;
                const type = Number(opts.type);
                const cliMsgId = String(Date.now());
                const payload = messagePayload(formatted.plain, mentions, styles);
                const result = await getApi().sendMessage(payload, threadId, type);
                result.cliMsgId = cliMsgId;
                output(result, json(), () => success("Message sent"));
                const sentId = result.message?.msgId;
                if (!opts.react || !sentId) return;
                await getApi().addReaction(opts.react, { data: { msgId: String(sentId), cliMsgId }, threadId, type });
                success(`Auto-reacted with '${opts.react}'`);
            }),
        );

    const fileCommand = (spec, about, timeoutHelp, doneText) =>
        withThreadType(msg.command(spec).description(about))
            .option("-m, --caption <text>", "Text to send along with them", "")
            .option("--timeout <seconds>", timeoutHelp, "60")
            .option("--listen", LISTEN_HELP)
            .action(
                guarded(
                    null,
                    async (threadId, paths, opts) => {
                        const result = await sendLocalFiles(threadId, paths, opts);
                        output(result, json(), () => {
                            success(doneText(threadId));
                            if (result.note) warning(result.note);
                        });
                    },
                    quitShortly,
                ),
            );
    fileCommand(
        "send-image <threadId> <paths...>",
        "Send one or more pictures",
        "Stop waiting if Zalo has not confirmed a file upload within this many seconds",
        (t) => `Image(s) sent to ${t}`,
    ).option(
        "--mention <specs...>",
        "Tag people in the caption, each as pos:userId:len (userId -1 tags @All). Groups only, one jpg, png or webp " +
            "picture; with several pictures they are sent untagged and the command says so",
    );
    fileCommand(
        "send-file <threadId> <paths...>",
        "Send documents or other files (docx, pdf, zip, ...)",
        "Stop waiting if Zalo has not confirmed the upload within this many seconds",
        (t) => `File(s) sent to ${t}`,
    );

    withThreadType(
        msg.command("send-card <threadId> <userId>").description("Share someone's contact card (danh thiếp)"),
    )
        .option("--phone <num>", "Phone number to show (looked up from the profile when left out)")
        .action(
            guarded(null, async (threadId, userId, opts) => {
                const api = getApi();
                let phone = opts.phone;
                if (!phone) {
                    const profile = (await api.getUserInfo(userId))?.changed_profiles?.[userId];
                    phone = profile?.phoneNumber || "";
                    if (phone) info(`Auto-detected phone: ${phone}`);
                }
                const card = phone ? { userId, phoneNumber: phone } : { userId };
                const result = await api.sendCard(card, threadId, Number(opts.type));
                output(result, json(), () => success("Card sent"));
            }),
        );

    withThreadType(
        msg
            .command("send-bank <threadId> <accountNumber>")
            .description("Send a bank account card (số tài khoản)")
            .requiredOption("-b, --bank <name>", "Bank short name (ocb, vcb, bidv, ...) or its BIN"),
    )
        .option("-n, --name <holder>", "Name of the account holder")
        .action(
            guarded(null, async (threadId, accountNumber, opts) => {
                const { resolveBankBin, BIN_TO_DISPLAY } = await bankHelpers();
                const bin = resolveBankBin(opts.bank);
                if (!bin) return error(`Unknown bank: '${opts.bank}'`);
                info(`Bank: ${BIN_TO_DISPLAY[bin] || bin} (BIN ${bin})`);
                const card = { binBank: bin, numAccBank: accountNumber };
                if (opts.name) card.nameAccBank = opts.name;
                const result = await getApi().sendBankCard(card, threadId, Number(opts.type));
                output(result, json(), () => success(`Bank card sent: ${BIN_TO_DISPLAY[bin]} / ${accountNumber}`));
            }),
        );

    withThreadType(
        msg
            .command("send-qr-transfer <threadId> <accountNumber>")
            .description("Make a VietQR transfer code and send it as a picture")
            .requiredOption("-b, --bank <name>", "Bank short name or its BIN")
            .option("-a, --amount <n>", "Amount to transfer, in VND", intOption)
            .option("-m, --content <text>", "Transfer note (50 characters at most)")
            .option("--template <tpl>", "Look of the QR picture: compact, print or qronly", "compact"),
    ).action(
        guarded(null, async (threadId, accountNumber, opts) => {
            const { resolveBankBin, BIN_TO_DISPLAY, generateQrTransferImage } = await bankHelpers();
            const bin = resolveBankBin(opts.bank);
            if (!bin) return error(`Unknown bank: '${opts.bank}'`);
            const note = opts.content;
            if (note && note.length > 50) return error(`Content too long (${note.length} chars). VietQR max is 50.`);
            const bankName = BIN_TO_DISPLAY[bin];
            const money = opts.amount ? `${opts.amount.toLocaleString()}đ` : null;
            info(`Generating QR: ${bankName} / ${accountNumber}${money ? ` / ${money}` : ""}`);

            const picture = await generateQrTransferImage(bin, accountNumber, opts.amount, note, opts.template);
            if (!picture) return error("Failed to generate QR image");

            const caption = [`QR chuyển khoản ${bankName} - ${accountNumber}`, money, note || null]
                .filter(Boolean)
                .join(" - ");
            const result = await getApi().sendMessage(
                { msg: caption, attachments: [picture] },
                threadId,
                Number(opts.type),
            );
            // The picture sat in a temp folder only for this send.
            try {
                (await import("fs")).unlinkSync(picture);
            } catch {
                /* already gone */
            }
            output(result, json(), () => success(`QR transfer sent to ${threadId}`));
        }),
    );

    withThreadType(
        msg.command("sticker <threadId> <keyword>").description("Find a sticker by keyword and send it"),
    ).action(
        guarded(null, async (threadId, keyword, opts) => {
            const api = getApi();
            const hit = (await api.searchSticker(keyword))?.[0];
            if (!hit) return error("No sticker found");
            // sendSticker takes { id, cateId, type }; search results spell the fields either way.
            const sticker = {
                id: hit.sticker_id || hit.stickerId || hit.id,
                cateId: hit.cate_id || hit.cateId,
                type: hit.type || 7,
            };
            const result = await api.sendSticker(sticker, threadId, Number(opts.type));
            output(result, json(), () => success("Sticker sent"));
        }),
    );

    withThreadType(msg.command("send-voice <threadId> <voiceUrl>").description("Send a voice message hosted at a URL"))
        .option("--ttl <ms>", "Lifetime of the message in milliseconds", intOption, 0)
        .action(
            guarded("Send voice failed", async (threadId, voiceUrl, opts) => {
                info(`Sending voice: ${voiceUrl}`);
                const result = await getApi().sendVoice({ voiceUrl, ttl: opts.ttl }, threadId, Number(opts.type));
                output(result, json(), () => success(`Voice sent to ${threadId}`));
            }),
        );

    withThreadType(
        msg
            .command("send-link <threadId> <url>")
            .description("Send a link; Zalo builds the preview (title, text, picture)"),
    )
        .option("-m, --caption <text>", "Text to send with the link")
        .action(
            guarded("Send link failed", async (threadId, url, opts) => {
                info(`Sending link: ${url}`);
                const result = await getApi().sendLink({ link: url, msg: opts.caption }, threadId, Number(opts.type));
                output(result, json(), () => success(`Link sent to ${threadId}`));
            }),
        );

    withThreadType(
        msg
            .command("send-video <threadId> <videoUrl>")
            .description("Send a video hosted at a URL")
            .requiredOption("--thumb <url>", "URL of the preview picture"),
    )
        .option("-m, --caption <text>", "Text to send with the video", "")
        .option("-d, --duration <ms>", "Length of the video in milliseconds", intOption)
        .option("-W, --width <px>", "Frame width in pixels", intOption, 1280)
        .option("-H, --height <px>", "Frame height in pixels", intOption, 720)
        .action(
            guarded("Send video failed", async (threadId, videoUrl, opts) => {
                info(`Sending video: ${videoUrl}`);
                const { thumb, caption, duration, width, height } = opts;
                const video = { videoUrl, thumbnailUrl: thumb, msg: caption, duration, width, height };
                const result = await getApi().sendVideo(video, threadId, Number(opts.type));
                output(result, json(), () => success(`Video sent to ${threadId}`));
            }),
        );

    msg.command("sticker-list <keyword>")
        .description("Look up sticker IDs for a keyword")
        .action(
            guarded("Sticker search failed", async (keyword) => {
                const result = await getApi().getStickers(keyword);
                output(result, json(), () => {
                    const ids = Array.isArray(result) ? result : [];
                    info(`${ids.length} sticker(s) found for "${keyword}"`);
                    ids.forEach((id) => console.log(`  ${id}`));
                });
            }),
        );

    msg.command("sticker-detail <stickerIds...>")
        .description("Show details of the given sticker IDs")
        .action(
            guarded("Sticker detail failed", async (stickerIds) => {
                output(await getApi().getStickersDetail(stickerIds.map(Number)), json());
            }),
        );

    msg.command("sticker-category <categoryId>")
        .description("Show one sticker category")
        .action(
            guarded("Sticker category failed", async (categoryId) => {
                output(await getApi().getStickerCategoryDetail(Number(categoryId)), json());
            }),
        );

    withThreadType(
        msg.command("react <msgId> <threadId> <reaction>").description(`React to a message. Codes: ${REACTION_CODES}`),
    )
        .option("-c, --cli-msg-id <id>", "Client message ID; without it the reaction may not show (see listen --json)")
        .action(
            guarded("React failed", async (msgId, threadId, reaction, opts) => {
                // addReaction(icon, dest): dest carries both ids; the server id stands in for a missing client id.
                const dest = { data: { msgId, cliMsgId: opts.cliMsgId || msgId }, threadId, type: Number(opts.type) };
                const result = await getApi().addReaction(reaction, dest);
                output(result, json(), () => success(`Reacted with '${reaction}'`));
            }),
        );

    withThreadType(msg.command("delete <msgId> <threadId>").description("Delete one of your own messages")).action(
        guarded(null, async (msgId, threadId, opts) => {
            const result = await getApi().deleteMessage(msgId, threadId, Number(opts.type));
            output(result, json(), () => success("Message deleted"));
        }),
    );

    withThreadType(
        msg
            .command("undo <msgId> <threadId>")
            .description("Recall a message for everyone, like recall in the Zalo app (needs the cliMsgId)"),
    )
        .option("-c, --cli-msg-id <id>", "Client message ID, required (shown by listen --json or send --json)")
        .action(
            guarded("Undo failed", async (msgId, threadId, opts) => {
                if (!opts.cliMsgId) {
                    return error("cliMsgId is required for undo. Get it from: listen --json or send --json output.");
                }
                const result = await getApi().undo({ msgId, cliMsgId: opts.cliMsgId }, threadId, Number(opts.type));
                output(result, json(), () => success("Message recalled (undone)"));
            }),
        );

    withThreadType(
        msg.command("forward <msgId> <threadId>").description("Forward a message into another conversation"),
    ).action(
        guarded(null, async (msgId, threadId, opts) => {
            const result = await getApi().forwardMessage(msgId, threadId, Number(opts.type));
            output(result, json(), () => success("Message forwarded"));
        }),
    );

    withThreadType(
        msg
            .command("history <threadId>")
            .description("Read past messages of a chat (over a WebSocket of its own) or of a group"),
        "Conversation kind: 0=User (DM), 1=Group",
    )
        .option("-n, --limit <n>", "Most messages to return (pages are fetched until this many)", "50")
        .option("--timeout <ms>", "Milliseconds to wait for each page of a direct chat", "15000")
        .action(async (threadId, opts) => {
            const jsonMode = json();
            const threadType = Number(opts.type);
            const limit = Number(opts.limit);
            try {
                if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a whole number above 0");
                if (!jsonMode && limit > 100) {
                    info(
                        `Warning: fetching up to ${limit} messages. Large history may use significant memory and bandwidth.`,
                    );
                }
                const api = getApi();
                const kind = threadType === 0 ? "dm" : "group";
                const { messages, complete, note } =
                    kind === "dm"
                        ? await directHistory(api, threadId, limit, Number(opts.timeout))
                        : await groupHistory(api, threadId, limit);
                const result = { threadId, threadType: kind, count: messages.length, complete };
                if (note) result.note = note;
                output({ ...result, messages }, jsonMode, () => {
                    success(`${messages.length} message(s) from ${threadId}`);
                    if (note) info(note);
                    for (const row of messages) {
                        const when = row.timestamp ? new Date(row.timestamp).toLocaleString() : "?";
                        const who = row.senderName || row.senderId || "?";
                        console.log(`  [${when}] ${who}: ${(row.text || "").slice(0, 200)}`);
                    }
                });
                process.exit(0);
            } catch (e) {
                // The listener is left as is here: the process ends on the next line.
                error(`History fetch failed: ${e.message}`);
                process.exit(1);
            }
        });
}
