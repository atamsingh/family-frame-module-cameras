# Cameras, for developers

How to set it up and use it is in [the README](README.md).

| | |
|---|---|
| `views.js` | The tiles, the full page and setting up. All views on a screen share one set of WebRTC connections |
| `server.js` | Keeps the list of names, passes offers and changes to the helper, and answers back |
| `helper/` | A Node program with [go2rtc](https://github.com/AlexxIT/go2rtc), which does RTSP and WebRTC, in an unprivileged container |

`node --test` runs the tests here, and also in `helper`. Pictures come from `npm run pictures -- ../family-frame-module-cameras`
in the frame's repo.

## Messages to the helper

| `do` | With | Answer |
|---|---|---|
| `cameras` | | `{ cameras: [{ id, name, large, rev }] }`. The helper also says this by itself on connecting, and after an import |
| `watch` | `camera`, `large`, `offer` | `{ answer }`, or `{ no: "address" }`, `"path"`, `"password"`, `"camera"`, `"gone"` |
| `add` | `name`, `link`, `larger` | `{ cameras, id }`, or `{ no: "name" }`, `"link"`, `"larger"`, `"twice"`, `"many"`, `"disk"` |
| `change` | `camera`, and what's new: `name`, `link`, `larger` (`null` takes it away) | The same |
| `order` | `ids` | `{ cameras }` |
| `remove` | `camera` | `{ cameras }` |

`rev` goes up when a link changes, so screens know to connect again. A new name doesn't interrupt anything.

## The camera file

`/data/cameras.json` in the container, on a volume called `cameras`, readable only by the helper's user. It's replaced as a
whole or not at all. Links are kept as they were pasted.

```json
{ "cameras": [{ "id": "a1b2c3d4", "name": "Front door", "links": ["rtsps://…", "rtsps://…"], "rev": 1 }] }
```

`links` has the usual one first, and the larger one after it if there is one. At most 32 cameras, 60 letters for a name and 500
for a link. A file that can't be read is kept as `cameras.json.broken`.

## Good to know

- **rtsps:** cameras at home have a self-signed certificate, so it isn't checked (go2rtc's `rtspx`). The `enableSrtp` option in
  some links would encrypt the video twice in a way go2rtc can't open, so the helper leaves it out.
- **Only one connection for each camera** in sight, and none for a tile that's covered, off the page, or on a screen that's off.
- **Live** means that `framesDecoded` goes up and `requestVideoFrameCallback` fires. After 3 seconds without, the picture is
  dimmed; after 6 it's gone and the connection is made again.
- **go2rtc's controls** listen inside the container only. Links are given to it while it runs, so they aren't in its settings
  or in the list of programs.

## Importing a list of cameras

You can give them to the helper directly, without a screen. Make a file with a camera on each line: a name, a link and, if there
is one, the link for the larger picture.

```
Front door = rtsps://192.168.1.1:7441/AbCdEfGh rtsps://192.168.1.1:7441/IjKlMnOp
Garden = rtsp://viewer:password@192.168.1.31:554/stream2
```

In the `helper` folder, with the helper running:

```bash
docker compose exec -T helper cameras import < my-cameras.txt
```

It says what it added and which lines it couldn't use, without the links. A camera with a name you already have gets the new
links. Delete the file afterwards.
