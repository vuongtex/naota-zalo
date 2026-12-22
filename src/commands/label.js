/**
 * `label` - read and rewrite the colour tags Zalo puts on conversations.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, output } from "../utils/output.js";

export function registerLabelCommands(program) {
    const labels = program.command("label").description("Read or replace the labels on conversations");
    const asJson = () => program.opts().json;

    labels
        .command("list")
        .description("Print every label of this account")
        .action(async () => {
            try {
                output(await getApi().getLabels(), asJson());
            } catch (err) {
                error(`Get labels failed: ${err.message}`);
            }
        });

    labels
        .command("update <json>")
        .description('Replace the label set with a JSON body such as {"labelData":[...],"version":N}')
        .action(async (json) => {
            try {
                const body = JSON.parse(json); // parsed before touching the session
                const saved = await getApi().updateLabels(body);
                output(saved, asJson(), () => success("Labels updated"));
            } catch (err) {
                // A parse failure is the caller's typo, anything else came back from Zalo.
                const why = err instanceof SyntaxError ? "Invalid JSON" : "Update labels failed";
                error(`${why}: ${err.message}`);
            }
        });
}
