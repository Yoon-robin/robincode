// Remote control, the PC's end (server/code-remote.mjs on RobinAI is the
// other): while it is on, one long poll waits at RobinAI for what a browser
// at ai.yoonrobin.xyz/code/<pc>/ asks; each request is asked of this
// RobinCode's own server, as the window asks it, and its answer goes back in
// parts (an event stream for as long as the browser reads it).
//
// grant(force): a Robin access token for RobinAI, or null (not signed in);
// onLink(linked): whether RobinAI has us now.

const PULL = "/api/robincode/remote/pull";
const PUSH = "/api/robincode/remote/push";
const PASS = ["content-type", "cache-control", "content-disposition", "location"];
const sleep = (ms, signal) => new Promise((done) => {
  const t = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true });
});

export function startRemote({ origin, pc, name, version, local, localToken, grant, onLink = () => {}, log = () => {} }) {
  const stopper = new AbortController();
  const live = new Map(); // request id -> its AbortController
  const out = [];          // parts not yet sent: { id, status?, headers?, buf?, end? }
  let pushing = false;
  let token = "";
  let linked = false;
  const link = (on) => { if (on !== linked) { linked = on; onLink(on); } };

  const post = (path, body, ms) => fetch(origin + path, {
    method: "POST", redirect: "error",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.any([stopper.signal, AbortSignal.timeout(ms)]),
  });

  // the parts in order, one push at a time; what comes meanwhile goes in the next
  // (a stream's many small parts become one)
  async function flush() {
    if (pushing) return;
    pushing = true;
    try {
      while (out.length && !stopper.signal.aborted) {
        const batch = [];
        for (const m of out.splice(0)) {
          const last = batch[batch.length - 1];
          if (last && last.id === m.id && !last.end && m.status == null && m.buf) last.buf = Buffer.concat([last.buf || Buffer.alloc(0), m.buf]);
          else if (last && last.id === m.id && !last.end && m.status == null && m.end) last.end = true;
          else batch.push({ ...m });
        }
        const wire = batch.map(({ buf, ...m }) => (buf?.length ? { ...m, body: buf.toString("base64") } : m));
        let r = null;
        for (let i = 0; i < 3 && !r && !stopper.signal.aborted; i++) {
          r = await post(PUSH, { pc, out: wire }, 60000).catch(() => null);
          if (r && !r.ok) { await r.body?.cancel().catch(() => {}); r = null; }
          if (!r) await sleep(1000 * (i + 1), stopper.signal);
        }
        // could not be sent: those requests cannot be finished either
        if (!r) { for (const m of batch) live.get(m.id)?.abort(); continue; }
        const { gone = [] } = await r.json().catch(() => ({}));
        for (const id of gone) live.get(id)?.abort();
      }
    } finally {
      pushing = false;
    }
  }
  const send = (m) => { out.push(m); flush(); };

  async function serve(m) {
    if (m.cancel) { live.get(m.id)?.abort(); return; }
    if (typeof m.id !== "string" || typeof m.path !== "string" || !m.path.startsWith("/") || m.path.startsWith("//")) return;
    const ac = new AbortController();
    live.set(m.id, ac);
    let started = false;
    try {
      const r = await fetch(local + m.path, {
        method: m.method === "POST" ? "POST" : "GET",
        headers: { ...(typeof m.headers?.["content-type"] === "string" ? { "content-type": m.headers["content-type"] } : {}), "x-robincode-token": localToken, "x-robincode": localToken, "x-robincode-remote": "1" },
        body: m.method === "POST" && m.body ? Buffer.from(m.body, "base64") : undefined,
        redirect: "manual", signal: AbortSignal.any([ac.signal, stopper.signal]),
      });
      const headers = {};
      for (const k of PASS) { const v = r.headers.get(k); if (v) headers[k] = v; }
      if (/^text\/event-stream/.test(headers["content-type"] || "")) {
        send({ id: m.id, status: r.status, headers });
        started = true;
        for await (const chunk of r.body) send({ id: m.id, buf: Buffer.from(chunk) });
        send({ id: m.id, end: true });
      } else {
        const buf = Buffer.from(await r.arrayBuffer());
        send({ id: m.id, status: r.status, headers, buf, end: true });
      }
    } catch {
      if (started || ac.signal.aborted) send({ id: m.id, end: true });
      else send({ id: m.id, status: 502, headers: { "content-type": "application/json; charset=utf-8" }, buf: Buffer.from(JSON.stringify({ error: "RobinCode가 답하지 못했어요." })), end: true });
    } finally {
      live.delete(m.id);
    }
  }

  (async () => {
    let wait = 1000;
    let force = false;
    while (!stopper.signal.aborted) {
      token = await grant(force).catch(() => null);
      force = false;
      if (stopper.signal.aborted) break;
      if (!token) { link(false); await sleep(30000, stopper.signal); continue; }
      try {
        const r = await post(PULL, { pc, name, version }, 40000);
        if (r.status === 401) { await r.body?.cancel().catch(() => {}); force = true; link(false); await sleep(wait, stopper.signal); wait = Math.min(wait * 2, 60000); continue; }
        if (r.status === 403) { await r.body?.cancel().catch(() => {}); link(false); log("원격 제어: 이 계정에는 RobinCode 사용 권한이 없어요."); await sleep(300000, stopper.signal); continue; }
        if (!r.ok) throw new Error(String(r.status));
        const { in: items = [] } = await r.json();
        link(true);
        wait = 1000;
        for (const m of items) serve(m);
      } catch {
        if (stopper.signal.aborted) break;
        link(false);
        await sleep(wait, stopper.signal);
        wait = Math.min(wait * 2, 30000);
      }
    }
  })();

  return {
    // off: RobinAI forgets this PC now (not a minute later), and its pages end
    async stop() {
      stopper.abort();
      for (const ac of live.values()) ac.abort();
      link(false);
      if (token) await fetch(origin + PULL, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ pc, off: true }),
      }).catch(() => {});
    },
  };
}
