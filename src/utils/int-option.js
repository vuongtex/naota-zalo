/**
 * Whole-number option parser for commander. Commander calls a parser as (value, previous), so passing the bare
 * `parseInt` makes the option's default act as the number base: `-c 100` with a default of 100 gave NaN.
 */

import { InvalidArgumentError } from "commander";

export function intOption(value) {
    const n = Number.parseInt(value, 10);
    if (Number.isNaN(n)) throw new InvalidArgumentError("Not a whole number.");
    return n;
}
