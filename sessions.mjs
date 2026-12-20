// The conversation list. Pi's SessionManager.listAll reads every conversation
// file through on each call, and the window asks for the list at every turn's
// start and end: 300 files of 1 MB took 0.75 s each time (2026-12-21). Here a
// file whose size and time are as before keeps what was read last time.
//
// readInfo is Pi 1.5's buildSessionInfo (core/session-manager.js, not
// exported), line for line in what it gives back;
// test/robincode-sessions.test.mjs holds it to listAll on the same files.
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const textOf = (message) => (typeof message.content === "string" ? message.content
  : message.content.filter((block) => block.type === "text").map((block) => block.text).join(" "));
// (an entry without a message throws here, and the file is left out, as in Pi)
const hasContent = (message) => typeof message.role === "string" && "content" in message;

async function readInfo(path, st) {
  try {
    let header = null;
    let name;
    let count = 0;
    let first = "";
    let last;
    const texts = [];
    const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry) continue;
      if (!header) {
        if (entry.type !== "session") return null;
        header = entry;
        continue;
      }
      if (entry.type === "session_info") name = entry.name?.trim() || undefined;
      if (entry.type !== "message") continue;
      count++;
      const message = entry.message;
      if (!hasContent(message) || (message.role !== "user" && message.role !== "assistant")) continue;
      const at = typeof message.timestamp === "number" ? message.timestamp : new Date(entry.timestamp).getTime();
      if (!Number.isNaN(at)) last = Math.max(last ?? 0, at);
      const text = textOf(message);
      if (!text) continue;
      texts.push(text);
      if (!first && message.role === "user") first = text;
    }
    if (!header) return null;
    const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
    return {
      path, id: header.id, cwd: typeof header.cwd === "string" ? header.cwd : "", name, parentSessionPath: header.parentSession,
      created: new Date(header.timestamp),
      modified: typeof last === "number" && last > 0 ? new Date(last) : !Number.isNaN(headerTime) ? new Date(headerTime) : st.mtime,
      messageCount: count, firstMessage: first || "(no messages)", allMessagesText: texts.join(" "),
    };
  } catch {
    return null;
  }
}

// sessionList(dir): every conversation in dir, as listAll gives them (newest first)
export function sessionLister() {
  const known = new Map(); // path -> { size, mtimeMs, info }
  return async function sessionList(dir) {
    let names;
    // (in Pi's order before the sort: the same time keeps the same place)
    try { names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl")).sort((a, b) => b.localeCompare(a)); } catch { known.clear(); return []; }
    const paths = names.map((n) => join(dir, n));
    for (const p of known.keys()) if (!paths.includes(p)) known.delete(p);
    const infos = new Array(paths.length);
    let next = 0;
    // ten files read at a time, as Pi does
    const worker = async () => {
      while (next < paths.length) {
        const i = next++;
        const p = paths[i];
        let st;
        try { st = await stat(p); } catch { known.delete(p); continue; }
        const had = known.get(p);
        if (had && had.size === st.size && had.mtimeMs === st.mtimeMs) { infos[i] = had.info; continue; }
        const info = await readInfo(p, st);
        known.set(p, { size: st.size, mtimeMs: st.mtimeMs, info });
        infos[i] = info;
      }
    };
    await Promise.all(Array.from({ length: Math.min(10, paths.length) }, worker));
    return infos.filter(Boolean).sort((a, b) => b.modified.getTime() - a.modified.getTime());
  };
}
