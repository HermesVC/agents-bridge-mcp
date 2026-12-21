// Unit checks for the dashboard's shared formatting and colour/tick helpers.
import assert from "node:assert/strict";
import {
  DARK_COLORS,
  LIGHT_COLORS,
  assignSeriesColors,
  assignSeriesSlots,
  barWidth,
  formatCost,
  formatNumber,
  formatSpeed,
  formatTimestamp,
  niceTicks,
} from "../scripts/usage-dashboard-lib.mjs";

process.env.TZ = "UTC";

const series = [
  { name: "alpha", generated: 100, values: [1, null, 3] },
  { name: "beta", generated: 400, values: [2, 4, null] },
  { name: "gamma", generated: 400, values: [null, 5, 6] },
  { name: "delta", generated: 200, values: [7, 8, 9] },
  { name: "epsilon", generated: 50, values: [10, null, 11] },
  { name: "zeta", generated: 25, values: [null, 12, 13] },
];
const oldOrder = series.map((item) => item.name);
const assigned = assignSeriesSlots(series);
assert.notDeepEqual(assigned.map((item) => item.name), oldOrder);
assert.deepEqual(assigned.map((item) => item.name), ["beta", "gamma", "delta", "alpha", "Other"]);
assert.deepEqual(assigned.map((item) => item.slot), [1, 2, 3, 4, 5]);
assert.equal(new Set(assigned.map((item) => item.slot)).size, assigned.length);
assert.equal(assigned.at(-1)?.generated, 75);
assert.deepEqual(assigned.at(-1)?.values, [10, 12, 24]);
assert.notEqual(assigned.at(-1)?.generated, series[0].generated);
console.log("ok  series slots use generated volume, name ties, and one Other aggregate");

const colored = assignSeriesColors(series, "dark");
assert.equal(new Set(colored.map((item) => item.color)).size, colored.length);
assert.equal(colored.find((item) => item.name === "beta")?.color, DARK_COLORS[0]);
assert.equal(colored.find((item) => item.name === "Other")?.color, "var(--other-series)");
const backends = assignSeriesColors([
  { name: "claude", generated: 999 },
  { name: "pi", generated: 1 },
], "light", { backends: true });
assert.equal(backends.find((item) => item.name === "pi")?.color, LIGHT_COLORS[0]);
assert.equal(backends.find((item) => item.name === "claude")?.color, LIGHT_COLORS[1]);
console.log("ok  colours have distinct slots and fixed backend assignments");

for (const [maximum, options] of [
  [13, { integer: true }],
  [100, { integer: true }],
  [1, { integer: true }],
  [0.12, { speed: true }],
  [1, { speed: true }],
  [13, { speed: true }],
] as const) {
  const ticks = niceTicks(maximum, options);
  assert.ok(ticks.length >= 4 && ticks.length <= 6, `${maximum}: ${ticks}`);
  assert.equal(ticks[0], 0);
  assert.ok(ticks.at(-1)! >= maximum);
  const step = ticks[1] - ticks[0];
  const mantissa = step / 10 ** Math.floor(Math.log10(step));
  assert.ok([1, 2, 5, 10].some((candidate) => Math.abs(candidate - mantissa) < 1e-9), `${maximum}: step ${step}`);
  if (options.integer) assert.ok(ticks.every((tick) => Number.isInteger(tick)));
}
assert.deepEqual(niceTicks(13, { integer: true }), [0, 5, 10, 15]);
assert.deepEqual(niceTicks(0.12, { speed: true }), [0, 0.1, 0.2, 0.3]);
console.log("ok  axes use 4–6 nice ticks with integer token and bounded speed steps");

assert.notEqual(formatNumber(1234567), "1234567");
assert.equal(formatNumber(1234567), "1\u2009234\u2009567");
assert.equal(formatSpeed(12.34), "12.3");
assert.equal(formatCost(2), "$2.00");
assert.equal(formatCost(1234.5), "$1\u2009234.50");
assert.notEqual(formatTimestamp("1970-01-01T00:00:00Z"), "20.12.2026 12:34");
assert.equal(formatTimestamp("2026-12-20T12:34:56Z"), "20.12.2026 12:34");
assert.equal(barWidth(10), 6);
assert.equal(barWidth(100), 24);
assert.equal(barWidth(1), 4);
console.log("ok  number, cost, speed, timestamp, and bar-width formats match FIX-1");
