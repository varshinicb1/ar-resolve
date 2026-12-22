import { DurableObject } from "cloudflare:workers";
const COOKIE = "dfx_demo_gate";
const ENV = { AR_ENV: "synthetic", AR_SIM_PAYER_ALWAYS_OPEN: "1", PORT: "8080" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
async function same(a, b) { const x = await sha(a), y = await sha(b); let d = 0; for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i); return d === 0; }
const token = (pw) => sha("denyfix-demo-gate:v1:" + pw);
function cookieOf(h, n) { for (const p of (h || "").split(";")) { const i = p.indexOf("="); if (i > 0 && p.slice(0, i).trim() === n) return p.slice(i + 1).trim(); } return null; }
function page(status, msg) {
  const html = "<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>DenyFix for Oryx</title><style>" +
    "body{font:16px/1.5 Inter,system-ui,sans-serif;background:linear-gradient(180deg,#05091A,#0C1537);color:#fff;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}" +
    "form{max-width:380px;width:100%}h1{font-size:48px;letter-spacing:-.02em;margin:0 0 8px}p{margin:0 0 28px;color:#96A6CD}" +
    "input{width:100%;box-sizing:border-box;padding:14px 16px;border:1px solid rgba(150,166,205,.35);border-radius:14px;background:transparent;color:#fff;font:inherit;margin-bottom:12px}" +
    "input:focus{outline:none;border-color:#4E9FFF;box-shadow:0 0 24px rgba(78,159,255,.35)}button{width:100%;padding:14px;border:0;border-radius:14px;background:#4E9FFF;color:#05091A;font-weight:600;font-size:16px;cursor:pointer}.err{color:#ff8a8a}</style></head><body>" +
    "<form method=post action=/__demo/login><h1>DenyFix.</h1><p" + (msg ? " class=err" : "") + ">" + (msg || "Invented claims only. Enter the demo password.") + "</p>" +
    "<input type=password name=password autocomplete=current-password autofocus required aria-label=Password><button type=submit>Open the demo</button></form></body></html>";
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
export class DenyFixContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container && ctx.container.running) ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(1800000));
  }
  async ready() {
    const c = this.ctx.container;
    if (!c.running) c.start({ env: ENV, enableInternet: false });
    await c.setInactivityTimeout(1800000);
    const port = c.getTcpPort(8080);
    let last;
    for (let i = 0; i < 150; i++) {
      try { const r = await port.fetch("http://container/healthz", { signal: AbortSignal.timeout(2000) }); if (r.body) await r.body.cancel(); if (r.ok) return; last = new Error("health " + r.status); }
      catch (e) { last = e; }
      await sleep(400);
    }
    throw new Error("Container did not become ready", { cause: last });
  }
  async fetch(request) {
    if (!this.starting) this.starting = this.ready().finally(() => { this.starting = undefined; });
    await this.starting;
    const url = new URL(request.url);
    url.protocol = "http:"; url.host = "container";
    const fwd = new Request(url, request);
    fwd.headers.delete("host");
    return this.ctx.container.getTcpPort(8080).fetch(fwd);
  }
}
export default {
  async fetch(request, env) {
    const pw = env.DEMO_PASSWORD;
    if (!pw || pw.length < 12) return new Response("Demo is locked.", { status: 503 });
    const url = new URL(request.url);
    if (url.pathname === "/__demo/login" && request.method === "POST") {
      const form = await request.formData().catch(() => null);
      if (!(await same(String((form && form.get("password")) || ""), pw))) return page(401, "Wrong password.");
      return new Response(null, { status: 303, headers: { location: "/#/denyfix", "set-cookie": COOKIE + "=" + (await token(pw)) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800", "cache-control": "no-store" } });
    }
    const got = cookieOf(request.headers.get("cookie"), COOKIE);
    if (!got || !(await same(got, await token(pw)))) {
      if (url.pathname.startsWith("/api/")) return Response.json({ error: { code: "demo_locked", message: "Password required." } }, { status: 401 });
      return page(401, "");
    }
    return env.DENYFIX.get(env.DENYFIX.idFromName("demo")).fetch(request);
  },
};
