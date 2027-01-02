// Checks how pictures are laid out, and swiping. The rest of the views needs a browser. Run it with: node --test
import assert from "node:assert/strict";
import { test } from "node:test";
import { among, arrange, arrows, howMany, layout, letter, pause, settle, smaller, swipes } from "./views.js";

const WIDE = 16 / 9;

test("a swipe goes both ways, also when it ends outside the tile", () => {
  const screen = new EventTarget(), tile = Object.assign(new EventTarget(), { isConnected: true }), said = [];
  for (const what of ["addEventListener", "removeEventListener"]) globalThis[what] = screen[what].bind(screen);
  const send = (to, type, x = 0, y = 0, pointerId = 1) => to.dispatchEvent(Object.assign(new Event(type), { clientX: x, clientY: y, pointerId, isPrimary: pointerId === 1 }));
  /** Lets go on the window, which is all that hears of it when it's outside the tile. */
  const move = (x, y, end = "pointerup") => { said.length = 0; send(tile, "pointerdown", 100, 100); send(screen, end, 100 + x, 100 + y); return said.join(); };
  swipes(tile, { swipe: (step) => said.push(step), tap: () => said.push("tap") });
  send(tile, "click");
  assert.equal(said.join(), "tap");
  assert.deepEqual([move(-80, 0), move(80, 0), move(900, 20), move(-900, 20)], ["1", "-1", "-1", "1"]);
  send(tile, "click");
  assert.equal(said.join(), "1"); // the click that comes with a swipe isn't a tap
  assert.deepEqual([move(20, 0), move(40, 80), move(80, 0, "pointercancel")], ["", "", ""]);
  send(screen, "pointerup", 300, 100);
  assert.equal(said.join(), ""); // nothing is left of the one that was taken away
  send(tile, "pointerdown", 100, 100); send(tile, "pointerdown", 200, 100, 2); send(screen, "pointerup", 300, 100, 2); send(screen, "pointerup", 300, 100);
  assert.equal(said.join(), ""); // two fingers
  for (const what of ["addEventListener", "removeEventListener"]) delete globalThis[what];
});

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

test("on a phone, a name is never too small to read", () => {
  for (const cell of [55, 60]) for (let c = 3; c <= 6; c++) for (let r = 2; r <= 8; r++) for (const share of [1, 2]) {
    const w = ((c - 0.14) * cell) / share, h = ((r - 0.14) * cell) / share, { how, label, size } = settle(w, h, WIDE, cell * 0.3, 6, 0, 12), what = `${c}x${r} of ${cell}, 1 of ${share * share}`;
    if (how === "line" || how === "stack") assert.ok(size >= 12 && size * (how === "stack" ? 3.8 : 1.4) <= label[3] + 1, `${what}: ${size} in ${label[3]}`);
  }
});

test("the arrows are large enough to press, and leave most of the picture free", () => {
  for (const em of [EM, 13, 48]) for (let c = 3; c <= 21; c++) for (let r = 2; r <= 12; r++) {
    // A phone's cells are 32 pixels, and its letters at least 13.
    const cell = em === 13 ? 32 : em / 0.3, w = (c - 0.14) * cell, h = (r - 0.14) * cell, at = arrows(w, h, em), what = `${c}x${r}, ${em}`;
    if (!at) { assert.ok(w < 160 || h < 80, `${what}: there was room`); continue; }
    const { size, middle } = at, [x, y, pw, ph] = settle(w, h, WIDE, em).picture;
    assert.ok(size >= 32 && middle - size / 2 >= 0 && middle + size / 2 <= h, what);
    assert.ok(2 * size <= w * 0.4 + 0.01 && middle > y && middle < y + ph, `${what}: next to the middle of the picture`);
    const { how, label } = settle(w, h, WIDE, em, 60, size);
    if (how === "stack" && x + pw <= label[0] + 0.01 && label[1] === 0) assert.ok(label[0] + label[2] <= w - size + 0.01 && label[2] > 3 * em, `${what}: the name isn't under an arrow`);
  }
  assert.equal(arrows(px(3), px(2), EM).size, 1.65 * EM); // the smallest tile on a wall
  assert.equal(arrows(2.86 * 32, 1.86 * 32, 13), null); // and on a phone
});

test("hardly anything falls off at the sides, where the door may be", () => {
  const how = (c, r, aspect = WIDE) => settle(px(c), px(r), aspect, EM).how;
  assert.deepEqual([how(12, 7), how(8, 5), how(4, 2)], ["fill", "fill", "fill"]);
  assert.deepEqual([how(6, 4), how(4, 3)], ["line", "line"]); // all of it, with the name under it
  assert.deepEqual([how(12, 3), how(3, 8), how(6, 4, 3 / 4)], ["stack", "stack", "stack"]);
});

/** Where n cameras of one shape go in a tile of c by r cells, and how much of it is picture. */
const GAP = 0.2 * EM, tile = (n, c, r, aspect = WIDE, gap = GAP) => layout(Array(n).fill(aspect), px(c), px(r), gap, EM);
const share = (places, c, r, aspect = WIDE) => places.reduce((sum, [, , w, h]) => { const { picture } = among(w, h, aspect, EM); return sum + picture[2] * picture[3]; }, 0) / (px(c) * px(r));
const sizesIn = (places) => places.reduce((found, p) => (found.some((f) => !smaller(p, f) && !smaller(f, p)) ? found : [...found, p]), []).length;

test("a tile is filled by its cameras, without an empty spot", () => {
  for (let n = 1; n <= 12; n++) for (const aspect of [WIDE, 4 / 3, 3 / 4]) for (let c = 3; c <= 21; c += 1) for (let r = 2; r <= 20; r += 3) {
    const w = px(c), h = px(r), places = tile(n, c, r, aspect, 0), what = `${n} in ${c}x${r}`;
    assert.equal(places.length, n);
    assert.ok(places.every((p) => inside(p, w, h)), what);
    assert.ok(places.every((a, i) => places.slice(i + 1).every((b) => apart(a, b))), what);
    assert.ok(Math.abs(places.reduce((sum, p) => sum + p[2] * p[3], 0) - w * h) < 1, what);
    assert.ok(places.every((p) => !smaller(places[0], p)), `${what}: the first is never the smaller one`);
  }
});

test("cameras are next to each other in a low tile and below each other in a tall one", () => {
  const same = (list) => new Set(list.map(Math.round)).size;
  const low = tile(4, 12, 2), tall = tile(3, 6, 12), grid = tile(4, 12, 7);
  assert.deepEqual([same(low.map((p) => p[1])), same(low.map((p) => p[0]))], [1, 4]);
  assert.deepEqual([same(tall.map((p) => p[1])), same(tall.map((p) => p[0]))], [3, 1]);
  assert.deepEqual([same(grid.map((p) => p[1])), same(grid.map((p) => p[0]))], [2, 2]);
});

test("one is large where that gives clearly more picture, and they're equal where that's about as good", () => {
  for (const [c, r] of [[12, 12], [6, 6], [4, 4], [12, 4], [6, 4], [6, 2], [3, 3]]) {
    const places = tile(4, c, r), got = share(places, c, r);
    assert.ok(places.slice(1).every((p) => smaller(p, places[0])), `4 in ${c}x${r}: one large`);
    assert.ok(got > 0.95, `4 in ${c}x${r}: ${got}`);
  }
  for (const [n, c, r] of [[4, 12, 8], [4, 12, 6], [4, 12, 2], [4, 6, 12], [2, 12, 12], [8, 12, 12], [6, 12, 4], [9, 12, 6]]) assert.equal(sizesIn(tile(n, c, r)), 1, `${n} in ${c}x${r}: equal`);
  // Small ones are large enough to see and to press.
  for (let n = 3; n <= 9; n++) for (const [c, r] of [[12, 12], [12, 8], [6, 8], [12, 6], [6, 6], [12, 4], [6, 4], [4, 4]]) {
    if (howMany(n, px(c), px(r), GAP, EM) === n) assert.ok(tile(n, c, r).every((p) => p[2] >= 80 && p[3] >= 44), `${n} in ${c}x${r}`);
  }
});

test("cameras of other shapes get places of their own shape", () => {
  const shapes = [3 / 4, WIDE, 4 / 3, WIDE, WIDE];
  for (const [c, r] of [[12, 12], [12, 8], [6, 8], [12, 6], [6, 6], [6, 4], [4, 4]]) {
    layout(shapes, px(c), px(r), GAP, EM).forEach(([, , w, h], i) => assert.equal(among(w, h, shapes[i], EM).how, "fill", `${i} in ${c}x${r}`));
  }
});

test("the name is on the picture or in a line under it, and little falls off", () => {
  for (const aspect of [WIDE, 4 / 3, 3 / 4]) for (let w = 80; w <= 1900; w += 45) for (let h = 46; h <= 1800; h += 53) {
    const { how, picture, label, size, off } = among(w, h, aspect, EM), what = `${w}x${h}, ${aspect}`;
    assert.ok(inside(picture, w, h), what);
    assert.ok(off >= 0 && off <= 0.16 + 1e-9, `${what}: ${off} falls off`);
    if (w / h < aspect) assert.ok(off <= 0.12 + 1e-9, `${what}: ${off} falls off at the sides`);
    assert.ok(Math.abs(1 - Math.min(aspect, picture[2] / picture[3]) / Math.max(aspect, picture[2] / picture[3]) - off) < 1e-9, `${what}: it says what falls off`);
    if (how !== "line") { assert.ok(!label, what); continue; }
    assert.ok(inside(label, w, h) && apart(picture, label) && off === 0, `${what}: under all of it`);
    assert.ok(size >= 0.56 * EM && size <= 1.3 * EM && size * 1.4 <= label[3] + 1 && label[3] <= 4 * size, `${what}: a caption, ${size} in ${label[3]}`);
  }
});

test("says how many more there are when pictures would get too small", () => {
  const places = (n, c, r) => howMany(n, px(c), px(r), 5, EM);
  assert.deepEqual([places(4, 4, 2), places(9, 4, 2), places(9, 4, 3), places(9, 12, 8)], [4, 6, 9, 9]);
  for (let n = 1; n <= 32; n++) for (let c = 4; c <= 21; c++) for (let r = 2; r <= 12; r++) assert.ok(places(n, c, r) >= Math.min(n, 4) && places(n, c, r) <= n, `${n} in ${c}x${r}`);
});

test("letters get smaller as asked, and larger as far as they fit", () => {
  /** Something with letters of `size`, where larger than `most` is cut, or than `brief` without the extras. */
  const at = (scale, { size = 20, most = 1.2, brief = 1.2, touch = false } = {}) => {
    const now = {}, box = { style: { setProperty: (_, by) => { now.by = by; } }, classList: { toggle: (_, on) => { now.brief = on; } }, querySelectorAll: () => [{ textContent: "Garden", clientWidth: 100 }] };
    globalThis.matchMedia = () => ({ matches: touch });
    globalThis.getComputedStyle = () => ({ fontSize: `${size}px` });
    letter(box, scale, () => now.by > (now.brief ? brief : most) + 1e-9);
    delete globalThis.matchMedia; delete globalThis.getComputedStyle;
    return now;
  };
  assert.deepEqual([0.6, 0.8, 1, 1.1, 1.6].map((s) => at(s).by), [0.6, 0.8, 1, 1.1, 1.2]);
  assert.deepEqual(at(1.6, { brief: 1.5 }), { by: 1.5, brief: true }, "without the extras before it stops growing");
  assert.deepEqual(at(1.6, { most: 0.9, brief: 0.9 }), { by: 1, brief: false }, "never smaller than usual, also when it's cut already");
  assert.equal(at(0.6, { size: 10 }).by, 0.9, "still readable");
  assert.equal(at(0.6, { size: 12, touch: true }).by, 1);
});
