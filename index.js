// Sonic 2 web multiplayer: signaling + lobby on Cloudflare Workers / Durable Objects.
//
// Game traffic never touches Cloudflare: the two players connect browser-to-browser over WebRTC. This Worker only
//   * hands out room codes and relays the WebRTC handshake (a handful of tiny messages per match),
//   * keeps the public room list for the lobby,
//   * (optionally) mints Cloudflare TURN credentials for players whose NATs can't connect directly.
// That keeps it inside Cloudflare's free tier for a very large number of matches.
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 2; // Sonic 2 VS mode is one host + one guest
const ROOM_TTL_MS = 90_000; // a public room disappears from the list if its host stops sending heartbeats
const MAX_MSG = 8 * 1024;

const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
const rand32 = () => crypto.getRandomValues(new Uint32Array(1))[0];
const cleanName = (s) =>
  String(s || "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .trim()
    .slice(0, 24);

function allowedOrigin(req, env) {
  const origin = req.headers.get("Origin");
  const list = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!list.length) return origin || "*"; // not configured yet: allow everything (set ALLOWED_ORIGINS before going public)
  if (!origin) return null;
  if (list.includes(origin)) return origin;
  if (env.ALLOW_LOCALHOST === "1" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

function json(data, status, cors, extra = {}) {
  const h = new Headers({ "content-type": "application/json", "cache-control": "no-store", ...extra });
  if (cors) {
    h.set("access-control-allow-origin", cors);
    h.set("vary", "Origin");
  }
  return new Response(JSON.stringify(data), { status, headers: h });
}

let turnCache = null;
async function iceServers(env) {
  const stun = { urls: ["stun:stun.cloudflare.com:3478"] };
  if (!env.TURN_KEY_ID || !env.TURN_API_TOKEN) return [stun, { urls: ["stun:stun.l.google.com:19302"] }];
  if (turnCache && turnCache.exp > Date.now()) return turnCache.servers;
  try {
    const r = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${env.TURN_API_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ ttl: 86400 }),
      }
    );
    if (r.ok) {
      const j = await r.json();
      // the API has returned both an array and a single object over time; browsers need an array
      const servers = Array.isArray(j.iceServers) ? j.iceServers : j.iceServers ? [j.iceServers] : [];
      if (servers.length) {
        turnCache = { exp: Date.now() + 6 * 3600_000, servers };
        return servers;
      }
    }
  } catch {}
  return [stun];
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // allow mounting the Worker at yoursite.com/mp/*
    let path = url.pathname.replace(/^\/mp(?=\/|$)/, "") || "/";
    const cors = allowedOrigin(req, env);

    if (req.method === "OPTIONS") {
      if (!cors) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": cors,
          "access-control-allow-methods": "GET, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400",
          vary: "Origin",
        },
      });
    }

    if (path === "/health") return json({ ok: true }, 200, cors);
    if (!cors) return new Response("forbidden origin", { status: 403 });

    const dir = env.DIRECTORY.get(env.DIRECTORY.idFromName("main"));

    if (path === "/api/rooms" && req.method === "GET") {
      // one shared copy at the edge for a few seconds, so lots of people browsing the lobby cost ~nothing
      const cache = caches.default;
      const key = new Request(`${url.origin}/__rooms_cache`);
      let hit = await cache.match(key);
      if (!hit) {
        const rooms = await dir.list();
        hit = new Response(JSON.stringify({ rooms, now: Date.now() }), {
          headers: { "content-type": "application/json", "cache-control": "public, max-age=4" },
        });
        await cache.put(key, hit.clone());
      }
      const h = new Headers(hit.headers);
      h.set("access-control-allow-origin", cors);
      h.set("vary", "Origin");
      return new Response(hit.body, { status: 200, headers: h });
    }

    if (path === "/api/ice" && req.method === "GET") {
      return json({ iceServers: await iceServers(env) }, 200, cors);
    }

    if (req.headers.get("Upgrade") !== "websocket") return new Response("not found", { status: 404 });

    if (path === "/ws/host") {
      const mask = Number(url.searchParams.get("mask")) >>> 0;
      const bits = Number(url.searchParams.get("bits")) >>> 0;
      const name = cleanName(url.searchParams.get("name")) || "Player";
      const pub = url.searchParams.get("pub") === "1" ? "1" : "0";
      const rname = cleanName(url.searchParams.get("rname"));
      // the engine asks for codes of a certain shape: (random & ~mask) | bits  (the bits carry the match settings)
      for (let i = 0; i < 8; i++) {
        const code = (((rand32() & ~mask) | bits) >>> 0) || 0;
        if (!code) continue;
        const stub = env.ROOM.get(env.ROOM.idFromName(hex(code)));
        const inner = new URL(req.url);
        inner.pathname = "/host";
        inner.search = `?code=${hex(code)}&name=${encodeURIComponent(name)}&rname=${encodeURIComponent(rname)}&pub=${pub}`;
        const res = await stub.fetch(new Request(inner, req));
        if (res.status !== 409) return res;
      }
      return new Response("busy", { status: 503 });
    }

    const m = path.match(/^\/ws\/join\/([0-9A-Fa-f]{1,8})$/);
    if (m) {
      const code = hex(parseInt(m[1], 16));
      const inner = new URL(req.url);
      inner.pathname = "/join";
      inner.search = `?code=${code}`;
      // unknown codes are answered from the directory so random guessing never wakes up (or creates) a room object
      if (!(await dir.has(code))) {
        const pair = new WebSocketPair();
        pair[1].accept();
        pair[1].send(JSON.stringify({ t: "error", reason: "no_room" }));
        pair[1].close(4404, "no_room");
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      const stub = env.ROOM.get(env.ROOM.idFromName(code));
      return stub.fetch(new Request(inner, req));
    }
    return new Response("not found", { status: 404 });
  },
};

// ---------------------------------------------------------------------------------------------------------------
// One Room object per room code. Holds at most one host and one guest WebSocket and relays their WebRTC signaling.
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // answered by the runtime without waking the object, so idle rooms cost nothing
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  peers() {
    let host = null,
      guest = null;
    for (const ws of this.ctx.getWebSockets()) {
      const tag = this.ctx.getTags(ws)[0];
      if (tag === "host") host = ws;
      else if (tag === "guest") guest = ws;
    }
    return { host, guest };
  }

  dir() {
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("main"));
  }

  // what the lobby may see: private rooms are stored (so the code can be checked) but never listed
  entry(meta, players) {
    if (!meta.pub) return { code: meta.code, name: "", host: "", players, hidden: true };
    return { code: meta.code, name: meta.rname || `${meta.name}'s room`, host: meta.name, players, hidden: false };
  }

  async fetch(req) {
    const url = new URL(req.url);
    const code = url.searchParams.get("code");
    const { host, guest } = this.peers();
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    if (url.pathname === "/host") {
      if (host) return new Response("taken", { status: 409 });
      const name = cleanName(url.searchParams.get("name")) || "Player";
      const rname = cleanName(url.searchParams.get("rname"));
      const pub = url.searchParams.get("pub") === "1";
      const meta = { code, name, rname, pub };
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment(meta);
      server.send(JSON.stringify({ t: "hello", role: "host", code }));
      await this.dir().upsert(this.entry(meta, 1));
      return new Response(null, { status: 101, webSocket: client });
    }

    // guest
    this.ctx.acceptWebSocket(server, ["guest"]);
    if (!host) {
      server.send(JSON.stringify({ t: "error", reason: "no_room" }));
      server.close(4404, "no_room");
    } else if (guest) {
      server.send(JSON.stringify({ t: "error", reason: "full" }));
      server.close(4409, "full");
    } else {
      const meta = host.deserializeAttachment() || {};
      server.send(JSON.stringify({ t: "hello", role: "guest", code, hostName: meta.pub ? meta.rname || meta.name || "" : "" }));
      host.send(JSON.stringify({ t: "peer-joined" }));
      await this.dir().upsert(this.entry({ ...meta, code }, 2));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > MAX_MSG) return;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const tag = this.ctx.getTags(ws)[0];
    const { host, guest } = this.peers();
    const other = tag === "host" ? guest : host;

    if (msg.t === "sig") {
      if (other && msg.d && typeof msg.d === "object") other.send(JSON.stringify({ t: "sig", d: msg.d }));
    } else if (msg.t === "hb" && tag === "host") {
      const meta = ws.deserializeAttachment() || {};
      if (typeof msg.name === "string") meta.name = cleanName(msg.name) || meta.name;
      if (typeof msg.rname === "string") meta.rname = cleanName(msg.rname);
      if (typeof msg.pub === "boolean") meta.pub = msg.pub;
      ws.serializeAttachment(meta);
      await this.dir().upsert(this.entry(meta, guest ? 2 : 1));
    }
  }

  async webSocketClose(ws, code, reason) {
    await this.gone(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, reason);
    } catch {}
  }
  async webSocketError(ws) {
    await this.gone(ws);
  }

  async gone(ws) {
    const tag = this.ctx.getTags(ws)[0];
    const { host, guest } = this.peers();
    if (tag === "host") {
      const meta = ws.deserializeAttachment() || {};
      if (meta.code) await this.dir().remove(meta.code);
      if (guest && guest !== ws) {
        try {
          guest.send(JSON.stringify({ t: "host-left" }));
          guest.close(4000, "host-left");
        } catch {}
      }
    } else if (tag === "guest" && host) {
      const meta = host.deserializeAttachment() || {};
      try {
        host.send(JSON.stringify({ t: "peer-left" }));
      } catch {}
      if (meta.code) await this.dir().upsert(this.entry(meta, 1));
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Directory: every live room (so unknown codes are rejected cheaply) and which of them are public.
export class Directory extends DurableObject {
  async upsert(room) {
    await this.ctx.storage.put("r:" + room.code, { ...room, ts: Date.now() });
  }
  async remove(code) {
    await this.ctx.storage.delete("r:" + code);
  }
  async has(code) {
    const r = await this.ctx.storage.get("r:" + code);
    return !!r && Date.now() - r.ts < ROOM_TTL_MS;
  }
  async list() {
    const all = await this.ctx.storage.list({ prefix: "r:" });
    const now = Date.now();
    const out = [];
    const stale = [];
    for (const [k, r] of all) {
      if (now - r.ts > ROOM_TTL_MS) stale.push(k);
      else if (!r.hidden) out.push({ code: r.code, name: r.name, host: r.host || "", players: r.players, max: MAX_PLAYERS, age: Math.round((now - r.ts) / 1000) });
    }
    if (stale.length) await this.ctx.storage.delete(stale);
    out.sort((a, b) => a.players - b.players || a.age - b.age);
    return out.slice(0, 50);
  }
}
