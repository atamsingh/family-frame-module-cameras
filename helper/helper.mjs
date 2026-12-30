// The camera helper: runs on a computer at home, next to your cameras. It keeps their links to itself, tells your frame
// only their names, and introduces a screen to go2rtc, which then sends it the video straight over your home network.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { createServer, request } from "node:http";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const VIDEO_PORT = 8555, MOST = 32, LONGEST_LINK = 500, LONGEST_NAME = 60;
const HOME = "/tmp/helper", DOOR = `${HOME}/import.sock`;
/** A still in letters has to fit in a message to the frame, which can be 256 kB. And six of them in one answer to an assistant, about 1 MB. */
const MOST_BYTES = 120_000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Text for the log, without anybody's camera links or codes in it: from the :// on, nothing is left of a word. */
export const hide = (text) => String(text).replace(/\S*:\/\/\S*/g, "(a link)");

// ---- The cameras -------------------------------------------------------------------------------------------------

/** Something that can't be done, as one word the screen has a sentence for. Nothing that was typed is ever in it. */
export class No extends Error {
  constructor(no) { super(no); this.no = no; }
}
const REASONS = {
  name: "it needs a name of at most 60 letters, without a link in it",
  link: "that isn't a link the helper can use. It starts with rtsp:// or rtsps:// and has no spaces or # in it",
  larger: "the link for the larger picture isn't one the helper can use. It starts with rtsp:// or rtsps:// and has no spaces or # in it",
  twice: "there's a camera with that name already",
  many: `there's room for ${MOST} cameras`,
  gone: "that camera isn't there any more",
  disk: "the camera file couldn't be written. Is the disk full?",
};

/** A link as go2rtc wants it, or null when it isn't one for a camera. */
export function cameraLink(text) {
  const m = typeof text === "string" && text.length <= LONGEST_LINK && /^rtsp([sx]?):\/\/([^\s#/?][^\s#\p{Cc}]*)$/iu.exec(text);
  if (!m) return null;
  // Cameras at home vouch for themselves, with a self-signed certificate, which only rtspx accepts. And the "enableSrtp"
  // that some links end with would lock the video a second time, in a way go2rtc can't open.
  const rest = m[2].replace(/([?&])enableSrtp(=[^&]*)?(&|$)/i, (_, before, __, after) => (after === "&" ? before : ""));
  return `${m[1] ? "rtspx" : "rtsp"}://${rest}`;
}

const goodName = (cameras, name, except) => {
  const n = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
  if (!n || n.length > LONGEST_NAME || n.includes("://")) throw new No("name");
  if (cameras.some((c) => c.id !== except && c.name.toLowerCase() === n.toLowerCase())) throw new No("twice");
  return n;
};
const goodLink = (text, no) => {
  const link = typeof text === "string" ? text.trim() : "";
  if (!cameraLink(link)) throw new No(no);
  return link;
};
const find = (cameras, id) => cameras.find((c) => c.id === id) ?? (() => { throw new No("gone"); })();

/** Each gives the new list, or throws a No. What isn't mentioned stays as it is, and `larger: null` takes that link away. */
export const changes = {
  add(cameras, { name, link, larger }) {
    if (cameras.length >= MOST) throw new No("many");
    const camera = { id: randomBytes(4).toString("hex"), name: goodName(cameras, name), links: [goodLink(link, "link")], rev: 1 };
    if (larger != null) camera.links.push(goodLink(larger, "larger"));
    return { cameras: [...cameras, camera], id: camera.id };
  },
  change(cameras, { camera: id, name, link, larger }) {
    const old = find(cameras, id), links = [...old.links];
    if (link != null) links[0] = goodLink(link, "link");
    if (larger === null) links.length = 1;
    else if (larger !== undefined) links[1] = goodLink(larger, "larger");
    const camera = { ...old, links, name: name == null ? old.name : goodName(cameras, name, id) };
    if (links.join(" ") !== old.links.join(" ")) camera.rev = old.rev + 1;
    return { cameras: cameras.map((c) => (c === old ? camera : c)), id };
  },
  /** Someone else may just have added or removed one, so those not mentioned go last. */
  order(cameras, { ids }) {
    const at = (c) => { const i = Array.isArray(ids) ? ids.indexOf(c.id) : -1; return i < 0 ? Infinity : i; };
    return { cameras: [...cameras].sort((a, b) => (at(a) === at(b) ? 0 : at(a) - at(b))) };
  },
  remove(cameras, { camera: id }) {
    find(cameras, id);
    return { cameras: cameras.filter((c) => c.id !== id) };
  },
};

/** What the frame may know. `rev` changes with the links, so a screen that's playing one knows to start again. */
export const listOf = (cameras) => cameras.map((c) => ({ id: c.id, name: c.name, large: c.links.length > 1, rev: c.rev }));

/** The file with the cameras. Only this program reads and writes it. */
export function openBook(file, log = console) {
  let cameras = [];
  try {
    const kept = JSON.parse(readFileSync(file, "utf8")).cameras;
    cameras = kept.filter((c) => typeof c.id === "string" && typeof c.name === "string" && c.links.length && c.links.every(cameraLink)).map(({ id, name, links, rev }) => ({ id, name, links: links.slice(0, 2), rev: rev || 1 }));
    if (cameras.length < kept.length) log.error(`${kept.length - cameras.length} of the cameras in the camera file couldn't be used.`);
  } catch (e) {
    if (e.code !== "ENOENT") {
      log.error("The camera file couldn't be read, so there are no cameras. It's kept with .broken after its name.");
      try { renameSync(file, `${file}.broken`); } catch { /* Then it's written over. */ }
    }
  }
  const write = (now) => {
    const next = `${file}.new`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const f = openSync(next, "w", 0o600);
      try { writeSync(f, JSON.stringify({ cameras: now }, null, 2)); fsyncSync(f); } finally { closeSync(f); }
      renameSync(next, file); // whole, or not at all
    } catch (e) {
      log.error(`The camera file couldn't be written: ${e.code}`);
      throw new No("disk");
    }
  };
  return {
    get cameras() { return cameras; },
    /** At once, without waiting for anything in between, so two changes can't get in each other's way. */
    change(what, body) {
      const done = changes[what](cameras, body);
      write(done.cameras);
      cameras = done.cameras;
      return done;
    },
  };
}

/** Adds cameras from text with one on each line, like "Front door = rtsps://… rtsps://…". Says what it did, never a link. */
export function importCameras(book, text) {
  const said = [];
  let bad = 0;
  for (const [i, raw] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("="), name = line.slice(0, Math.max(at, 0)).trim();
    const [link, larger, ...more] = line.slice(at + 1).trim().split(/\s+/);
    try {
      if (at < 1) throw new No("name");
      if (more.length) throw new No("larger");
      const old = book.cameras.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (old) book.change("change", { camera: old.id, link, larger: larger ?? null });
      else book.change("add", { name, link, larger });
      said.push(`${old ? "Changed" : "Added"} ${name}${larger ? ", with a larger picture" : ""}`);
    } catch (e) {
      if (!(e instanceof No)) throw e;
      bad++;
      said.push(`Line ${i + 1}: ${REASONS[e.no]}`);
    }
  }
  return { ok: !bad, text: said.length ? said.join("\n") : "There was nothing to import. Give each camera a line like: Front door = rtsps://…" };
}

// ---- settings.txt ------------------------------------------------------------------------------------------------

/** Two lines: where the frame is, and this computer's address. Gives what's wrong in words, without what was typed. */
export function parseSettings(text) {
  const found = { frame: null, secret: null, address: null, problems: [] }, mentioned = new Set();
  for (const [i, raw] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("="), name = line.slice(0, Math.max(at, 0)).trim().toLowerCase(), value = line.slice(at + 1).trim();
    const wrong = (what) => void found.problems.push(`settings.txt, line ${i + 1}: ${what}`);
    if (name !== "code" && name !== "address") { wrong("only code and address go here. You add your cameras on the screen."); continue; }
    if (!value) continue;
    mentioned.add(name);
    if (name === "code") {
      const m = /^(https?:\/\/[^\s#]+\/helpers\/[\w-]+\/[\w-]+)#([\w-]{20,})$/.exec(value);
      if (m) [, found.frame, found.secret] = m;
      else wrong("that isn't a whole connection code. Copy it again from your frame: Settings, Modules, Cameras.");
    } else if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value) && value.split(".").every((n) => n < 256) && !/^(0|127)\./.test(value)) found.address = value;
    else wrong('address is this computer\'s own at home, like "192.168.1.20".');
  }
  if (!mentioned.has("code")) found.problems.push('There\'s no connection code yet. Add "code = …" from your frame: Settings, Modules, Cameras.');
  if (!mentioned.has("address")) found.problems.push('There\'s no address yet. Add "address = …", this computer\'s own at home, like 192.168.1.20.');
  return found;
}

// ---- go2rtc, which does the video --------------------------------------------------------------------------------

/** What go2rtc starts with. Its controls can do a lot, so only this container can reach them. */
export const relayConfig = (address) => ({
  api: { listen: "127.0.0.1:1984" },
  rtsp: { listen: "127.0.0.1:8554" }, // for ffmpeg, in this container
  webrtc: { listen: `:${VIDEO_PORT}`, candidates: address ? [`${address}:${VIDEO_PORT}`] : [], ice_servers: [] },
  log: { level: "warn" },
});

const streamName = (camera, large) => `${camera.id}-${camera.rev}${large ? "-large" : ""}`;

/** What go2rtc plays: each of the links, by name. The second source is for a screen that can't play what the camera sends, like H.265. */
export const streamsOf = (cameras) => new Map(cameras.flatMap((c) => c.links.map((link, i) => {
  const name = streamName(c, i > 0);
  return [name, [cameraLink(link), `ffmpeg:${name}#video=h264`]];
})));

/** Tells a running go2rtc what's new and what's gone, so the other cameras play on. */
export function makeRelay(url = "http://127.0.0.1:1984", log = console) {
  const has = new Set();
  let wanted = new Map(), working = Promise.resolve(), knows = false;
  const api = (method, query) => fetch(`${url}/api/streams${query}`, { method, signal: AbortSignal.timeout(5000) });
  const sync = async () => {
    // It says "config file disabled" to every change, because the links aren't written anywhere. So look at what it has.
    for (const name of has) if (!wanted.has(name)) { await api("DELETE", `?src=${name}`); has.delete(name); }
    for (const [name, sources] of wanted) if (!has.has(name)) { await api("PUT", `?${new URLSearchParams([["name", name], ...sources.map((s) => ["src", s])])}`); has.add(name); }
    const now = await (await api("GET", "")).json();
    for (const name of wanted.keys()) if (!(name in now)) { has.delete(name); log.error("go2rtc didn't take one of the cameras."); }
    knows = true;
  };
  const run = () => (working = working.catch(() => {}).then(sync));
  return {
    url,
    set(cameras) { wanted = streamsOf(cameras); return run(); },
    /** It started, or started again: it knows nothing yet. Tries until it's there. */
    async started(on = () => true) {
      has.clear();
      knows = false;
      for (let i = 0; i < 40 && on(); i++) {
        try { return await run(); } catch { await wait(250); }
      }
    },
    /** Waits until it knows the cameras, for as long as it may need to start. */
    async ready() {
      for (let i = 0; i < 40 && !knows; i++) await wait(200);
      await working.catch(() => {});
    },
  };
}

/** Why go2rtc has no picture, in one word. What it says can have the camera's link in it, so that stays here. */
export function reasonFrom(said) {
  if (/user\/pass|unauthorized|\b401\b/i.test(said)) return "password";
  if (/refused|no such host|timeout|no route|unreachable|reset|EOF|tls:/i.test(said.split(", exec/")[0])) return "address";
  if (/response on DESCRIBE/i.test(said)) return "path";
  return "camera";
}

/** The same for the log, with only words we know: go2rtc's own can have the camera's address in them. */
export function troubleFrom(said) {
  const known = /connection refused|no such host|i\/o timeout|no route to host|network is unreachable|connection reset|certificate|EOF|wrong response on DESCRIBE|wrong user\/pass|user\/pass not provided|codecs not matched|timeout/i.exec(said)?.[0];
  return `${{ password: "it wants another user name or password", address: "nothing answers at its address", path: "it doesn't know this link", camera: "no picture" }[reasonFrom(said)]}${known ? ` (${known})` : ""}`;
}

const introduce = async (relay, src, offer) => {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${relay.url}/api/webrtc?src=${src}`, { method: "POST", headers: { "content-type": "application/sdp" }, body: offer, signal: AbortSignal.timeout(14_000) });
      return { ok: r.ok, said: await r.text() };
    } catch (e) {
      // go2rtc needs a moment when it has just started.
      if (e.name === "TimeoutError" || i >= 10) return { ok: false, said: e.name === "TimeoutError" ? "timeout" : "go2rtc isn't there" };
      await wait(500);
    }
  }
};

// ---- Stills, for someone who asks what a camera sees -------------------------------------------------------------

/** The longest side and how much is squeezed out of it, best first. The first that's small enough goes. */
const SIZES = [[1280, 4], [1280, 8], [1280, 14], [960, 12], [640, 12], [640, 31]];

/** One picture out of a moment of video, as a JPEG. ffmpeg gets the video from us, so it never sees a link and nothing is on disk. */
export const toJpeg = (video, [side, squeeze], signal) => new Promise((ok, fail) => {
  const scale = `scale=w='min(${side},iw)':h='min(${side},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const ffmpeg = spawn("ffmpeg", ["-v", "quiet", "-i", "pipe:0", "-map", "0:v:0", "-frames:v", "1", "-vf", scale, "-map_metadata", "-1", "-c:v", "mjpeg", "-q:v", String(squeeze), "-f", "image2pipe", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
  const parts = [];
  ffmpeg.stdout.on("data", (d) => parts.push(d));
  ffmpeg.on("error", fail);
  ffmpeg.on("close", (code) => { const jpeg = Buffer.concat(parts); code === 0 && jpeg.length ? ok(jpeg) : fail(new Error("no picture")); });
  ffmpeg.stdin.on("error", () => {}); // it stopped reading: "close" says how it went
  ffmpeg.stdin.end(video);
});

/** The next whole picture of a stream, as the camera sends it: H.264 or H.265. */
async function nextPicture(relay, src, signal) {
  try {
    const r = await fetch(`${relay.url}/api/frame.mp4?src=${src}`, { signal });
    if (!r.ok) {
      const said = await r.text();
      return { no: /can't get frame/i.test(said) ? "slow" : reasonFrom(said) }; // its own words after 15 seconds of nothing
    }
    return { video: Buffer.from(await r.arrayBuffer()), at: Date.now() };
  } catch {
    return { no: signal.aborted ? "slow" : "camera" };
  }
}

let squeezing = Promise.resolve();
/** A still from now, the larger one if the camera has it. `age` is how many milliseconds ago it was, because the clock here may be wrong. */
export async function still(camera, relay, { jpeg = toJpeg, seconds = 20 } = {}) {
  const limit = AbortSignal.timeout(seconds * 1000);
  let found;
  for (const large of camera.links.length > 1 ? [true, false] : [false]) {
    found = await nextPicture(relay, streamName(camera, large), large ? AbortSignal.any([limit, AbortSignal.timeout(seconds * 1000 * 0.45)]) : limit);
    if (found.video) break;
  }
  if (!found.video) return { no: found.no };
  // One at a time: each is quick, and together they'd be a lot for a small computer.
  const mine = squeezing.then(async () => {
    try {
      for (const size of SIZES) {
        const picture = await jpeg(found.video, size, limit);
        if (picture.length <= MOST_BYTES) return { picture: picture.toString("base64"), age: Date.now() - found.at };
      }
    } catch { /* Not a picture after all, or it took too long. */ }
    return { no: limit.aborted ? "slow" : "camera" };
  });
  squeezing = mine.then(() => {}); // without the picture, or it would stay here until the next one
  return mine;
}

/** What each camera's trouble was, so the log has it once and not every half a minute. */
const troubles = new Map();
function trouble(which, name, text, log) {
  if (troubles.get(which) === text) return;
  if (text) { troubles.set(which, text); log.error(`${hide(name)}: ${text}`); }
  else if (troubles.delete(which)) log.log(`${hide(name)}: works again`);
}

/** What the frame hears when we connect. `can` is what an older helper can't do yet. */
export const hello = (cameras) => ({ cameras: listOf(cameras), can: ["still"] });

/** Answers one question from the frame. `book` has the cameras, and `options` are for `still`. */
export async function answer(ask, book, relay, log = console, options) {
  if (ask?.do === "cameras") return hello(book.cameras);
  if (ask?.do === "still") {
    const camera = book.cameras.find((c) => c.id === ask.camera);
    if (!camera) return { no: "gone" };
    await relay.ready();
    return still(camera, relay, options); // and nothing about it in the log
  }
  if (ask?.do === "watch") {
    const camera = book.cameras.find((c) => c.id === ask.camera);
    if (!camera) return { no: "gone" };
    if (typeof ask.offer !== "string" || !ask.offer.startsWith("v=0") || ask.offer.length > 100_000) throw new Error("The screen sent something the helper can't use.");
    await relay.ready();
    const large = ask.large === true && camera.links.length > 1, which = streamName(camera, large);
    const { ok, said } = await introduce(relay, which, ask.offer), works = ok && said.startsWith("v=0");
    trouble(which, camera.name + (large ? ", larger picture" : ""), works ? null : troubleFrom(said), log);
    if (works) return { answer: said };
    return { no: reasonFrom(said) };
  }
  if (!Object.hasOwn(changes, ask?.do ?? "")) throw new Error("This helper doesn't know how to do that. It may need an update.");
  try {
    const { cameras, id } = book.change(ask.do, ask);
    await relay.set(cameras).catch(() => log.error("go2rtc doesn't have the change yet."));
    return { cameras: listOf(book.cameras), ...(id && { id }) };
  } catch (e) {
    if (e instanceof No) return { no: e.no, cameras: listOf(book.cameras) };
    throw e;
  }
}

// ---- The frame ---------------------------------------------------------------------------------------------------

/** Asks the frame for messages until `signal` says stop. */
export async function talk({ frame, secret }, handle, signal, { log = console, pause = wait, hello } = {}) {
  const go = async (method, body) => {
    const limit = AbortSignal.timeout(method === "GET" ? 75_000 : 20_000);
    // Never follow a redirect: the secret would go along.
    const r = await fetch(frame, { method, redirect: "error", headers: { authorization: `Bearer ${secret}`, ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body), signal: AbortSignal.any([limit, signal]) });
    const said = await r.json().catch(() => null);
    if (r.ok && said) return said;
    throw Object.assign(new Error(said?.error ?? `the frame answered ${r.status}`), { status: r.status });
  };
  let fails = 0, greeted = false;
  while (!signal.aborted) {
    try {
      const asked = go("GET");
      asked.catch(() => {});
      if (!greeted) {
        // Also after a lost connection: the frame may have started again and forgotten.
        await hello?.((body) => go("POST", { body }));
        greeted = true;
        log.log("Connected to your frame.");
      }
      const { messages } = await asked;
      fails = 0;
      for (const m of messages) {
        void Promise.resolve().then(() => handle(m.body)).then((body) => ({ body }), (e) => ({ error: hide(e.message) }))
          .then((what) => go("POST", { answer: m.id, ...what })).catch((e) => log.error(`Couldn't answer the frame: ${hide(e.message)}`));
      }
    } catch (e) {
      greeted = false;
      if (signal.aborted) return;
      fails++;
      const long = e.status === 401 || e.status === 409;
      if (fails === 1 || long) log.error(`Not connected to your frame: ${hide(e.message)}${e.status === 401 ? " Then run setup again, or put it in settings.txt." : ""}`);
      await pause(long ? 60_000 : Math.min(60_000, 2000 * 2 ** (fails - 1)));
    }
  }
}

async function main() {
  const file = process.env.SETTINGS ?? "/settings/settings.txt";
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const book = openBook(process.env.CAMERAS ?? "/data/cameras.json"), relay = makeRelay();
  const names = () => console.log(book.cameras.length ? `Cameras: ${book.cameras.map((c) => c.name).join(", ")}` : "No cameras yet. Add them on the screen: open Cameras there, and press Set up.");
  let settings = {}, text = null, seen = null, child = null, conversation = null, stopping = false, say = null;

  // The links go to go2rtc while it runs, so they aren't in a file of its own or in the list of programs.
  const startRelay = () => {
    const mine = (child = spawn("go2rtc", ["-config", JSON.stringify(relayConfig(settings.address))], { stdio: ["ignore", "pipe", "pipe"] }));
    // Line by line: half a link wouldn't look like one.
    // And without what it says about each try: we say that ourselves, once.
    for (const out of [mine.stdout, mine.stderr]) createInterface({ input: out }).on("line", (line) => { if (!/\bstream=|\/(webrtc|streams|mp4)\//.test(line)) console.log(hide(line).slice(0, 300)); });
    mine.on("error", (e) => console.error("go2rtc didn't start:", e.message));
    mine.on("exit", () => {
      if (child !== mine || stopping) return;
      console.error("go2rtc stopped. Starting it again.");
      setTimeout(() => child === mine && startRelay(), 3000);
    });
    void relay.started(() => child === mine);
  };
  const reread = () => {
    let now, trouble = "";
    try {
      now = readFileSync(file, "utf8");
    } catch (e) {
      now = "";
      trouble = e.code === "ENOENT" ? "There's no settings.txt yet. Run setup in the helper folder, or copy settings/settings.example.txt to settings/settings.txt and fill it in." : `settings.txt can't be read (${e.code}).`;
    }
    // Twice the same: an editor may be in the middle of writing it.
    if (now === text || (text !== null && now !== seen)) { seen = now; return; }
    text = seen = now;
    const old = settings;
    settings = parseSettings(now);
    for (const p of trouble ? [trouble] : settings.problems) console.error(p);
    if (!child || settings.address !== old.address) {
      const before = child;
      child = null;
      before?.kill();
      setTimeout(() => child ?? startRelay(), before ? 500 : 0);
    }
    if (settings.frame === old.frame && settings.secret === old.secret) return;
    conversation?.abort();
    conversation = new AbortController();
    say = null;
    if (!settings.frame) return;
    if (settings.frame.startsWith("http:")) console.error("Your frame's address starts with http, so others on your network could read along, also when you add a camera. Use https if you can.");
    void talk(settings, (ask) => answer(ask, book, relay), conversation.signal, { hello: (tell) => { say = tell; return tell(hello(book.cameras)); } });
  };

  // For importing: only from inside this container, as a file that only this program's user can open.
  rmSync(DOOR, { force: true });
  createServer(async (req, res) => {
    let body = "";
    for await (const d of req) if ((body += d).length > 100_000) break;
    const done = importCameras(book, body);
    await relay.set(book.cameras).catch(() => {});
    names();
    await say?.(hello(book.cameras)).catch(() => {});
    res.writeHead(done.ok ? 200 : 400).end(done.text);
  }).listen(DOOR);

  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
    stopping = true;
    conversation?.abort();
    child?.kill();
    process.exit(0);
  });
  names();
  void relay.set(book.cameras).catch(() => {});
  reread();
  setInterval(reread, 2000);
}

/** docker compose exec -T helper cameras import < my-cameras.txt */
async function sendImport() {
  let body = "";
  for await (const d of process.stdin) body += d;
  const req = request({ socketPath: DOOR, method: "POST" }, async (res) => {
    let said = "";
    for await (const d of res) said += d;
    console.log(said);
    process.exitCode = res.statusCode === 200 ? 0 : 1;
  });
  req.on("error", () => { console.error("The helper isn't running. Start it first: docker compose up -d"); process.exitCode = 1; });
  req.end(body);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "import") await sendImport();
  else if (process.argv[2]) { console.error("Use it like: cameras import < my-cameras.txt"); process.exitCode = 1; }
  else await main();
}
