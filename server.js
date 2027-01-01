// The server half: remembers the names of the cameras, and introduces a screen to the helper at home. That's a few
// kilobytes each time. The video itself never comes through here.
//
// A camera's link does, once, when someone adds it: from the screen to the helper, which keeps it. Never put one in
// `store`, in a log, in an error or in an answer.
//
// A still does too, when an assistant asks for one. It's only in memory, for a few seconds. Never keep one, or log one.
/** The first choice for a tile. The view knows this value too. */
const ALL = { value: "all", label: "All of them, one at a time" };
/** What the helper may say no with. Anything else it says stays here. */
const NOES = new Set(["name", "link", "larger", "twice", "many", "gone", "disk", "password", "address", "path", "camera"]);
const CHANGES = new Set(["add", "change", "order", "remove"]);
/** What only someone who sets up a camera needs to hear. To others it just isn't answering. */
const ABOUT_LINK = new Set(["password", "address", "path"]);
/** Why there's no still, for an assistant to pass on. */
const WHY = {
  password: "it wants another user name or password. Someone can change its link on the frame, in Cameras",
  address: "nothing answers at its address. It may be off",
  path: "it doesn't know the link it was added with. Someone can change that on the frame, in Cameras",
  slow: "no picture came in time. It may be off, or busy. Trying once more can help",
  gone: "it was just removed",
  camera: "it isn't sending a picture. Turning it off and on may help",
  away: "the helper at home stopped answering",
};
const AWAY = "The camera helper at home isn't connected, so there are no pictures now. The computer it runs on may be off, or Docker isn't running there.";
const OLD = "The camera helper at home needs an update before it can take pictures. Live video on your screens still works. Someone has to run its setup again on the computer it runs on: \"Update it\" in the README of the Cameras module says how.";
const NONE = "There are no cameras yet. Someone can add them on the frame: open Cameras there.";
/** The same still for everyone who asks within so many milliseconds, and then it's gone. */
const SHARED = 5000;
/** At most so many new ones, so nobody can make a video of it. */
const PER_MINUTE = 6, PER_HOUR = 60;

/** The cameras a helper told us about, with only what a screen needs, or null when it isn't a list of cameras. */
export function listFrom(said) {
  if (!Array.isArray(said?.cameras) || said.cameras.length > 64) return null;
  const list = [], seen = new Set();
  for (const c of said.cameras) {
    const name = typeof c?.name === "string" ? c.name.trim().slice(0, 60) : "";
    if (!name || name.includes("://") || typeof c.id !== "string" || !/^[\w-]{1,40}$/.test(c.id) || seen.has(c.id)) return null;
    seen.add(c.id);
    list.push({ id: c.id, name, large: c.large === true, rev: Number.isInteger(c.rev) ? c.rev : 0 });
  }
  return list;
}

// Field by field: what comes back from the store can have its fields in another order.
const same = (a, b) => !!a && a.length === b.length && a.every((c, i) => ["id", "name", "large", "rev"].every((k) => c[k] === b[i][k]));

export default async function start(rails) {
  const home = rails.helper("home");
  /** null until a helper has told us for the first time. */
  let cameras = listFrom({ cameras: await rails.store.get("cameras") });
  let changing = Promise.resolve();
  /** Whether the helper knows how to take stills. null when it hasn't said, like when only this half was updated. */
  let able = null;

  async function keep(said) {
    const list = listFrom(said);
    if (!list) return false;
    if (!same(cameras, list)) {
      cameras = list;
      await rails.store.put("cameras", list);
      rails.refresh();
    }
    return true;
  }

  /** The same, when the helper also says what it can do. */
  async function hear(said) {
    if (!(await keep(said))) return false;
    able = Array.isArray(said.can) && said.can.includes("still");
    return true;
  }

  home.on(async (said) => {
    if (!(await hear(said))) throw new Error("That isn't a list of cameras. The helper may need an update.");
    return { ok: true };
  });

  const why = (said) => (NOES.has(said?.no) ? said.no : "camera");

  /** A screen's offer goes to the helper, and its answer comes back. `no` says why there isn't one, for the view to put in words. */
  async function watch({ camera, large, offer }, linked) {
    if (typeof offer !== "string" || !offer.startsWith("v=0") || offer.length > 50_000) return Response.json({ error: "The screen sent something the cameras can't use." }, { status: 400 });
    const known = cameras?.find((c) => c.id === camera);
    if (!known) return Response.json({ no: "gone" });
    if (!home.connected) return Response.json({ no: "helper" });
    try {
      const said = await home.ask({ do: "watch", camera, large: large === true && known.large, offer }, { seconds: 20 });
      if (typeof said?.answer === "string" && said.answer.startsWith("v=0")) return Response.json({ answer: said.answer });
      const no = why(said);
      return Response.json({ no: linked && ABOUT_LINK.has(no) ? "camera" : no });
    } catch {
      // The helper has the details in its log, where links to cameras are left out.
      return Response.json({ no: home.connected ? "camera" : "helper" });
    }
  }

  /** Hands a change to the helper, which checks it. Only the fields it knows, and nothing of it is kept here. */
  async function change({ do: what, camera, name, link, larger, ids }) {
    if (!home.connected) return { no: "helper" };
    try {
      const said = await home.ask({ do: what, camera, name, link, larger, ids });
      if (!(await keep(said))) return { no: "failed" };
      if (said.no) return { no: why(said) };
      return { ok: true, cameras, id: cameras.some((c) => c.id === said.id) ? said.id : null };
    } catch {
      // It may have been done all the same. Look, so that nobody has to guess.
      await home.ask({ do: "cameras" }).then(keep).catch(() => {});
      return { no: home.connected ? "failed" : "helper" };
    }
  }

  /** What's in the way of a still from any camera, or null. */
  async function obstacle() {
    if (!home.connected) return cameras?.length ? AWAY : `${AWAY} And there are no cameras yet.`;
    if (able === null) {
      try { await hear(await home.ask({ do: "cameras" })); } catch { return AWAY; }
    }
    return able ? null : OLD;
  }

  /** The stills of the last few seconds, by camera, as promises: two people who ask at once wait for the same one. */
  const shots = new Map();
  /** When we asked for one, and from which camera, for the last hour. */
  let asked = [];

  /** Asks the helper: `{ data, at }`, or `{ no }` with why not in words. */
  async function photograph(camera) {
    try {
      const { picture, age, no } = (await home.ask({ do: "still", camera }, { seconds: 28 })) ?? {};
      if (typeof picture !== "string" || !/^\/9j\/[\w+/]+={0,2}$/.test(picture)) return { no: Object.hasOwn(WHY, no ?? "") ? WHY[no] : WHY.camera };
      return { data: picture, at: Date.now() - (age > 0 && age < 60_000 ? age : 0) };
    } catch {
      return { no: home.connected ? WHY.slow : WHY.away };
    }
  }

  /** The same for someone who asks, unless there's one from just now, or there were too many. */
  function take({ id, rev }) {
    const key = `${id} ${rev}`;
    if (shots.has(key)) return shots.get(key).shot;
    const now = Date.now();
    asked = asked.filter((a) => now - a.at < 3600_000);
    const lately = asked.filter((a) => a.id === id && now - a.at < 60_000);
    const until = asked.length >= PER_HOUR ? asked[0].at + 3600_000 : lately.length >= PER_MINUTE ? lately[0].at + 60_000 : now;
    if (until > now) {
      const seconds = Math.ceil((until - now) / 1000);
      return { no: `that's enough pictures for now, because this isn't for watching along. Ask again in ${seconds > 90 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`}` };
    }
    asked.push({ id, at: now });
    const mine = { shot: null, timer: null };
    const forget = () => { clearTimeout(mine.timer); if (shots.get(key) === mine) shots.delete(key); };
    mine.shot = photograph(id).then((got) => {
      if (got.no) forget();
      else mine.timer = setTimeout(forget, SHARED);
      return got;
    });
    shots.set(key, mine);
    return mine.shot;
  }

  /** The cameras someone means, by the names people gave them. Throws with the names there are when it isn't clear. */
  function meant(names) {
    if (!cameras?.length) throw new Error(NONE);
    const all = `The cameras are: ${cameras.map((c) => c.name).join(", ")}.`;
    if (!names?.length) {
      if (cameras.length === 1) return cameras;
      throw new Error(`Say which camera. ${all}`);
    }
    return [...new Set(names.map((name) => {
      const said = name.trim().replace(/\s+/g, " ").toLowerCase();
      const exact = cameras.find((c) => c.name.toLowerCase() === said);
      const like = said ? cameras.filter((c) => c.name.toLowerCase().includes(said)) : [];
      if (!exact && like.length !== 1) throw new Error(`${like.length ? "More than one camera is called something like that" : "There's no camera with that name"}. ${all}`);
      return exact ?? like[0];
    }))];
  }

  const actions = {
    async list() {
      const wrong = await obstacle();
      return { cameras: (cameras ?? []).map((c) => c.name), helper: home.connected ? "connected" : "not connected", pictures: wrong ?? (cameras?.length ? "can be taken" : NONE) };
    },
    async look({ cameras: names }) {
      const chosen = meant(names), wrong = await obstacle();
      if (wrong) throw new Error(wrong);
      const timeZone = await rails.timezone();
      const when = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "medium", timeZone });
      const got = await Promise.all(chosen.map(async (c) => ({ name: c.name, ...(await take(c)) })));
      const good = got.filter((g) => g.data), bad = got.filter((g) => !g.data).map((g) => `No picture from ${g.name}: ${g.no}.`);
      if (!good.length) throw new Error(bad.join("\n"));
      const lines = good.map((g, i) => `${good.length > 1 ? `Picture ${i + 1}: ` : ""}${g.name}, taken ${when.format(g.at)} (${timeZone}).`);
      return { text: [...lines, ...bad].join("\n"), pictures: good.map((g) => ({ type: "image/jpeg", data: g.data })) };
    },
  };

  return {
    actions,
    stop() {
      for (const { timer } of shots.values()) clearTimeout(timer);
      shots.clear();
    },
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const what = `${request.method} ${pathname}`;
      // A phone or screen that came in with a link watches, but sets nothing up, unless the family switched that on.
      const linked = !!request.headers.get("x-frame-link");
      if (linked && pathname === "/change") return Response.json({ error: "Only someone who signs in can change that." }, { status: 403 });
      if (what === "GET /state") return Response.json({ connected: home.connected, cameras });
      if (what === "GET /cameras") {
        const q = (searchParams.get("q") ?? "").trim().toLowerCase();
        const found = (cameras ?? []).filter((c) => c.name.toLowerCase().includes(q)).map((c) => ({ value: c.id, label: c.name }));
        return Response.json(q || !found.length ? found : [ALL, ...found]);
      }
      const body = request.method === "POST" ? ((await request.json().catch(() => null)) ?? {}) : null;
      if (what === "POST /watch") return watch(body, linked);
      if (what === "POST /change") {
        if (!CHANGES.has(body.do)) return Response.json({ error: "Not found" }, { status: 404 });
        // One at a time, so the list we end up with is the newest.
        const mine = (changing = changing.catch(() => {}).then(() => change(body)));
        return Response.json(await mine);
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  };
}
