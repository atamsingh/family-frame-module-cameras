# Cameras for Family Frame

Your cameras at home on your wall, live, day and night. For any camera with an RTSP or RTSPS link, whoever made it.

![The full page, by day and at night](docs/page.png)

- **One camera** on a tile: swipe for the next, or always show the same one. Or **all of them** on one tile.
- **A full page** with every camera. Tap one to see it large.
- A red dot and the word **Live** mean the picture is live right now. If it stops, the screen says so and connects again.

## How it works

Your cameras can only be reached inside your home. Your frame is usually somewhere else, in the cloud. So one small program, **the
helper**, runs on a computer at home and passes the video on:

```
camera  →  helper, on a computer at home  →  your wall
                      ↑
        your frame only introduces the two
```

The video goes straight from the helper to the screen. It never passes through your frame's server, so it only plays on screens
that are at home too.

## Where do I run the helper?

On any computer that is **at home**, on the same network as your cameras and your wall, **always on**, and runs
[Docker](https://docs.docker.com/get-started/get-docker/):

| | |
|---|---|
| **A Mac or a Linux computer** you leave on, like a mini PC | The easiest: one command sets it up |
| **A NAS** that runs Docker | Fine. Set it up [by hand](#by-hand) |
| **A Raspberry Pi** 4 or 5 | Should do for cameras that send H.264. It may be too slow for H.265 ([why](#is-the-computer-fast-enough)). We haven't tried one |
| **Windows** with Docker Desktop | Should work, set up [by hand](#by-hand). We haven't tried it |

**Can't it run where my frame runs, like on Render?** No. Nothing out there can reach your cameras, and opening them to the internet
isn't safe. The video would also use up a free host's traffic within hours.

**What if that computer is off?** Then only the cameras stop, and the screen says so. The rest of your frame carries on, and the
cameras come back by themselves.

**Does it change anything on my network?** No. The helper calls your frame, so there's nothing to open in your router.

## Set it up

About ten minutes, once.

**1. Add the module.** On your frame: Settings, Modules, Add a module, and paste `atamsingh/family-frame-module-cameras`.

**2. Start the helper.** On the computer at home, install Docker and start it. Then open Terminal, paste this and press Enter:

```bash
curl -fsSL https://github.com/atamsingh/family-frame-module-cameras/archive/refs/heads/main.tar.gz | tar xz && sh family-frame-module-cameras-main/helper/setup
```

**3. Answer its two questions.**
- *This computer's address:* it usually finds it. Press Enter.
- *The connection code:* on the module's page on your frame, press **Make a connection code**, then **Copy**. Paste it in Terminal and
  press Enter. It doesn't show while you paste.

**4. When it says "Connected", add your cameras.** Open Cameras on your frame. Give each one a name and paste its link. You see the
picture right after you save.

That's all. The helper starts again with the computer, as long as Docker does. Leave the folder it made where it is.

**One more thing, so it keeps working:** give that computer a fixed address in your router. Look for "DHCP reservation", "static lease"
or "fixed IP".

### Where do I find a camera's link?

It looks like `rtsp://…` or `rtsps://…`. Look in the camera's app or manual under RTSP, ONVIF or "third-party". Many cameras have two:
use the smaller one as the link, and the bigger one as the larger picture.

For example, in **UniFi Protect**: open the camera's settings, then Advanced, and turn on RTSP for the qualities you want. Each gets a
link like `rtsps://192.168.1.1:7441/AbCdEfGh?enableSrtp`. Paste all of it. Menus move between versions, so look for "RTSP".

## When something's wrong

| It says | What to do |
|---|---|
| Set up your cameras | There's no helper yet. Follow the steps above |
| No cameras yet | The helper is there. Tap to add a camera |
| The camera helper isn't connected | Is that computer on, and is Docker running? `docker compose logs` in the `helper` folder says what's wrong. After making a new connection code, run the setup again |
| Cameras only work at home | The screen is somewhere else, or on another network, like the one for guests. At home, check that `address` in `settings.txt` is still this computer's address (or run the setup again), and that its firewall lets port 8555 in, TCP and UDP |
| This camera isn't answering | Is the camera on? Open it under the button at the top right to see more: a wrong password, an address where nothing answers, or a link that isn't known any more |
| This camera isn't sending a picture | It answers, but there's no video. Turn the camera off and on |
| The picture stopped | It's connecting again by itself, after a second at first and then with longer pauses. After ten minutes it tries every five minutes, or as soon as you touch the screen |
| This screen can't play more cameras at once | Small screens can only play a few videos. Tap one to watch it, or put fewer on the wall |
| This screen can't play this camera's video | Try the camera's other link, or set the camera to H.264 |
| This browser can't show live video | It has no WebRTC. Use a newer browser |
| Can't reach your frame | The screen has lost its connection. What's playing plays on |

The helper's log also says what it can't use in `settings.txt`, by line.

**Pictures take a few seconds to appear?** The helper is turning H.265 into H.264, and waits for the camera's next whole picture. A
shorter keyframe interval in the camera's settings, like one or two seconds, makes it faster.

### Is the computer fast enough?

Many cameras send H.265, which not every screen can play. Then the helper turns it into H.264, only while someone's watching. On a
recent Mac, four cameras of 640×360 took about a third of one processor core. Cameras that send H.264 cost next to nothing, so set
yours to that if the computer is a small one. It also makes pictures appear faster.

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

When your frame says there's an update, press Update on the module's page. Then run the command from step 2 again in the same place, and
press Enter at both questions. Your code and your cameras stay.

## Remove it

Remove the module in Settings. On the computer, run `docker compose down -v` in the `helper` folder. The `-v` deletes your cameras and
their links too.

## By hand

For a NAS, Windows, or when you'd rather not run a script.

Download this repo (on GitHub: Code, Download ZIP). In `helper/settings`, copy `settings.example.txt` to `settings.txt` and fill in
its two lines:

```
code = https://your-frame.example/helpers/cameras/home#…
address = 192.168.1.20
```

`code` is the connection code, and `address` is that computer's own address at home. Then, in the `helper` folder:

```bash
docker compose up -d --build
```

`docker compose logs` should end with "Connected to your frame".

---

Making something with this, or moving a list of cameras? See [DEVELOPERS.md](DEVELOPERS.md).
