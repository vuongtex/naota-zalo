import { test } from "node:test";
import assert from "node:assert/strict";
import { reconnectDelay, RECONNECT_BASE_MS, RECONNECT_MAX_MS } from "./reconnect.js";

test("constants: 5 second start, 5 minute ceiling", () => {
    assert.equal(RECONNECT_BASE_MS, 5000);
    assert.equal(RECONNECT_MAX_MS, 300000);
});

test("no quick close yet, or just one, waits the base time", () => {
    for (const closes of [0, 1]) assert.equal(reconnectDelay(closes), RECONNECT_BASE_MS);
});

test("every further quick close doubles the wait", () => {
    const waits = [2, 3, 4, 5].map((closes) => reconnectDelay(closes));
    assert.deepEqual(waits, [10000, 20000, 40000, 80000]);
});

test("the wait stops growing at the ceiling", () => {
    assert.equal(reconnectDelay(7), 300000); // 5s * 64 = 320s, clipped
    assert.equal(reconnectDelay(50), RECONNECT_MAX_MS);
    assert.equal(reconnectDelay(Infinity), RECONNECT_MAX_MS);
});

test("the wait never shrinks as closes pile up", () => {
    const series = Array.from({ length: 20 }, (_, closes) => reconnectDelay(closes));
    series.reduce((previous, current, closes) => {
        assert.ok(current >= previous, `closes=${closes}: ${current} < ${previous}`);
        return current;
    });
});

test("caller-supplied base and ceiling are respected", () => {
    assert.equal(reconnectDelay(1, 1000, 8000), 1000);
    assert.equal(reconnectDelay(3, 1000, 8000), 4000);
    assert.equal(reconnectDelay(4, 1000, 8000), 8000);
    assert.equal(reconnectDelay(9, 1000, 8000), 8000);
});

test("garbage or negative counts behave like zero", () => {
    for (const closes of [undefined, null, NaN, "abc", -5]) {
        assert.equal(reconnectDelay(closes), RECONNECT_BASE_MS, String(closes));
    }
    assert.equal(reconnectDelay("3"), 20000);
});
