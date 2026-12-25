// Checks how pictures are laid out. The rest of the views needs a browser. Run it with: node --test
import assert from "node:assert/strict";
import { test } from "node:test";
import { arrange, pause } from "./views.js";

const WIDE = 16 / 9;

test("uses the screen well, tall and wide", () => {
  const cols = (n, w, h) => arrange(n, w, h, 10, WIDE, WIDE).cols;
  assert.deepEqual([1, 2, 3, 4, 6, 9].map((n) => cols(n, 1060, 1700)), [1, 1, 1, 1, 2, 2]);
  assert.deepEqual([1, 2, 3, 4, 6, 9].map((n) => cols(n, 1880, 900)), [1, 2, 2, 2, 3, 3]);
});

test("a camera that stays off is left alone more and more", () => {
  assert.ok(pause(1) <= 1250 && pause(6) <= 30_000);
  let passed = 0, tries = 0;
  for (; passed < 30 * 24 * 3600_000; tries++) passed += pause(tries + 1);
  assert.ok(tries * 6 < 60_000, `${tries} tries in a month`); // 6 kB each: under 60 MB
});

test("everything fits, whatever the size", () => {
  for (let n = 1; n <= 32; n++) for (const [w, h] of [[1060, 1700], [1880, 900], [350, 600], [190, 60], [600, 600]]) for (const [narrow, wide] of [[WIDE, WIDE], [1.3, 2.2], [0.75, 0.75]]) {
    const c = arrange(n, w, h, 4, narrow, wide), rows = Math.ceil(n / c.cols), shape = c.w / c.h;
    assert.ok(c.w > 0 && c.h > 0 && c.cols * c.w + (c.cols - 1) * 4 <= w && rows * c.h + (rows - 1) * 4 <= h, `${n} in ${w}x${h}`);
    if (c.h > 40) assert.ok(shape > narrow - 0.06 && shape < wide + 0.06, `${n} in ${w}x${h}: ${shape}`);
  }
});
