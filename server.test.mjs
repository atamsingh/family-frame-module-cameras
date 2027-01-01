// Checks the server half without a frame. Run it with: node --test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    timezone: () => "Asia/Kolkata",
    helper: (id) => (assert.equal(id, "home"), helper),
  });
  const call = async (path, body, headers) => {
    const r = await server.fetch(new Request(`http://frame/${path}`, { headers, ...(body && { method: "POST", body: JSON.stringify(body) }) }));
    return { status: r.status, body: await r.json() };
  };
  return { call, kept, seen, helper, actions: server.actions, stop: server.stop, say: (body) => hear(body) };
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

test("a phone or screen with a link watches, and sets nothing up", async () => {
  const m = await open(), link = "rtsp://me:pass@h/secret";
  await m.say({ cameras: [{ ...FRONT, link }, GARDEN] });
  const changes = [{ do: "add", name: "x", link }, { do: "change", camera: "f1", name: "x" }, { do: "change", camera: "f1", link, larger: link }, { do: "order", ids: ["g1", "f1"] }, { do: "remove", camera: "f1" }, {}];
  for (const from of ["phone", "screen"]) {
    const answers = [], linked = async (path, body) => { const said = await m.call(path, body, { "x-frame-link": from }); answers.push(said.body); return said; };
    m.seen.asked.length = 0;
    m.helper.ask = async (body) => (m.seen.asked.push(body), { answer: "v=0 answer" });
    for (const body of changes) assert.deepEqual(await linked("change", body), { status: 403, body: { error: "Only someone who signs in can change that." } }, `${from}: ${body.do}`);
    assert.equal(m.seen.asked.length, 0); // the helper never hears of it

    assert.deepEqual((await linked("state")).body, { connected: true, cameras: [FRONT, GARDEN] });
    assert.deepEqual((await linked("cameras?q=")).body.map((c) => c.label), ["All of them, one at a time", "Front door", "Garden"]);
    assert.deepEqual((await linked("watch", { camera: "f1", large: true, offer: "v=0" })).body, { answer: "v=0 answer" });
    for (const [no, said] of [["password", "camera"], ["address", "camera"], ["path", "camera"], ["gone", "gone"], [link, "camera"]]) {
      m.helper.ask = async () => ({ no });
      assert.deepEqual((await linked("watch", { camera: "f1", offer: "v=0" })).body, { no: said });
    }
    assert.ok(!/rtsp|secret|pass/.test(JSON.stringify(answers)));
  }
  m.helper.ask = async () => ({ cameras: [FRONT, GARDEN], id: "f1" });
  for (const body of changes.slice(0, -1)) assert.equal((await m.call("change", body)).body.ok, true, body.do);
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

// ---- Assistants ----

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("SECRETPICTURE".repeat(20))]).toString("base64");
const NOW = Date.parse("2027-01-12T10:00:00Z"); // half past three in the afternoon in Kolkata
/** With the cameras known, and a helper that takes stills. `only` counts what it was asked. */
async function withStills(t, cameras = [FRONT, GARDEN], can = ["still"]) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const m = await open();
  m.helper.ask = async (body, options) => (m.seen.asked.push(body), assert.ok(!options || options.seconds < 50), { picture: JPEG, age: 2000 });
  await m.say({ cameras, can });
  return m;
}
const says = (action) => action.then(() => assert.fail("it should have said no"), (e) => e.message);

test("module.json has the actions that the server half has, and pictures are off until someone ticks them", async () => {
  const { actions } = JSON.parse(readFileSync(new URL("module.json", import.meta.url), "utf8")), m = await open();
  assert.deepEqual(actions.map((a) => a.id), Object.keys(m.actions));
  assert.deepEqual(actions.map((a) => [a.kind, a.private]), [["look", undefined], ["look", true]]);
  for (const a of actions) assert.ok(a.description.length <= 1000 && a.title.length <= 60);
});

test("says which cameras there are, and whether pictures can be taken", async (t) => {
  const m = await withStills(t);
  assert.deepEqual(await m.actions.list({}), { cameras: ["Front door", "Garden"], helper: "connected", pictures: "can be taken" });
  m.helper.connected = false;
  const away = await m.actions.list({});
  assert.deepEqual([away.cameras, away.helper], [["Front door", "Garden"], "not connected"]);
  assert.match(away.pictures, /isn't connected/);
  const none = await open();
  await none.say({ cameras: [], can: ["still"] });
  assert.match((await none.actions.list({})).pictures, /no cameras yet/);
  assert.match(await says(none.actions.look({})), /no cameras yet/);
});

test("takes a picture, with the camera's name and when it was, in the family's time zone", async (t) => {
  const m = await withStills(t);
  const one = await m.actions.look({ cameras: ["front DOOR "] });
  assert.equal(one.text, "Front door, taken Tuesday, 12 January 2027 at 15:29:58 (Asia/Kolkata).");
  assert.deepEqual(one.pictures, [{ type: "image/jpeg", data: JPEG }]);
  assert.deepEqual(m.seen.asked, [{ do: "still", camera: "f1" }]);

  m.helper.ask = async ({ camera }) => (camera === "g1" ? { no: "address" } : assert.fail("that one was just taken"));
  const two = await m.actions.look({ cameras: ["Front door", "gard", "Garden"] });
  assert.equal(two.text, "Front door, taken Tuesday, 12 January 2027 at 15:29:58 (Asia/Kolkata).\nNo picture from Garden: nothing answers at its address. It may be off.");
  assert.equal(two.pictures.length, 1);
});

test("knows which camera someone means, or says which there are", async (t) => {
  const m = await withStills(t, [FRONT, GARDEN, { ...GARDEN, id: "g2", name: "Garden shed" }]);
  for (const cameras of [undefined, []]) assert.match(await says(m.actions.look({ cameras })), /^Say which camera\. The cameras are: Front door, Garden, Garden shed\.$/);
  assert.match(await says(m.actions.look({ cameras: ["Front door", "rtsp://h/secret"] })), /^There's no camera with that name\. The cameras are/);
  assert.match(await says(m.actions.look({ cameras: ["gar"] })), /^More than one/);
  assert.match(await says(m.actions.look({ cameras: [" "] })), /^There's no camera/);
  assert.equal(m.seen.asked.length, 0);
  assert.match((await m.actions.look({ cameras: ["garden"] })).text, /^Garden, /); // the whole name wins
  await m.say({ cameras: [FRONT], can: ["still"] });
  assert.match((await m.actions.look({})).text, /^Front door, /); // there's only one
});

test("two who ask at once get the same picture, and it's gone after a few seconds", async (t) => {
  const m = await withStills(t);
  const look = () => m.actions.look({ cameras: ["Garden"] });
  const [a, b] = await Promise.all([look(), look()]);
  assert.deepEqual(a, b);
  t.mock.timers.tick(4900);
  assert.equal((await look()).text, a.text); // also when it was taken
  assert.equal(m.seen.asked.length, 1);
  t.mock.timers.tick(200);
  assert.notEqual((await look()).text, a.text);
  assert.equal(m.seen.asked.length, 2);
  // Another link: that's another picture.
  await m.say({ cameras: [{ ...GARDEN, rev: 2 }], can: ["still"] });
  await look();
  assert.equal(m.seen.asked.length, 3);
  m.stop();
});

test("isn't a video", async (t) => {
  const cameras = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, name: `Camera ${i}`, large: false, rev: 1 }));
  const m = await withStills(t, cameras);
  const look = async (i) => { t.mock.timers.tick(5001); return m.actions.look({ cameras: [`Camera ${i}`] }); };
  for (let i = 0; i < 6; i++) await look(0);
  assert.match(await says(look(0)), /^No picture from Camera 0: that's enough pictures for now.* Ask again in \d+ seconds\.$/);
  await look(1); // another camera is fine
  t.mock.timers.tick(60_000);
  await look(0);
  for (let n = 8; n < 60; n++) await look(n % 12);
  assert.match(await says(look(3)), /Ask again in \d+ minutes/);
  assert.equal(m.seen.asked.length, 60);
  t.mock.timers.tick(3600_000);
  await look(3);
});

test("an older helper: says that it needs an update, and never asks it for a picture", async (t) => {
  for (const said of [{ cameras: [FRONT] }, { cameras: [FRONT], can: ["other"] }, { cameras: [FRONT], can: "still" }]) {
    const m = await withStills(t);
    await m.say(said);
    assert.match(await says(m.actions.look({})), /helper at home needs an update/);
    assert.match((await m.actions.list({})).pictures, /needs an update/);
    assert.equal(m.seen.asked.length, 0);
    await m.say({ ...said, can: ["still"] }); // someone updated it
    assert.equal((await m.actions.look({})).pictures.length, 1);
    t.mock.timers.reset();
  }
  // Only the module was updated, so the helper hasn't said anything to this one yet.
  for (const [can, wanted] of [[undefined, /needs an update/], [["still"], null]]) {
    const m = await open(new Map([["cameras", [FRONT]]]));
    m.helper.ask = async (body) => (m.seen.asked.push(body.do), body.do === "cameras" ? { cameras: [FRONT], can } : { picture: JPEG });
    if (wanted) assert.match(await says(m.actions.look({})), wanted);
    else assert.equal((await m.actions.look({})).pictures.length, 1);
    assert.deepEqual(m.seen.asked, wanted ? ["cameras"] : ["cameras", "still"]);
    m.stop();
  }
});

test("says why there's no picture, without anything of a link, and tries again next time", async (t) => {
  const m = await withStills(t), look = () => says(m.actions.look({ cameras: ["Garden"] }));
  const logged = [], real = { log: console.log, error: console.error };
  console.log = console.error = (...what) => logged.push(what.join(" "));
  try {
    for (const [said, words] of [[{ no: "password" }, /password/], [{ no: "slow" }, /in time/], [{ no: "rtsp://h/secret" }, /isn't sending a picture/], [{ no: "toString" }, /isn't sending a picture/], [null, /isn't sending/], [{ picture: "rtsp://h/secret" }, /isn't sending/]]) {
      m.helper.ask = async () => said;
      const why = await look();
      assert.match(why, words);
      assert.ok(!why.includes("secret"));
      t.mock.timers.tick(61_000);
    }
    m.helper.ask = async () => { throw new Error("no answer for rtsp://h/secret"); };
    assert.match(await look(), /in time/);
    m.helper.ask = async () => { m.helper.connected = false; throw new Error("It went away."); };
    assert.match(await look(), /stopped answering/);
    assert.match(await look(), /helper at home isn't connected/);
    m.helper.connected = true;
    m.helper.ask = async () => ({ picture: JPEG });
    await m.actions.look({ cameras: ["Garden"] });
  } finally {
    Object.assign(console, real);
  }
  assert.ok(!JSON.stringify([...m.kept]).includes(JPEG.slice(0, 40)) && !JSON.stringify([...m.kept]).includes("secret"));
  assert.deepEqual(logged, []);
  assert.equal(m.seen.writes, 1); // the names, once
});
