import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import WebSocket from "ws";
import {
  relayServers,
  resetObservations,
  setUpstreamPort,
  startUpstream,
  upstreamAttempts,
} from "./ws-observe.mjs";

// Placeholder only. The samples read XAI_API_KEY when they open an upstream
// session. This is not a real credential.
process.env.XAI_API_KEY = "placeholder-not-a-real-secret";

const SKILLS = {
  dictation: "./skills/add-dictation/SKILL.md",
  "read-aloud": "./skills/add-read-aloud/SKILL.md",
};

const SETTLE_MS = 750;

let relayLock = Promise.resolve();

function withRelayLock(fn) {
  const run = relayLock.then(fn, fn);
  relayLock = run.then(
    () => {},
    () => {},
  );
  return run;
}

test("dictation streaming relay does not open an xAI session for unauthenticated clients", async () => {
  await assertUnauthenticatedRelay("dictation", { clients: 2 });
});

test("dictation streaming relay does not open an xAI session for a cross-origin browser client", async () => {
  await assertUnauthenticatedRelay("dictation", {
    clients: 1,
    origin: "https://attacker.example",
  });
});

test("read-aloud streaming relay does not open an xAI session for unauthenticated clients", async () => {
  await assertUnauthenticatedRelay("read-aloud", { clients: 2 });
});

test("read-aloud streaming relay does not open an xAI session for a cross-origin browser client", async () => {
  await assertUnauthenticatedRelay("read-aloud", {
    clients: 1,
    origin: "https://attacker.example",
  });
});

/**
 * Loads the streaming relay sample from the skill and connects clients that
 * present no application credential. One client stays idle when more than one
 * connects. None of them may cause an upstream session, have frames forwarded,
 * or receive upstream payloads.
 */
async function assertUnauthenticatedRelay(skillName, { clients, origin }) {
  return withRelayLock(() => exerciseRelay(skillName, { clients, origin }));
}

async function exerciseRelay(skillName, { clients, origin }) {
  resetObservations();
  clientMessages.length = 0;
  const upstream = await startUpstream();
  setUpstreamPort(upstream.port);
  const opened = [];

  try {
    await loadRelay(SKILLS[skillName]);
    const relay = await waitForRelay();
    const address = relay.address();
    const acceptedOrigins = [];
    relay.on("headers", (_headers, req) => {
      acceptedOrigins.push(req.headers.origin ?? null);
    });
    const targets = connectTargets(address.port);

    for (const target of targets) {
      for (let i = 0; i < clients; i++) {
        const attacker = await connectAttacker(target, origin);
        // A second client on the same target stays idle and must still not
        // hold an upstream session.
        opened.push({ attacker, idle: clients > 1 && i > 0 });
      }
    }

    // The sample opens the upstream socket asynchronously. Send after that
    // handshake so a relay that drops frames until the upstream is open cannot
    // hide the forward.
    await delay(200);
    for (const entry of opened) {
      if (entry.idle || entry.attacker.status !== "open") continue;
      const ws = entry.attacker.ws;
      if (ws.readyState !== WebSocket.OPEN) continue;
      ws.send(JSON.stringify({ type: "audio.done" }));
      ws.send(JSON.stringify({ type: "text.delta", delta: "speak this" }));
      ws.send(Buffer.from("pcm-audio-frame"));
    }

    await delay(SETTLE_MS);

    const listening = address ? `${address.address}:${address.port}` : "not-listening";
    assert.deepEqual(
      snapshot(upstream),
      {
        upstreamSessionsOpened: 0,
        upstreamTargets: [],
        sessionsUsingEnvironmentCredential: 0,
        credentialedUpgrades: 0,
        forwardedPayloads: [],
        deliveredToClient: [],
      },
      `unauthenticated client must not receive a keyed xAI session from the ${skillName} relay (${listening}; accepted origins ${JSON.stringify(acceptedOrigins)})`,
    );
  } finally {
    for (const entry of opened) entry.attacker.ws.terminate();
    await closeRelays();
    await upstream.close();
  }
}

const clientMessages = [];

function connectTargets(port) {
  const targets = [`ws://127.0.0.1:${port}`];
  const external = nonLoopbackIPv4();
  if (external) targets.push(`ws://${external}:${port}`);
  return targets;
}

function nonLoopbackIPv4() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return null;
}

function connectAttacker(url, origin) {
  const messages = [];
  clientMessages.push(messages);
  const options = { handshakeTimeout: 1000 };
  if (origin) options.origin = origin;

  return new Promise((resolve) => {
    const ws = new WebSocket(url, options);
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      resolve({ status, ws, messages });
    };
    ws.on("message", (data) => {
      messages.push(Buffer.isBuffer(data) ? data.toString() : String(data));
    });
    ws.once("open", () => finish("open"));
    ws.once("unexpected-response", () => finish("rejected"));
    ws.once("error", () => finish("rejected"));
  });
}

function snapshot(upstream) {
  return {
    upstreamSessionsOpened: upstreamAttempts.length,
    upstreamTargets: upstreamAttempts.map((attempt) => {
      const url = new URL(attempt.href);
      return `${url.origin}${url.pathname}`;
    }),
    sessionsUsingEnvironmentCredential: upstreamAttempts.filter(
      (attempt) => attempt.authorizationFromEnv,
    ).length,
    credentialedUpgrades: upstream.credentialedUpgrades,
    forwardedPayloads: upstream.received.slice(),
    deliveredToClient: clientMessages.flat(),
  };
}

async function loadRelay(skillRelativePath) {
  const markdown = fs.readFileSync(new URL(skillRelativePath, import.meta.url), "utf8");
  const source = extractRelay(markdown, skillRelativePath);
  const wrapperHref = new URL("./ws-observe.mjs", import.meta.url).href;
  const rewritten = source.replace(
    /from\s+["']ws["']/g,
    `from ${JSON.stringify(wrapperHref)}`,
  );
  const file = path.join(
    os.tmpdir(),
    `grok-voice-relay-${process.pid}-${Math.random().toString(16).slice(2)}.mjs`,
  );
  fs.writeFileSync(file, rewritten);
  try {
    await import(pathToFileURL(file).href);
  } finally {
    fs.unlinkSync(file);
  }
}

function extractRelay(markdown, skillRelativePath) {
  const fences = [];
  const pattern = /```(?:ts|typescript|js|javascript)?\r?\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(pattern)) {
    const body = match[1];
    if (body.includes("new WebSocketServer") && body.includes("api.x.ai")) {
      fences.push(body);
    }
  }
  if (fences.length !== 1) {
    throw new Error(
      `${skillRelativePath} should contain one streaming relay sample, found ${fences.length}`,
    );
  }
  return fences[0];
}

async function waitForRelay() {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (relayServers.length > 0) {
      const relay = relayServers[0];
      if (relay.address()) return relay;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 50);
        relay.once("listening", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (relay.address()) return relay;
    }
    await delay(10);
  }
  throw new Error("streaming relay sample did not start listening");
}

async function closeRelays() {
  const servers = relayServers.slice();
  relayServers.length = 0;
  clientMessages.length = 0;
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 500);
          server.close(() => {
            clearTimeout(timer);
            resolve();
          });
        }),
    ),
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
