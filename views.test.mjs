// Checks how pictures are laid out. The rest of the views needs a browser. Run it with: node --test
import assert from "node:assert/strict";
import { test } from "node:test";
import { arrange, howMany, pause, settle, spread } from "./views.js";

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

/** A tile of so many cells on an ordinary wall, in pixels, and its 1em. */
const EM = 27, px = (cells) => (cells - 0.14) * 90;
const inside = ([x, y, w, h], W, H) => x >= -0.01 && y >= -0.01 && w > 0 && h > 0 && x + w <= W + 0.01 && y + h <= H + 0.01;
const apart = (a, b) => a[0] + a[2] <= b[0] + 0.01 || b[0] + b[2] <= a[0] + 0.01 || a[1] + a[3] <= b[1] + 0.01 || b[1] + b[3] <= a[1] + 0.01;

test("a picture and its name fit in a tile of any size", () => {
  for (const aspect of [WIDE, 4 / 3, 3 / 4, 9 / 16]) for (const letters of [6, 60]) for (let c = 3; c <= 21; c++) for (let r = 2; r <= 12; r++) {
    const w = px(c), h = px(r), what = `${c}x${r}, ${aspect}`, { how, picture, label, size } = settle(w, h, aspect, EM, letters);
    assert.ok(inside(picture, w, h), what);
    if (how === "fill") continue;
    assert.ok(Math.abs(picture[2] / picture[3] - aspect) < 0.01, `${what}: all of the picture`);
    if (how === "on") continue;
    assert.ok(inside(label, w, h) && apart(picture, label), `${what}: the name isn't on the picture`);
    // Two lines for the name, one for Live and one for the dots; or everything on one line.
    assert.ok(size >= 0.56 * EM && size * (how === "stack" ? 3.8 : 1.4) <= label[3] + 1, `${what}: ${size} in ${label[3]}`);
  }
});

test("hardly anything falls off at the sides, where the door may be", () => {
  const how = (c, r, aspect = WIDE) => settle(px(c), px(r), aspect, EM).how;
  assert.deepEqual([how(12, 7), how(8, 5), how(4, 2)], ["fill", "fill", "fill"]);
  assert.deepEqual([how(6, 4), how(4, 3)], ["line", "line"]); // all of it, with the name under it
  assert.deepEqual([how(12, 3), how(3, 8), how(6, 4, 3 / 4)], ["stack", "stack", "stack"]);
});

test("a tile is filled by its cameras, without an empty spot", () => {
  for (let n = 1; n <= 12; n++) for (const aspect of [WIDE, 4 / 3, 3 / 4]) for (let c = 4; c <= 21; c += 1) for (let r = 2; r <= 20; r += 3) {
    const w = px(c), h = px(r), places = spread(n, w, h, 0, aspect), what = `${n} in ${c}x${r}`;
    assert.equal(places.length, n);
    assert.ok(places.every((p) => inside(p, w, h)), what);
    assert.ok(places.every((a, i) => places.slice(i + 1).every((b) => apart(a, b))), what);
    assert.ok(Math.abs(places.reduce((sum, p) => sum + p[2] * p[3], 0) - w * h) < 1, what);
    assert.ok(places.every((p) => p[2] * p[3] <= places[0][2] * places[0][3] + 1), `${what}: the first is never the smallest`);
  }
});

test("cameras are next to each other in a low tile and below each other in a tall one", () => {
  const same = (list) => new Set(list.map(Math.round)).size;
  const low = spread(4, px(12), px(2), 5), tall = spread(3, px(6), px(12), 5), grid = spread(4, px(12), px(7), 5);
  assert.deepEqual([same(low.map((p) => p[1])), same(low.map((p) => p[0]))], [1, 4]);
  assert.deepEqual([same(tall.map((p) => p[1])), same(tall.map((p) => p[0]))], [3, 1]);
  assert.deepEqual([same(grid.map((p) => p[1])), same(grid.map((p) => p[0]))], [2, 2]);
});

test("says how many more there are when pictures would get too small", () => {
  const places = (n, c, r) => howMany(n, px(c), px(r), 5, EM);
  assert.deepEqual([places(4, 4, 2), places(9, 4, 2), places(9, 4, 3), places(9, 12, 8)], [4, 6, 9, 9]);
  for (let n = 1; n <= 32; n++) for (let c = 4; c <= 21; c++) for (let r = 2; r <= 12; r++) assert.ok(places(n, c, r) >= Math.min(n, 4) && places(n, c, r) <= n, `${n} in ${c}x${r}`);
});
