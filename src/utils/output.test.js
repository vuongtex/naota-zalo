import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import chalk from "chalk";
import { output, success, error, info, warning } from "./output.js";

describe("output helpers", () => {
    let out;
    let err;
    let saved;

    beforeEach(() => {
        out = [];
        err = [];
        saved = { log: console.log, error: console.error, level: chalk.level };
        console.log = (...a) => out.push(a);
        console.error = (...a) => err.push(a);
        chalk.level = 1;
    });
    afterEach(() => {
        console.log = saved.log;
        console.error = saved.error;
        chalk.level = saved.level;
    });

    it("status lines go to stderr with their symbol and color", () => {
        success("done");
        error("bad");
        info("note");
        warning("careful");
        assert.deepEqual(err, [
            ["\x1b[32m  ✓ done\x1b[39m"],
            ["\x1b[31m  ✗ bad\x1b[39m"],
            ["\x1b[36m  ● note\x1b[39m"],
            ["\x1b[33m  ⚠ careful\x1b[39m"],
        ]);
        assert.deepEqual(out, []);
    });

    it("status lines without color are plain text", () => {
        chalk.level = 0;
        info(42);
        assert.deepEqual(err, [["  ● 42"]]);
    });

    it("output prints indented JSON in JSON mode, even with a formatter", () => {
        let called = false;
        output({ a: 1 }, true, () => (called = true));
        assert.equal(called, false);
        assert.deepEqual(out, [['{\n  "a": 1\n}']]);
    });

    it("output hands data to the formatter in human mode", () => {
        const seen = [];
        output({ a: 1 }, false, (d) => seen.push(d));
        assert.deepEqual(seen, [{ a: 1 }]);
        assert.deepEqual(out, []);
    });

    it("output falls back to JSON when there is no formatter", () => {
        output([1], false);
        output(null, undefined, null);
        assert.deepEqual(out, [["[\n  1\n]"], ["null"]]);
    });
});
