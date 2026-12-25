# Cameras for Family Frame

Your cameras at home on your wall, live, day and night. For any camera that has an RTSP or RTSPS link, whoever made it.

![The tiles, in every size](docs/views.png)

- **One camera** on a tile. Swipe sideways for the next one, or choose one in the tile's settings so it always shows that.
- **All of them** on a tile, next to each other.
- **A full page** with every camera, as large as fits. Tap one to have it to itself, in its larger picture if it has one.
  Swipe or use the arrows for the next, and tap it again for all of them. If nobody touches it, it goes back to the wall after
  about twelve minutes.

A red dot and the word Live mean that new pictures are arriving right now. When they stop, the screen says so within about
four seconds, takes the old picture away, and connects again by itself.

The video goes straight from your home to the screen. It never passes through your frame's server, so it works with a frame
in the cloud, and it only works on screens that are at home too.

![The full page, by day and at night](docs/page.png)

## What you need

- A Family Frame.
- Cameras with an **RTSP or RTSPS link**. It looks like `rtsp://…` or `rtsps://…`, and you find it in the camera's own app or
  settings, or in its manual under RTSP, ONVIF or "third-party". [An example](#an-example-of-where-to-find-a-link).
- **A computer at home that's always on**, with [Docker](https://docs.docker.com/get-started/get-docker/). A Mac, a small Linux
  computer or a NAS will do. It runs the helper, which passes the video on.

## Set it up

You do this part once.

**1. Add the module.** On your frame, open Settings, Modules, Add a module, and paste
`atamsingh/family-frame-module-cameras`. On its page, press **Make a connection code** and copy the code.

**2. Fill in two lines.** On the computer that's always on, download this repo (on GitHub: Code, Download ZIP). In
`helper/settings`, copy `settings.example.txt` to `settings.txt` and fill it in:

```
code = https://your-frame.example/helpers/cameras/home#…
address = 192.168.1.20
```

`address` is that computer's own address at home. On a Mac it's in System Settings under Network, and on Linux
`hostname -I` shows it.

**3. Start the helper.** In the `helper` folder:

```bash
docker compose up -d --build
```

`docker compose logs` should end with "Connected to your frame". From now on it starts with the computer.

**4. Add your cameras, on the screen.** Open Cameras from the bar. Give each a name and its link, pasted just as you found it. If
your camera has a second link with a larger picture, add that too. As soon as you press Save you see the picture, or what's
wrong with the link.

Later on, the small button at the top right of the page is for adding, renaming, reordering and removing cameras.

### Keep that computer's address the same

Screens look for the helper at the `address` in `settings.txt`. Routers sometimes hand out another one after a restart. In
your router, look for "DHCP reservation", "static lease" or "fixed IP" and give this computer its address for good.

### An example of where to find a link

With **UniFi Protect**: open the camera's settings, then Advanced, and turn on RTSP for the qualities you want. Each gets a
link like `rtsps://192.168.1.1:7441/AbCdEfGh?enableSrtp`. Paste it as it is, with everything after the question mark. Use Low or
Medium as the link, and High for the larger picture. Menus move between versions, so look for "RTSP" if it isn't there.

## When something's wrong

| It says | What to do |
|---|---|
| Set up your cameras | There's no helper yet. Follow the steps above |
| No cameras yet | The helper is there. Tap to add a camera |
| The camera helper isn't connected | Is that computer on, and is Docker running? `docker compose logs` in the `helper` folder says what's wrong. After making a new connection code, put it in `settings.txt` |
| Cameras only work at home | The screen is somewhere else, or on another network, like the one for guests. At home, check that `address` in `settings.txt` is still this computer's address, and that its firewall lets port 8555 in, TCP and UDP |
| This camera isn't answering | Is the camera on? Open it under the button at the top right to see more: a wrong password, an address where nothing answers, or a link that isn't known any more |
| This camera isn't sending a picture | It answers, but there's no video. Turn the camera off and on |
| The picture stopped | It's connecting again by itself, after a second at first and then with longer pauses. After ten minutes it tries every five minutes, or as soon as you touch the screen |
| This screen can't play more cameras at once | Small screens can only play a few videos. Tap one to watch it, or put fewer on the wall |
| This screen can't play this camera's video | Try the camera's other link, or set the camera to H.264 |
| This browser can't show live video | It has no WebRTC. Use a newer browser |
| Can't reach your frame | The screen has lost its connection. What's playing plays on |

The helper's log also says what it can't use in `settings.txt`, by line.

**Pictures take a few seconds to appear?** Many cameras send H.265, which not every screen can play. The helper then turns it
into H.264, and has to wait for the camera's next whole picture. A shorter keyframe interval in the camera's settings, like one
or two seconds, makes it faster. So does H.264, which needs no turning into anything.

**Is the computer fast enough?** Turning four cameras of 640×360 into H.264 took about a third of one processor core on a recent
Mac, and one of 1280×720 about a sixth. It only happens while someone's watching. A camera that sends H.264 costs next to nothing.

## What goes where

| | |
|---|---|
| **The video** | From your camera to the helper, and from there straight to the screen, encrypted. Never through the frame's server |
| **The links to your cameras** | Kept by the helper, on your own computer, in a file only it reads and writes. When you add or change one on a screen, it passes through your frame's server once, on its way to the helper. It isn't saved there, written to a log, sent back to a screen or shown again: afterwards you only see "Link saved" |
| **The names** | Your frame keeps these, and which cameras have a larger picture |
| **What the frame sends** | About 6 kB each time a picture starts, and close to nothing while it plays |

- Use a frame with an address that starts with `https`. With plain `http`, others on your network could read a link while you add it.
- Anyone who's signed in to your frame can add, change and remove cameras, but can't see a link. A camera password is best one
  that only watches, if your camera has such accounts.
- The helper only opens `rtsp` and `rtsps` links. It listens on one port, 8555, for the video.

## Update it

When your frame says there's an update, press Update on the module's page. Then download this repo again on the computer at
home, over the old one, and run `docker compose up -d --build` in `helper` once more. Your `settings.txt` and your cameras stay.

To take it away, run `docker compose down -v`. The `-v` removes the cameras and their links too.

## Already have a list of links?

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

---

## For developers

| | |
|---|---|
| `views.js` | The tiles, the full page and setting up. All views on a screen share one set of WebRTC connections |
| `server.js` | Keeps the list of names, passes offers and changes to the helper, and answers back |
| `helper/` | A Node program with [go2rtc](https://github.com/AlexxIT/go2rtc), which does RTSP and WebRTC, in an unprivileged container |

`node --test` runs the tests here, and also in `helper`. Pictures come from `npm run pictures -- ../family-frame-module-cameras`
in the frame's repo.

### Messages to the helper

| `do` | With | Answer |
|---|---|---|
| `cameras` | | `{ cameras: [{ id, name, large, rev }] }`. The helper also says this by itself on connecting, and after an import |
| `watch` | `camera`, `large`, `offer` | `{ answer }`, or `{ no: "address" }`, `"path"`, `"password"`, `"camera"`, `"gone"` |
| `add` | `name`, `link`, `larger` | `{ cameras, id }`, or `{ no: "name" }`, `"link"`, `"larger"`, `"twice"`, `"many"`, `"disk"` |
| `change` | `camera`, and what's new: `name`, `link`, `larger` (`null` takes it away) | The same |
| `order` | `ids` | `{ cameras }` |
| `remove` | `camera` | `{ cameras }` |

`rev` goes up when a link changes, so screens know to connect again. A new name doesn't interrupt anything.

### The camera file

`/data/cameras.json` in the container, on a volume called `cameras`, readable only by the helper's user. It's replaced as a
whole or not at all. Links are kept as they were pasted.

```json
{ "cameras": [{ "id": "a1b2c3d4", "name": "Front door", "links": ["rtsps://…", "rtsps://…"], "rev": 1 }] }
```

`links` has the usual one first, and the larger one after it if there is one. At most 32 cameras, 60 letters for a name and 500
for a link. A file that can't be read is kept as `cameras.json.broken`.

### Good to know

- **rtsps:** cameras at home have a self-signed certificate, so it isn't checked (go2rtc's `rtspx`). The `enableSrtp` option in
  some links would encrypt the video twice in a way go2rtc can't open, so the helper leaves it out.
- **Only one connection for each camera** in sight, and none for a tile that's covered, off the page, or on a screen that's off.
- **Live** means that `framesDecoded` goes up and `requestVideoFrameCallback` fires. After 3 seconds without, the picture is
  dimmed; after 6 it's gone and the connection is made again.
- **go2rtc's controls** listen inside the container only. Links are given to it while it runs, so they aren't in its settings
  or in the list of programs.
