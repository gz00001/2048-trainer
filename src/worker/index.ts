/**
 * Worker entry: static dashboard assets are served by Cloudflare directly (free
 * and unmetered); only /api/* runs this code. Champion weight chunks are
 * immutable per generation, so they are cached at the edge and in browsers.
 */
import type { Env } from "./trainer.ts";

export { Trainer } from "./trainer.ts";

function trainer(env: Env) {
  return env.TRAINER.get(env.TRAINER.idFromName("main"));
}

async function cached(req: Request, ctx: ExecutionContext, ttl: number, load: () => Promise<Response>): Promise<Response> {
  const cache = caches.default;
  const key = new Request(new URL(req.url).toString(), { method: "GET" });
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = await load();
  if (res.ok) {
    const copy = new Response(res.body, res);
    copy.headers.set("cache-control", ttl >= 86400 ? "public, max-age=31536000, immutable" : `public, max-age=${ttl}`);
    ctx.waitUntil(cache.put(key, copy.clone()));
    return copy;
  }
  return res;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);

    if (url.pathname.startsWith("/api/admin/")) {
      // Reset wipes everything, so it takes its own secret, not the admin password.
      const token = url.pathname === "/api/admin/reset" ? env.RESET_TOKEN : env.ADMIN_TOKEN;
      const auth = req.headers.get("authorization") ?? "";
      if (!token || auth !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
      if (req.method !== "POST") return new Response("POST only", { status: 405 });
      return trainer(env).fetch(req);
    }
    if (req.method !== "GET") return new Response("GET only", { status: 405 });

    if (/^\/api\/weights\/\d+\/\d+$/.test(url.pathname)) {
      return cached(req, ctx, 86400 * 365, () => trainer(env).fetch(req));
    }
    // Short edge caching keeps a busy dashboard from multiplying Durable Object requests.
    if (url.pathname === "/api/status") return cached(req, ctx, 10, () => trainer(env).fetch(req));
    if (url.pathname === "/api/history" || url.pathname === "/api/weights/manifest") {
      return cached(req, ctx, 60, () => trainer(env).fetch(req));
    }
    return new Response("not found", { status: 404 });
  },

  /** Watchdog: make sure the training alarm is scheduled. */
  async scheduled(_ctrl: ScheduledController, env: Env): Promise<void> {
    await trainer(env).fetch("https://trainer/api/kick");
  },
} satisfies ExportedHandler<Env>;
