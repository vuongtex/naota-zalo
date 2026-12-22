/**
 * `poll` command group: group votes on Zalo. Create a poll, read its tally, cast or withdraw a vote,
 * append choices, close it, or share it again.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, info, output } from "../utils/output.js";
import { intOption } from "../utils/int-option.js";

const MINUTE_MS = 60 * 1000;
const tick = (voted) => (voted ? " ✓" : "");
const yesNo = (flag) => (flag ? "Yes" : "No");

/** Print one `[id] text: n vote(s)` line per option, optionally marking the ones you picked. */
function printTally(options, markVoted) {
    for (const opt of options) {
        const mark = markVoted ? tick(opt.voted) : "";
        console.log(`  [${opt.option_id}] ${opt.content}: ${opt.votes} vote(s)${mark}`);
    }
}

/** Runs `body`; on any throw prints `<label> failed: <message>`. */
const attempt =
    (label, body) =>
    async (...args) => {
        try {
            await body(...args);
        } catch (e) {
            error(`${label} failed: ${e.message}`);
        }
    };

export function registerPollCommands(program) {
    const group = program.command("poll").description("Polls inside Zalo groups");
    const asJson = () => program.opts().json;

    group
        .command("create <groupId> <question> <options...>")
        .description("Start a poll in a group; each choice is one argument, so quote choices with spaces")
        .option("--expire <minutes>", "Close the poll by itself after this many minutes", intOption)
        .option("--hide-preview", "Keep results hidden until a member votes")
        .option("--anonymous", "Do not show who voted for what")
        .option("--add-options", "Let members add their own choices")
        .option("--multi", "Let members pick more than one choice")
        .action(
            attempt("Create poll", async (groupId, question, options, opts) => {
                if (options.length < 2) {
                    error("A poll requires at least 2 options.");
                    return;
                }
                const settings = {
                    question,
                    options,
                    allowMultiChoices: Boolean(opts.multi),
                    allowAddNewOption: Boolean(opts.addOptions),
                    isAnonymous: Boolean(opts.anonymous),
                    hideVotePreview: Boolean(opts.hidePreview),
                    expiredTime: opts.expire ? opts.expire * MINUTE_MS : 0,
                };
                const made = await getApi().createPoll(settings, groupId);
                output(made, asJson(), () => {
                    success(`Poll created: "${question}"`);
                    info(`Poll ID: ${made.poll_id}`);
                    for (const opt of made.options || []) console.log(`  [${opt.option_id}] ${opt.content}`);
                });
            }),
        );

    group
        .command("info <pollId>")
        .description("Show a poll's settings and current vote counts")
        .action(
            attempt("Get poll", async (pollId) => {
                const poll = await getApi().getPollDetail(Number(pollId));
                output(poll, asJson(), () => {
                    info(`Question: ${poll.question}`);
                    info(`Poll ID: ${poll.poll_id}`);
                    info(`Status: ${poll.closed ? "Closed" : "Open"}`);
                    info(`Total votes: ${poll.num_vote}`);
                    info(`Multi-choice: ${yesNo(poll.allow_multi_choices)}`);
                    info(`Anonymous: ${yesNo(poll.is_anonymous)}`);
                    if (poll.expired_time > 0) info(`Expires: ${new Date(poll.expired_time).toLocaleString()}`);
                    console.log();
                    console.log("  ID    VOTES  OPTION");
                    console.log(`  ${"-".repeat(50)}`);
                    for (const opt of poll.options || []) {
                        const id = String(opt.option_id).padEnd(6);
                        const votes = String(opt.votes).padEnd(6);
                        console.log(`  ${id} ${votes} ${opt.content}${tick(opt.voted)}`);
                    }
                });
            }),
        );

    group
        .command("vote <pollId> <optionIds...>")
        .description("Cast your vote using option ids shown by 'poll info'")
        .action(
            attempt("Vote", async (pollId, optionIds) => {
                const tally = await getApi().votePoll(Number(pollId), optionIds.map(Number));
                output(tally, asJson(), () => {
                    success(`Voted on poll ${pollId}`);
                    if (tally.options) printTally(tally.options, true);
                });
            }),
        );

    group
        .command("unvote <pollId>")
        .description("Withdraw your vote")
        .action(
            attempt("Unvote", async (pollId) => {
                // Voting for nothing clears the earlier choice.
                const tally = await getApi().votePoll(Number(pollId), []);
                output(tally, asJson(), () => success(`Removed vote from poll ${pollId}`));
            }),
        );

    group
        .command("add-option <pollId> <options...>")
        .description("Append more choices to a poll")
        .option("--vote", "Vote for the added choices as well")
        .action(
            attempt("Add option", async (pollId, options, opts) => {
                const voted = Boolean(opts.vote);
                const tally = await getApi().addPollOptions({
                    pollId: Number(pollId),
                    options: options.map((content) => ({ content, voted })),
                    votedOptionIds: [],
                });
                output(tally, asJson(), () => {
                    success(`Added ${options.length} option(s) to poll ${pollId}`);
                    if (tally.options) printTally(tally.options, false);
                });
            }),
        );

    group
        .command("lock <pollId>")
        .description("Close a poll so nobody can vote any more")
        .action(
            attempt("Lock poll", async (pollId) => {
                const reply = await getApi().lockPoll(Number(pollId));
                output(reply, asJson(), () => success(`Poll ${pollId} locked`));
            }),
        );

    group
        .command("share <pollId>")
        .description("Share this poll")
        .action(
            attempt("Share poll", async (pollId) => {
                const reply = await getApi().sharePoll(Number(pollId));
                output(reply, asJson(), () => success(`Poll ${pollId} shared`));
            }),
        );
}
