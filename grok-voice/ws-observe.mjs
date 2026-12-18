import http from "node:http";
import { WebSocket as RealWebSocket, WebSocketServer as RealWebSocketServer } from "ws";

/**
 * Test double for the "ws" module the streaming samples import.
 * WebSocketServer is the real server. WebSocket is the real client, with only
 * the api.x.ai host rewritten to a local upstream so the suite never dials
 * the network. The sample's own connection handler, headers, and frame
 * forwarding run unchanged.
 */
export const relayServers = [];
export const upstreamAttempts = [];

let upstreamPort = 0;

export function setUpstreamPort(port) {
  upstreamPort = port;
}

export function resetObservations() {
  relayServers.length = 0;
  upstreamAttempts.length = 0;
}

export class WebSocketServer extends RealWebSocketServer {
  constructor(options, callback) {
    super(options, callback);
    this.on("error", () => {});
    relayServers.push(this);
  }
}

export class WebSocket extends RealWebSocket {
  constructor(address, protocols, options) {
    if (address === null) {
      super(address, protocols, options);
      return;
    }

    let opts = options;
    let protos = protocols;
    if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
      opts = protocols;
      protos = undefined;
    }

    const href = String(address);
    const headers = opts?.headers;
    const authorization = headers?.Authorization ?? headers?.authorization;
    upstreamAttempts.push({
      href,
      authorizationFromEnv:
        authorization === `Bearer ${process.env.XAI_API_KEY}`,
    });

    const rewritten = rewriteUpstream(href);
    if (protos === undefined) super(rewritten, opts);
    else super(rewritten, protos, opts);
  }
}

function rewriteUpstream(href) {
  const url = new URL(href);
  if (url.hostname !== "api.x.ai") return href;
  url.protocol = "ws:";
  url.hostname = "127.0.0.1";
  url.port = String(upstreamPort);
  return url.toString();
}

export function startUpstream() {
  const received = [];
  let credentialedUpgrades = 0;
  const httpServer = http.createServer();
  const wss = new RealWebSocketServer({ server: httpServer });

  wss.on("connection", (ws, req) => {
    if (req.headers.authorization === `Bearer ${process.env.XAI_API_KEY}`) {
      credentialedUpgrades += 1;
    }
    ws.on("message", (data, isBinary) => {
      received.push(isBinary ? `binary:${data.length}` : data.toString());
    });
    ws.send(JSON.stringify({ type: "transcript.partial", text: "upstream-result" }));
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      resolve({
        port: httpServer.address().port,
        received,
        get credentialedUpgrades() {
          return credentialedUpgrades;
        },
        async close() {
          for (const client of wss.clients) client.terminate();
          await new Promise((res) => wss.close(() => res()));
          if (httpServer.listening) {
            await new Promise((res) => httpServer.close(() => res()));
          }
        },
      });
    });
  });
}
