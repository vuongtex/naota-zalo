/**
 * `listen`: one Zalo socket carrying chat, friend, group and reaction events.
 *
 * Every event is printed (a JSON line each under --json, a short human line otherwise), optionally appended
 * to a JSONL file per thread and POSTed to a webhook. When Zalo closes the socket the command signs in again
 * by itself; a second web session of the same account is the one close it does not survive.
 */

import { appendFileSync, existsSync, mkdirSync } from "fs";
import { join, resolve } from "path";
import { autoLogin, clearSession, getApi } from "../core/zalo-client.js";
import { error, info, success, warning } from "../utils/output.js";

// zca-js ThreadType values.
const DIRECT = 0;
const GROUP = 1;

// zca-js FriendEventType, indexed by its numeric value.
const FRIEND_LABELS = [
    "friend_added",
    "friend_removed",
    "friend_request",
    "undo_request",
    "reject_request",
    "seen_request",
    "blocked",
    "unblocked",
];
const FRIEND_REQUEST = 2;

// Close code Zalo sends when another web session takes the account over.
const TAKEN_OVER = 3000;

const FIRST_RETRY_MS = 5000;
const SECOND_RETRY_MS = 30000;

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** "1h2m" past an hour, "3m7s" below it. */
function formatElapsed(ms) {
    const secs = Math.floor(ms / 1000);
    const hours = Math.floor(secs / 3600);
    const mins = Math.floor((secs % 3600) / 60);
    if (hours > 0) return `${hours}h${mins}m`;
    return `${mins}m${secs % 60}s`;
}

/** The text shown for a message in human mode: the text itself, or a bracketed summary of an attachment. */
function messageSummary(content, msgType) {
    if (typeof content === "string") return content;
    if (!content || typeof content !== "object") return `[${msgType || "non-text"}]`;
    const bits = [msgType || "attachment"];
    if (content.title) bits.push(`"${content.title}"`);
    if (content.href) bits.push(content.href);
    return `[${bits.join(" | ")}]`;
}

export function registerListenCommand(program) {
    program
        .command("listen")
        .description(
            "Stream every Zalo event (messages, friend requests, group changes, reactions) over a single WebSocket, reconnecting on its own.",
        )
        .option(
            "-e, --events <types>",
            "Which events to stream, comma separated, from message,friend,group,reaction (default: message,friend)",
            "message,friend",
        )
        .option("-f, --filter <type>", "Which chats to stream messages from: user (direct only), group, or all", "all")
        .option("-w, --webhook <url>", "Also POST each event as JSON to this URL (n8n, Make and similar)")
        .option("--no-self", "Leave out messages sent by this account")
        .option("--auto-accept", "Accept incoming friend requests automatically")
        .option("--save <dir>", "Append messages to a JSONL file per thread in this folder (e.g. --save ./zalo-logs)")
        .action(async (opts) => {
            const asJson = program.opts().json;
            const startedAt = Date.now();
            const wanted = new Set(opts.events.split(",").map((name) => name.trim()));
            const counters = { events: 0, reconnects: 0 };
            let stopping = false;

            const elapsed = () => formatElapsed(Date.now() - startedAt);

            let logDir = null;
            if (opts.save) {
                logDir = resolve(opts.save);
                if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true });
                info(`Saving messages to: ${logDir}`);
            }

            // One JSONL line per event in <dir>/<threadId>.jsonl; events without a thread are not kept.
            const keepOnDisk = (event) => {
                if (!logDir || !event.threadId) return;
                const row = { ...event, savedAt: new Date().toISOString() };
                try {
                    appendFileSync(join(logDir, `${event.threadId}.jsonl`), JSON.stringify(row) + "\n", "utf-8");
                } catch (e) {
                    console.error(`[listen] Save failed: ${e.message}`);
                }
            };

            // Never awaited: a slow or dead webhook must not hold up the next event.
            const notifyWebhook = (event) => {
                if (!opts.webhook) return;
                const request = {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(event),
                    signal: AbortSignal.timeout(5000),
                };
                fetch(opts.webhook, request).catch((e) => console.error(`[listen] Webhook failed: ${e.message}`));
            };

            const publish = (event, line) => {
                counters.events++;
                if (asJson) console.log(JSON.stringify(event));
                else info(line);
                keepOnDisk(event);
                notifyWebhook(event);
            };

            const onMessage = (msg) => {
                if (opts.filter === "user" && msg.type !== DIRECT) return;
                if (opts.filter === "group" && msg.type !== GROUP) return;
                if (msg.isSelf && !opts.self) return;
                const d = msg.data;
                const msgType = d.msgType || null;
                const event = {
                    event: "message",
                    msgId: d.msgId,
                    cliMsgId: d.cliMsgId,
                    threadId: msg.threadId,
                    type: msg.type,
                    isSelf: msg.isSelf,
                    uidFrom: d.uidFrom || null,
                    dName: d.dName || null,
                    msgType,
                    content: d.content,
                };
                const arrow = msg.isSelf ? "→" : "←";
                const where = msg.type === DIRECT ? "DM" : "GR";
                const text = messageSummary(d.content, msgType);
                publish(event, `${arrow} [${where}] [${msg.threadId}] ${text}  (msgId: ${d.msgId})`);
            };

            // Built per api: an auto-accept goes through the api whose socket brought the request.
            const friendHandler = (api) => async (ev) => {
                const label = FRIEND_LABELS[ev.type] || "friend_unknown";
                const isRequest = ev.type === FRIEND_REQUEST;
                const line = isRequest
                    ? `Friend request from ${ev.data.fromUid}: "${ev.data.message || ""}"`
                    : `${label} — ${ev.threadId}`;
                publish({ event: label, threadId: ev.threadId, isSelf: ev.isSelf, data: ev.data }, line);
                if (!opts.autoAccept || !isRequest || ev.isSelf) return;
                const uid = ev.data.fromUid;
                try {
                    await api.acceptFriendRequest(uid);
                    success(`Auto-accepted friend request from ${uid}`);
                } catch (e) {
                    error(`Auto-accept failed: ${e.message}`);
                }
            };

            const onGroup = (ev) => {
                const event = { event: `group_${ev.type}`, threadId: ev.threadId, isSelf: ev.isSelf, data: ev.data };
                publish(event, `Group: ${ev.type} — ${ev.threadId}`);
            };

            const onReaction = (r) => {
                if (r.isSelf && !opts.self) return;
                const event = {
                    event: "reaction",
                    threadId: r.threadId,
                    isSelf: r.isSelf,
                    isGroup: r.isGroup,
                    data: r.data,
                };
                publish(event, `Reaction in ${r.threadId}`);
            };

            // Sign in again after a close: once after a short pause, once more after a longer one, then give up.
            const recover = async () => {
                const fresh = async () => {
                    clearSession();
                    await autoLogin(asJson);
                };
                await pause(FIRST_RETRY_MS);
                try {
                    await fresh();
                    info("Re-login successful. Restarting listener...");
                    wire(getApi());
                } catch (firstErr) {
                    error(`Re-login failed: ${firstErr.message}. Retrying in 30s...`);
                    await pause(SECOND_RETRY_MS);
                    try {
                        await fresh();
                        wire(getApi());
                        info("Re-login successful on retry.");
                    } catch (lastErr) {
                        error(`Re-login retry failed: ${lastErr.message}. Exiting.`);
                        process.exit(1);
                    }
                }
            };

            const onClosed = async (code) => {
                // Ctrl+C stops the listener and that fires a close too: nothing to recover then.
                if (stopping) return;
                if (code === TAKEN_OVER) {
                    error("Another Zalo Web session opened. Listener stopped.");
                    process.exit(1);
                    return;
                }
                counters.reconnects++;
                warning(`Connection closed (code: ${code}). Re-login in 5s... (uptime: ${elapsed()})`);
                await recover();
            };

            // Hook everything, lifecycle included, onto one api's listener and start it. A re-login yields a
            // new api, and its listener must get the whole set again or reconnecting stops working.
            function wire(api) {
                const bus = api.listener;
                if (wanted.has("message")) bus.on("message", onMessage);
                if (wanted.has("friend")) bus.on("friend_event", friendHandler(api));
                if (wanted.has("group")) bus.on("group_event", onGroup);
                if (wanted.has("reaction")) bus.on("reaction", onReaction);
                bus.on("connected", () => {
                    if (counters.reconnects === 0) return;
                    const { reconnects, events } = counters;
                    info(`Reconnected (#${reconnects}, uptime: ${elapsed()}, events: ${events})`);
                });
                bus.on("disconnected", (code) => {
                    if (!stopping) warning(`Disconnected (code: ${code}). Auto-retrying...`);
                });
                bus.on("closed", onClosed);
                // A socket error is always followed by a close or a disconnect, handled above.
                bus.on("error", () => {});
                bus.start({ retryOnClose: true });
            }

            try {
                wire(getApi());
            } catch (startErr) {
                error(`Listen failed: ${startErr.message}`);
                process.exit(1);
                return;
            }
            const banner = [
                "Listening for Zalo events... Press Ctrl+C to stop.",
                `Events: ${opts.events}`,
                "Auto-reconnect enabled.",
            ];
            if (opts.filter !== "all") banner.push(`Message filter: ${opts.filter}`);
            if (opts.webhook) banner.push(`Webhook: ${opts.webhook}`);
            if (logDir) banner.push(`Save dir: ${logDir} (JSONL per thread)`);
            if (opts.autoAccept) banner.push("Auto-accept friend requests: ON");
            for (const line of banner) info(line);

            // Run until Ctrl+C.
            await new Promise((finish) => {
                process.once("SIGINT", () => {
                    stopping = true;
                    try {
                        getApi().listener.stop();
                    } catch (e) {
                        console.error(`[listen] Stop failed: ${e.message}`);
                    }
                    const { events, reconnects } = counters;
                    info(`Stopped. Uptime: ${elapsed()}, events: ${events}, reconnects: ${reconnects}`);
                    if (logDir) info(`Messages saved to: ${logDir}`);
                    finish();
                    // The listener and pending timers would keep Node running.
                    process.exit(0);
                });
            });
        });
}
