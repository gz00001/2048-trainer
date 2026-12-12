import { test } from "node:test";
import assert from "node:assert/strict";
import { PLANS, budget, freshUsage, msToUtcMidnight, utcDay } from "../src/worker/governor.ts";

const plan = PLANS.free;
const reserve = { rows: 150, requests: 500 };
const at = (iso: string) => Date.parse(iso);

test("an exhausted day sleeps exactly until 00:00 UTC", () => {
  const now = at("2026-12-12T21:00:00Z");
  const u = freshUsage(utcDay(now));
  u.rowsWritten = 80_000; // the full 80% cap
  const b = budget(plan, 0.8, u, 2, reserve, now);
  assert.equal(b.exhausted, true);
  assert.equal(b.intervalMs, 3 * 3600_000);
  assert.equal(now + b.intervalMs, at("2026-12-13T00:00:00Z"));
});

test("the next UTC day starts with a fresh budget and paces across the whole day", () => {
  const now = at("2026-12-13T00:00:30Z");
  assert.equal(utcDay(now), "2026-12-13");
  const u = freshUsage(utcDay(now));
  const b = budget(plan, 0.8, u, 2, reserve, now);
  assert.equal(b.exhausted, false);
  // About 79,500 wake-ups spread over the day, roughly one a second.
  assert.ok(b.alarmsLeft > 79_000, `alarmsLeft ${b.alarmsLeft}`);
  assert.ok(b.intervalMs > 1000 && b.intervalMs < 1200, `intervalMs ${b.intervalMs}`);
});

test("pacing lands the cap near midnight instead of stopping early", () => {
  // Late in the day with most of the budget used, it slows down but keeps going.
  const now = at("2026-12-12T21:47:00Z");
  const u = freshUsage(utcDay(now));
  u.rowsWritten = 70_700;
  u.doRequests = 66_500;
  const b = budget(plan, 0.8, u, 2, reserve, now);
  assert.equal(b.exhausted, false);
  assert.ok(Math.abs(b.alarmsLeft * b.intervalMs - msToUtcMidnight(now)) < 5_000);
});
