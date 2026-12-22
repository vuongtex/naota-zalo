/**
 * `quick-msg` command group: the account's saved replies (keyword -> text) kept by Zalo.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, output } from "../utils/output.js";

/**
 * One row per sub-command: its usage, help line, the label used when it fails, the zca-js call,
 * and (optionally) the confirmation printed in human mode.
 */
const QUICK_MSG_ACTIONS = [
    {
        usage: "list",
        about: "Show every saved quick message",
        failure: "Get quick messages failed",
        call: (api) => api.getQuickMessageList(),
    },
    {
        usage: "add <keyword> <title>",
        about: "Save a new quick message",
        failure: "Add quick message failed",
        call: (api, keyword, title) => api.addQuickMessage({ keyword, title }),
        done: (keyword, title) => `Quick message added: "${keyword}" → "${title}"`,
    },
    {
        usage: "update <itemId> <keyword> <title>",
        about: "Change the keyword and text of a saved quick message",
        failure: "Update quick message failed",
        call: (api, itemId, keyword, title) => api.updateQuickMessage({ keyword, title }, Number(itemId)),
        done: (itemId) => `Quick message ${itemId} updated`,
    },
    {
        usage: "remove <itemIds...>",
        about: "Delete one or more saved quick messages",
        failure: "Remove quick message failed",
        call: (api, itemIds) => api.removeQuickMessage(itemIds.map(Number)),
        done: (itemIds) => `Removed ${itemIds.length} quick message(s)`,
    },
];

export function registerQuickMsgCommands(program) {
    const group = program.command("quick-msg").description("Work with saved quick replies");
    for (const { usage, about, failure, call, done } of QUICK_MSG_ACTIONS) {
        group
            .command(usage)
            .description(about)
            .action(async (...args) => {
                // commander appends (options, command) after the declared arguments
                const values = args.slice(0, -2);
                try {
                    const result = await call(getApi(), ...values);
                    output(result, program.opts().json, done && (() => success(done(...values))));
                } catch (e) {
                    error(`${failure}: ${e.message}`);
                }
            });
    }
}
