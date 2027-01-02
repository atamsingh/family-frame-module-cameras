// The views: a tile with one camera, a tile with all of them, and a full page, which is also where cameras are set up. The
// video comes straight from the helper at home (WebRTC). The frame only introduces the two, so nothing of it goes through
// the frame's server.
//
// All views on a screen share one set of connections, below: one for each camera that's in sight, and none for the rest.

const now = () => Date.now();
const canPlay = typeof RTCPeerConnection === "function";

// Seconds without a new picture before saying so, and before connecting again.
const STILL = 3, STOPPED = 6;
// Seconds to wait for a way to the camera, and then for its first picture.
const REACH = 8, FIRST = 12;
const LONGEST_PAUSE = 30, AT_ONCE = 4;
/** After about ten minutes without luck, once every five: each try is 6 kB from the frame, and a camera can be off for weeks. */
const PATIENT_AFTER = 25, PATIENT_PAUSE = 300;

// ---- What the frame knows ----------------------------------------------------------------------------------------

/** The views that are on the screen now: `{ frame, changed, tick, done }`. Any of them can ask the server half something. */
const mounted = new Set();
/** What the server half said last. `cameras` is null when no helper has ever told us. */
const house = { loaded: false, lost: false, connected: false, cameras: null };
let loading = null, loadedAt = 0;

const ask = (path, body) => {
  const last = [...mounted].at(-1);
  return last ? last.frame.call(path, body) : Promise.reject(new Error("Nothing is on the screen."));
};
const tellAll = () => { for (const m of mounted) m.changed(); };

function learn({ connected, cameras }) {
  const back = connected && !house.connected;
  Object.assign(house, { loaded: true, lost: false, connected, cameras });
  // Not all at the same moment: other screens hear this too.
  if (back) for (const f of feeds.values()) if (!f.pc) { f.fails = 0; f.notBefore = now() + Math.random() * 1000; }
}

/** Asks once, also when several views want to know at the same moment. */
function load() {
  loadedAt = now();
  return (loading ??= ask("state").then(learn, () => { house.lost = true; }).finally(() => { loading = null; tellAll(); pump(); }));
}

// ---- Connections -------------------------------------------------------------------------------------------------

/** The connections of this screen, by camera and size. */
const feeds = new Map();
/** Cameras whose own kind of video this screen couldn't play. The helper turns it into one that every screen can. */
const plain = new Set();
/** How many this screen can play at once, once we've found out. */
let limit = Infinity, limitUntil = 0;
/** Away from home nothing can be reached, so only one camera keeps trying. */
let away = false, awayFails = 0, awayUntil = 0;
/** A screen that's off may not say so, but it stops drawing. */
let undrawn = 0, drawing = false;
let ticker = null, ticking = false, pumpSoon = null;

const awake = () => document.visibilityState !== "hidden" && undrawn < 5;
export const pause = (fails) => (fails > PATIENT_AFTER ? PATIENT_PAUSE * (0.9 + Math.random() / 5) : Math.min(LONGEST_PAUSE, 2 ** (fails - 1) * (0.75 + Math.random() / 2))) * 1000;
/** Someone is there: a camera that was being left alone is tried now. */
function hurry() {
  if (awayFails > PATIENT_AFTER) awayUntil = awayFails = 0;
  for (const f of feeds.values()) if (!f.pc && f.fails > PATIENT_AFTER) { f.fails = 0; f.notBefore = now(); }
  pump();
}
const live = () => [...feeds.values()].filter((f) => f.state === "live");

/** Only H.264 and H.265, which is what cameras send. It also keeps the offer small. */
function chooseVideo(transceiver, onlyPlain) {
  const all = globalThis.RTCRtpReceiver?.getCapabilities?.("video")?.codecs ?? [];
  const wanted = all.filter((c) => (onlyPlain ? /\/(h264|rtx)$/i : /\/(h26[45]|rtx)$/i).test(c.mimeType) && !/packetization-mode=0/.test(c.sdpFmtpLine));
  if (!wanted.some((c) => /h264/i.test(c.mimeType))) return;
  try { transceiver.setCodecPreferences(wanted); } catch { /* It offers everything then. */ }
}

const gathered = (pc) => new Promise((ok) => {
  const done = () => { clearTimeout(timer); pc.onicegatheringstatechange = null; ok(); };
  const timer = setTimeout(done, 1500);
  pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && done();
  if (pc.iceGatheringState === "complete") done();
});

class Feed {
  constructor(id, large, key) {
    Object.assign(this, { id, large, key, looks: new Set(), pc: null, stream: null, askingSince: 0 });
    /** "connecting", "live", "still", or why there's no picture. For a camera that doesn't answer, `detail` has more. */
    this.state = "connecting";
    this.detail = null;
    this.fails = 0;
    this.turn = 0;
    this.lastLive = 0;
    this.notBefore = now() + 120; // someone may be swiping past
    this.unwantedAt = 0;
  }

  get wanted() { return [...this.looks].some((l) => l.inSight); }

  async dial() {
    const turn = ++this.turn, over = () => turn !== this.turn;
    this.askingSince = now();
    Object.assign(this, { decoded: 0, packets: 0, idle: 0, waited: 0, reached: false, liveSince: 0, hevc: false });
    try {
      const pc = (this.pc = new RTCPeerConnection());
      chooseVideo(pc.addTransceiver("video", { direction: "recvonly" }), plain.has(this.key));
      pc.ontrack = (e) => { this.stream = e.streams[0] ?? new MediaStream([e.track]); this.changed(); };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "connected") { this.reached = true; this.waited = 0; }
        if (pc.connectionState === "failed") this.fail(this.reached ? "stopped" : "away");
      };
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      if (over()) return;
      const said = await ask("watch", { camera: this.id, large: this.large, offer: pc.localDescription.sdp });
      if (over()) return;
      if (!said.answer) {
        if (said.no === "helper") house.connected = false;
        if (said.no === "gone") void load();
        const known = said.no === "helper" || said.no === "gone";
        return this.fail(known ? said.no : "camera", known ? null : said.no);
      }
      await pc.setRemoteDescription({ type: "answer", sdp: said.answer });
      this.waited = 0;
    } catch (e) {
      if (over()) return;
      console.error("cameras:", e.message);
      this.fail("frame");
    } finally {
      if (!over()) this.askingSince = 0;
      pump();
    }
  }

  /** Lets go of the video. Nothing that was still on its way counts any more. */
  close() {
    this.turn++;
    this.askingSince = 0;
    const { pc, stream } = this;
    this.pc = this.stream = null;
    if (pc) {
      pc.ontrack = pc.onconnectionstatechange = pc.onicegatheringstatechange = null;
      pc.close();
    }
    for (const t of stream?.getTracks() ?? []) t.stop();
    this.changed();
  }

  fail(why, detail = null) {
    // Something that worked for a while gets another chance right away.
    if (this.liveSince && now() - this.liveSince > 10_000) this.fails = 0;
    this.fails++;
    this.state = why;
    this.detail = detail;
    this.notBefore = now() + pause(this.fails);
    if (why === "away" && !live().length) {
      if (!away || now() >= awayUntil) awayUntil = now() + pause(++awayFails);
      away = true;
      for (const f of feeds.values()) if (!f.pc) f.state = "away";
    }
    this.close();
    pump();
  }

  /** Every second: are there new pictures? */
  async check() {
    if (!this.pc || this.askingSince) return;
    const turn = this.turn;
    let decoded = 0, packets = 0;
    for (const s of (await this.pc.getStats().catch(() => new Map())).values()) {
      if (s.type === "inbound-rtp" && s.kind === "video") { decoded = s.framesDecoded ?? 0; packets = s.packetsReceived ?? 0; }
      if (s.type === "codec" && /h265/i.test(s.mimeType)) this.hevc = true;
    }
    if (turn !== this.turn) return;
    this.waited++;
    const arriving = packets > this.packets;
    this.packets = packets;
    if (decoded > this.decoded) {
      this.decoded = decoded;
      this.idle = 0;
      this.lastLive = now();
      this.liveSince ||= now();
      if (now() - this.liveSince > 10_000) this.fails = 0;
      if (away) {
        away = false;
        awayFails = 0;
        for (const f of feeds.values()) f.notBefore = Math.min(f.notBefore, now() + Math.random() * 500);
      }
      if (this.state !== "live") { this.state = "live"; this.changed(); }
      return;
    }
    this.idle++;
    if (this.liveSince) {
      if (this.idle >= STOPPED) this.fail("stopped");
      else if (this.idle >= STILL && this.state === "live") { this.state = "still"; this.changed(); }
    } else if (!this.reached) {
      if (this.waited >= REACH) this.fail("away");
    } else if (this.waited >= (packets ? REACH : FIRST)) this.cantPlay(arriving);
  }

  /** Connected, but without a picture. When the video does arrive, it's this screen that can't keep up. */
  cantPlay(arriving) {
    if (!arriving) return this.fail("quiet");
    if (this.hevc && !plain.has(this.key)) {
      plain.add(this.key);
      this.fail(this.state);
      this.notBefore = 0;
      return pump();
    }
    const playing = live().length;
    if (playing) { limit = playing; limitUntil = now() + 3600_000; }
    this.fail(playing ? "full" : "unplayable");
  }

  changed() { for (const l of this.looks) l.changed(); }
}

/** A camera with another link counts as another one, so nobody keeps looking through the old link. */
const keyOf = (camera, large) => `${camera.id} ${camera.rev}${large ? " large" : ""}`;

function feedFor(camera, large) {
  const key = keyOf(camera, large);
  if (!feeds.has(key)) feeds.set(key, new Feed(camera.id, large, key));
  return feeds.get(key);
}

/** Closes what nobody looks at and connects what somebody does, a few at a time. */
function pump() {
  clearTimeout(pumpSoon);
  pumpSoon = null;
  const at = now(), on = awake();
  if (limit < Infinity && at > limitUntil) limit = Infinity;
  let next = Infinity;
  for (const f of [...feeds.values()]) {
    if (on && f.wanted) { f.unwantedAt = 0; continue; }
    // A moment's grace when a view makes place for another with the same camera, like a tile for the full page.
    f.unwantedAt ||= at;
    const left = on ? f.unwantedAt + 700 - at : 0;
    if (left > 0) { next = Math.min(next, left); continue; }
    if (f.pc) f.close();
    if (f.looks.size) { if (f.state === "live" || f.state === "still") f.state = "connecting"; }
    else feeds.delete(f.key);
  }
  if (on && mounted.size && house.connected) {
    const all = [...feeds.values()].filter((f) => f.wanted);
    let open = all.filter((f) => f.pc).length;
    const leaving = [...feeds.values()].filter((f) => f.pc && !f.wanted).length;
    // A camera that takes long to say no doesn't keep the others waiting.
    let asking = all.filter((f) => f.askingSince && at - f.askingSince < 1000).length;
    for (const f of all) {
      if (f.pc) continue;
      if (open >= limit) { if (f.state !== "full") { f.state = "full"; f.changed(); } continue; }
      if (f.state === "full") f.state = "connecting";
      if (open + leaving >= limit) continue; // there's room as soon as the others are gone
      const from = away ? awayUntil : f.notBefore;
      if (from > at) { next = Math.min(next, from - at); continue; }
      if (away && open) continue;
      if (asking >= AT_ONCE) { next = Math.min(next, 500); continue; }
      open++;
      asking++;
      void f.dial();
    }
  }
  if (next < Infinity) pumpSoon = setTimeout(pump, next + 10);
}

async function tick() {
  undrawn++;
  if (!drawing) {
    drawing = true;
    requestAnimationFrame(() => {
      drawing = false;
      const slept = !awake();
      undrawn = 0;
      if (slept) pump();
    });
  }
  if (undrawn === 5) pump();
  if (ticking) return;
  ticking = true;
  try {
    await Promise.all([...feeds.values()].map((f) => f.check()));
    // The frame tells us when something changes. This is for when that got lost.
    if (awake() && (house.lost || !house.connected) && now() - loadedAt > (house.loaded ? 30_000 : 5_000)) void load();
    for (const f of feeds.values()) for (const l of f.looks) l.lookUp();
    for (const m of mounted) m.tick();
    pump();
  } finally { ticking = false; }
}

/** Says goodbye, so the helper stops at once instead of finding out later. */
const farewell = () => { for (const f of feeds.values()) if (f.pc) f.close(); };
/** On another network, like after coming home: try again now. */
const online = () => {
  awayUntil = 0;
  for (const f of feeds.values()) { f.fails = 0; f.notBefore = now() + 500; }
  pump();
};
const seen = () => { if (document.visibilityState !== "hidden") undrawn = 0; pump(); };

function arrive(view) {
  mounted.add(view);
  if (mounted.size > 1) return;
  undrawn = 0;
  ticker = setInterval(tick, 1000);
  document.addEventListener("visibilitychange", seen);
  document.addEventListener("click", lookAround, true);
  document.addEventListener("pointerdown", hurry, true);
  addEventListener("pagehide", farewell);
  addEventListener("online", online);
}
function leave(view) {
  mounted.delete(view);
  if (!mounted.size) {
    clearInterval(ticker);
    document.removeEventListener("visibilitychange", seen);
    document.removeEventListener("click", lookAround, true);
  document.removeEventListener("pointerdown", hurry, true);
    removeEventListener("pagehide", farewell);
    removeEventListener("online", online);
  }
  pump();
}

// ---- One camera on the screen ------------------------------------------------------------------------------------

/** What to say on a picture that isn't live, in full and for a small one. In a tiny one it's one of the words below. */
const WORDS = {
  connecting: ["Connecting…", "Connecting…"],
  still: ["The picture stopped. One moment…", "Stopped"],
  stopped: ["The picture stopped. Connecting again…", "Stopped"],
  camera: ["This camera isn't answering. Trying again…", "Not answering"],
  gone: ["This camera isn't there any more.", "Not there"],
  quiet: ["This camera isn't sending a picture. Trying again…", "No picture"],
  helper: ["The camera helper isn't connected. Is the computer it runs on switched on?", "Helper not connected"],
  away: ["Cameras only work at home. This screen can't reach them from here.", "Only works at home"],
  frame: ["Can't reach your frame. Trying again…", "No connection"],
  full: ["This screen can't play more cameras at once. Tap to watch this one.", "Tap to watch"],
  unplayable: ["This screen can't play this camera's video.", "Can't play it"],
  tap: ["Tap to start the video.", "Tap to start"],
};
const TINY = { connecting: "…", still: "Stopped", stopped: "Stopped", full: "Tap", tap: "Tap" };
/** More about a camera that doesn't answer, for whoever is setting it up. */
const DETAILS = {
  password: "The camera says the user name or password in the link is wrong.",
  address: "Nothing answers at the address in the link. Is the camera on, and is the link right?",
  path: "Something answers at that address, but it doesn't know this link. Copy the link again.",
  camera: "The camera isn't answering. The helper's log may say more.",
};
const ago = (at) => {
  const minutes = Math.floor((now() - at) / 60_000);
  return !at || minutes < 1 ? "" : ` Last picture ${minutes < 60 ? `${minutes} min` : minutes < 2880 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 1440)} days`} ago.`;
};

const sight = typeof IntersectionObserver === "function" && new IntersectionObserver((all) => {
  for (const { target, isIntersecting } of all) if (target.look) target.look.onScreen = isIntersecting;
  pump();
});

/** Width / height of what each camera sent last. */
const shapes = new Map();

/** Full pages of ours that are open. They have the screen to themselves, so tiles let go of their video. */
let pages = 0;

/** Whether something else, like another module's full page, lies over all of an element. The tiles under it stay where they are. */
function covered(el) {
  const { left, top, width, height } = el.getBoundingClientRect(), host = el.getRootNode().host ?? el;
  return [[0.5, 0.5], [0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]].every(([x, y]) => {
    const hit = document.elementFromPoint(left + x * width, top + y * height);
    return hit && !hit.contains(host) && !host.contains(hit);
  });
}
/** After a tap something may have opened or closed. */
const lookAround = () => setTimeout(() => { for (const f of feeds.values()) for (const l of f.looks) l.lookUp(); pump(); }, 100);

class Look {
  constructor({ page = false, scale = 1 } = {}) {
    Object.assign(this, { page, scale, several: false, lettered: "", small: false, tiny: false, arrow: 0, feed: null, next: null, onScreen: !sight, under: 0, unpainted: 0, painted: false, waiting: 0, blocked: false, said: null });
    const el = (this.el = document.createElement("div"));
    el.className = "look";
    el.look = this;
    el.innerHTML = `<div class="say" role="status">${page ? "" : icon("camera")}<span></span></div>${LABEL}`;
    /** What's around a picture that has another shape than its tile: its own colours, very large and dark. */
    this.glow = page ? null : Object.assign(document.createElement("canvas"), { className: "glow", width: 3, height: 2 });
    if (this.glow) el.prepend(this.glow);
    this.video = this.newVideo();
    /** The larger picture on its way, behind the usual one. */
    this.coming = null;
    this.name = el.querySelector("b");
    this.words = el.querySelector(".say span");
    if (sight) sight.observe(el);
  }

  newVideo() {
    const video = document.createElement("video");
    Object.assign(video, { muted: true, playsInline: true, autoplay: true, disablePictureInPicture: true, disableRemotePlayback: true });
    video.addEventListener("resize", () => this.fit());
    if (this.glow) this.glow.after(video);
    else this.el.prepend(video);
    return video;
  }

  get inSight() { return this.onScreen && (this.page || (!pages && this.under < 2)); }
  lookUp() { if (!this.page) this.under = this.onScreen && covered(this.el) ? this.under + 1 : 0; }
  get aspect() { return this.video.videoWidth ? this.video.videoWidth / this.video.videoHeight : 0; }
  /** The same, or what it was the last time: a camera that stops for a moment keeps its place. */
  get shape() {
    if (this.aspect && this.camera) shapes.set(this.camera.id, this.aspect);
    return this.aspect || shapes.get(this.camera?.id) || WIDE;
  }

  /**
   * Which camera to show, and whether in its larger picture. What already plays stays until the other is there. `trying`
   * starts with the usual picture and then goes on to the larger one, to find out about both.
   */
  point(camera, large = false, trying = false) {
    if (this.name.textContent !== camera.name) {
      this.name.textContent = camera.name;
      this.el.classList.toggle("long", camera.name.length > LONG);
      this.fit();
    }
    const wanted = large && camera.large, key = keyOf(camera, wanted);
    if (this.key === key) return;
    const usual = feeds.get(keyOf(camera, false)), goal = feedFor(camera, wanted && !trying);
    const playing = this.camera?.id === camera.id && this.camera.rev === camera.rev && this.feed?.state === "live" ? this.feed : usual?.state === "live" ? usual : null;
    this.stopComing();
    Object.assign(this, { key, camera, larger: null, waitForLarger: trying && wanted });
    this.watch("feed", playing ?? goal);
    this.watch("next", playing && playing !== goal ? goal : null);
    this.choose();
    this.changed();
    pump();
  }

  watch(which, feed) {
    const old = this[which];
    if (old === feed) return;
    this[which] = feed;
    feed?.looks.add(this);
    if (old && old !== this.feed && old !== this.next) old.looks.delete(this);
  }

  /** The larger picture takes over once it plays. If it never does, the usual one will do. */
  choose() {
    const { feed, next } = this;
    if (next?.state !== "live") this.stopComing();
    if (this.waitForLarger && feed.state === "live") { this.waitForLarger = false; this.watch("next", feedFor(this.camera, true)); pump(); }
    else if (next?.state === "live") this.bringIn(next);
    else if (next?.fails) {
      this.larger = next.detail ?? next.state;
      if (next.fails >= 2) { this.watch("next", null); pump(); }
    } else if (feed?.large && !feed.liveSince && feed.fails >= 2 && ["camera", "quiet", "unplayable"].includes(feed.state)) { this.watch("feed", feedFor(this.camera, false)); pump(); }
  }

  /** Swaps the two when the larger one has something to show, so there's nothing in between. */
  bringIn(next) {
    if (this.coming) return;
    const video = (this.coming = this.newVideo());
    const ready = () => {
      if (this.coming !== video) return;
      const old = this.video;
      Object.assign(this, { video, coming: null, next: null, larger: "live", painted: true, unpainted: 0, waiting: 0, blocked: false });
      this.watch("feed", next);
      old.srcObject = null;
      old.remove();
      this.fit();
      this.changed();
      pump();
    };
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(ready);
    else video.addEventListener("loadeddata", ready, { once: true });
    video.srcObject = next.stream;
    video.play()?.catch(() => {});
  }
  stopComing() {
    if (!this.coming) return;
    this.coming.srcObject = null;
    this.coming.remove();
    this.coming = null;
  }

  /** The browser tells us about one picture each second, which is enough to know that they keep coming. */
  lookForPicture() {
    const { video } = this;
    if (!video.requestVideoFrameCallback) { this.painted = video.readyState >= 2; this.unpainted = 0; return; }
    this.unpainted++;
    if (this.waiting || !video.srcObject) return;
    this.waiting = video.requestVideoFrameCallback(() => {
      this.waiting = 0;
      this.unpainted = 0;
      if (!this.painted) { this.painted = true; this.changed(); }
      this.shine();
    });
  }

  /** Once a second, and a little at a time, so it follows the picture without flickering. */
  shine() {
    if (!this.glow || this.how === "fill") return;
    const pen = this.glow.getContext("2d");
    pen.imageSmoothingQuality = "medium";
    pen.globalAlpha = this.shone ? 0.3 : 1;
    pen.drawImage(this.video, 0, 0, 3, 2);
    this.shone = true;
  }

  play() {
    this.video.play()?.then(() => { this.blocked = false; }, (e) => { this.blocked = e.name === "NotAllowedError"; });
  }

  attach(stream) {
    const { video } = this;
    if (video.srcObject === stream) return;
    if (this.waiting) video.cancelVideoFrameCallback(this.waiting);
    video.srcObject = stream;
    Object.assign(this, { painted: false, unpainted: 0, waiting: 0, shone: false });
    if (stream) { this.play(); this.lookForPicture(); }
  }

  tick() {
    this.choose();
    this.lookForPicture();
    // Pictures arrive, but this one doesn't show them: nudge it, and in the end start over.
    if (this.feed?.state === "live" && this.unpainted >= STILL && this.inSight && !this.blocked) {
      if (this.unpainted === 12) this.feed.fail("stopped");
      else if (this.unpainted === STOPPED) { const n = this.unpainted; this.attach(null); this.attach(this.feed.stream); this.unpainted = n; }
      else if (this.video.paused) this.play();
    }
    this.changed();
  }

  /** "live" only when new pictures arrive and are drawn. */
  get state() {
    if (!this.feed) return "connecting";
    const { state } = this.feed;
    if (!house.connected && !["live", "still"].includes(state)) return house.lost ? "frame" : "helper";
    if (state !== "live") return state;
    if (this.blocked) return "tap";
    return !this.painted ? "connecting" : this.unpainted > STILL ? "still" : "live";
  }

  changed() {
    this.attach(this.feed?.stream ?? null);
    const { state } = this;
    if (this.el.dataset.state !== state) { this.el.dataset.state = state; this.fit(); }
    const [full, short] = WORDS[state] ?? ["", ""];
    const words = this.tiny && full ? (TINY[state] ?? "No picture") : this.small ? short : full + (["live", "still", "connecting"].includes(state) ? "" : ago(this.feed?.lastLive));
    if (words !== this.said) this.words.textContent = this.said = words;
    this.letters();
  }

  /** Larger or smaller letters, when something that matters for it is different. */
  letters() {
    if (this.page || this.scale === 1) return;
    const { el } = this, looks = [el.clientWidth, el.clientHeight, this.arrow, this.how, el.dataset.state, this.said, this.name.textContent, el.querySelector(".dots")?.childNodes.length, document.fonts?.status].join("|");
    if (looks === this.lettered || !el.clientWidth) return;
    this.lettered = looks;
    letter(el, this.scale, () => lookCut(el));
  }

  /** In a tile, the name goes next to the picture when there's room. On a page it's always on the picture. */
  fit() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    if (this.page) {
      if (!this.aspect) return;
      this.video.style.objectFit = cut(w, h, this.aspect) <= 0.02 ? "cover" : "contain";
    } else {
      const em = parseFloat(getComputedStyle(this.el).fontSize) || 16;
      const shape = this.shape, least = leastFor(em);
      this.how = fitIn(this.el, this.several ? among(w, h, shape, em, least) : settle(w, h, shape, em, this.name.textContent.length, this.arrow, least), this.video, this.state === "live");
      const small = w < 11 * em || h < 5.5 * em, tiny = w < 4.5 * em;
      if (small !== this.small || tiny !== this.tiny) { this.tiny = tiny; this.small = small; this.el.classList.toggle("small", small); this.changed(); }
      this.letters();
    }
    this.reshaped?.();
  }

  done() {
    if (sight) sight.unobserve(this.el);
    for (const f of new Set([this.feed, this.next])) f?.looks.delete(this);
    this.feed = this.next = null;
    this.stopComing();
    this.attach(null);
    this.el.look = null;
    this.el.remove();
    pump();
  }
}

// ---- Where they go -----------------------------------------------------------------------------------------------

const WIDE = 16 / 9;
const PHONE = "(pointer: coarse) and (max-width: 500px)";
/** How much of a picture may fall off to fill its place: a little of the sky and the ground, and less at the sides, where the door may be. */
const OFF_HEIGHT = 0.16, OFF_SIDES = 0.1;
/** A name with more letters than this is a long one. */
const LONG = 12;
/** The smallest letters of a name, in a tile with this `em`. On a phone an em is so small that they need more of it. */
const leastFor = (em) => Math.max(0.56 * em, matchMedia(PHONE).matches ? 12 : 0);
/** How much of a picture falls off when it fills a place of another shape. */
const cut = (w, h, aspect) => 1 - Math.min(aspect, w / h) / Math.max(aspect, w / h);
const between = (least, x, most) => Math.max(least, Math.min(x, most));

/**
 * Where a picture and its name go in a place of w by h, as [left, top, width, height]. It fills the place when little falls off.
 * Otherwise all of it is there, and the name goes in the room that leaves: in a "line" under it, or in a "stack" under or
 * next to it. With too little room for that, the name goes "on" it. `size` is how large the letters are:
 * smaller for a long name, which gets two lines, and never under `least`. A name next to the picture leaves room for an arrow at the end of the tile.
 */
export function settle(w, h, aspect, em, letters = 0, arrow = 0, least = 0.56 * em) {
  if (cut(w, h, aspect) <= (w / h < aspect ? OFF_SIDES : OFF_HEIGHT)) return { how: "fill", picture: [0, 0, w, h] };
  const pw = Math.min(w, h * aspect), ph = pw / aspect, side = w - pw, under = h - ph, less = letters > LONG ? 0.75 : 1;
  if (side >= Math.max(5.5 * em, 4.5 * em + arrow) && h >= 3.4 * em) {
    const most = side < 20 * em ? side : Math.max(16 * em, side * 0.4), x = (side - most) / 2, lw = Math.min(most, side - x - arrow);
    return { how: "stack", picture: [x, 0, pw, h], label: [x + pw, 0, lw, h], size: between(0.75 * em, less * Math.min(lw * 0.15, h * 0.19), 3 * em) };
  }
  if (under >= Math.max(0.8 * em, least * 1.4)) {
    const lh = under < 9 * em ? under : Math.max(6 * em, under * 0.6), y = (under - lh) / 2;
    // On a wide picture one line has the larger letters. A narrow one has no room next to the name.
    const stack = lh >= (w > 12 * em ? 5.5 : 3.4) * em;
    return {
      how: stack ? "stack" : "line", picture: [0, y, w, ph], label: [0, y + ph, w, lh],
      size: stack ? between(0.75 * em, less * Math.min(w * 0.14, lh * 0.25), 3 * em) : between(least, less * Math.min(w * 0.075, lh * 0.55), 1.5 * em),
    };
  }
  return { how: "on", picture: [side / 2, under / 2, pw, ph] };
}

/**
 * How large the arrows to other cameras are, and how far down their middle is. They're at the ends of the tile, where they stay
 * whatever the camera sends, so pressing one a few times never misses. Null in a tile where they'd hide too much of the picture.
 */
export function arrows(w, h, em) {
  const size = Math.min(Math.max(44, 1.65 * em), w * 0.2, h * 0.4), [, y, , ph] = settle(w, h, WIDE, em).picture;
  return size < 32 ? null : { size, middle: y + ph / 2 };
}

/**
 * How large the letters in a picture, or in a message for the whole tile, are for someone who wants them at `scale`: this is where
 * that's decided. The picture keeps its room. Larger goes as far as nothing is `cut`, without the word Live or the drawing if that helps.
 */
export function letter(box, scale, cut) {
  const set = (by, brief) => { box.style.setProperty("--letters", by); box.classList.toggle("brief", brief); };
  if (scale <= 1) {
    set(1, false);
    if (scale === 1) return;
    // Small, but not too small to read.
    const readable = matchMedia("(pointer: coarse)").matches ? 13 : 9;
    const least = Math.min(...[...box.querySelectorAll("b, span")].filter((e) => e.textContent && e.clientWidth).map((e) => parseFloat(getComputedStyle(e).fontSize)));
    return set(Math.max(scale, Math.min(1, readable / least)), false);
  }
  for (let tenths = Math.round(scale * 10); tenths > 10; tenths--) for (const brief of [false, true]) {
    set(tenths / 10, brief);
    if (!cut()) return;
  }
  set(1, false);
}
const over = (e) => e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1;
/** Whether something on or next to a picture has no room, or a name is broken in the middle of a word. */
function lookCut(el) {
  const name = el.querySelector(".label b"), foot = el.querySelector(".foot"), say = el.querySelector(".say");
  name.style.overflowWrap = "normal";
  const cut = name.scrollWidth > name.clientWidth + 1 || name.scrollHeight > name.clientHeight * 1.2;
  name.style.overflowWrap = "";
  if (cut || over(foot)) return true;
  const spans = (e) => { const all = [...e.children].map((c) => c.getBoundingClientRect()).filter((b) => b.height); return [Math.min(...all.map((b) => b.top)), Math.max(...all.map((b) => b.bottom))]; };
  const [top, bottom] = spans(foot);
  // Next to the picture, with some air above and below.
  if (el.dataset.how === "stack" && bottom - top > foot.clientHeight * 0.88) return true;
  if (!say || el.dataset.state === "live") return false;
  // What's the matter stays between the top and the name.
  const [first, last] = spans(say);
  return over(say) || first < say.getBoundingClientRect().top || last > top;
}
const wholeCut = (whole) => { const words = whole.querySelector(".words"); return over(words) || words.offsetWidth > whole.clientWidth || words.offsetHeight > whole.clientHeight; };

/** Puts it there. While there's no live picture, the name is at the bottom and the rest is for what's the matter. */
function fitIn(el, { how, picture, label, size, off = 0 }, video, live) {
  const put = (e, at) => at ? Object.assign(e.style, { left: `${at[0]}px`, top: `${at[1]}px`, width: `${at[2]}px`, height: `${at[3]}px` }) : e.removeAttribute("style");
  put(video, picture);
  video.style.objectFit = how === "fill" || off ? "cover" : "contain";
  const foot = el.querySelector(".foot");
  el.dataset.how = live ? how : "fill";
  put(foot, live && label);
  if (live && label) foot.style.fontSize = `calc(${size}px * var(--letters, 1))`;
  // It starts on the picture. A long one may go on over what's next to it.
  else if (live && how === "on") { const [x, y] = picture, room = (by) => `calc(${by}px + var(--in))`; Object.assign(foot.style, { left: room(x), bottom: room(y) }); }
  return how;
}

/**
 * The same for one of several cameras in a tile, where the picture comes first. The name is on it, or in a line under it when there's room
 * left anyway. Never next to it. In a wide place a little of the sky and the ground also falls off when that only makes the picture larger.
 * The sides, where the door may be, only do when the picture then fills its place, or all but a sliver. `off` is how much that is.
 */
export function among(w, h, aspect, em, least = 0.56 * em) {
  const off = cut(w, h, aspect), tall = w / h < aspect;
  if (off <= (tall ? OFF_SIDES + 0.02 : OFF_HEIGHT)) return { how: "fill", picture: [0, 0, w, h], off };
  if (!tall) { const pw = (h * aspect) / (1 - OFF_HEIGHT); return { how: "on", picture: [(w - pw) / 2, 0, pw, h], off: OFF_HEIGHT }; }
  const whole = w / aspect, under = h - whole;
  if (under < least * 1.4) { const ph = whole / (1 - OFF_SIDES); return { how: "on", picture: [0, (h - ph) / 2, w, ph], off: OFF_SIDES }; }
  // A caption, not a heading. In a tall place it stays close to the picture.
  const size = between(least, Math.min(w * 0.05, under * 0.55), 1.3 * em), lh = under < 4 * size ? under : 2 * size, y = (under - lh) / 2;
  return { how: "line", picture: [0, y, w, whole], label: [0, y + whole, w, lh], size, off: 0 };
}

// An arrangement is a number, which is one camera, or ["row", …] or ["column", …] of arrangements.
const upTo = (n, from = 0) => Array.from({ length: n }, (_, i) => from + i);
const group = (way, list) => (list.length === 1 ? list[0] : [way, ...list]);
const other = (way) => (way === "row" ? "column" : "row");
/** All n in rows, or in columns. When they don't come out even, the first ones get the most room, instead of leaving a spot empty. */
function inLines(n) {
  const all = [];
  for (const way of ["row", "column"]) for (let lines = 1; lines <= n; lines++) {
    let from = 0;
    all.push(group(other(way), upTo(lines).map((i) => { const count = Math.floor((n + i) / lines); from += count; return group(way, upTo(count, from - count)); })));
  }
  return all;
}
/** Every block of equal rows for `count` cameras. */
function blocks(count, from) {
  return upTo(count, 1).filter((cols) => count % cols === 0).map((cols) => group("column", upTo(count / cols).map((row) => group("row", upTo(cols, from + row * cols)))));
}
/** The first one large, and the others next to it, below it or both, in one or two blocks. */
function withOneLarge(n) {
  const all = [];
  for (const way of ["row", "column"]) {
    for (const rest of blocks(n - 1, 1)) all.push([way, 0, rest]);
    for (let count = 1; count < n - 1; count++) for (const a of blocks(count, 1)) for (const b of blocks(n - 1 - count, 1 + count)) {
      all.push([way, 0, [other(way), a, b]], [other(way), [way, 0, a], b], [other(way), [way, 0, b], a]);
    }
  }
  return all;
}

/** Width / height of an arrangement in which every picture is whole and nothing is left over. */
function shapeOf(what, shapes) {
  if (typeof what === "number") return shapes[what];
  const [way, ...parts] = what, all = parts.map((p) => shapeOf(p, shapes));
  return way === "row" ? all.reduce((sum, s) => sum + s, 0) : 1 / all.reduce((sum, s) => sum + 1 / s, 0);
}
/** Stretched to fill w by h, which changes the shape of every place equally. */
function put(what, shapes, [x, y, w, h], places = []) {
  if (typeof what === "number") { places[what] = [x, y, w, h]; return places; }
  const [way, ...parts] = what, row = way === "row", all = parts.map((p) => (row ? shapeOf(p, shapes) : 1 / shapeOf(p, shapes))), sum = all.reduce((t, s) => t + s, 0);
  let at = 0;
  parts.forEach((p, i) => {
    const part = all[i] / sum;
    put(p, shapes, row ? [x + at * w, y, part * w, h] : [x, y + at * h, w, part * h], places);
    at += part;
  });
  return places;
}
const placed = (what, shapes, w, h, gap) => put(what, shapes, [0, 0, w + gap, h + gap]).map(([x, y, pw, ph]) => [x, y, pw - gap, ph - gap]);
/** How wide the smallest picture is when all of it is in its place. */
const smallest = (places, shapes) => Math.min(...places.map(([, , w, h], i) => Math.min(w, h * shapes[i])));

/** Whether a place is smaller than another, and not only of another shape. */
export const smaller = (a, b) => a[2] < b[2] * 0.9 && a[3] < b[3] * 0.9;

/**
 * Where cameras with these shapes (width / height) go in w by h, as [left, top, width, height]: the arrangement with the most picture. The
 * first one is never smaller than another. All as large as each other is calmer to look at, so that's what it is unless one large one
 * gives clearly more picture. In a small tile, where every bit counts, a little more is enough.
 */
export function layout(shapes, w, h, gap, em, letters = 0.56 * em) {
  const n = shapes.length, tile = w / h, all = [...inLines(n), ...(n > 2 ? withOneLarge(n) : [])]
    .map((what) => { const shape = shapeOf(what, shapes); return { what, fits: Math.min(shape, tile) / Math.max(shape, tile) }; }).sort((a, b) => b.fits - a.fits);
  // Small enough to see and press. In a tile that has no room for that, as large as it gets.
  let tiny = Math.max(3 * em, Math.min(3.6 * em, 70)), best = null;
  const roomy = Math.max(...inLines(n).map((what) => smallest(placed(what, shapes, w, h, gap), shapes)));
  if (roomy < tiny) tiny = roomy - 0.01;
  for (const { what, fits } of all) {
    // What falls off and the calm of equal ones can't make up for more than this.
    if (best && fits * 1.5 < best.score) break;
    const places = placed(what, shapes, w, h, gap);
    const least = smallest(places, shapes);
    if (least < tiny) continue;
    let picture = 0;
    places.forEach(([, , pw, ph], i) => { const at = among(pw, ph, shapes[i], em, letters); picture += at.picture[2] * at.picture[3] * (1 - at.off / 4); });
    const wide = places.map(([, , pw, ph], i) => Math.min(pw, ph * shapes[i]) / Math.sqrt(shapes[i]));
    // Equal ones, or nearly, before one that's much larger. Few sizes before many. And none that's hard to see, if it can be helped.
    const even = (Math.min(...wide) / Math.max(...wide)) ** 2, sizes = places.reduce((found, p) => (found.some((f) => !smaller(p, f) && !smaller(f, p)) ? found : [...found, p]), []).length;
    let score = (picture / (w * h)) * (1 + 0.2 * even * Math.min(1, least / (16 * em)) + (sizes < 3 ? 0.03 : 0)) * (1 - 0.06 * between(0, 5 - least / em, 2));
    if (places.some((p, i) => places.slice(0, i).some((before) => smaller(before, p)))) score *= 0.7;
    if (!best || score > best.score + 0.001) best = { score, places };
  }
  return best.places;
}

/** How many places there are for n cameras. Fewer than n when pictures would get too small to see: then the last one says how many more there are. */
export function howMany(n, w, h, gap, em, aspect = WIDE) {
  for (let m = n; m > 2; m--) {
    const shapes = Array(m).fill(aspect);
    if (inLines(m).some((what) => smallest(placed(what, shapes, w, h, gap), shapes) >= 4 * em - 1)) return m;
  }
  return Math.min(n, 2);
}

/** The most picture for n cameras in w by h. Shapes from `narrow` to `wide` (width / height) are fine. */
export function arrange(n, w, h, gap, narrow, wide) {
  let best = { cols: 1, w: 0, h: 0, size: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols), cw = (w - gap * (cols - 1)) / cols, ch = (h - gap * (rows - 1)) / rows;
    const pw = Math.min(cw, ch * wide), ph = Math.min(ch, cw / narrow), size = Math.min(pw, (ph * 16) / 9);
    if (size > best.size + 0.5) best = { cols, w: Math.floor(pw), h: Math.floor(ph), size };
  }
  return best;
}

const css = `
  :host { --glass: rgb(12 16 20 / .62); }
  button, input { font: inherit; color: inherit; }
  button { cursor: pointer; }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: -3px; }
  /* An em in a tile is always the usual one, so where things go never changes. How large someone wants the letters is in --letters. */
  .tile { position: relative; width: 100%; height: 100%; font-size: calc(1em / var(--text-scale, 1)); overflow: hidden; cursor: pointer; touch-action: pan-y; user-select: none; -webkit-user-select: none; border-radius: inherit; }
  .one { position: relative; width: 100%; height: 100%; touch-action: pan-y; user-select: none; -webkit-user-select: none; border-radius: inherit; }
  .side { position: absolute; left: 0; width: var(--arrow); height: var(--arrow); translate: 0 -50%; padding: 0; border: 0; background: none; display: grid; place-content: center; border-radius: 50%; -webkit-tap-highlight-color: transparent; }
  .side.next { left: auto; right: 0; }
  .side svg { width: calc(var(--arrow) * .72); height: calc(var(--arrow) * .72); padding: 14%; border-radius: 50%; background: rgb(12 16 20 / .5); fill: none; stroke: #fff; stroke-width: 2.6; stroke-linecap: round; stroke-linejoin: round; opacity: .85; transition: opacity .15s, background .15s; }
  .side:active svg, .side:focus-visible svg { background: rgb(12 16 20 / .75); opacity: 1; }
  @media (hover: hover) { .side svg { opacity: .55; } .one:hover .side svg { opacity: .9; } .one .side:hover svg { background: rgb(12 16 20 / .75); opacity: 1; } }
  .grid { width: 100%; height: 100%; min-height: 0; display: flex; flex-wrap: wrap; place-content: center; overflow: hidden; }
  .look { position: relative; flex: none; overflow: hidden; background: color-mix(in srgb, var(--ink) 9%, transparent); color: var(--ink); }
  .tile .grid { position: relative; display: block; }
  .tile .look { position: absolute; width: 100%; height: 100%; container-type: size; }
  .tile .look[data-state="live"]:not([data-how="fill"]) { background: rgb(12 16 20); }
  .look .glow { position: absolute; width: 100%; height: 100%; opacity: .45; display: none; pointer-events: none; }
  .look[data-state="live"]:not([data-how="fill"]) .glow { display: block; }
  svg.glow { filter: blur(1.5em); transform: scale(1.4); }
  .look video, .look > svg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; pointer-events: none; }
  .look video { visibility: hidden; }
  .look[data-state="live"] video { visibility: visible; }
  .look[data-state="still"] video { visibility: visible; opacity: .3; filter: grayscale(1); }
  .say { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; padding: .5em .8em 1.8em; line-height: 1.3; text-wrap: balance; }
  .small .say { padding: .2em .3em 1.5em; }
  .tile .say { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .5em; padding: .4em calc(.6em + var(--arrow, 0px)) calc(clamp(.56em, min(11cqh, 6.5cqw), 1.4em) * 1.6 * var(--letters, 1)); font-size: calc(clamp(.6em, min(5.5cqw, 9cqh), 2em) * var(--letters, 1)); }
  .tile .small .say { gap: .2em; font-size: calc(clamp(.56em, min(10cqw, 12cqh), 1em) * var(--letters, 1)); }
  .sign { flex: none; width: calc(min(22cqh, 26cqw) * var(--letters, 1)); height: calc(min(22cqh, 26cqw) * var(--letters, 1)); fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; opacity: .35; }
  .look[data-state="live"] .say { display: none !important; }
  .foot { position: absolute; left: .4em; right: .4em; bottom: .4em; display: flex; align-items: center; justify-content: space-between; gap: .4em; line-height: 1.4; pointer-events: none; }
  .label, .dots { padding: .15em .6em; border-radius: 1em; background: var(--glass); color: #fff; }
  .label { min-width: 0; display: flex; align-items: center; gap: .4em; }
  .label b { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .label i, .label em { display: none; flex: none; }
  .label i { width: .55em; height: .55em; border-radius: 50%; background: #ff5a4d; }
  .label em { font-style: normal; opacity: .8; }
  .look[data-state="live"] .label i, .look[data-state="live"] .label em { display: block; }
  .small .foot { left: .2em; right: .2em; bottom: .2em; font-size: .85em; }
  .small .label, .small .dots { padding: 0 .45em; }
  .look.small[data-state]:not([data-how="stack"]) .label em { display: none; }
  .dots { flex: none; display: flex; gap: .35em; align-items: center; min-height: 1.4em; }
  .dots i { width: .45em; height: .45em; border-radius: 50%; background: #fff; opacity: .4; }
  .dots i.on { opacity: 1; }

  /* In a tile, letters grow with the picture, and shrink with it so they never cover much. */
  .tile .foot { --in: max(.35em, var(--radius) * .3); left: var(--in); right: var(--in); bottom: var(--in); font-size: calc(clamp(var(--least, .56em), min(11cqh, 6.5cqw), 1.4em) * var(--letters, 1)); }
  @container (max-width: 13em) { .tile .look:not([data-how="stack"]) .label em { display: none; } .tile .label { padding: 0 .45em; } .tile .dots { padding: 0 .45em; } }
  @container (max-width: 20em) { .tile .long:not([data-how="stack"]) .label em { display: none; } }
  /* In a tiny one the name is all there's room for. */
  @container (max-width: 4.5em) { .tile .foot { --in: 2px; } .tile .label { padding: 0 .3em; } .tile .label i { display: none !important; } }
  /* Next to the picture, or under it. */
  .tile [data-how="line"] .foot, .tile [data-how="stack"] .foot { right: auto; bottom: auto; padding: 0 .6em; }
  .tile [data-how="line"] .label, .tile [data-how="line"] .dots, .tile [data-how="stack"] .label, .tile [data-how="stack"] .dots { padding: 0; background: none; }
  .tile [data-how="stack"] .foot { flex-direction: column; justify-content: center; gap: .35em; text-align: center; line-height: 1.15; }
  .tile [data-how="stack"] .label { width: 100%; flex-wrap: wrap; justify-content: center; gap: .3em .4em; }
  .tile [data-how="stack"] .label b { flex: 0 0 100%; order: -1; white-space: normal; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
  .tile [data-how="stack"] .label em { display: block; font-size: .7em; }
  .tile [data-how="stack"] .label i { width: .4em; height: .4em; }
  .tile [data-how="stack"] .dots { font-size: .7em; min-height: 0; } .tile [data-how="stack"] .dots i { width: .5em; height: .5em; }
  .brief .label em, .brief .sign, .tile .brief[data-how="stack"] .label i { display: none !important; }
  .more { position: absolute; display: grid; place-content: center; text-align: center; background: var(--field); color: var(--ink); container-type: size; }
  .more span { font: 700 calc(clamp(.56em, min(17cqw, 30cqh), 2em) * var(--letters, 1))/1.15 var(--font-display); }

  .whole { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .3em; text-align: center; padding: .8em; line-height: 1.35; text-wrap: balance; }
  .whole b { font: 700 1.3em/1.2 var(--font-display); }
  .whole span { color: var(--dim); }
  .whole div { display: grid; gap: .3em; }
  .tile .whole { container-type: size; padding: 0; }
  .tile .words { display: flex; flex-direction: column; align-items: center; gap: .5em; padding: 0 .5em; font-size: calc(clamp(.72em, min(6.5cqw, 8.5cqh), 2.6em) * var(--letters, 1)); }
  /* Low and wide: the drawing next to the words. No drawing where the words need the room. */
  @container (max-width: 11em) or (max-height: 5em) { .sign { display: none; } }
  @container (max-aspect-ratio: 4/5) {
    .tile .words { font-size: calc(clamp(.72em, 9cqw, 2.6em) * var(--letters, 1)); }
    .tile .say { font-size: calc(clamp(.6em, 6.5cqw, 2em) * var(--letters, 1)); }
  }
  @container (max-height: 7em) and (max-aspect-ratio: 5/2) { .words .sign { display: none; } }
  @container (min-aspect-ratio: 5/2) {
    .tile .words, .tile .say { flex-direction: row; gap: .8em; }
    .tile .words { font-size: calc(clamp(.72em, min(4cqw, 2.2cqw + 5cqh), 2.6em) * var(--letters, 1)); text-align: left; }
    .tile .say { font-size: calc(clamp(.6em, min(4cqw, 14cqh), 2em) * var(--letters, 1)); }
    .tile .say span { max-width: 21em; }
    .sign { width: calc(34cqh * var(--letters, 1)); height: calc(34cqh * var(--letters, 1)); }
  }
  [hidden], .whole :is(b, span):empty { display: none !important; }

  .page { height: 100%; container-type: inline-size; display: grid; grid-template: auto minmax(0, 1fr) / minmax(0, 1fr); gap: .5em; padding: .5em; }
  .top { display: flex; align-items: center; gap: .5em; min-height: 2.4em; }
  .top h1 { flex: 1; min-width: 0; margin: 0 .3em; font: 700 1.5em/1.2 var(--font-display); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .page button { flex: none; min-height: 2.4em; min-width: 2.4em; padding: 0 .9em; border: 0; border-radius: calc(var(--radius) / 2); background: var(--field); display: flex; align-items: center; justify-content: center; gap: .4em; }
  .page button svg { flex: none; width: 1.3em; height: 1.3em; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
  .page button.round { padding: 0; }
  .page button.main { background: var(--accent); color: var(--on-accent); }
  .page button.quiet { background: none; color: var(--dim); }
  .page button:disabled { opacity: .45; cursor: default; }
  .body { position: relative; min-height: 0; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .body .look { border-radius: calc(var(--radius) / 2); cursor: pointer; }

  .setup { height: 100%; overflow: auto; padding: .3em; }
  .setup > div { max-width: 46em; margin: 0 auto; display: grid; grid-template-columns: minmax(0, 1fr); gap: 1em; align-content: start; }
  .setup p { margin: 0; line-height: 1.4; } .setup .dim { color: var(--dim); } .setup .bad { color: var(--danger); }
  .setup ol { margin: 0; padding-left: 1.4em; display: grid; gap: .5em; line-height: 1.4; }
  .rows { display: grid; grid-template-columns: minmax(0, 1fr); }
  .row { display: flex; align-items: center; gap: .4em; padding: .35em 0; border-bottom: 1px solid var(--line); }
  .row .name { flex: 1; min-width: 0; justify-content: flex-start; background: none; padding: 0 .4em; }
  .row .name b { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row .name svg { margin-left: auto; }
  .actions { display: flex; flex-wrap: wrap; gap: .5em; align-items: center; }
  .actions .far { margin-left: auto; } .sure p { flex-basis: 100%; }
  .setup .form { grid-template-columns: repeat(auto-fit, minmax(min(100%, 17em), 1fr)); gap: 1.2em; }
  .fields { display: grid; gap: 1em; align-content: start; min-width: 0; }
  .field { display: grid; gap: .3em; } .field label { font-weight: 600; }
  .field input { width: 100%; min-width: 0; height: 2.4em; padding: 0 .7em; border: 1px solid var(--line); border-radius: calc(var(--radius) / 2); background: var(--field); }
  .field small { font-size: .85em; line-height: 1.35; color: var(--dim); }
  .field input::placeholder { color: var(--dim); }
  .try { display: grid; gap: .6em; align-content: start; min-width: 0; }
  .try .look { width: 100%; aspect-ratio: 16 / 9; cursor: default; }
  @container (max-width: 26em) { .top :is(.all, .back) span { display: none; } .top :is(.all, .back) { padding: 0; } .top { gap: .3em; } .top h1 { margin: 0 .1em; font-size: 1.4em; } }
  @media (pointer: coarse) {
    .tile { font-size: max(1em / var(--text-scale, 1), 13px); }
    .page { font-size: max(1em, 16px); }
    .page button, .field input { min-height: 44px; min-width: 44px; }
  }
  @media ${PHONE} { .tile { --least: max(.56em, 12px); } }
`;

const ICONS = {
  camera: '<rect x="2.5" y="6.5" width="13" height="11" rx="2.5"/><path d="M15.5 11l6-3.5v9l-6-3.5"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  next: '<path d="M9 5l7 7-7 7"/>',
  up: '<path d="M5 15l7-7 7 7"/>',
  down: '<path d="M5 9l7 7 7-7"/>',
  add: '<path d="M12 5v14M5 12h14"/>',
  setup: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>',
  all: '<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/>',
};
const icon = (name) => `<svg${name === "camera" ? ' class="sign"' : ""} viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
/** The name of a camera, and whether it's live. */
const LABEL = '<div class="foot"><div class="label"><i></i><b></b><em>Live</em></div></div>';
const ARROWS = `<button class="side prev" aria-label="Previous camera" hidden>${icon("back")}</button><button class="side next" aria-label="Next camera" hidden>${icon("next")}</button>`;
/** Puts the arrows in a tile of w by h, or hides them. Gives their size, which is 0 without them. */
function putArrows(host, many, w, h, em) {
  const at = many ? arrows(w, h, em) : null;
  if (at) host.style.setProperty("--arrow", `${at.size}px`); else host.style.removeProperty("--arrow");
  for (const b of host.querySelectorAll(".side")) { b.hidden = !at; if (at) b.style.top = `${at.middle}px`; }
  return at?.size ?? 0;
}
/** One message for the whole tile. */
const WHOLE = `<div class="whole" hidden><div class="words">${icon("camera")}<div><b></b><span></span></div></div></div>`;

/** Sideways goes to another camera, anything else is a tap. */
export function swipes(el, { swipe, tap }) {
  let from = null, swiped = 0;
  const ends = ["pointerup", "pointercancel"];
  const end = (e) => {
    if (from && e.pointerId !== from.id) return;
    for (const what of ends) removeEventListener(what, end);
    const start = from;
    from = null;
    if (!start || e.type === "pointercancel" || !el.isConnected) return;
    const x = e.clientX - start.x, y = e.clientY - start.y;
    if (Math.abs(x) < 30 || Math.abs(x) < Math.abs(y) * 1.2) return;
    swiped = now();
    swipe(x < 0 ? 1 : -1);
  };
  el.addEventListener("pointerdown", (e) => {
    from = e.isPrimary ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
    // Not on the element: a mouse that lets go outside it only tells the window.
    for (const what of ends) addEventListener(what, end);
  });
  el.addEventListener("click", (e) => { if (now() - swiped > 400) tap(e.target.closest?.(".look")?.look, e); });
}

const NO_HELPER = ["The camera helper isn't connected", "Is the computer it runs on switched on?"];

/** Whether cameras can be set up from this screen. A phone or screen with a link can't, unless the family lets it. An older frame doesn't say. */
const maySetUp = () => [...mounted].at(-1)?.frame.maySetUp !== false;

/** What's the matter when it's the same for every camera: a heading and what to do. Null when there's something to show. */
function wholeProblem() {
  if (!canPlay) return ["This browser can't show live video", "Try a newer one, like Chrome or Safari."];
  if (!house.loaded) return house.lost ? ["Can't reach your frame", "Trying again…"] : ["", ""];
  if (house.cameras?.length) return null;
  if (house.cameras && !house.connected) return NO_HELPER;
  if (!maySetUp()) return ["Not set up yet", "Someone who signs in can add cameras."];
  return house.connected ? ["No cameras yet", "Tap to add one."] : ["Set up your cameras", "Tap to see how."];
}

/** Which camera a tile shows. Kept outside the view, which is made anew when its size changes. */
const lastShown = new Map();
const beside = (list, id, step) => list[(Math.max(0, list.findIndex((c) => c.id === id)) + step + list.length) % list.length];

function mountOne(el, frame) {
  el.innerHTML = `<style>${css}</style><div class="one"><div class="tile" role="button" tabindex="0">${WHOLE}</div>${ARROWS}</div>`;
  const all = el.querySelector(".one"), tile = el.querySelector(".tile"), whole = el.querySelector(".whole"), words = whole.querySelectorAll("b, span");
  const dots = Object.assign(document.createElement("div"), { className: "dots" }), most = Math.max(4, Math.min(8, frame.cols - 1));
  const chosen = frame.settings.camera?.value, picked = chosen && chosen !== "all" ? chosen : null;
  const scale = frame.text ?? 1, box = el.getBoundingClientRect(), place = `${frame.size} ${Math.round(box.x)} ${Math.round(box.y)}`;
  let look = null, index = 0, dotted = "";

  const go = (step) => {
    const list = house.cameras ?? [];
    if (picked || list.length < 2 || !look) return;
    lastShown.set(place, beside(list, look.camera.id, step).id);
    draw();
  };
  const open = () => { look?.play(); frame.openFull(); };
  // The arrows are next to the tile, not in it, so a press on one is never also a press on the picture.
  swipes(all, { swipe: go, tap: (_, e) => { const side = e.target.closest?.(".side"); if (side) go(side.matches(".next") ? 1 : -1); else open(); } });
  all.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") go(e.key === "ArrowRight" ? 1 : -1);
    else if (e.target === tile && (e.key === "Enter" || e.key === " ")) open();
    else return;
    e.preventDefault();
  });

  function draw() {
    const list = house.cameras ?? [];
    let problem = wholeProblem();
    if (!problem && picked && !list.some((c) => c.id === picked)) problem = [`${frame.settings.camera.label} isn't there any more`, "Choose another camera in this tile's settings."];
    // When the one on show was taken away, its neighbour takes its place.
    const camera = problem ? null : (list.find((c) => c.id === (picked ?? lastShown.get(place) ?? look?.camera.id)) ?? list[Math.min(index, list.length - 1)]);
    const many = !!camera && !picked && list.length > 1;
    const arrow = putArrows(all, many, all.clientWidth, all.clientHeight, parseFloat(getComputedStyle(tile).fontSize) || 16);
    whole.hidden = !problem;
    if (problem) { problem.forEach((text, i) => { words[i].textContent = text; }); letter(whole, scale, () => wholeCut(whole)); }
    if (!camera) { look?.done(); look = null; tile.setAttribute("aria-label", "Cameras"); return; }
    if (!look) { look = new Look({ scale }); tile.append(look.el); look.el.querySelector(".foot").append(dots); }
    index = list.indexOf(camera);
    if (look.arrow !== arrow) { look.arrow = arrow; look.fit(); }
    look.point(camera);
    tile.setAttribute("aria-label", `${camera.name}. Opens all cameras`);
    dots.hidden = !many;
    const now = `${index + 1}/${list.length}`;
    if (!many || now === dotted) return;
    dotted = now;
    if (list.length > most) dots.textContent = now;
    else dots.replaceChildren(...list.map((_, i) => Object.assign(document.createElement("i"), { className: i === index ? "on" : "" })));
    look.letters();
  }
  return { changed: draw, tick: () => look?.tick(), done: () => look?.done() };
}

/** Several cameras in one place, for the tile with all of them and for the full page. */
function gridOf(host, { page, gap, scale = 1 }) {
  host.insertAdjacentHTML("beforeend", `<div class="grid"></div>${WHOLE}`);
  const grid = host.querySelector(".grid"), whole = host.querySelector(".whole"), words = whole.querySelectorAll("b, span");
  if (page) whole.querySelector(".sign").remove();
  const more = Object.assign(document.createElement("div"), { className: "more", innerHTML: "<span></span>" });
  let looks = [], large = false, given = [], known = "", places = [];
  /** The camera someone made the large one, until they've been gone for a while. */
  let lead = null;

  const room = () => { const em = parseFloat(getComputedStyle(host).fontSize) || 16; return { w: grid.clientWidth, h: grid.clientHeight, em, g: gap * em }; };
  const shapesNow = () => looks.map((l) => l.shape);
  /** The usual shape of these pictures. */
  const usual = () => { const all = shapesNow().sort((a, b) => a - b); return all[all.length >> 1] ?? WIDE; };

  const lay = () => {
    const { w, h, em, g } = room();
    if (!w || !h || !looks.length) return;
    if (!page) return layTile(w, h, g, em);
    const fits = large && looks[0].aspect ? [looks[0].aspect, looks[0].aspect] : [WIDE, WIDE];
    const cell = arrange(looks.length, w, h, g, ...fits);
    grid.style.gap = `${g}px`;
    const small = cell.w < 13 * em || cell.h < 6 * em;
    looks.forEach((l, i) => {
      l.small = small;
      l.el.classList.toggle("small", small);
      Object.assign(l.el.style, { width: `${cell.w}px`, height: `${cell.h}px`, ...rowEnds(i, looks.length, cell, w, g) });
      if (!large) l.fit();
      l.changed();
    });
  };
  /**
   * All of the tile is for the pictures. When they don't all fit, the last place says how many more there are. The one that's large has
   * changed places with the first. Only where they are changes, never the order of the elements: a video that's taken out and put back stops.
   */
  function layTile(w, h, g, em) {
    known = shapesNow().join();
    const at = looks.map((_, i) => i), chosen = looks.findIndex((l) => l.camera.id === lead);
    const put = () => layout([...at.map((i) => looks[i].shape), ...(more.isConnected ? [WIDE] : [])], w, h, g, em, leastFor(em));
    if (chosen > 0) [at[0], at[chosen]] = [chosen, 0];
    let found = put();
    // All the same size: then there's no large one, and everyone is in their own place.
    if (chosen > 0 && !found.some((p) => smaller(p, found[0]))) { at.sort((a, b) => a - b); found = put(); }
    places = [];
    at.forEach((i, j) => { places[i] = found[j]; });
    if (more.isConnected) places.push(found.at(-1));
    const first = found[0];
    [...looks.map((l) => l.el), more].forEach((e, i) => { if (places[i]) ["left", "top", "width", "height"].forEach((side, j) => { e.style[side] = `${places[i][j]}px`; }); });
    looks.forEach((l, i) => {
      l.little = smaller(places[i], first);
      l.several = places.length > 1;
      l.el.setAttribute("aria-label", `${l.camera.name}. ${l.little ? "Makes it the large one" : "Opens it on the full page"}`);
      l.fit();
    });
    if (more.isConnected && scale !== 1) letter(more, scale, () => over(more));
  }
  /** Another one large, or the first one again with null. They glide to their new places while they play. */
  function makeLarge(id) {
    if (lead === id) return;
    const before = new Map(looks.map((l, i) => [l, places[i]]));
    lead = id;
    lay();
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    looks.forEach((l, i) => {
      const from = before.get(l), to = places[i];
      if (!from || !to || from.every((x, j) => Math.abs(x - to[j]) < 1)) return;
      l.el.style.zIndex = l.little ? 1 : 2;
      const glide = l.el.animate?.([{ transformOrigin: "0 0", transform: `translate(${from[0] - to[0]}px, ${from[1] - to[1]}px) scale(${from[2] / to[2]}, ${from[3] / to[3]})` }, { transformOrigin: "0 0", transform: "none" }], { duration: 280, easing: "ease-out" });
      if (glide) glide.onfinish = glide.oncancel = () => { l.el.style.zIndex = ""; };
      else l.el.style.zIndex = "";
    });
  }
  const resized = new ResizeObserver(() => (page ? lay() : shown.show(given)));
  resized.observe(grid);

  const tell = (problem) => {
    whole.hidden = !problem;
    grid.style.visibility = problem ? "hidden" : "";
    if (problem) problem.forEach((text, i) => { if (words[i].textContent !== text) words[i].textContent = text; });
    if (problem && !page && scale !== 1) letter(whole, scale, () => wholeCut(whole));
  };
  /** One message instead of the same one on every picture. */
  const same = () => {
    const states = new Set(looks.map((l) => l.state));
    if (states.size !== 1) return null;
    if (states.has("helper")) return NO_HELPER;
    if (states.has("away")) return ["Cameras only work at home", "This screen can't reach them from here."];
    if (states.has("frame")) return ["Can't reach your frame", "Trying again…"];
    return null;
  };

  const shown = {
    show(cameras, wantLarge = false) {
      const problem = wholeProblem(), before = looks, { w, h, em, g } = room();
      given = cameras;
      if (problem) cameras = [];
      const fit = page || !w || !h ? cameras.length : howMany(cameras.length, w, h, g, em, usual());
      if (fit < cameras.length) {
        more.firstChild.textContent = `and ${cameras.length - fit + 1} more`;
        cameras = cameras.slice(0, fit - 1);
        grid.append(more);
      } else more.remove();
      // The ones that stay keep their place, so nothing blinks when a camera is added or renamed.
      looks = cameras.map((c) => before.find((l) => l.camera.id === c.id) ?? new Look({ page, scale }));
      large = wantLarge;
      cameras.forEach((c, i) => looks[i].point(c, large));
      for (const l of before) if (!looks.includes(l)) l.done();
      looks.forEach((l, i) => {
        // A tile looks again at which grid is best once it knows the shape of the pictures.
        l.reshaped = large ? lay : page ? null : () => { if (shapesNow().join() !== known) lay(); };
        l.el.tabIndex = 0;
        l.el.setAttribute("role", "button");
        if (page) l.el.setAttribute("aria-label", large ? `${l.camera.name}. Back to all cameras` : `${l.camera.name}. Shows it large`);
        if (grid.children[i] !== l.el) grid.insertBefore(l.el, grid.children[i] ?? null);
      });
      lay();
      tell(problem ?? same());
    },
    /** Nothing at all, like while cameras are being set up. */
    clear() { for (const l of looks) l.done(); looks = []; tell(null); },
    tick() { for (const l of looks) l.tick(); if (looks.length) tell(same()); },
    makeLarge,
    get lead() { return lead; },
    anyLive: () => looks.some((l) => l.state === "live"),
    done() { resized.disconnect(); this.clear(); },
  };
  return shown;
}

/** Room next to the first and last of a row, so there are never more in it than planned. */
function rowEnds(i, n, { cols, w }, width, gap) {
  const inRow = Math.min(cols, n - Math.floor(i / cols) * cols), room = `${Math.max(0, Math.floor((width - inRow * w - (inRow - 1) * gap) / 2) - 1)}px`;
  return { marginLeft: i % cols === 0 ? room : "0", marginRight: i % cols === inRow - 1 ? room : "0" };
}

const onKey = (e, act) => { if (e.target.look && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); act(e.target.look); } };

/** How long a camera that someone made large stays so after the last touch. */
const AWHILE = 3 * 60_000;
/** Which one that is in each tile, and when it was last touched. Kept outside the view, which is made anew when its size changes. */
const madeLarge = new Map();

function mountAll(el, frame) {
  el.innerHTML = `<style>${css}</style><div class="tile"></div>`;
  const tile = el.querySelector(".tile"), box = el.getBoundingClientRect(), place = `${Math.round(box.x)} ${Math.round(box.y)}`;
  const grid = gridOf(tile, { page: false, gap: 0.2, scale: frame.text });
  const keep = (id) => { if (id) madeLarge.set(place, { id, at: now() }); else madeLarge.delete(place); grid.makeLarge(id); };
  const open = (look) => { look?.play(); frame.openFull(look ? { camera: look.camera.id } : undefined); };
  /** A small one becomes the large one. Any other opens the page, and so does one that this screen can't play next to the others. */
  const tap = (look) => {
    if (!look?.little || look.state === "full") return open(look);
    look.play();
    keep(look.camera.id);
  };
  const back = () => { const made = madeLarge.get(place); if (made && now() - made.at > AWHILE) keep(null); };
  tile.addEventListener("pointerdown", () => { const made = madeLarge.get(place); if (made) made.at = now(); });
  tile.addEventListener("click", (e) => tap(e.target.closest?.(".look")?.look));
  tile.addEventListener("keydown", (e) => onKey(e, tap));
  back();
  grid.makeLarge(madeLarge.get(place)?.id ?? null);
  return { changed: () => grid.show(house.cameras ?? []), tick: () => { back(); grid.tick(); }, done: () => grid.done() };
}

// ---- Setting up --------------------------------------------------------------------------------------------------

/** What the helper says no with, in words. */
const NOES = {
  name: "Give it a name of at most 60 letters. The link goes in the field below it.",
  link: "That link can't be used. It has to start with rtsp:// or rtsps://, without spaces or a # in it.",
  larger: "The link for the larger picture can't be used. It has to start with rtsp:// or rtsps://, without spaces or a # in it.",
  twice: "There's a camera with that name already.",
  many: "There's room for 32 cameras, and that's how many there are.",
  gone: "Someone has removed this camera.",
  disk: "The helper couldn't save it. Is the disk of its computer full?",
  helper: "The camera helper isn't connected, so nothing is saved yet. What you typed is still here.",
  frame: "Can't reach your frame, so nothing is saved yet. What you typed is still here.",
  failed: "The helper took too long to answer. Look in the list to see if it was saved.",
};

/**
 * Where someone was, for when the view is made anew under their hands, like when a phone's keyboard opens. Never a link:
 * only that there was one, to say that it has to be pasted again.
 */
const draft = { at: 0, step: null, id: null, name: null, field: null, link: false };

async function change(body) {
  const said = await ask("change", body).catch(() => ({ no: "frame" }));
  if (said.no === "helper") house.connected = false;
  if (said.ok) { learn({ connected: true, cameras: said.cameras }); tellAll(); }
  return said;
}

/** The list of cameras and the form for one of them. */
function setupOf(host) {
  /** undefined for the list, null for a new camera, or the id of the one being changed. */
  let editing, look = null, listed = null, busy = false, pressing = false, quietUntil = 0;
  const box = document.createElement("div");
  host.append(box);
  const find = (s) => box.querySelector(s);
  const down = () => { pressing = true; }, up = () => { pressing = false; };
  host.addEventListener("pointerdown", down);
  for (const what of ["pointerup", "pointercancel"]) addEventListener(what, up);

  box.addEventListener("focusin", (e) => { if (e.target.id) draft.field = e.target.id; });

  const letGo = () => { look?.done(); look = null; };

  function showList() {
    letGo();
    editing = undefined;
    listed = null;
    Object.assign(draft, { step: "list", id: null, name: null, field: null, link: false });
    box.className = "";
    box.innerHTML = `<div class="how" hidden><p>Your cameras are at home, so a small helper there passes on their video.</p></div>
      <ol class="how" hidden><li>In Settings, open Modules, then Cameras, and press Make a connection code.</li><li>Start the helper with that code, on a computer at home that's always on. This module's page on GitHub says how.</li><li>Come back here to add your cameras.</li></ol>
      <p class="bad" role="alert" hidden></p><div class="rows"></div>
      <div class="actions"><button class="main new">${icon("add")}Add a camera</button></div><p class="dim">For any camera with an RTSP or RTSPS link. The link stays with the helper, at home.</p>`;
    find(".new").onclick = () => showForm(null);
    changedList();
  }

  function changedList() {
    const list = house.cameras ?? [], first = !house.cameras && !house.connected;
    for (const e of box.querySelectorAll(".how")) e.hidden = !first;
    find(".new").disabled = !house.connected;
    find(".actions").hidden = find(".dim").hidden = first;
    const bad = find(".bad");
    bad.hidden = first || house.connected;
    if (!bad.hidden) bad.textContent = `${NO_HELPER[0]}. ${NO_HELPER[1]}`;
    for (const b of box.querySelectorAll(".move")) b.disabled = b.stop || busy || !house.connected;
    const next = JSON.stringify(list.map((c) => [c.id, c.name]));
    // Not under a finger: that would lose the tap, or land it on another camera.
    if (next === listed || pressing) return;
    if (listed !== null && !busy) quietUntil = now() + 1000;
    listed = next;
    find(".rows").replaceChildren(...list.map((c, i) => {
      const row = document.createElement("div");
      row.className = "row";
      row.innerHTML = `<button class="round quiet move">${icon("up")}</button><button class="round quiet move">${icon("down")}</button><button class="name"><b></b>${icon("next")}</button>`;
      const [before, after, name] = row.children;
      before.setAttribute("aria-label", `Move ${c.name} up`);
      after.setAttribute("aria-label", `Move ${c.name} down`);
      before.stop = before.disabled = i === 0;
      after.stop = after.disabled = i === list.length - 1;
      name.firstChild.textContent = c.name;
      before.onclick = () => move(c.id, -1);
      after.onclick = () => move(c.id, 1);
      name.onclick = () => now() > quietUntil && showForm(c.id);
      return row;
    }));
  }

  async function move(id, by) {
    if (busy || now() < quietUntil) return;
    const ids = house.cameras.map((c) => c.id), i = ids.indexOf(id);
    if (i < 0 || !(i + by in ids)) return;
    [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
    busy = true;
    const said = await change({ do: "order", ids });
    if (editing === undefined) changedList();
    busy = false;
    if (editing !== undefined) return;
    changedList();
    if (said.no) { find(".bad").hidden = false; find(".bad").textContent = NOES[said.no] ?? NOES.failed; }
  }

  function showForm(id, name = null) {
    letGo();
    editing = id;
    const camera = house.cameras?.find((c) => c.id === id);
    Object.assign(draft, { step: "form", id, name, field: null, link: false });
    box.className = "form";
    box.innerHTML = `<div class="fields">
        <div class="field"><label for="n">Name</label><input id="n" maxlength="60" autocomplete="off" placeholder="Front door"></div>
        <div class="field" data-link="link"><label for="l">Link</label><div class="put"></div><small>An RTSP or RTSPS link, pasted just as your camera or its app shows it.</small></div>
        <div class="field" data-link="larger"><label for="g">Link for a larger picture, if there is one</label><div class="put"></div><small>For when the camera has the full page to itself.</small></div>
        <p class="bad" role="alert" hidden></p>
        <div class="actions"><button class="main save">Save</button><button class="quiet far remove" hidden>Remove camera</button></div>
        <div class="actions sure" hidden><p>Remove it, and its link?</p><button class="yes">Remove</button><button class="quiet no">Keep it</button></div>
      </div><div class="try"><div class="there"></div><p class="result" role="status"></p></div>`;
    find("#n").value = name ?? camera?.name ?? "";
    find("#n").oninput = (e) => { Object.assign(draft, { name: e.target.value, at: now() }); };
    box.oninput = () => { find(".bad").hidden = true; draft.link = !!(find("#l")?.value || find("#g")?.value); };
    // A phone's keyboard stays open this way: closing it can make the view anew, before what was typed is saved.
    find(".save").onmousedown = (e) => e.preventDefault();
    putLink("link", !!camera);
    putLink("larger", !!camera?.large);
    find(".save").onclick = save;
    box.onkeydown = (e) => { if (e.key === "Enter" && e.target.matches("input")) void save(); };
    find(".remove").onclick = () => { find(".sure").hidden = false; };
    find(".no").onclick = () => { find(".sure").hidden = true; };
    find(".yes").onclick = remove;
    changedForm();
  }

  /** A field for a link, or that there is one. The link itself never comes back to a screen. */
  function putLink(which, saved, back = false) {
    const place = find(`[data-link="${which}"] .put`), id = which === "link" ? "l" : "g";
    place.classList.toggle("actions", saved);
    place.nextElementSibling.hidden = saved;
    if (saved) {
      place.innerHTML = `<span>Link saved</span><button class="far">Replace</button>${which === "larger" ? '<button class="quiet">Remove</button>' : ""}`;
      const [, replace, remove] = place.children;
      replace.onclick = () => { putLink(which, false, true); find(`#${id}`).focus(); };
      if (remove) remove.onclick = () => { putLink(which, false, true); find(`#${id}`).gone = true; find(`#${id}`).placeholder = "It's removed when you save"; };
      return;
    }
    place.innerHTML = `<input id="${id}" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="600" placeholder="rtsps://…">${back ? '<div class="actions"><button class="quiet">Keep the one that was saved</button></div>' : ""}`;
    if (back) place.querySelector("button").onclick = () => putLink(which, true);
  }

  function problem(no) {
    find(".bad").hidden = false;
    find(".bad").textContent = NOES[no] ?? NOES.failed;
    if (no === "name" || no === "twice") find("#n").focus();
  }

  async function save() {
    if (busy) return;
    const mine = box.firstChild, link = find("#l"), larger = find("#g"), name = find("#n").value.trim(), adding = editing === null;
    if (!name || name.includes("://")) return problem("name");
    const body = { do: adding ? "add" : "change", name };
    if (!adding) body.camera = editing;
    if (link && (adding || link.value.trim())) body.link = link.value.trim();
    if (larger?.value.trim()) body.larger = larger.value.trim();
    else if (larger?.gone) body.larger = null;
    for (const which of ["link", "larger"]) if (body[which] && !/^rtsps?:\/\/[^\s#]+$/i.test(body[which])) return problem(which);
    if (adding && !body.link) return problem("link");
    busy = true;
    find(".save").disabled = true;
    find(".save").textContent = "Saving…";
    const said = await change(body);
    busy = false;
    if (box.firstChild !== mine) return; // they've gone on to something else
    find(".save").disabled = false;
    find(".save").textContent = "Save";
    if (said.no) return problem(said.no);
    // It's with the helper now, so nothing of the link stays here.
    if (adding) editing = said.id;
    const camera = house.cameras.find((c) => c.id === editing);
    Object.assign(draft, { id: editing, name: null, link: false });
    putLink("link", true);
    putLink("larger", !!camera?.large);
    changedForm();
  }

  async function remove() {
    if (busy) return;
    busy = true;
    const mine = box.firstChild, said = await change({ do: "remove", camera: editing });
    busy = false;
    if (box.firstChild !== mine) return;
    if (said.no && said.no !== "gone") { find(".sure").hidden = true; return problem(said.no); }
    showList();
  }

  function changedForm() {
    const camera = editing && house.cameras?.find((c) => c.id === editing);
    find(".remove").hidden = !camera;
    find(".try").hidden = !camera;
    if (editing && !camera && house.loaded) {
      letGo();
      find(".save").disabled = true;
      return problem("gone");
    }
    if (!house.connected && find(".bad").hidden) problem("helper");
    if (!camera) return;
    if (!look) { look = new Look({ page: true }); find(".there").append(look.el); }
    look.point(camera, true, true);
    tellResult();
  }

  /** Whether it works, in words, next to the picture. */
  function tellResult() {
    const { state, feed, larger, camera } = look, big = camera.large;
    let text = "Trying the link…", bad = false;
    if (state === "live") {
      if (!big) text = "It works. This is the picture.";
      else if (larger === "live") text = "Both links work. This is the larger picture.";
      else if (larger) { bad = true; text = `The usual link works. The larger picture doesn't: ${DETAILS[larger] ?? WORDS[larger]?.[0] ?? DETAILS.camera}`; }
      else text = "It works. Trying the larger picture…";
    } else if (state !== "connecting") { bad = true; text = (state === "camera" && DETAILS[feed.detail]) || WORDS[state][0]; }
    const p = find(".result");
    if (p.textContent !== text) p.textContent = text;
    p.classList.toggle("bad", bad);
  }

  return {
    showList,
    /** After the view was made anew: back to where they were. */
    resume() {
      const { step, id, name, field, link, at } = draft;
      if (step !== "form") return showList();
      showForm(id, now() - at < 600_000 ? name : null);
      if (link) { find(".bad").hidden = false; find(".bad").textContent = "The screen changed size, and a link isn't kept until it's saved. Please paste it again."; }
      setTimeout(() => find(`#${field || "n"}`)?.focus()); // not before it's on the screen
    },
    /** One step back. False when there's none left. */
    back() { if (editing === undefined) return false; showList(); return true; },
    title: () => (editing === undefined ? "Set up cameras" : editing === null ? "Add a camera" : "Change a camera"),
    changed() { if (editing === undefined) changedList(); else changedForm(); },
    tick() { if (editing === undefined) return changedList(); if (look) { look.tick(); tellResult(); } },
    done() { letGo(); box.remove(); host.removeEventListener("pointerdown", down); for (const what of ["pointerup", "pointercancel"]) removeEventListener(what, up); },
  };
}

// ---- The full page -----------------------------------------------------------------------------------------------

let leftSetup = 0;

function mountPage(el, frame) {
  el.innerHTML = `<style>${css}</style><div class="page">
    <div class="top"><button class="back" aria-label="Back">${icon("back")}<span>Back</span></button><h1></h1>
      <button class="all" aria-label="All cameras" hidden>${icon("all")}<span>All</span></button>
      <button class="round prev" aria-label="Previous camera" hidden>${icon("back")}</button>
      <button class="round next" aria-label="Next camera" hidden>${icon("next")}</button>
      <button class="round quiet set" aria-label="Set up cameras" title="Set up cameras" hidden>${icon("setup")}</button></div>
    <div class="body"><div class="setup" hidden></div></div></div>`;
  const find = (s) => el.querySelector(s), body = find(".body");
  const grid = gridOf(body, { page: true, gap: 0.4 });
  /** The camera that's shown large, or null for all of them. */
  let one = frame.opened?.camera ?? null;
  const cameFor = one, may = frame.maySetUp !== false;
  let setup = null, touched = now(), staying = false;
  pages++;

  function draw() {
    const list = house.cameras ?? [];
    // Without cameras there's nothing else to do here.
    if (may && canPlay && house.loaded && !list.length && !setup) return openSetup();
    if (one && house.loaded && !list.some((c) => c.id === one)) one = null;
    const alone = list.length === 1, camera = setup ? null : alone ? list[0] : one && list.find((c) => c.id === one);
    find("h1").textContent = setup ? setup.title() : camera ? camera.name : "Cameras";
    for (const s of [".all", ".prev", ".next"]) find(s).hidden = !camera || alone;
    find(".set").hidden = !may || !!setup || !list.length || (!!camera && !alone);
    find(".setup").hidden = !setup;
    find(".grid").hidden = !!setup;
    if (setup) grid.clear();
    else grid.show(camera ? [camera] : list, !!camera);
  }
  function openSetup(resume = false) {
    setup = setupOf(find(".setup"));
    if (resume) setup.resume();
    else setup.showList();
    draw();
  }
  function closeSetup() {
    setup.done();
    setup = null;
    draft.step = null;
    if (!house.cameras?.length) return frame.close();
    one = null;
    draw();
  }
  const go = (id) => { one = id; draw(); };
  const step = (by) => { const list = house.cameras ?? []; if (!setup && one && list.length > 1) go(beside(list, one, by).id); };
  const back = () => {
    if (setup) return setup.back() ? draw() : closeSetup();
    if (one && one !== cameFor && house.cameras?.length > 1) return go(null);
    frame.close();
  };
  const press = (look) => {
    look?.play();
    if (!setup && look && house.cameras?.length > 1) go(one ? null : look.camera.id);
  };

  find(".back").onclick = back;
  find(".all").onclick = () => go(null);
  find(".prev").onclick = () => step(-1);
  find(".next").onclick = () => step(1);
  find(".set").onclick = () => openSetup();
  find(".setup").addEventListener("click", () => setTimeout(() => setup && (find("h1").textContent = setup.title())));
  swipes(body, { swipe: step, tap: press });
  body.addEventListener("keydown", (e) => { if (!setup) onKey(e, press); });
  const keys = (e) => {
    touched = now();
    if (e.defaultPrevented) return;
    if (e.key === "ArrowRight") step(1);
    if (e.key === "ArrowLeft") step(-1);
  };
  const touch = () => { touched = now(); };
  document.addEventListener("keydown", keys);
  el.addEventListener("pointerdown", touch);
  if (may && draft.step && now() - leftSetup < 2000) openSetup(true);

  return {
    changed() { setup?.changed(); draw(); },
    tick() {
      setup?.tick();
      grid.tick();
      // Someone may be watching the children outside without touching anything. After ten minutes nobody is, most likely.
      const stay = !setup && grid.anyLive() && now() - touched < 10 * 60_000;
      if (stay !== staying) frame.stayOpen((staying = stay));
    },
    done() {
      pages--;
      if (setup) { leftSetup = now(); setup.done(); }
      document.removeEventListener("keydown", keys);
      grid.done();
    },
  };
}

// ---- Made-up cameras, for choosing between views -----------------------------------------------------------------

const mix = (a, part, b = "var(--card)") => `color-mix(in srgb, ${a} ${part}%, ${b})`;
const INK = "var(--ink)", ACCENT = "var(--accent)";
const scene = (sky, ground, things) => `<svg viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><path fill="${sky}" d="M0 0h160v90H0z"/><path fill="${ground}" d="M0 62h160v28H0z"/>${things}</svg>`;
const SCENES = [
  ["Front door", scene(mix(INK, 14), mix(INK, 30), `<path fill="${mix(INK, 22)}" d="M0 0h160v66H0z"/><path fill="${mix(INK, 55)}" d="M56 10h48v58H56z"/><path fill="${ACCENT}" d="M60 14h40v54H60z"/><path fill="${mix(ACCENT, 55)}" d="M66 20h12v18H66zM82 20h12v18H82zM66 44h12v18H66zM82 44h12v18H82z"/><circle cx="95" cy="42" r="2" fill="${mix(INK, 80)}"/><path fill="${mix(INK, 45)}" d="M50 68h60v5H50zM42 73h76v6H42z"/><path fill="${mix(INK, 60)}" d="M122 58h16l-3 15h-10z"/><g fill="${mix(ACCENT, 60, INK)}"><circle cx="124" cy="50" r="8"/><circle cx="135" cy="48" r="9"/><circle cx="130" cy="40" r="8"/></g><path fill="${mix(ACCENT, 25)}" d="M24 18h10v14H24z"/><path stroke="${mix(INK, 60)}" stroke-width="2" d="M29 10v8"/>`)],
  ["Garden", scene(mix(ACCENT, 22), mix(ACCENT, 48), `<circle cx="130" cy="20" r="9" fill="${mix(INK, 6)}"/><path fill="${mix(ACCENT, 36)}" d="M0 62c30-22 60-20 90-6s50 4 70-6v20H0z"/><path fill="${mix(INK, 55)}" d="M38 40h6v32h-6z"/><g fill="${mix(ACCENT, 72, INK)}"><circle cx="30" cy="36" r="13"/><circle cx="50" cy="34" r="14"/><circle cx="41" cy="22" r="14"/></g><g stroke="${mix(INK, 45)}" stroke-width="2.5"><path d="M96 56v18M106 56v18M116 56v18M126 56v18M136 56v18M146 56v18M90 61h64M90 69h64"/></g><circle cx="78" cy="78" r="4" fill="${mix(INK, 12)}"/>`)],
  ["Driveway", scene(mix(INK, 10), mix(INK, 24), `<path fill="${mix(INK, 20)}" d="M12 16h84v48H12z"/><path fill="${mix(INK, 40)}" d="M6 18 54 2l48 16z"/><path fill="${mix(INK, 12)}" d="M24 30h60v34H24z"/><path stroke="${mix(INK, 28)}" stroke-width="1.5" d="M24 38h60M24 46h60M24 54h60"/><path fill="${mix(INK, 34)}" d="M24 64h60l30 26H4z"/><path fill="${ACCENT}" d="M88 60l10-14h28l12 14h10v16H78V60z"/><path fill="${mix(INK, 14)}" d="M101 50h10v10H94zM115 50h9l8 10h-17z"/><g fill="${mix(INK, 85)}"><circle cx="94" cy="77" r="7"/><circle cx="134" cy="77" r="7"/></g>`)],
  ["Back gate", scene(mix(ACCENT, 14), mix(INK, 26), `<path fill="${mix(INK, 32)}" d="M0 28h52v40H0zM108 28h52v40h-52z"/><path stroke="${mix(INK, 20)}" stroke-width="1.5" d="M0 38h52M0 48h52M0 58h52M108 38h52M108 48h52M108 58h52"/><path fill="${mix(INK, 50)}" d="M50 20h8v50h-8zM102 20h8v50h-8z"/><g stroke="${mix(ACCENT, 80, INK)}" stroke-width="4"><path d="M64 34v34M73 31v37M82 30v38M91 31v37M98 34v34"/><path d="M60 42h42M60 60h42"/></g>`)],
];

/** Drawn, and never taken for the real thing: only while people are choosing. */
function mountExample(el, frame) {
  const page = frame.view === "page", one = frame.view === "one", em = 0.3 * frame.cell;
  el.innerHTML = `<style>${css}</style>` + (page
    ? `<div class="page"><div class="top"><button class="back" aria-label="Back">${icon("back")}<span>Back</span></button><h1>Cameras</h1><button class="round quiet" aria-label="Set up cameras">${icon("setup")}</button></div><div class="body"><div class="grid"></div></div></div>`
    : `<div class="one"><div class="tile"><div class="grid"></div></div>${one ? ARROWS : ""}</div>`);
  const grid = el.querySelector(".grid");
  const looks = SCENES.slice(0, one ? 1 : 4).map(([name, drawing]) => {
    const look = document.createElement("div");
    look.className = "look";
    look.dataset.state = "live";
    look.innerHTML = `${page ? "" : drawing.replace("<svg", '<svg class="glow"').replace("xMidYMid slice", "none")}${drawing}${LABEL}`;
    look.querySelector("b").textContent = name;
    if (one) look.querySelector(".foot").insertAdjacentHTML("beforeend", '<div class="dots"><i class="on"></i><i></i><i></i><i></i></div>');
    return look;
  });
  grid.append(...looks);
  const lay = () => {
    const w = grid.clientWidth, h = grid.clientHeight, g = (page ? 0.4 : 0.2) * em;
    if (!w || !h) return;
    if (page) {
      const cell = arrange(looks.length, w, h, g, WIDE, WIDE);
      grid.style.gap = `${g}px`;
      looks.forEach((l, i) => {
        Object.assign(l.style, { width: `${cell.w}px`, height: `${cell.h}px`, ...rowEnds(i, looks.length, cell, w, g) });
        l.classList.toggle("small", cell.w < 13 * em || cell.h < 6 * em);
      });
      return;
    }
    const arrow = putArrows(el.querySelector(".one"), one, w, h, em);
    layout(looks.map(() => WIDE), w, h, g, em, leastFor(em)).forEach(([x, y, lw, lh], i) => {
      Object.assign(looks[i].style, { left: `${x}px`, top: `${y}px`, width: `${lw}px`, height: `${lh}px` });
      fitIn(looks[i], one ? settle(lw, lh, WIDE, em, 0, arrow, leastFor(em)) : among(lw, lh, WIDE, em, leastFor(em)), looks[i].querySelector("svg:not(.glow)"), true);
      letter(looks[i], frame.text ?? 1, () => lookCut(looks[i]));
    });
  };
  lay();
  const resized = new ResizeObserver(lay);
  resized.observe(grid);
  return () => resized.disconnect();
}

export function mount(el, frame) {
  if (frame.example) return mountExample(el, frame);
  const view = { frame, ...(frame.view === "page" ? mountPage : frame.view === "all" ? mountAll : mountOne)(el, frame) };
  arrive(view);
  view.changed();
  frame.onRefresh(() => void load());
  void load();
  // Letters that arrive late have another width, so a message that was made to fit may not.
  document.fonts?.addEventListener("loadingdone", view.changed);
  return () => { document.fonts?.removeEventListener("loadingdone", view.changed); mounted.delete(view); view.done(); leave(view); };
}
