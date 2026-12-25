// The server half: remembers the names of the cameras, and introduces a screen to the helper at home. That's a few
// kilobytes each time. The video itself never comes through here.
//
// A camera's link does, once, when someone adds it: from the screen to the helper, which keeps it. Never put one in
// `store`, in a log, in an error or in an answer.
/** The first choice for a tile. The view knows this value too. */
const ALL = { value: "all", label: "All of them, one at a time" };
/** What the helper may say no with. Anything else it says stays here. */
const NOES = new Set(["name", "link", "larger", "twice", "many", "gone", "disk", "password", "address", "path", "camera"]);
const CHANGES = new Set(["add", "change", "order", "remove"]);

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

  home.on(async (said) => {
    if (!(await keep(said))) throw new Error("That isn't a list of cameras. The helper may need an update.");
    return { ok: true };
  });

  const why = (said) => (NOES.has(said?.no) ? said.no : "camera");

  /** A screen's offer goes to the helper, and its answer comes back. `no` says why there isn't one, for the view to put in words. */
  async function watch({ camera, large, offer }) {
    if (typeof offer !== "string" || !offer.startsWith("v=0") || offer.length > 50_000) return Response.json({ error: "The screen sent something the cameras can't use." }, { status: 400 });
    const known = cameras?.find((c) => c.id === camera);
    if (!known) return Response.json({ no: "gone" });
    if (!home.connected) return Response.json({ no: "helper" });
    try {
      const said = await home.ask({ do: "watch", camera, large: large === true && known.large, offer }, { seconds: 20 });
      if (typeof said?.answer === "string" && said.answer.startsWith("v=0")) return Response.json({ answer: said.answer });
      return Response.json({ no: why(said) });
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

  return {
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const what = `${request.method} ${pathname}`;
      if (what === "GET /state") return Response.json({ connected: home.connected, cameras });
      if (what === "GET /cameras") {
        const q = (searchParams.get("q") ?? "").trim().toLowerCase();
        const found = (cameras ?? []).filter((c) => c.name.toLowerCase().includes(q)).map((c) => ({ value: c.id, label: c.name }));
        return Response.json(q || !found.length ? found : [ALL, ...found]);
      }
      const body = request.method === "POST" ? ((await request.json().catch(() => null)) ?? {}) : null;
      if (what === "POST /watch") return watch(body);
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
