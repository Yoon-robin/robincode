// Updates for an installed RobinCode (robin 2026-11-09 "자동업데이트기능만들어줘":
// downloaded on its own, used from the next start). latest.json says the
// newest, and robincode-app-<version>.zip is RobinCode without Electron
// (19 MB; robincode-code-<version>.zip the same without the packages and
// fonts, 0.6 MB, for a copy that has them already). Where they are:
//   the server   robin's own copies (the zip from ai.yoonrobin.xyz): over
//                `ssh contabo` from /opt/stack/robincode-dist, which RobinCode
//                needs there anyway (the model, the GPU)
//   GitHub       the copy from GitHub (version.json github): the files of the
//                latest release of Yoon-robin/robincode, public, over HTTPS.
//                The release download addresses, not GitHub's API: that allows
//                60 requests an hour to an address without an account, which a
//                school's or a café's shared one can use up (2026-12-21)
// A new version goes to <home>\versions\<version>, which loader.cjs starts
// next time. One that needs another Electron: from the server it is only told
// (the whole zip has to come again); from GitHub its RobinCode-Setup.exe is
// downloaded and run when RobinCode starts again (main.cjs), which installs it
// over this one.
const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const DIST = process.env.ROBINCODE_UPDATE_DIST || "/opt/stack/robincode-dist"; // another folder: tests
const SSH = ["-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
// ROBINCODE_UPDATE_GITHUB: another releases address (tests)
const GITHUB = process.env.ROBINCODE_UPDATE_GITHUB || "https://github.com/Yoon-robin/robincode/releases";

const run = (cmd, args, timeout) => new Promise((done) => {
  execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 1e6 }, (err, out, errOut) => done({ ok: !err, out: String(out || ""), err: String(errOut || err?.message || "") }));
});
const sha256 = (file) => new Promise((done, fail) => {
  const h = createHash("sha256");
  createReadStream(file).on("data", (b) => h.update(b)).on("end", () => done(h.digest("hex"))).on("error", fail);
});
// a folder or file name right under versions\ (never "." or "..": a version
// ".." made <home>\versions\.. = <home> the folder to replace)
const safe = (v) => /^[0-9A-Za-z][\w.-]{0,79}$/.test(String(v || "")) && !String(v).includes("..");

// latest(): latest.json; get(file, to): one file of that release to `to`
function serverSource(host) {
  return {
    async latest() {
      const r = await run("ssh", [...SSH, host, `cat ${DIST}/latest.json`], 30000);
      if (!r.ok) throw new Error("서버에 닿지 않아요(ssh contabo)");
      return JSON.parse(r.out);
    },
    async get(file, to) {
      const got = await run("scp", ["-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", `${host}:${DIST}/${file}`, to], 15 * 60000);
      if (!got.ok) throw new Error(`새 버전을 받지 못했어요: ${got.err.trim().slice(0, 160)}`);
    },
  };
}
function githubSource(url = GITHUB) {
  const headers = { "User-Agent": "RobinCode" };
  let tag = ""; // a release's tag is its version (release-robincode.mjs)
  const open = async (address, ms) => {
    const r = await fetch(address, { headers, redirect: "follow", signal: AbortSignal.timeout(ms) });
    if (!r.ok || !r.body) throw new Error(`GitHub에서 받지 못했어요(${r.status})`);
    return r;
  };
  return {
    async latest() {
      let r;
      try { r = await open(`${url}/latest/download/latest.json`, 30000); }
      catch (e) { throw /\(404\)/.test(e.message) ? new Error("GitHub 릴리스에 latest.json이 없어요") : new Error("GitHub에 닿지 않아요"); }
      const latest = await r.json();
      tag = String(latest.version || "");
      return latest;
    },
    // from the release latest.json named (not "latest", which can move on meanwhile)
    async get(file, to) {
      await pipeline(Readable.fromWeb((await open(`${url}/download/${encodeURIComponent(tag)}/${encodeURIComponent(file)}`, 15 * 60000)).body), createWriteStream(to));
    },
  };
}

// what the code zip leaves out (release-robincode.mjs): the same in every
// version built on the same packages and fonts
const BASE = ["node_modules", "fonts"];
// file by file: fs.cpSync of a folder under a Korean name (바탕화면, a Korean
// user name) has ended Node without a word (release-robincode.mjs)
function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyTree(join(from, e.name), join(to, e.name));
    else if (e.isFile()) copyFileSync(join(from, e.name), join(to, e.name));
  }
}
// one file of the release (app or code of latest.json) from source, unpacked into tmp
async function unpack(source, file, zip, tmp) {
  await source.get(file.file, zip);
  if ((await sha256(zip)) !== file.sha256) { rmSync(zip, { force: true }); throw new Error("받은 파일이 깨졌어요(sha256이 달라요)"); }
  mkdirSync(tmp, { recursive: true });
  // tar.exe (Windows 10+) opens zip files
  const x = await run(join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", tmp], 5 * 60000);
  rmSync(zip, { force: true });
  if (!x.ok || !existsSync(join(tmp, "version.json")) || !existsSync(join(tmp, "desktop", "main.cjs"))) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`새 버전을 풀지 못했어요: ${x.err.trim().slice(0, 160)}`);
  }
}

// mine: { version, build, electron, github, base } of the running copy; here:
// its folder; home: settings folder; log(text); tell(state) for the window.
// Returns { check, state }.
function updater({ mine, here, home, log, tell, electron = process.versions.electron, source = mine.github ? githubSource() : serverSource(process.env.ROBINCODE_UPDATE_HOST || "contabo") }) {
  const versions = join(home, "versions");
  let state = { version: mine.version, github: !!mine.github, ready: null, shell: null, setup: null, checking: false, downloading: null, checkedAt: 0, error: null };
  const set = (change) => { state = { ...state, ...change }; tell(state); };
  let busy = false;

  async function check() {
    if (busy) return state;
    busy = true;
    set({ checking: true, error: null });
    try {
      const latest = await source.latest();
      if (!safe(latest.version) || !safe(latest.app?.file) || !/^[0-9a-f]{64}$/.test(latest.app?.sha256 || "")) throw new Error("latest.json이 이상해요");
      // up to date: what is left of older downloads and a setup that ran goes
      if (!(Number(latest.build) > Number(mine.build))) { set({ checking: false, checkedAt: Date.now() }); tidy(mine.version); return state; }
      // another Electron: this exe cannot run it. From GitHub its setup comes
      // and runs at the next start; from the server the whole zip has to come again
      if (latest.electron && latest.electron !== electron) {
        if (mine.github && safe(latest.setup?.file) && /^[0-9a-f]{64}$/.test(latest.setup?.sha256 || "")) {
          const exe = join(versions, latest.setup.file);
          if (!existsSync(exe) || (await sha256(exe)) !== latest.setup.sha256) {
            mkdirSync(versions, { recursive: true });
            set({ downloading: latest.version });
            log(`새 버전 ${latest.version}의 설치 파일을 받는 중이에요.\n`);
            const part = `${exe}.part`;
            await source.get(latest.setup.file, part);
            if ((await sha256(part)) !== latest.setup.sha256) { rmSync(part, { force: true }); throw new Error("받은 파일이 깨졌어요(sha256이 달라요)"); }
            renameSync(part, exe);
          }
          set({ checking: false, downloading: null, checkedAt: Date.now(), setup: { version: latest.version, file: exe } });
          return state;
        }
        set({ checking: false, checkedAt: Date.now(), shell: latest.version });
        log(`새 버전 ${latest.version}은 Electron ${latest.electron}이 필요해서 ai.yoonrobin.xyz에서 다시 받아야 해요.\n`);
        return state;
      }
      const to = join(versions, latest.version);
      if (existsSync(join(to, "bad"))) {
        // it was downloaded and did not start: not again (a newer one will come)
        set({ checking: false, checkedAt: Date.now(), error: `새 버전 ${latest.version}이 켜지지 않아서 쓰지 않아요` });
        return state;
      }
      if (!existsSync(join(to, "version.json"))) {
        mkdirSync(versions, { recursive: true });
        set({ downloading: latest.version });
        const zip = join(versions, `${latest.version}.zip.part`);
        const tmp = join(versions, `${latest.version}.tmp`);
        rmSync(tmp, { recursive: true, force: true });
        log(`새 버전 ${latest.version}을 받는 중이에요.\n`);
        // the code alone (latest.code, under 1 MB) when the packages and fonts
        // here are the ones it was built on (base): they are copied from here
        // instead of coming again in the whole zip (19 MB, 8 000 files)
        const code = latest.code;
        let done = false;
        if (here && code && safe(code.file) && /^[0-9a-f]{64}$/.test(code.sha256 || "") && code.base && code.base === mine.base
          && BASE.every((d) => existsSync(join(here, d)))) {
          try {
            await unpack(source, code, zip, tmp);
            for (const d of BASE) copyTree(join(here, d), join(tmp, d));
            done = true;
          } catch (e) {
            // the whole zip has all of it
            rmSync(tmp, { recursive: true, force: true });
            log(`새 버전 ${latest.version}의 코드만 받지 못해서 전부 받아요: ${e.message}\n`);
          }
        }
        if (!done) await unpack(source, latest.app, zip, tmp);
        // what came is the version latest.json named
        let inside = null;
        try { inside = JSON.parse(readFileSync(join(tmp, "version.json"), "utf8")); } catch { /* checked below */ }
        if (inside?.version !== latest.version || String(inside?.build) !== String(latest.build)) {
          rmSync(tmp, { recursive: true, force: true });
          throw new Error("받은 버전의 version.json이 latest.json과 달라요");
        }
        rmSync(to, { recursive: true, force: true });
        renameSync(tmp, to);
        log(`새 버전 ${latest.version}을 받아 뒀어요. 다음에 켤 때 바뀌어요.\n`);
      }
      set({ checking: false, downloading: null, checkedAt: Date.now(), ready: latest.version });
      tidy(latest.version);
    } catch (e) {
      log(`새 버전 확인: ${e.message}\n`);
      set({ checking: false, downloading: null, checkedAt: Date.now(), error: e.message });
    } finally {
      busy = false;
    }
    return state;
  }

  // only the running one and the newest stay (each is ~150 MB unpacked)
  function tidy(newest) {
    try {
      for (const v of readdirSync(versions)) {
        if (v === newest || v === mine.version) continue;
        rmSync(join(versions, v), { recursive: true, force: true });
      }
    } catch { /* nothing to tidy */ }
  }

  return { check, state: () => state };
}

// a downloaded version that did not start: loader.cjs skips it from now on
function markBad(dir, why) {
  try { writeFileSync(join(dir, "bad"), `${new Date().toISOString()} ${why}\n`); return true; } catch { return false; }
}

module.exports = { updater, markBad, githubSource };
