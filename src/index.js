
// PeerJS 호환 시그널 서버 (Cloudflare Workers + Durable Objects)
// 클라이언트: new Peer(id, { host: "peer.nexalab.app", port: 443, path: "/", secure: true })

import { DurableObject } from "cloudflare:workers";

const HEARTBEAT = JSON.stringify({ type: "HEARTBEAT" });
const ID_RE = /^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/; // PeerJS 클라이언트와 같은 규칙
const MAX_ID_LEN = 64;
const MAX_MSG_BYTES = 64 * 1024;
const RELAY_TYPES = new Set(["OFFER", "ANSWER", "CANDIDATE", "LEAVE", "EXPIRE"]);

// ---------- Origin 허용 목록 ----------
function originMatchers(env) {
  return (env.ALLOWED_ORIGINS || "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) =>
      p === "*"
        ? () => true
        : ((re) => (o) => re.test(o))(
            new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+") + "$")
          )
    );
}

function originAllowed(origin, env) {
  return originMatchers(env).some((m) => m(origin));
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

// ---------- Worker 진입점 ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin") || "";

    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response("PeerJS signal server OK", { headers: { "Content-Type": "text/plain" } });
    }

    if (!originAllowed(origin, env)) {
      return new Response("Forbidden origin", { status: 403 });
    }

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // GET {path}{key}/id → 서버가 랜덤 ID 발급 (new Peer()처럼 ID 없이 만들 때 사용)
    if (req.method === "GET" && url.pathname.endsWith("/id")) {
      return new Response(crypto.randomUUID(), {
        headers: { ...corsHeaders(origin), "Content-Type": "text/plain", "Cache-Control": "no-store" },
      });
    }

    // GET {path}{key}/peers → 피어 목록 노출 안 함
    if (url.pathname.endsWith("/peers")) {
      return new Response("[]", { status: 401, headers: corsHeaders(origin) });
    }

    // WebSocket: {path}peerjs?key=...&id=...&token=...
    if (url.pathname.endsWith("/peerjs")) {
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      // 모든 피어를 한 허브에 모아 relay (게임 규모면 충분)
      const hub = env.HUB.get(env.HUB.idFromName(env.HUB_NAME || "global"));
      return hub.fetch(req);
    }

    return new Response("Not found", { status: 404 });
  },
};

// ---------- 시그널 허브 (Durable Object) ----------
export class SignalHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // 5초마다 오는 HEARTBEAT는 DO를 깨우지 않고 런타임이 바로 응답 → 비용 절감
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT, HEARTBEAT));
  }

  openSocketsFor(id) {
    return this.ctx.getWebSockets(id).filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const id = url.searchParams.get("id") || "";
    const token = url.searchParams.get("token") || "";
    const key = url.searchParams.get("key") || "";

    const [client, server] = Object.values(new WebSocketPair());
    const reject = (type, msg) => {
      this.ctx.acceptWebSocket(server); // 태그 없이 받아서 에러만 보내고 닫음
      server.send(JSON.stringify({ type, payload: { msg } }));
      server.close(1008, msg.slice(0, 120));
      return new Response(null, { status: 101, webSocket: client });
    };

    if (!id || !token || !key) return reject("ERROR", "No id, token, or key supplied to websocket server");
    if (id.length > MAX_ID_LEN || !ID_RE.test(id)) return reject("ERROR", "Invalid id");
    if (this.env.PEER_KEY && key !== this.env.PEER_KEY) return reject("INVALID-KEY", `Invalid key provided`);

    // 같은 ID가 이미 접속 중일 때: 토큰이 같으면 재접속(이전 소켓 교체), 다르면 ID-TAKEN
    for (const ws of this.openSocketsFor(id)) {
      const att = ws.deserializeAttachment() || {};
      if (att.token !== token) return reject("ID-TAKEN", "ID is taken");
      try { ws.close(1000, "Replaced by new connection"); } catch {}
    }

    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id, token });
    server.send(JSON.stringify({ type: "OPEN" }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > MAX_MSG_BYTES) return;
    const att = ws.deserializeAttachment();
    if (!att?.id) return;

    let data;
    try { data = JSON.parse(message); } catch { return; }
    if (!data || data.type === "HEARTBEAT") return;
    if (!RELAY_TYPES.has(data.type) || typeof data.dst !== "string") return;

    const src = att.id;
    const [target] = this.openSocketsFor(data.dst);
    if (target) {
      target.send(JSON.stringify({ type: data.type, src, dst: data.dst, payload: data.payload }));
    } else if (data.type !== "LEAVE" && data.type !== "EXPIRE") {
      // 상대가 없으면 즉시 EXPIRE → 클라이언트에서 'peer-unavailable' 에러 발생
      ws.send(JSON.stringify({ type: "EXPIRE", src: data.dst, dst: src }));
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "Closed"); } catch {}
  }

  async webSocketError(ws) {
    try { ws.close(1011, "Error"); } catch {}
  }
}
