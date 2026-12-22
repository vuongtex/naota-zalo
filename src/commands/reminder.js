/**
 * `reminder` command group: Zalo reminders (create, list, inspect, edit, remove) in a chat with a person or a group.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, info, output } from "../utils/output.js";

/** Names accepted by --repeat, in the numbering zca-js uses for ReminderRepeatMode. */
const REPEAT_NAMES = ["none", "daily", "weekly", "monthly"];
const REPEAT_TITLES = ["None", "Daily", "Weekly", "Monthly"];
const BAD_REPEAT = (word) => `Invalid repeat mode: "${word}". Valid: none, daily, weekly, monthly`;

/** --repeat word -> zca-js number, or undefined when the word is not one of REPEAT_NAMES. */
function repeatCode(word) {
    const at = REPEAT_NAMES.indexOf(word);
    return at < 0 ? undefined : at;
}

/** Printed name of a repeat number; unknown or missing numbers read as "None". */
const repeatTitle = (code) => REPEAT_TITLES[code] || "None";

const LOCAL_MINUTE = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/;

/**
 * Epoch milliseconds for "YYYY-MM-DD HH:mm" read in local time, or anything Date.parse understands
 * (ISO strings and the like). Returns null when neither works.
 */
function toEpochMs(text) {
    const m = LOCAL_MINUTE.exec(text);
    if (m) {
        const [year, month, day, hour, minute] = m.slice(1).map(Number);
        return new Date(year, month - 1, day, hour, minute).getTime();
    }
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? null : parsed;
}

const when = (ms) => new Date(ms).toLocaleString();

/** Runs `body`; a thrown error is printed as "<failText>: <reason>". */
function guarded(failText, body) {
    return async (...args) => {
        try {
            await body(...args);
        } catch (e) {
            error(`${failText}: ${e.message}`);
        }
    };
}

export function registerReminderCommands(program) {
    const asJson = () => program.opts().json;
    const reminder = program.command("reminder").description("Reminders inside a chat with a person or a group");
    const typeFlag = ["-t, --type <n>", "0 for a person, 1 for a group", "0"];

    reminder
        .command("create <threadId> <title>")
        .description("Add a reminder to a chat")
        .option(...typeFlag)
        .option("--time <datetime>", 'When it fires, "YYYY-MM-DD HH:mm" (or ISO); right now if left out')
        .option("--emoji <emoji>", "Icon shown with the reminder", "⏰")
        .option("--repeat <mode>", "none, daily, weekly or monthly", "none")
        .action(
            guarded("Create reminder failed", async (threadId, title, opts) => {
                const repeat = repeatCode(opts.repeat);
                if (repeat === undefined) {
                    error(BAD_REPEAT(opts.repeat));
                    return;
                }
                const startTime = opts.time ? toEpochMs(opts.time) : Date.now();
                if (!startTime) {
                    error(`Invalid time format: "${opts.time}". Use "YYYY-MM-DD HH:mm" or ISO format.`);
                    return;
                }
                const reply = await getApi().createReminder(
                    { title, emoji: opts.emoji, startTime, repeat },
                    threadId,
                    Number(opts.type),
                );
                output(reply, asJson(), () => {
                    success(`Reminder created: "${title}"`);
                    info(`Reminder ID: ${reply.reminderId || reply.id || "?"}`);
                    info(`Time: ${when(startTime)}`);
                    if (repeat) info(`Repeat: ${repeatTitle(repeat)}`);
                });
            }),
        );

    reminder
        .command("list <threadId>")
        .description("Show the reminders of a chat")
        .option(...typeFlag)
        .option("-n, --count <n>", "Most reminders to return", "20")
        .action(
            guarded("List reminders failed", async (threadId, opts) => {
                // Any failure here (no session included) is shown as a chat with no reminders.
                let reply = null;
                try {
                    reply = await getApi().getListReminder({ count: Number(opts.count) }, threadId, Number(opts.type));
                } catch {
                    /* keep null */
                }
                const found = Array.isArray(reply) ? reply : [];
                output(found, asJson(), () => {
                    if (!found.length) {
                        info("No reminders found.");
                        return;
                    }
                    info(`${found.length} reminder(s):`);
                    console.log();
                    for (const item of found) {
                        const label = `[${item.reminderId || item.id || "?"}] ${item.params?.title || "?"}`;
                        console.log(`  ${item.emoji || ""} ${label}`);
                        console.log(`     Time: ${when(item.startTime)} | Repeat: ${repeatTitle(item.repeat)}`);
                    }
                });
            }),
        );

    reminder
        .command("info <reminderId>")
        .description("Show one reminder in full (works for group reminders)")
        .action(
            guarded("Get reminder failed", async (reminderId) => {
                const r = await getApi().getReminder(reminderId);
                output(r, asJson(), () => {
                    info(`Title: ${r.emoji || ""} ${r.params?.title || "?"}`);
                    info(`Reminder ID: ${r.id || reminderId}`);
                    info(`Created: ${when(r.createTime)}`);
                    info(`Time: ${when(r.startTime)}`);
                    info(`Repeat: ${repeatTitle(r.repeat)}`);
                    info(`Creator: ${r.creatorId}`);
                    const tally = r.responseMem;
                    if (tally) info(`Responses: ${tally.acceptMember} accepted, ${tally.rejectMember} rejected`);
                });
            }),
        );

    reminder
        .command("responses <reminderId>")
        .description("Show which members said yes or no to a group reminder")
        .action(
            guarded("Get responses failed", async (reminderId) => {
                const r = await getApi().getReminderResponses(reminderId);
                output(r, asJson(), () => {
                    for (const [heading, mark, ids] of [
                        ["Accepted", "✓", r.acceptMember || []],
                        ["Rejected", "✗", r.rejectMember || []],
                    ]) {
                        info(`${heading} (${ids.length}):`);
                        for (const uid of ids) console.log(`  ${mark} ${uid}`);
                    }
                });
            }),
        );

    reminder
        .command("edit <reminderId> <threadId> <title>")
        .description("Change a reminder's title and, optionally, its time, icon or repeat")
        .option(...typeFlag)
        .option("--time <datetime>", 'Move it to "YYYY-MM-DD HH:mm"')
        .option("--emoji <emoji>", "Replace the icon")
        .option("--repeat <mode>", "none, daily, weekly or monthly")
        .action(
            guarded("Edit reminder failed", async (reminderId, threadId, title, opts) => {
                const changes = { title, topicId: reminderId };
                if (opts.emoji) changes.emoji = opts.emoji;
                if (opts.time) {
                    const at = toEpochMs(opts.time);
                    if (!at) {
                        error(`Invalid time format: "${opts.time}". Use "YYYY-MM-DD HH:mm".`);
                        return;
                    }
                    changes.startTime = at;
                }
                if (opts.repeat) {
                    const repeat = repeatCode(opts.repeat);
                    if (repeat === undefined) {
                        error(BAD_REPEAT(opts.repeat));
                        return;
                    }
                    changes.repeat = repeat;
                }
                const reply = await getApi().editReminder(changes, threadId, Number(opts.type));
                output(reply, asJson(), () => success(`Reminder ${reminderId} updated`));
            }),
        );

    reminder
        .command("remove <reminderId> <threadId>")
        .description("Delete a reminder from a chat")
        .option(...typeFlag)
        .action(
            guarded("Remove reminder failed", async (reminderId, threadId, opts) => {
                const reply = await getApi().removeReminder(reminderId, threadId, Number(opts.type));
                output(reply, asJson(), () => success(`Reminder ${reminderId} removed`));
            }),
        );
}
