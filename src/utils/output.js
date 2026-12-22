/**
 * Printing results: machine-readable JSON on stdout, or colored status lines
 * on stderr for people.
 */

import chalk from "chalk";

/**
 * Print `data`. Pretty JSON goes to stdout when jsonMode is on or when no
 * human formatter is given; otherwise the formatter does the printing.
 */
export function output(data, jsonMode, humanFormatter) {
    if (!jsonMode && humanFormatter) {
        humanFormatter(data);
        return;
    }
    console.log(JSON.stringify(data, null, 2));
}

/** Build a stderr printer: two spaces, a symbol, a space, then the message, all in one color. */
const statusLine = (paint, symbol) => (msg) => console.error(paint(`  ${symbol} ` + msg));

export const success = statusLine(chalk.green, "✓");
export const error = statusLine(chalk.red, "✗");
export const info = statusLine(chalk.cyan, "●");
export const warning = statusLine(chalk.yellow, "⚠");
