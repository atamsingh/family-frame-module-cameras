// Runs the setup script with a pretend Docker. Run it with: node --test
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "camera setup ")); // with a space, like people's folders have
after(() => rmSync(root, { recursive: true }));
const CODE = `https://frame.example/helpers/cameras/home#${"s".repeat(43)}`, OTHER = CODE.replaceAll("s".repeat(43), "t".repeat(43));

let n = 0;
/** A fresh folder with the script. `docker` is what the pretend one does with its arguments. */
function place({ docker = 'case "$*" in *logs*) echo "Connected to your frame.";; esac', settings } = {}) {
  const dir = join(root, String(++n)), bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(fileURLToPath(new URL("setup", import.meta.url)), join(dir, "setup"));
  const program = (name, text) => { writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`); chmodSync(join(bin, name), 0o755); };
  if (docker) program("docker", `echo "$*" >> "${dir}/asked"\n${docker}`);
  // The same address on any computer that runs these tests.
  program("uname", "echo Linux");
  program("ip", 'echo "1.1.1.1 via 192.168.1.1 dev eth0 src 192.168.1.20 uid 1000"');
  if (settings) { mkdirSync(join(dir, "settings")); writeFileSync(join(dir, "settings/settings.txt"), settings); }
  const file = join(dir, "settings/settings.txt");
  return {
    run(typed, path = `${bin}:/usr/bin:/bin`) {
      const r = spawnSync("/bin/sh", [join(dir, "setup")], { input: typed, encoding: "utf8", cwd: "/", env: { PATH: path, TRIES: "2", PAUSE: "0" } });
      return { ok: r.status === 0, said: r.stdout + r.stderr };
    },
    get settings() { return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l && !l.startsWith("#")) : null; },
    get asked() { return existsSync(join(dir, "asked")) ? readFileSync(join(dir, "asked"), "utf8") : ""; },
    bin,
  };
}

test("sets up with the address it found and the code, and never shows the code", () => {
  const p = place(), r = p.run(`\n${CODE}\n`);
  assert.ok(r.ok, r.said);
  assert.deepEqual(p.settings, [`code = ${CODE}`, "address = 192.168.1.20"]);
  assert.match(p.asked, /compose up -d --build --force-recreate/);
  assert.match(r.said, /\nConnected\. Now open Cameras[^\n]*\n\nGive this computer/);
  assert.ok(!r.said.includes("ssss"));
});

test("asks again until the address and the code can be right", () => {
  const p = place(), r = p.run(`my-computer\n192.168.1.900\n 192.168.1.33 \nhello\nhttp://localhost:4800/helpers/cameras/home#${"s".repeat(43)}\n${CODE.slice(0, 50)}\n  ${CODE} \r\n`);
  assert.ok(r.ok, r.said);
  assert.deepEqual(p.settings, [`code = ${CODE}`, "address = 192.168.1.33"]);
  assert.equal(r.said.match(/isn't an address/g).length, 2);
  assert.equal(r.said.match(/isn't the whole code/g).length, 2);
  assert.match(r.said, /runs on this computer/);
});

test("run again, it keeps the code or takes a new one, and notices another address", () => {
  const settings = `# mine\r\ncode = ${CODE}\r\naddress = 192.168.1.7\r\n`;
  const kept = place({ settings }), r = kept.run("\n\n");
  assert.ok(r.ok, r.said);
  assert.match(r.said, /was 192\.168\.1\.7\. Now it looks like 192\.168\.1\.20/);
  assert.deepEqual(kept.settings, [`code = ${CODE}`, "address = 192.168.1.20"]);
  const changed = place({ settings });
  assert.ok(changed.run(`\n${OTHER}\n`).ok);
  assert.equal(changed.settings[0], `code = ${OTHER}`);
});

test("stops with what to do, and changes nothing, when it can't go on", () => {
  const none = place({ docker: null });
  assert.match(none.run("", `${none.bin}:/bin:/usr/bin`).said, /needs Docker|Docker isn't running/);
  const off = place({ docker: '[ "$1" = info ] && exit 1; exit 0' });
  assert.match(off.run(`\n${CODE}\n`).said, /Docker isn't running/);
  const left = place(), gone = left.run("\n");
  assert.ok(!gone.ok && /Nothing was changed/.test(gone.said));
  for (const p of [none, off, left]) assert.equal(p.settings, null);
});

test("says so when it doesn't start or doesn't connect", () => {
  const start = place({ docker: 'case "$*" in *up*) echo "port is already allocated"; exit 1;; esac' }).run(`\n${CODE}\n`);
  assert.ok(!start.ok && /port is already allocated/.test(start.said) && /port 8555/.test(start.said));
  const wait = place({ docker: 'case "$*" in *logs*) echo "Not connected to your frame: This code was replaced.";; esac' }).run(`\n${CODE}\n`);
  assert.ok(!wait.ok && /This code was replaced/.test(wait.said) && /isn't connected yet/.test(wait.said));
});
