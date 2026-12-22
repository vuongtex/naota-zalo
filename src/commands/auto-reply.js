/**
 * `auto-reply` command group: the canned answers a Zalo account sends by itself while the owner is
 * away. Rules can be listed, added, changed and removed.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, output } from "../utils/output.js";
import { intOption } from "../utils/int-option.js";

/**
 * Shared time window / audience flags. `--enable` must be declared before `--no-enable`: commander
 * derives the default of the pair from whichever comes first.
 */
function withRuleFlags(cmd, enableHelp, disableHelp, enableDefault, uidsHelp) {
    if (enableDefault === undefined) cmd.option("--enable", enableHelp);
    else cmd.option("--enable", enableHelp, enableDefault);
    return cmd
        .option("--no-enable", disableHelp)
        .option("--start <ms>", "When the rule starts, epoch milliseconds", intOption, 0)
        .option("--end <ms>", "When the rule stops, epoch milliseconds", intOption, 0)
        .option("--scope <n>", "Who gets the reply: 0=all, 1=friends, 2=strangers", intOption, 0)
        .option("--uids <ids...>", uidsHelp);
}

/** The rule body zca-js expects; `uids` is only sent when given. */
function ruleBody(content, enabled, opts) {
    const body = { content, isEnable: enabled, startTime: opts.start, endTime: opts.end, scope: opts.scope };
    if (opts.uids) body.uids = opts.uids;
    return body;
}

export function registerAutoReplyCommands(program) {
    const group = program.command("auto-reply").description("Automatic replies sent while you are away");
    const asJson = () => program.opts().json;

    group
        .command("list")
        .description("Show the auto-reply rules on this account")
        .action(async () => {
            try {
                output(await getApi().getAutoReplyList(), asJson());
            } catch (e) {
                error(`Get auto-reply list failed: ${e.message}`);
            }
        });

    withRuleFlags(
        group.command("create <content>").description("Add a new auto-reply rule with this text"),
        "Turn the rule on (default: true)",
        "Add the rule switched off",
        true,
        "Only answer these user ids",
    ).action(async (content, opts) => {
        try {
            const made = await getApi().createAutoReply(ruleBody(content, opts.enable, opts));
            output(made, asJson(), () => success("Auto-reply created"));
        } catch (e) {
            error(`Create auto-reply failed: ${e.message}`);
        }
    });

    withRuleFlags(
        group.command("update <id> <content>").description("Change the text and settings of a rule"),
        "Switch the rule on",
        "Switch the rule off",
        undefined,
        "Only answer these user ids",
    ).action(async (id, content, opts) => {
        try {
            // Without either flag the rule stays (or becomes) enabled.
            const body = { id: Number(id), ...ruleBody(content, opts.enable ?? true, opts) };
            const changed = await getApi().updateAutoReply(body);
            output(changed, asJson(), () => success(`Auto-reply ${id} updated`));
        } catch (e) {
            error(`Update auto-reply failed: ${e.message}`);
        }
    });

    group
        .command("delete <id>")
        .description("Remove an auto-reply rule")
        .action(async (id) => {
            try {
                const gone = await getApi().deleteAutoReply(Number(id));
                output(gone, asJson(), () => success(`Auto-reply ${id} deleted`));
            } catch (e) {
                error(`Delete auto-reply failed: ${e.message}`);
            }
        });
}
