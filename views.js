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

/** What to say on a picture that isn't live, in full and for a small one. */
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
  /** `crop` is how much of the picture may fall off to fill its place. */
  constructor({ page = false, crop = 0, small = false } = {}) {
    Object.assign(this, { page, crop, small, feed: null, next: null, onScreen: !sight, under: 0, unpainted: 0, painted: false, waiting: 0, blocked: false, said: null });
    const el = (this.el = document.createElement("div"));
    el.className = small ? "look small" : "look";
    el.look = this;
    el.innerHTML = '<div class="say" role="status"><span></span></div><div class="label"><i></i><b></b><em>Live</em></div>';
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
    this.el.prepend(video);
    return video;
  }

  get inSight() { return this.onScreen && (this.page || (!pages && this.under < 2)); }
  lookUp() { if (!this.page) this.under = this.onScreen && covered(this.el) ? this.under + 1 : 0; }
  get aspect() { return this.video.videoWidth ? this.video.videoWidth / this.video.videoHeight : 0; }

  /**
   * Which camera to show, and whether in its larger picture. What already plays stays until the other is there. `trying`
   * starts with the usual picture and then goes on to the larger one, to find out about both.
   */
  point(camera, large = false, trying = false) {
    this.name.textContent = camera.name;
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
    });
  }

  play() {
    this.video.play()?.then(() => { this.blocked = false; }, (e) => { this.blocked = e.name === "NotAllowedError"; });
  }

  attach(stream) {
    const { video } = this;
    if (video.srcObject === stream) return;
    if (this.waiting) video.cancelVideoFrameCallback(this.waiting);
    video.srcObject = stream;
    Object.assign(this, { painted: false, unpainted: 0, waiting: 0 });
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
    if (this.el.dataset.state !== state) this.el.dataset.state = state;
    const [full, short] = WORDS[state] ?? ["", ""];
    const words = this.small ? short : full + (["live", "still", "connecting"].includes(state) ? "" : ago(this.feed?.lastLive));
    if (words !== this.said) this.words.textContent = this.said = words;
  }

  /** Fills its place when little of the picture falls off, and shows all of it otherwise. */
  fit() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!this.aspect || !w || !h) return;
    const off = 1 - Math.min(this.aspect, w / h) / Math.max(this.aspect, w / h);
    this.video.style.objectFit = off <= this.crop ? "cover" : "contain";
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
  .tile { position: relative; width: 100%; height: 100%; overflow: hidden; cursor: pointer; touch-action: pan-y; user-select: none; -webkit-user-select: none; border-radius: inherit; }
  .grid { width: 100%; height: 100%; min-height: 0; display: flex; flex-wrap: wrap; place-content: center; overflow: hidden; }
  .look { position: relative; flex: none; overflow: hidden; background: color-mix(in srgb, var(--ink) 9%, transparent); color: var(--ink); }
  .tile > .look { width: 100%; height: 100%; }
  .look video, .look > svg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; pointer-events: none; }
  .look video { visibility: hidden; }
  .look[data-state="live"] video { visibility: visible; }
  .look[data-state="still"] video { visibility: visible; opacity: .3; filter: grayscale(1); }
  .say { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; padding: .5em .8em 1.8em; line-height: 1.3; text-wrap: balance; }
  .small .say { padding: .2em .3em 1.5em; }
  .look[data-state="live"] .say { display: none; }
  .label { position: absolute; left: .4em; bottom: .4em; max-width: calc(100% - .8em); display: flex; align-items: center; gap: .4em; padding: .15em .6em; border-radius: 1em; background: var(--glass); color: #fff; line-height: 1.4; pointer-events: none; }
  .label b { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .label i, .label em { display: none; flex: none; }
  .label i { width: .55em; height: .55em; border-radius: 50%; background: #ff5a4d; }
  .label em { font-style: normal; opacity: .8; }
  .look[data-state="live"] .label i, .look[data-state="live"] .label em { display: block; }
  .small .label { left: .2em; bottom: .2em; max-width: calc(100% - .4em); padding: 0 .45em; font-size: .85em; }
  .look.small[data-state] .label em { display: none; }
  .dots { position: absolute; z-index: 1; right: .4em; bottom: .4em; display: flex; gap: .35em; align-items: center; height: 1.7em; padding: 0 .6em; border-radius: 1em; background: var(--glass); color: #fff; pointer-events: none; }
  .dots i { width: .45em; height: .45em; border-radius: 50%; background: #fff; opacity: .4; }
  .dots i.on { opacity: 1; }
  .few .dots { right: .2em; bottom: .2em; height: 1.4em; padding: 0 .45em; font-size: .85em; }
  .many .label { max-width: calc(100% - var(--dots) - 1.2em); }
  .whole { position: absolute; inset: 0; display: grid; place-content: center; gap: .3em; text-align: center; padding: .8em; line-height: 1.35; text-wrap: balance; }
  .whole b { font: 700 1.3em/1.2 var(--font-display); }
  .whole span { color: var(--dim); }
  .few .whole { padding: .3em; } .few .whole b { font-size: 1em; }
  [hidden], .whole :empty { display: none !important; }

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
  @container (max-width: 26em) { .top .all span { display: none; } .top .all { padding: 0; } }
  @media (pointer: coarse) {
    .tile { font-size: max(1em, 13px); }
    .page { font-size: max(1em, 16px); }
    .page button, .field input { min-height: 44px; min-width: 44px; }
  }
`;

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  next: '<path d="M9 5l7 7-7 7"/>',
  up: '<path d="M5 15l7-7 7 7"/>',
  down: '<path d="M5 9l7 7 7-7"/>',
  add: '<path d="M12 5v14M5 12h14"/>',
  setup: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>',
  all: '<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

/** Sideways goes to another camera, anything else is a tap. */
function swipes(el, { swipe, tap }) {
  let from = null, swiped = 0;
  el.addEventListener("pointerdown", (e) => { from = e.isPrimary ? { x: e.clientX, y: e.clientY } : null; });
  el.addEventListener("pointercancel", () => { from = null; });
  el.addEventListener("pointerup", (e) => {
    if (!from) return;
    const x = e.clientX - from.x, y = e.clientY - from.y;
    from = null;
    if (Math.abs(x) < 30 || Math.abs(x) < Math.abs(y) * 1.2) return;
    swiped = now();
    swipe(x < 0 ? 1 : -1);
  });
  el.addEventListener("click", (e) => { if (now() - swiped > 400) tap(e.target.closest?.(".look")?.look); });
}

const NO_HELPER = ["The camera helper isn't connected", "Is the computer it runs on switched on?"];

/** What's the matter when it's the same for every camera: a heading and what to do. Null when there's something to show. */
function wholeProblem() {
  if (!canPlay) return ["This browser can't show live video", "Try a newer one, like Chrome or Safari."];
  if (!house.loaded) return house.lost ? ["Can't reach your frame", "Trying again…"] : ["", ""];
  if (house.cameras?.length) return null;
  if (house.cameras && !house.connected) return NO_HELPER;
  return house.connected ? ["No cameras yet", "Tap to add one."] : ["Set up your cameras", "Tap to see how."];
}

/** Which camera a tile shows. Kept outside the view, which is made anew when its size changes. */
const lastShown = new Map();
const beside = (list, id, step) => list[(Math.max(0, list.findIndex((c) => c.id === id)) + step + list.length) % list.length];

function mountOne(el, frame) {
  el.innerHTML = `<style>${css}</style><div class="tile" role="button" tabindex="0"><div class="dots" hidden></div><div class="whole" hidden><b></b><span></span></div></div>`;
  const tile = el.querySelector(".tile"), dots = el.querySelector(".dots"), whole = el.querySelector(".whole");
  const small = frame.cols < 5 || frame.rows < 3;
  tile.classList.toggle("few", small);
  const chosen = frame.settings.camera?.value, picked = chosen && chosen !== "all" ? chosen : null;
  const box = el.getBoundingClientRect(), place = `${frame.size} ${Math.round(box.x)} ${Math.round(box.y)}`;
  let look = null, index = 0, dotted = "";

  const go = (step) => {
    const list = house.cameras ?? [];
    if (picked || list.length < 2 || !look) return;
    lastShown.set(place, beside(list, look.camera.id, step).id);
    draw();
  };
  const open = () => { look?.play(); frame.openFull(); };
  swipes(tile, { swipe: go, tap: open });
  tile.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") go(e.key === "ArrowRight" ? 1 : -1);
    else if (e.key === "Enter" || e.key === " ") open();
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
    whole.hidden = !problem;
    tile.classList.toggle("many", many);
    if (problem) { whole.children[0].textContent = problem[0]; whole.children[1].textContent = small ? "" : problem[1]; }
    if (!camera) { look?.done(); look = null; dots.hidden = true; tile.setAttribute("aria-label", "Cameras"); return; }
    if (!look) { look = new Look({ crop: 0.3, small }); tile.append(look.el); }
    index = list.indexOf(camera);
    look.point(camera);
    tile.setAttribute("aria-label", `${camera.name}. Opens all cameras`);
    dots.hidden = !many;
    const now = `${index + 1}/${list.length}`;
    if (!many || now === dotted) return;
    dotted = now;
    if (list.length > (small ? 4 : 8)) dots.textContent = now;
    else dots.replaceChildren(...list.map((_, i) => Object.assign(document.createElement("i"), { className: i === index ? "on" : "" })));
    tile.style.setProperty("--dots", `${dots.offsetWidth}px`);
  }
  return { changed: draw, tick: () => look?.tick(), done: () => look?.done() };
}

/** Several cameras in one place, for the tile with all of them and for the full page. */
function gridOf(host, { page, crop, narrow, wide, gap }) {
  host.insertAdjacentHTML("beforeend", '<div class="grid"></div><div class="whole" hidden><b></b><span></span></div>');
  const grid = host.querySelector(".grid"), whole = host.querySelector(".whole");
  let looks = [], large = false;

  const lay = () => {
    const w = grid.clientWidth, h = grid.clientHeight, em = parseFloat(getComputedStyle(host).fontSize) || 16, g = gap * em;
    if (!w || !h || !looks.length) return;
    const shape = large && looks[0].aspect ? [looks[0].aspect, looks[0].aspect] : [narrow, wide];
    const cell = arrange(looks.length, w, h, g, ...shape);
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
  const resized = new ResizeObserver(lay);
  resized.observe(grid);

  const tell = (problem) => {
    whole.hidden = !problem;
    grid.style.visibility = problem ? "hidden" : "";
    if (problem) problem.forEach((text, i) => { if (whole.children[i].textContent !== text) whole.children[i].textContent = text; });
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

  return {
    show(cameras, wantLarge = false) {
      const problem = wholeProblem(), before = looks;
      if (problem) cameras = [];
      // The ones that stay keep their place, so nothing blinks when a camera is added or renamed.
      looks = cameras.map((c) => before.find((l) => l.camera.id === c.id) ?? new Look({ page, crop }));
      large = wantLarge;
      cameras.forEach((c, i) => looks[i].point(c, large));
      for (const l of before) if (!looks.includes(l)) l.done();
      looks.forEach((l, i) => {
        l.reshaped = large ? lay : null;
        l.el.tabIndex = 0;
        l.el.setAttribute("role", "button");
        l.el.setAttribute("aria-label", large ? `${l.camera.name}. Back to all cameras` : `${l.camera.name}. Shows it large`);
        if (grid.children[i] !== l.el) grid.insertBefore(l.el, grid.children[i] ?? null);
      });
      lay();
      tell(problem ?? same());
    },
    /** Nothing at all, like while cameras are being set up. */
    clear() { for (const l of looks) l.done(); looks = []; tell(null); },
    tick() { for (const l of looks) l.tick(); if (looks.length) tell(same()); },
    anyLive: () => looks.some((l) => l.state === "live"),
    done() { resized.disconnect(); this.clear(); },
  };
}

/** Room next to the first and last of a row, so there are never more in it than planned. */
function rowEnds(i, n, { cols, w }, width, gap) {
  const inRow = Math.min(cols, n - Math.floor(i / cols) * cols), room = `${Math.max(0, Math.floor((width - inRow * w - (inRow - 1) * gap) / 2) - 1)}px`;
  return { marginLeft: i % cols === 0 ? room : "0", marginRight: i % cols === inRow - 1 ? room : "0" };
}

const onKey = (e, act) => { if (e.target.look && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); act(e.target.look); } };

function mountAll(el, frame) {
  el.innerHTML = `<style>${css}</style><div class="tile"></div>`;
  const tile = el.querySelector(".tile");
  tile.classList.toggle("few", frame.cols < 5 || frame.rows < 3);
  const grid = gridOf(tile, { page: false, crop: 0.3, narrow: 1.3, wide: 2.2, gap: 0.2 });
  const open = (look) => { look?.play(); frame.openFull(look ? { camera: look.camera.id } : undefined); };
  tile.addEventListener("click", (e) => open(e.target.closest?.(".look")?.look));
  tile.addEventListener("keydown", (e) => onKey(e, open));
  return { changed: () => grid.show(house.cameras ?? []), tick: () => grid.tick(), done: () => grid.done() };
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
    if (!look) { look = new Look({ page: true, crop: 0.02 }); find(".there").append(look.el); }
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
    <div class="top"><button class="back">${icon("back")}Back</button><h1></h1>
      <button class="all" aria-label="All cameras" hidden>${icon("all")}<span>All</span></button>
      <button class="round prev" aria-label="Previous camera" hidden>${icon("back")}</button>
      <button class="round next" aria-label="Next camera" hidden>${icon("next")}</button>
      <button class="round quiet set" aria-label="Set up cameras" title="Set up cameras" hidden>${icon("setup")}</button></div>
    <div class="body"><div class="setup" hidden></div></div></div>`;
  const find = (s) => el.querySelector(s), body = find(".body");
  const grid = gridOf(body, { page: true, crop: 0.02, narrow: 16 / 9, wide: 16 / 9, gap: 0.4 });
  /** The camera that's shown large, or null for all of them. */
  let one = frame.opened?.camera ?? null;
  const cameFor = one;
  let setup = null, touched = now(), staying = false;
  pages++;

  function draw() {
    const list = house.cameras ?? [];
    // Without cameras there's nothing else to do here.
    if (canPlay && house.loaded && !list.length && !setup) return openSetup();
    if (one && house.loaded && !list.some((c) => c.id === one)) one = null;
    const alone = list.length === 1, camera = setup ? null : alone ? list[0] : one && list.find((c) => c.id === one);
    find("h1").textContent = setup ? setup.title() : camera ? camera.name : "Cameras";
    for (const s of [".all", ".prev", ".next"]) find(s).hidden = !camera || alone;
    find(".set").hidden = !!setup || !list.length || (!!camera && !alone);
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
  if (draft.step && now() - leftSetup < 2000) openSetup(true);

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
  const page = frame.view === "page", one = frame.view === "one", small = one && (frame.cols < 5 || frame.rows < 3);
  el.innerHTML = `<style>${css}</style>` + (page
    ? `<div class="page"><div class="top"><button class="back">${icon("back")}Back</button><h1>Cameras</h1><button class="round quiet" aria-label="Set up cameras">${icon("setup")}</button></div><div class="body"><div class="grid"></div></div></div>`
    : `<div class="tile${one ? " many" : ""}${small ? " few" : ""}" style="--dots: 4.4em">${one ? '<div class="dots"><i class="on"></i><i></i><i></i><i></i></div>' : '<div class="grid"></div>'}</div>`);
  const host = el.querySelector(one ? ".tile" : ".grid");
  const looks = SCENES.slice(0, one ? 1 : 4).map(([name, drawing]) => {
    const look = document.createElement("div");
    look.className = small ? "look small" : "look";
    look.dataset.state = "live";
    look.innerHTML = `${drawing}<div class="label"><i></i><b></b><em>Live</em></div>`;
    look.querySelector("b").textContent = name;
    return look;
  });
  host.append(...looks);
  if (one) return;
  const em = 0.3 * frame.cell, g = (page ? 0.4 : 0.2) * em;
  const lay = () => {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    const cell = arrange(looks.length, w, h, g, page ? 16 / 9 : 1.3, page ? 16 / 9 : 2.2);
    host.style.gap = `${g}px`;
    looks.forEach((l, i) => {
      Object.assign(l.style, { width: `${cell.w}px`, height: `${cell.h}px`, ...rowEnds(i, looks.length, cell, w, g) });
      l.classList.toggle("small", cell.w < 13 * em || cell.h < 6 * em);
    });
  };
  lay();
  const resized = new ResizeObserver(lay);
  resized.observe(host);
  return () => resized.disconnect();
}

export function mount(el, frame) {
  if (frame.example) return mountExample(el, frame);
  const view = { frame, ...(frame.view === "page" ? mountPage : frame.view === "all" ? mountAll : mountOne)(el, frame) };
  arrive(view);
  view.changed();
  frame.onRefresh(() => void load());
  void load();
  return () => { mounted.delete(view); view.done(); leave(view); };
}
