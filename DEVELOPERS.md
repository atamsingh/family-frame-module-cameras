# Cameras, for developers

How to set it up and use it is in [the README](README.md).

| | |
|---|---|
| `views.js` | The tiles, the full page and setting up. All views on a screen share one set of WebRTC connections |
| `server.js` | Keeps the list of names, passes offers and changes to the helper, and answers back. Also what assistants can do |
| `helper/` | A Node program with [go2rtc](https://github.com/AlexxIT/go2rtc), which does RTSP and WebRTC, in an unprivileged container |

`node --test` runs the tests here, and also in `helper`. Pictures come from `npm run pictures -- ../family-frame-module-cameras`
in the frame's repo.

## Messages to the helper

| `do` | With | Answer |
|---|---|---|
| `cameras` | | `{ cameras: [{ id, name, large, rev }], can: ["still"] }`. The helper also says this by itself on connecting, and after an import |
| `watch` | `camera`, `large`, `offer` | `{ answer }`, or `{ no: "address" }`, `"path"`, `"password"`, `"camera"`, `"gone"` |
| `still` | `camera` | `{ picture, age }`: a JPEG as base64, and how many milliseconds ago it was. Or `{ no }` as for `watch`, or `"slow"` |
| `add` | `name`, `link`, `larger` | `{ cameras, id }`, or `{ no: "name" }`, `"link"`, `"larger"`, `"twice"`, `"many"`, `"disk"` |
| `change` | `camera`, and what's new: `name`, `link`, `larger` (`null` takes it away) | The same |
| `order` | `ids` | `{ cameras }` |
| `remove` | `camera` | `{ cameras }` |

`rev` goes up when a link changes, so screens know to connect again. A new name doesn't interrupt anything.

`can` is what a helper knows that older ones don't. A helper from before 1.1.0 leaves it out, and then nobody asks it for a still. Older
modules ignore it. Add to it when you add a message.

## What assistants can do

| Action | |
|---|---|
| `list` | The names of the cameras, whether the helper is connected, and whether stills can be taken |
| `look` | A still from now, from at most 6 cameras by name. `private`, so it's off until someone ticks it for a key |

- **How a still is made:** go2rtc's `frame.mp4` gives the next whole picture as the camera sends it, H.264 or H.265, over the connection
  that's there if someone's watching. ffmpeg turns that into a JPEG. It gets the video on its standard input and gives the picture on its
  standard output, so there's no file, and no link among its arguments.
- **How big:** at most 120 kB, so 160 kB as base64. A message to the frame can be 256 kB, and one answer to an assistant about 1 MB, which
  is six of these. The longest side is 1280, and it gets squeezed more, then smaller, until it fits. The first try nearly always does.
- **The larger picture** is used when a camera has one. If it doesn't come within 9 seconds, the usual one is tried. After 20 seconds it
  gives up.
- **How long:** well under a second for a camera nobody's watching, because most start with a whole picture. If someone is, it waits for
  the camera's next one: the keyframe interval at most.
- **When it was** is worked out from `age` with the frame's clock, because the one at home may be wrong.
- **Two people at once** share a still, for 5 seconds. After that it's gone. The limits, 6 a minute for each camera and 60 an hour
  together, are in `server.js`.
- **The log** has nothing about stills, also not when one fails: the assistant hears why.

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

## Every size

A few functions in `views.js` decide where things go in a tile, from the room there is and not from a list of sizes. They have tests.

- `layout` puts several cameras in a tile. It tries all in rows, all in columns, and the first one large with the others in one or two
  blocks next to it or below it, each place with the shape of its own camera's picture. It takes the one with the most picture. Equal
  pictures, few sizes and nothing tiny count as a bonus, so there's one large one only when that gives clearly more. At 12x12, four
  equal ones were 56% picture, and this is 99%.
- `howMany` keeps every picture at least 4em wide: when there are more cameras than that allows, the last spot says "and 3 more".
- `among` does one of those pictures. The name is on it, or in a line under it, and never in a panel of its own. At most 12% of the width
  or 16% of the height falls off.
- **Another large one:** a tap on a small picture makes it trade places with the first. `makeLarge` only changes where the elements are, never
  their order: a video that's moved in the document stops. So the connections go on, and the large one shows the usual picture too, not
  the larger one from the full page. It's back to the first after three minutes without a touch on the tile.
- `settle` does a single picture, in a tile with one camera. It fills its place when at most 10% of the width or 16% of the height falls off. Otherwise all of it is
  there, and the name goes in the room beside or under it, on a very blurred copy of the picture: a canvas of 3 by 2 pixels, drawn once
  a second.
- `arrows` puts the arrows to other cameras at the ends of the tile, next to the middle of a 16:9 picture. They don't move with what a
  camera sends, so a few presses in a row all land. They're 44 pixels or more, less in a narrow tile, and gone below 32. They're next to
  the tile's button and not in it, for screen readers and so a press never opens the full page.

`npm run sizes` has no camera, so give it a `data.mjs` that also stands in for `RTCPeerConnection` and for the video.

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
