// Run it with: node --test
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { No, answer, cameraLink, hide, importCameras, listOf, makeRelay, openBook, parseSettings, reasonFrom, relayConfig, streamsOf, talk, toJpeg, troubleFrom } from "./helper.mjs";

const SECRET = "s".repeat(43);
const folder = mkdtempSync(join(tmpdir(), "camera-helper-"));
const servers = [];
after(() => {
  rmSync(folder, { recursive: true });
  for (const s of servers) { s.closeAllConnections(); s.close(); }
});

/** A log to look through afterwards. */
const listen = () => { const said = []; return { said, log: (t) => said.push(t), error: (t) => said.push(t) }; };
let books = 0;
const newBook = (log = listen()) => { const file = join(folder, `${++books}`, "cameras.json"); return Object.assign(openBook(file, log), { file }); };
const no = (word) => (e) => e instanceof No && e.no === word;

test("links are pasted as the camera system shows them", () => {
  assert.equal(cameraLink("rtsps://192.168.1.1:7441/AbC?enableSrtp"), "rtspx://192.168.1.1:7441/AbC");
  assert.equal(cameraLink("rtsps://192.168.1.1:7441/AbC?enableSrtp&x=1"), "rtspx://192.168.1.1:7441/AbC?x=1");
  assert.equal(cameraLink("rtsps://192.168.1.1:7441/AbC?x=1&enableSrtp"), "rtspx://192.168.1.1:7441/AbC?x=1");
  assert.equal(cameraLink("rtsp://me:pass@192.168.1.9:554/live?channel=1&subtype=0"), "rtsp://me:pass@192.168.1.9:554/live?channel=1&subtype=0");
  // go2rtc can also run commands and read files. None of that gets in.
  for (const bad of ["exec:ls", "ffmpeg:front", "echo:x", "file:///etc/passwd", "http://x/y", "rtsp://x/y#backchannel=0", "rtsp://", "rtsp:///x", "rtsp://a b", "rtsp://a\nexec:ls", "rtsp://a/\u0000", `rtsp://a/${"x".repeat(500)}`, "", null, 5, ["rtsp://a"]]) assert.equal(cameraLink(bad), null, String(bad));
});

test("nothing of a link is left in the log", () => {
  assert.equal(hide("dial rtspx://user:pa'ss<w>\"@h:1/secret failed, see https://frame.example/helpers#abc now"), "dial (a link) failed, see (a link) now");
  assert.equal(hide('error="rtsp://a:b@c/d"'), "(a link)");
});

test("adds, changes, orders and removes cameras, and keeps them in a file", () => {
  const book = newBook();
  const front = book.change("add", { name: "  Front   door ", link: " rtsps://h:1/a?enableSrtp " }).id;
  const garden = book.change("add", { name: "ਬਾਗ", link: "rtsp://h/b", larger: "rtsp://h/B" }).id;
  assert.deepEqual(listOf(book.cameras), [{ id: front, name: "Front door", large: false, rev: 1 }, { id: garden, name: "ਬਾਗ", large: true, rev: 1 }]);

  book.change("change", { camera: front, name: "Porch" }); // a new name doesn't interrupt the picture
  assert.deepEqual(listOf(book.cameras)[0], { id: front, name: "Porch", large: false, rev: 1 });
  book.change("change", { camera: front, larger: "rtsp://h/A" });
  assert.deepEqual(book.cameras[0].links, ["rtsps://h:1/a?enableSrtp", "rtsp://h/A"]);
  book.change("change", { camera: front, link: "rtsp://h/2", larger: null });
  assert.deepEqual([book.cameras[0].links, book.cameras[0].rev], [["rtsp://h/2"], 3]);

  book.change("order", { ids: [garden, "someone removed this one"] });
  assert.deepEqual(book.cameras.map((c) => c.id), [garden, front]);
  book.change("order", { ids: "nonsense" });
  assert.deepEqual(book.cameras.map((c) => c.id), [garden, front]);

  assert.deepEqual(openBook(book.file).cameras, book.cameras); // started again
  assert.equal(statSync(book.file).mode & 0o777, 0o600);
  book.change("remove", { camera: front });
  assert.ok(!readFileSync(book.file, "utf8").includes("rtsp://h/2"));
  assert.deepEqual(readdirSync(join(book.file, "..")), ["cameras.json"]);
});

test("says no without changing anything", () => {
  const book = newBook();
  const { id } = book.change("add", { name: "Front door", link: "rtsp://h/a" });
  book.change("add", { name: "Garden", link: "rtsp://h/b" });
  const before = readFileSync(book.file, "utf8");
  for (const [what, body, word] of [
    ["add", { name: " ", link: "rtsp://h/a" }, "name"], ["add", { name: "x".repeat(61), link: "rtsp://h/a" }, "name"], ["add", { name: "rtsp://me:pass@h/a", link: "rtsp://h/a" }, "name"], ["add", { link: "rtsp://h/a" }, "name"],
    ["add", { name: "front DOOR", link: "rtsp://h/a" }, "twice"], ["change", { camera: id, name: "garden" }, "twice"],
    ["add", { name: "Shed", link: "http://h/a" }, "link"], ["add", { name: "Shed" }, "link"], ["add", { name: "Shed", link: "rtsp://h/a", larger: "exec:ls" }, "larger"], ["change", { camera: id, link: "" }, "link"],
    ["change", { camera: "other", name: "Shed" }, "gone"], ["remove", { camera: "other" }, "gone"],
  ]) assert.throws(() => book.change(what, body), no(word), `${what} ${word}`);
  assert.equal(readFileSync(book.file, "utf8"), before);
  for (let i = 2; i < 32; i++) book.change("add", { name: `Camera ${i}`, link: "rtsp://h/a" });
  assert.throws(() => book.change("add", { name: "One more", link: "rtsp://h/a" }), no("many"));
});

test("a file that can't be written or read", () => {
  const log = listen();
  writeFileSync(join(folder, "taken"), "");
  const book = openBook(join(folder, "taken", "cameras.json"), log);
  assert.throws(() => book.change("add", { name: "Shed", link: "rtsp://h/secret" }), no("disk"));
  assert.deepEqual(book.cameras, []);
  const broken = join(folder, "broken.json");
  writeFileSync(broken, '{"cameras":[{"rtsp://h/secret');
  assert.deepEqual(openBook(broken, log).cameras, []);
  assert.ok(readFileSync(`${broken}.broken`));
  writeFileSync(broken, JSON.stringify({ cameras: [{ id: "a", name: "Shed", links: ["exec:ls"] }, { id: "b", name: "Yard", links: ["rtsp://h/a"] }] }));
  assert.deepEqual(listOf(openBook(broken, log).cameras), [{ id: "b", name: "Yard", large: false, rev: 1 }]);
  assert.ok(!log.said.join().includes("secret"));
});

test("imports a list, says which line is wrong, and never a link", () => {
  const book = newBook();
  const first = importCameras(book, "\uFEFF# mine\r\nFront door = rtsps://h:1/secret?enableSrtp\r\n\nGarden=rtsp://h/secret?a=1 rtsp://h/secret-large\nShed = http://h/secret\nrtsp://h/secret?x=1\nYard rtsp://h/secret\nHall = rtsp://h/secret rtsp://h/secret rtsp://h/secret");
  assert.deepEqual(first.text.split("\n").map((l) => l.slice(0, 40)), ["Added Front door", "Added Garden, with a larger picture", "Line 5: that isn't a link the helper can", "Line 6: it needs a name of at most 60 le", "Line 7: it needs a name of at most 60 le", "Line 8: the link for the larger picture "]);
  assert.equal(first.ok, false);
  const again = importCameras(book, "front door = rtsp://h/secret2\nGarden = rtsp://h/secret?a=1 rtsp://h/secret-large");
  assert.deepEqual([again.ok, again.text], [true, "Changed front door\nChanged Garden, with a larger picture"]);
  assert.deepEqual(book.cameras.map((c) => [c.name, c.rev]), [["Front door", 2], ["Garden", 1]]);
  assert.equal(importCameras(book, "\n").text.startsWith("There was nothing"), true);
  assert.ok(!(first.text + again.text).includes("secret"));
});

test("settings: two lines, and what's wrong with them", () => {
  const s = parseSettings(`\uFEFF# hello\r\ncode = https://frame.example/helpers/cameras/home#${SECRET}\r\nAddress = 192.168.1.20\n`);
  assert.deepEqual([s.frame, s.secret, s.address, s.problems], ["https://frame.example/helpers/cameras/home", SECRET, "192.168.1.20", []]);
  assert.equal(parseSettings("").problems.length, 2);
  assert.equal(parseSettings("code = \naddress =").problems.length, 2);
  assert.match(parseSettings("address = 192.168.1.20\ncode = https://frame.example/helpers/cameras/home").problems.join(), /^settings.txt, line 2: that isn't a whole connection code[^,]*,[^,]*,[^,]*$/);
  for (const bad of ["192.168.1.900", "127.0.0.1", "0.0.0.0", "my-computer"]) assert.match(parseSettings(`address = ${bad}`).problems[0], /address is this/, bad);
  const old = parseSettings("Front door = rtsp://me:pass@h/secret");
  assert.ok(old.problems[0].includes("on the screen") && !old.problems.join().includes("secret"));
});

const serve = async (handler) => {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const d of req) body += d;
    const { status = 200, text } = await handler(req, body);
    res.writeHead(status).end(text);
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}` };
};

/** Stands in for go2rtc: keeps streams the way it does, and says no to every change like it does. */
async function pretendRelay(watch = () => ({ text: "v=0 answer" }), frame = () => ({ text: "video" })) {
  const streams = {}, did = [];
  const { url } = await serve((req, body) => {
    const { pathname, searchParams: q } = new URL(req.url, "http://x");
    if (pathname === "/api/webrtc") return watch(q.get("src"), body);
    if (pathname === "/api/frame.mp4") return frame(q.get("src"));
    if (req.method === "GET") return { text: JSON.stringify(streams) };
    did.push(`${req.method} ${q.get("name") ?? q.get("src")}`);
    if (req.method === "PUT") streams[q.get("name")] = q.getAll("src");
    else delete streams[q.get("src")];
    return { status: 400, text: "config file disabled" };
  });
  return { url, streams, did };
}

test("go2rtc's controls stay inside, and only what changed is changed", async () => {
  const c = relayConfig("192.168.1.20");
  assert.equal(c.api.listen, "127.0.0.1:1984");
  assert.equal(c.rtsp.listen, "127.0.0.1:8554");
  assert.deepEqual(c.webrtc.candidates, ["192.168.1.20:8555"]);
  assert.equal(c.streams, undefined);

  const go2rtc = await pretendRelay(), log = listen(), relay = makeRelay(go2rtc.url, log), book = newBook();
  const front = book.change("add", { name: "Front door", link: "rtsps://h/a?enableSrtp", larger: "rtsp://h/A" }).id;
  const garden = book.change("add", { name: "Garden", link: "rtsp://h/b" }).id;
  await relay.set(book.cameras);
  assert.deepEqual(go2rtc.streams, { [`${front}-1`]: ["rtspx://h/a", `ffmpeg:${front}-1#video=h264`], [`${front}-1-large`]: ["rtsp://h/A", `ffmpeg:${front}-1-large#video=h264`], [`${garden}-1`]: ["rtsp://h/b", `ffmpeg:${garden}-1#video=h264`] });
  assert.deepEqual(Object.fromEntries(streamsOf(book.cameras)), go2rtc.streams);

  go2rtc.did.length = 0;
  book.change("change", { camera: garden, name: "Yard" });
  await relay.set(book.cameras);
  assert.deepEqual(go2rtc.did, []);
  book.change("change", { camera: garden, link: "rtsp://h/c" });
  await relay.set(book.cameras);
  assert.deepEqual(go2rtc.did, [`DELETE ${garden}-1`, `PUT ${garden}-2`]);
  book.change("remove", { camera: front });
  await relay.set(book.cameras);
  assert.deepEqual(Object.keys(go2rtc.streams), [`${garden}-2`]);

  delete go2rtc.streams[`${garden}-2`]; // it started again, and forgot
  void relay.started();
  await relay.ready();
  assert.deepEqual(Object.keys(go2rtc.streams), [`${garden}-2`]);
  assert.deepEqual(log.said, []);
});

test("why there's no picture, as go2rtc says it", () => {
  const twice = ", exec/rtsp\n[in#0 @ 0x1] method DESCRIBE failed: 404 (Not Found)";
  assert.equal(reasonFrom("streams: wrong response on DESCRIBE" + twice), "path");
  assert.equal(reasonFrom("streams: dial tcp 192.168.1.1:7441: connect: connection refused" + twice), "address");
  assert.equal(reasonFrom("streams: dial tcp 192.168.1.1:554: i/o timeout"), "address");
  assert.equal(reasonFrom("streams: wrong user/pass" + twice), "password");
  assert.equal(reasonFrom("something new"), "camera");
  assert.equal(troubleFrom("streams: dial tcp: lookup my-camera.lan on 192.168.1.1:53: no such host" + twice), "nothing answers at its address (no such host)");
  assert.equal(troubleFrom("something new at 192.168.1.30"), "no picture");
});

test("answers the frame: names, never links, also when it goes wrong", async () => {
  const seen = [];
  const go2rtc = await pretendRelay((src) => (seen.push(src), src.endsWith("large") ? { status: 201, text: "v=0 answer" } : { status: 500, text: "dial rtspx://user:pass@h/secret: no route" }));
  const log = listen(), relay = makeRelay(go2rtc.url, log), book = newBook(log);
  const ask = async (body) => { const said = await answer(body, book, relay, log); assert.ok(!JSON.stringify(said).includes("secret")); return said; };

  const { id, cameras } = await ask({ do: "add", name: "Front door", link: "rtsp://user:pass@h/secret", larger: "rtsp://h/secret-large" });
  assert.deepEqual(cameras, [{ id, name: "Front door", large: true, rev: 1 }]);
  assert.deepEqual(await ask({ do: "cameras" }), { cameras, can: ["still"] });
  assert.deepEqual(await ask({ do: "watch", camera: id, large: true, offer: "v=0" }), { answer: "v=0 answer" });
  for (let i = 0; i < 3; i++) assert.deepEqual(await ask({ do: "watch", camera: id, offer: "v=0" }), { no: "address" }); // and it's in the log once
  assert.deepEqual(await ask({ do: "watch", camera: "rtsp://evil/x", offer: "v=0" }), { no: "gone" });
  assert.deepEqual(await ask({ do: "add", name: "Front door", link: "rtsp://h/secret" }), { no: "twice", cameras });
  assert.deepEqual(await ask({ do: "change", camera: id, link: "exec:secret" }), { no: "link", cameras });
  await assert.rejects(ask({ do: "watch", camera: id, offer: "hello" }), /can't use/);
  for (const what of ["exec", "constructor", "toString", undefined, 5]) await assert.rejects(ask({ do: what }), /doesn't know/, String(what));
  assert.deepEqual(await ask({ do: "remove", camera: id }), { cameras: [] });
  assert.deepEqual(seen, [`${id}-1-large`, `${id}-1`, `${id}-1`, `${id}-1`]);
  assert.ok(log.said.length === 1 && !log.said[0].includes("secret"));
});

test("greets the frame, answers it, and greets again after losing it", async () => {
  const quiet = { log() {}, error() {} };
  const got = [], stop = new AbortController();
  let polls = 0;
  const frame = await serve((req, body) => {
    assert.equal(req.headers.authorization, `Bearer ${SECRET}`);
    if (req.method === "POST") return got.push(JSON.parse(body)), { text: '{"ok":true}' };
    polls++;
    if (polls === 1) return { text: JSON.stringify({ messages: [{ id: "a", body: 1 }, { id: "b", body: 2 }] }) };
    if (polls === 2) return { status: 503, text: "waking up" };
    setTimeout(() => stop.abort(), 50);
    return new Promise(() => {}); // it would answer after 50 seconds, but the code was replaced
  });
  const pauses = [];
  await talk({ frame: frame.url, secret: SECRET }, (n) => { if (n === 2) throw new Error("can't open rtsp://h/secret"); return n * 10; }, stop.signal, { log: quiet, pause: async (ms) => void pauses.push(ms), hello: (say) => say("hi") });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(got.filter((g) => g.body === "hi").length, 2);
  assert.deepEqual(got.filter((g) => g.answer).sort((x, y) => (x.answer < y.answer ? -1 : 1)), [{ answer: "a", body: 10 }, { answer: "b", error: "can't open (a link)" }]);
  assert.deepEqual(pauses, [2000]);
});

/** A helper with one camera, or one with a larger picture too, and a pretend go2rtc and ffmpeg. */
async function camera(frame, jpeg, { larger, ...options } = {}) {
  const asked = [], sizes = [];
  const go2rtc = await pretendRelay(undefined, (src) => (asked.push(src.replace(/^\w+-/, "")), frame(src)));
  const log = listen(), relay = makeRelay(go2rtc.url, log), book = newBook(log);
  const { id } = book.change("add", { name: "Front door", link: "rtsp://h/secret", larger });
  await relay.set(book.cameras);
  const still = () => answer({ do: "still", camera: id }, book, relay, log, { ...options, jpeg: async (video, size) => (sizes.push(size), jpeg(String(video), size)) });
  return { still, asked, sizes, log, book, relay };
}

test("takes a still from the larger picture, and the usual one when that doesn't come", async () => {
  const both = await camera((src) => ({ text: src }), (video) => Buffer.from(video), { larger: "rtsp://h/secret-large" });
  const said = await both.still();
  assert.match(Buffer.from(said.picture, "base64").toString(), /-large$/);
  assert.ok(said.age >= 0 && said.age < 5000);
  assert.deepEqual(both.asked, ["1-large"]);

  const half = await camera((src) => (src.endsWith("large") ? { status: 500, text: "dial rtsp://h/secret: connection refused" } : { text: src }), (video) => Buffer.from(video), { larger: "rtsp://h/secret-large" });
  assert.match(Buffer.from((await half.still()).picture, "base64").toString(), /-1$/);
  const slow = await camera((src) => (src.endsWith("large") ? new Promise(() => {}) : { text: src }), (video) => Buffer.from(video), { larger: "rtsp://h/secret-large", seconds: 0.5 });
  assert.ok((await slow.still()).picture);
  assert.deepEqual([half.asked, slow.asked], [["1-large", "1"], ["1-large", "1"]]);
});

test("squeezes a still until it fits in a message", async () => {
  const big = await camera(() => ({ text: "video" }), (_, [side, squeeze]) => Buffer.alloc(side === 1280 && squeeze < 10 ? 120_001 : 120_000));
  const { picture } = await big.still();
  assert.ok(JSON.stringify({ answer: "x".repeat(50), body: { picture, age: 12345 } }).length < 200_000);
  assert.ok(big.sizes.length > 1 && big.sizes.every(([side]) => side === 1280)); // squeezed more before it gets smaller
  const never = await camera(() => ({ text: "video" }), () => Buffer.alloc(300_000));
  assert.deepEqual(await never.still(), { no: "camera" });
  assert.ok(never.sizes.length < 10);
});

test("no still: says why in one word, and has nothing about it in the log", async () => {
  const why = async (frame, jpeg = () => Buffer.from("x"), options) => {
    const c = await camera(frame, jpeg, options), said = await c.still();
    assert.deepEqual(c.log.said, []);
    return said;
  };
  assert.deepEqual(await why(() => ({ status: 500, text: "streams: wrong user/pass rtsp://h/secret" })), { no: "password" });
  assert.deepEqual(await why(() => ({ status: 500, text: "can't get frame\n" })), { no: "slow" });
  assert.deepEqual(await why(() => new Promise(() => {}), undefined, { seconds: 0.2 }), { no: "slow" });
  assert.deepEqual(await why(() => ({ text: "nonsense" }), () => { throw new Error("no picture"); }), { no: "camera" });
  const c = await camera(() => ({ text: "x" }), () => Buffer.from("x"));
  assert.deepEqual(await answer({ do: "still", camera: "rtsp://evil/x" }, c.book, c.relay, c.log), { no: "gone" });
  assert.deepEqual(c.asked, []);
});

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
test("makes a JPEG from H.264 and H.265, wide and tall, and stops when it takes too long", { skip: !ffmpeg && "there's no ffmpeg here" }, async (t) => {
  for (const [codec, size, wanted] of [["libx264", "2560x1440", [1280, 720]], ["libx265", "1200x1600", [960, 1280]], ["libx264", "640x480", [640, 480]]]) {
    const { status, stdout } = spawnSync("ffmpeg", ["-v", "quiet", "-f", "lavfi", "-i", `testsrc2=s=${size}`, "-frames:v", "1", "-pix_fmt", "yuv420p", "-c:v", codec, "-f", "mp4", "-movflags", "frag_keyframe+empty_moov", "pipe:1"], { maxBuffer: 1e8 });
    if (status !== 0) { t.diagnostic(`this ffmpeg has no ${codec}`); continue; }
    const jpeg = await toJpeg(stdout, [1280, 4], AbortSignal.timeout(10_000));
    let at = 2;
    while (jpeg[at + 1] < 0xc0 || jpeg[at + 1] > 0xc2) at += 2 + jpeg.readUInt16BE(at + 2);
    assert.deepEqual([jpeg.readUInt16BE(at + 7), jpeg.readUInt16BE(at + 5)], wanted);
    assert.equal(jpeg.subarray(0, 3).toString("base64"), "/9j/");
  }
  await assert.rejects(toJpeg(Buffer.from("nonsense"), [1280, 4], AbortSignal.timeout(10_000)));
  await assert.rejects(toJpeg(Buffer.alloc(0), [1280, 4], AbortSignal.abort()));
});
