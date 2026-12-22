import { test } from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import { intOption } from "./int-option.js";

const parse = (...argv) =>
    new Command()
        .exitOverride()
        .configureOutput({ writeErr() {} })
        .option("-c, --count <n>", "how many", intOption, 100)
        .parse(argv, { from: "user" })
        .opts().count;

test("the default is only a default, never the number base", () => {
    assert.equal(parse("-c", "100"), 100);
    assert.equal(parse("-c", "9"), 9);
    assert.equal(parse("-c", "7", "-c", "12"), 12);
    assert.equal(parse("--count=-1"), -1);
    assert.equal(parse(), 100);
});

test("text that is no number is refused instead of reaching Zalo as null", () => {
    assert.throws(() => parse("-c", "many"), { code: "commander.invalidArgument" });
});
