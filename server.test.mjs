// Checks the server half without a frame. Run it with: node --test
import assert from "node:assert/strict";
import { test } from "node:test";
import start, { listFrom } from "./server.js";

/** A copy like the database gives: the same, with the fields in another order. */
const copy = (value) => JSON.parse(JSON.stringify(value) ?? "null", (_, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v);

const FRONT = { id: "f1", name: "Front door", large: true, rev: 1 }, GARDEN = { id: "g1", name: "Garden", large: false, rev: 1 };

/** The parts of `rails` this module uses, and a helper to play with. */
async function open(kept = new Map()) {
  const seen = { refreshed: 0, writes: 0, asked: [] };
  let hear;
  const helper = { connected: true, ask: async (body) => (seen.asked.push(body), { answer: "v=0 answer" }), on: (handler) => void (hear = handler) };
  const server = await start({
    store: {
      get: async (key) => (kept.has(key) ? copy(kept.get(key)) : undefined),
      put: async (key, value) => (seen.writes++, void kept.set(key, copy(value))),
    },
    refresh: () => seen.refreshed++,
    helper: (id) => (assert.equal(id, "home"), helper),
  });
  const call = async (path, body) => {
    const r = await server.fetch(new Request(`http://frame/${path}`, body && { method: "POST", body: JSON.stringify(body) }));
    return { status: r.status, body: await r.json() };
  };
  return { call, kept, seen, helper, say: (body) => hear(body) };
}

test("takes a list only in the right shape, and only what a screen needs", () => {
  assert.deepEqual(listFrom({ cameras: [{ ...FRONT, name: "  Front door ", link: "rtsp://x" }, { id: "g1", name: "Garden" }] }), [FRONT, { ...GARDEN, rev: 0 }]);
  assert.deepEqual(listFrom({ cameras: [] }), []);
  assert.equal(listFrom({ cameras: [{ id: "a", name: "x".repeat(500) }] })[0].name.length, 60);
  for (const bad of [null, {}, "x", { cameras: "x" }, { cameras: [null] }, { cameras: [{ id: "a" }] }, { cameras: [{ id: "a", name: " " }] }, { cameras: [{ id: "a", name: "rtsp://x" }] }, { cameras: [{ id: "../x", name: "A" }] }, { cameras: [{ id: 5, name: "A" }] }, { cameras: [FRONT, FRONT] }, { cameras: Array(65).fill(FRONT) }]) assert.equal(listFrom(bad), null, JSON.stringify(bad));
});

test("remembers the cameras, and writes only when they changed", async () => {
  const m = await open();
  assert.deepEqual((await m.call("state")).body, { connected: true, cameras: null }); // nobody has told us yet
  await m.say({ cameras: [FRONT, GARDEN] });
  await m.say({ cameras: [FRONT, GARDEN] });
  assert.deepEqual([m.seen.writes, m.seen.refreshed], [1, 1]);

  const again = await open(m.kept); // the frame started again, and the helper says hello
  assert.deepEqual((await again.call("state")).body.cameras, [FRONT, GARDEN]);
  await again.say({ cameras: [FRONT, GARDEN] });
  assert.deepEqual([again.seen.writes, again.seen.refreshed], [0, 0]);
  for (const cameras of [[GARDEN, FRONT], [GARDEN, { ...FRONT, large: false }], [{ ...GARDEN, name: "Yard" }], [{ ...GARDEN, name: "Yard", rev: 2 }], []]) await again.say({ cameras });
  assert.deepEqual([again.seen.writes, again.seen.refreshed], [5, 5]);

  await assert.rejects(again.say({ cameras: [{ id: "a" }] }), /isn't a list of cameras/);
  await assert.rejects(again.say(null), /isn't a list of cameras/);
  assert.deepEqual((await again.call("state")).body.cameras, []);
});

test("introduces a screen to the helper", async () => {
  const m = await open();
  await m.say({ cameras: [FRONT, GARDEN] });
  assert.deepEqual((await m.call("watch", { camera: "f1", large: true, offer: "v=0 offer", more: "x" })).body, { answer: "v=0 answer" });
  await m.call("watch", { camera: "g1", large: true, offer: "v=0 offer" }); // it has no larger picture
  assert.deepEqual(m.seen.asked, [{ do: "watch", camera: "f1", large: true, offer: "v=0 offer" }, { do: "watch", camera: "g1", large: false, offer: "v=0 offer" }]);
});

test("says why there's no picture", async () => {
  const m = await open();
  await m.say({ cameras: [FRONT] });
  const why = async (body) => (await m.call("watch", { camera: "f1", offer: "v=0", ...body })).body.no;
  assert.equal(await why({ camera: "other" }), "gone");
  for (const offer of [undefined, 5, "hello", `v=0${"x".repeat(60_000)}`]) assert.equal((await m.call("watch", { camera: "f1", offer })).status, 400);
  assert.equal(m.seen.asked.length, 0);

  for (const [said, no] of [[{ no: "password" }, "password"], [{ no: "rtsp://me:pass@h/a" }, "camera"], [{ answer: "something else" }, "camera"], [null, "camera"]]) {
    m.helper.ask = async () => said;
    assert.equal(await why(), no);
  }
  m.helper.ask = async () => { throw new Error("It took too long."); };
  assert.equal(await why(), "camera");
  m.helper.ask = async () => { m.helper.connected = false; throw new Error("The helper went away."); };
  assert.equal(await why(), "helper");
  m.helper.ask = async () => assert.fail("nobody to ask");
  assert.equal(await why(), "helper");
});

test("hands a change to the helper, and keeps nothing of a link", async () => {
  const m = await open(), logged = [];
  const real = { log: console.log, error: console.error };
  console.log = console.error = (...t) => logged.push(t.join(" "));
  try {
    m.helper.ask = async (body) => (m.seen.asked.push(body), { cameras: [FRONT], id: "f1", links: ["rtsp://me:pass@h/secret"] });
    const add = { do: "add", name: "Front door", link: "rtsp://me:pass@h/secret", larger: "rtsp://me:pass@h/secret2" };
    const done = await m.call("change", { ...add, more: "x" });
    assert.deepEqual(done.body, { ok: true, cameras: [FRONT], id: "f1" });
    assert.deepEqual(JSON.parse(JSON.stringify(m.seen.asked)), [add]);
    assert.deepEqual([m.seen.writes, m.seen.refreshed], [1, 1]);

    m.helper.ask = async () => ({ no: "link", cameras: [FRONT] });
    assert.deepEqual((await m.call("change", { do: "change", camera: "f1", link: "secret" })).body, { no: "link" });
    m.helper.ask = async () => ({ cameras: "rtsp://h/secret" });
    assert.deepEqual((await m.call("change", add)).body, { no: "failed" });
    for (const what of ["watch", "exec", undefined]) assert.equal((await m.call("change", { do: what })).status, 404);

    // It took too long, but it was done all the same.
    m.helper.ask = async (body) => { if (body.do === "cameras") return { cameras: [FRONT, GARDEN] }; throw new Error("no answer for rtsp://h/secret"); };
    assert.deepEqual((await m.call("change", add)).body, { no: "failed" });
    assert.deepEqual((await m.call("state")).body.cameras, [FRONT, GARDEN]);
    m.helper.connected = false;
    assert.deepEqual((await m.call("change", add)).body, { no: "helper" });
  } finally {
    Object.assign(console, real);
  }
  assert.ok(!JSON.stringify([[...m.kept], logged]).includes("secret"));
});

test("two screens change something at once: one after the other", async () => {
  const m = await open();
  let list = [], busy = 0;
  m.helper.ask = async ({ name }) => {
    assert.equal(++busy, 1);
    await new Promise((r) => setTimeout(r, name === "A" ? 30 : 1));
    list = [...list, { id: name, name, large: false, rev: 1 }];
    busy--;
    return { cameras: list, id: name };
  };
  const [a, b] = await Promise.all(["A", "B"].map((name) => m.call("change", { do: "add", name, link: "rtsp://h/a" })));
  assert.deepEqual([a.body.id, b.body.id], ["A", "B"]);
  assert.deepEqual((await m.call("state")).body.cameras.map((c) => c.id), ["A", "B"]);
});

test("offers the cameras for a tile's setting", async () => {
  const m = await open();
  assert.deepEqual((await m.call("cameras?q=")).body, []);
  await m.say({ cameras: [FRONT, GARDEN] });
  assert.deepEqual((await m.call("cameras?q=")).body.map((c) => c.value), ["all", "f1", "g1"]);
  assert.deepEqual((await m.call("cameras?q=GARD")).body, [{ value: "g1", label: "Garden" }]);
  assert.equal((await m.call("nothing")).status, 404);
});
