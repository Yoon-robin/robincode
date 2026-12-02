// RobinCode: the folder as it was before a turn's commands (B-424).
// Going back in a conversation could put back only the files edit / write
// changed (server.mjs, the shelf); what a command did (npm, a script, mv, rm)
// stayed. Before the first command after each of robin's messages the folder is
// kept in a hidden git of its own (its git dir next to the conversation, never
// the folder's own .git), and going back can put the folder as it was then.
//
// Only what the folder's .gitignore keeps is kept and put back: ignored files,
// the usual heavy folders (EXCLUDE) and files over BIG are never touched. Bytes
// are kept as they are (no line-ending, LFS or encoding filters: ATTRIBUTES).
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BIG = 8e6; // one file over this is left out (and never put back)
export const MAX_FILES = 20000; // a folder with more files to look at is not kept
export const MAX_BYTES = 300e6; // nor one whose files to keep add up to more
const EXCLUDE = ["node_modules/", ".venv/", "venv/", "__pycache__/", ".cache/", ".next/", ".robincode-out/"];
const ATTRIBUTES = "* -text -filter -ident -working-tree-encoding\n";
const WHO = { GIT_AUTHOR_NAME: "RobinCode", GIT_AUTHOR_EMAIL: "robincode@localhost", GIT_COMMITTER_NAME: "RobinCode", GIT_COMMITTER_EMAIL: "robincode@localhost" };
const REF = "refs/heads/snaps";
export const isCommit = (s) => typeof s === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(s);

// git on the hidden git dir and the folder; resolves { code, out } (out as a Buffer)
function git(dir, work, args, { input, timeout = 20000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn("git", ["--git-dir", dir, "--work-tree", work, "--literal-pathspecs", ...args], {
      env: { ...process.env, ...WHO, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }, windowsHide: true,
    });
    const out = [];
    let err = "";
    const timer = setTimeout(() => p.kill(), timeout);
    p.stdout.on("data", (b) => out.push(b));
    p.stderr.on("data", (b) => { err += b; });
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: Buffer.alloc(0), err: e.message }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out: Buffer.concat(out), err }); });
    p.stdin.on("error", () => { /* git ended first */ });
    p.stdin.end(input ?? "");
  });
}
const must = async (dir, work, args, opts) => {
  const r = await git(dir, work, args, opts);
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${(r.err || "").trim().split("\n").pop() || `끝 코드 ${r.code}`}`);
  return r.out;
};
const nulList = (buf) => buf.toString("utf8").split("\0").filter(Boolean);
// a name for info/exclude that means only that path ("/a[1].txt" would be a pattern)
const literal = (p) => `/${p.replace(/[\\*?[\]!#]/g, (c) => `\\${c}`)}`;

async function ready(dir, work) {
  if (existsSync(join(dir, "HEAD"))) return;
  mkdirSync(dir, { recursive: true });
  await must(dir, work, ["init", "-q"]);
  for (const [k, v] of [["core.autocrlf", "false"], ["core.safecrlf", "false"], ["core.longpaths", "true"], ["core.fsmonitor", "false"],
    ["gc.auto", "0"], ["core.quotepath", "false"]]) await must(dir, work, ["config", k, v]);
  mkdirSync(join(dir, "info"), { recursive: true });
  writeFileSync(join(dir, "info", "attributes"), ATTRIBUTES);
  writeFileSync(join(dir, "info", "exclude"), `${EXCLUDE.join("\n")}\n`);
}

// keep the folder as it is now: { commit } or { off: why (said to robin) }
export async function take(dir, work) {
  try {
    if (!statSync(work).isDirectory()) return { off: "폴더가 없어요" };
    await ready(dir, work);
    // what add would look at: new files and changed kept ones
    const look = await git(dir, work, ["ls-files", "-z", "-o", "-m", "--exclude-standard"], { timeout: 30000 });
    if (look.code !== 0) return { off: look.code === -1 && /ENOENT/.test(look.err) ? "git이 없어요" : "폴더를 읽지 못했어요" };
    const names = [...new Set(nulList(look.out))];
    if (names.length > MAX_FILES) return { off: `파일이 너무 많아요(${names.length}개)` };
    let bytes = 0;
    const big = [];
    for (const n of names) {
      let size = 0;
      try { size = statSync(join(work, n)).size; } catch { continue; }
      if (size > BIG) big.push(n);
      else bytes += size;
    }
    if (bytes > MAX_BYTES) return { off: `파일이 너무 커요(${Math.round(bytes / 1e6)}MB)` };
    // a big file not kept yet is left out for good; one already kept stays kept
    const known = new Set(nulList(await must(dir, work, ["ls-files", "-z"])));
    const leave = big.filter((n) => !known.has(n));
    if (leave.length) appendFileSync(join(dir, "info", "exclude"), leave.map(literal).join("\n") + "\n");
    await must(dir, work, ["add", "-A", "--ignore-errors", "."], { timeout: 60000 }).catch(async (e) => {
      // a file that could not be read (in use) is left as it was kept
      if (!/unable to|failed to|error:/i.test(e.message)) throw e;
    });
    const tree = (await must(dir, work, ["write-tree"])).toString().trim();
    const head = await git(dir, work, ["rev-parse", "-q", "--verify", REF]);
    const parent = head.code === 0 ? ["-p", head.out.toString().trim()] : [];
    const commit = (await must(dir, work, ["commit-tree", "--no-gpg-sign", tree, ...parent, "-m", "robincode"])).toString().trim();
    await must(dir, work, ["update-ref", REF, commit]);
    return { commit };
  } catch (e) {
    return { off: e.message };
  }
}

// what differs between two kept states: [{ path, state: "added" | "deleted" | "changed" }]
// (added: in `to` only). Another git folder inside (a gitlink) is not a file and is left out
export async function differ(dir, work, from, to) {
  const out = nulList(await must(dir, work, ["diff-tree", "-r", "-z", "--no-renames", from, to]));
  const list = [];
  for (let i = 0; i + 1 < out.length; i += 2) {
    const [a, b, , , s] = out[i].slice(1).split(" ");
    if (a === "160000" || b === "160000") continue;
    list.push({ path: out[i + 1], state: s === "A" ? "added" : s === "D" ? "deleted" : "changed" });
  }
  return list;
}

// put the folder back as `to` kept it. What is there now is kept first, so it
// can be put back too (`undo`). Files the folder had then are written back,
// files made since are taken away; ignored ones are never looked at.
// { undo, done: [path], left: [{ path, why }] } or { off }
export async function restore(dir, work, to) {
  if (!isCommit(to)) return { off: "그런 상태가 없어요" };
  const now = await take(dir, work);
  if (!now.commit) return now;
  const out = { undo: now.commit, done: [], left: [] };
  const list = await differ(dir, work, to, now.commit);
  const back = list.filter((x) => x.state !== "added").map((x) => x.path);
  if (back.length) {
    const r = await git(dir, work, ["checkout", "-q", to, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: back.join("\0") + "\0", timeout: 60000 });
    if (r.code !== 0) {
      // one by one, so one file in use does not keep back the rest
      for (const p of back) {
        const one = await git(dir, work, ["checkout", "-q", to, "--", p]);
        if (one.code === 0) out.done.push(p);
        else out.left.push({ path: p, why: (one.err || "").trim().split("\n").pop() || "쓰지 못했어요" });
      }
    } else out.done.push(...back);
  }
  for (const x of list.filter((y) => y.state === "added")) {
    try { unlinkSync(join(work, x.path)); out.done.push(x.path); } catch (e) {
      if (e.code === "ENOENT") out.done.push(x.path);
      else out.left.push({ path: x.path, why: e.message });
    }
  }
  return out;
}
