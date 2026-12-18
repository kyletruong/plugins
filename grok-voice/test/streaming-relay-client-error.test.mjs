import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";

// The streaming relays live in the skill samples. These tests execute that
// sample (ws 8.23.3, the unpinned release an app gets from `import "ws"`)
// and require that one illegal client frame cannot take the process down
// or drop any other session.

const ROOT = join(import.meta.dirname, "..");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const SAMPLES = [
  {
    name: "add-read-aloud",
    skill: join(ROOT, "skills/add-read-aloud/SKILL.md"),
  },
  {
    name: "add-dictation",
    skill: join(ROOT, "skills/add-dictation/SKILL.md"),
  },
];

const FRAMES = [
  {
    name: "an unmasked client frame",
    // FIN + text, MASK clear, payload "hi". Servers must reject this.
    bytes: Buffer.from([0x81, 0x02, 0x68, 0x69]),
  },
  {
    name: "a frame with a reserved bit set",
    // FIN + RSV1 + text, masked, empty payload. No permessage-deflate was negotiated.
    bytes: Buffer.from([0xc1, 0x80, 0x00, 0x00, 0x00, 0x00]),
  },
  {
    name: "a frame with an invalid opcode",
    // FIN + opcode 3 (reserved), masked, empty payload.
    bytes: Buffer.from([0x83, 0x80, 0x00, 0x00, 0x00, 0x00]),
  },
];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function relaySource(skillPath) {
  const markdown = readFileSync(skillPath, "utf8");
  const fences = [...markdown.matchAll(/```(?:ts|js|javascript)\r?\n([\s\S]*?)```/g)];
  const relay = fences.map((match) => match[1]).find((code) => code.includes("new WebSocketServer"));
  assert.ok(relay, `${skillPath} is missing its streaming WebSocket relay sample`);
  let code = relay;
  assert.match(
    code,
    /new WebSocketServer\(\{\s*port:\s*\d+\s*\}\)/,
    "relay sample no longer binds a WebSocketServer the test can launch"
  );
  assert.match(code, /wss:\/\/api\.x\.ai/);

  // Bind an ephemeral loopback port and print it. The handler body is the sample.
  code = code.replace(
    /new WebSocketServer\(\{\s*port:\s*\d+\s*\}\)/,
    `const __relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
__relay.on("listening", () => process.stdout.write("RELAY_PORT " + __relay.address().port + "\\n"));
__relay`
  );
  // Point the upstream dial at a local socket so the test does not contact api.x.ai.
  // The template literal in the sample stays a template literal.
  code = code.replaceAll("wss://api.x.ai", "${process.env.RELAY_UPSTREAM}");
  return code;
}

function startUpstream() {
  const sockets = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (socket) => {
    socket.on("error", () => {});
    sockets.push(socket);
  });
  wss.on("error", () => {});
  return new Promise((resolve, reject) => {
    wss.once("error", reject);
    wss.once("listening", () => {
      const { port } = wss.address();
      resolve({ wss, sockets, url: `ws://127.0.0.1:${port}` });
    });
  });
}

function startRelay(source, upstreamUrl) {
  // Keep the generated module under the plugin so `import "ws"` resolves to the
  // devDependency the test installs. Node resolves ESM imports from the file path.
  const dir = mkdtempSync(join(ROOT, ".tmp-relay-"));
  const file = join(dir, "relay.mjs");
  writeFileSync(file, source);
  const child = spawn(process.execPath, [file], {
    cwd: ROOT,
    env: { ...process.env, RELAY_UPSTREAM: upstreamUrl },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const logs = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;

  const ready = new Promise((resolve, reject) => {
    const onExit = (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`relay exited before listening (code=${code} signal=${signal})\n${logs()}`));
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      reject(new Error(`relay did not listen\n${logs()}`));
    }, 4000);
    child.on("exit", onExit);
    child.stdout.on("data", function onOut() {
      const match = stdout.match(/RELAY_PORT (\d+)/);
      if (!match) return;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.stdout.off("data", onOut);
      resolve(Number(match[1]));
    });
  });

  return { child, dir, logs, ready };
}

function connectClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const fail = (err) => reject(err instanceof Error ? err : new Error(String(err)));
    ws.once("error", fail);
    ws.once("open", () => {
      ws.removeListener("error", fail);
      ws.on("error", () => {});
      resolve(ws);
    });
  });
}

function nextMessage(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for a relayed message")), 2000);
    const onClose = () => {
      clearTimeout(timer);
      reject(new Error("session closed while waiting for a relayed message"));
    };
    ws.once("close", onClose);
    ws.once("message", (data) => {
      clearTimeout(timer);
      ws.removeListener("close", onClose);
      resolve(String(data));
    });
  });
}

function sendMaskedUpgrade(port, frame) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      const key = Buffer.from("the sample nonce").toString("base64");
      socket.write(
        `GET / HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `\r\n`
      );
    });
    let buffered = Buffer.alloc(0);
    const fail = (err) => {
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    socket.on("error", fail);
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end === -1) return;
      const header = buffered.subarray(0, end).toString("latin1");
      if (!header.includes(" 101 ")) {
        fail(new Error(`handshake refused: ${header.split("\r\n")[0]}`));
        return;
      }
      const accept = header.match(/Sec-WebSocket-Accept:\s*(\S+)/i);
      const key = Buffer.from("the sample nonce").toString("base64");
      const expected = createHash("sha1").update(key + WS_GUID).digest("base64");
      if (!accept || accept[1] !== expected) {
        fail(new Error("handshake accept key did not match"));
        return;
      }
      socket.write(frame);
      socket.end();
      resolve();
    });
  });
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(15);
  }
  throw new Error(label);
}

for (const sample of SAMPLES) {
  for (const frame of FRAMES) {
    test(`${sample.name} relay keeps running after a client sends ${frame.name}`, async () => {
      const source = relaySource(sample.skill);
      const upstream = await startUpstream();
      const relay = startRelay(source, upstream.url);
      const clients = [];
      try {
        const port = await relay.ready;
        const benign = await connectClient(port);
        clients.push(benign);
        await waitFor(() => upstream.sockets.length === 1, "benign session never reached upstream");
        const benignUpstream = upstream.sockets[0];

        const first = nextMessage(benign);
        benignUpstream.send("before");
        assert.equal(await first, "before");

        await sendMaskedUpgrade(port, frame.bytes);
        await delay(500);

        assert.equal(
          relay.child.exitCode,
          null,
          `malformed client frame stopped the relay process\n${relay.logs()}`
        );
        assert.equal(
          relay.child.signalCode,
          null,
          `malformed client frame killed the relay process\n${relay.logs()}`
        );
        assert.equal(
          benign.readyState,
          WebSocket.OPEN,
          "malformed client frame dropped an unrelated voice session"
        );

        const still = nextMessage(benign);
        benignUpstream.send("after");
        assert.equal(await still, "after");

        const seen = new Set(upstream.sockets);
        const newbie = await connectClient(port);
        clients.push(newbie);
        await waitFor(
          () => upstream.sockets.some((socket) => !seen.has(socket) && socket.readyState === WebSocket.OPEN),
          "a new session could not reach upstream after the malformed frame"
        );
        const newbieUpstream = upstream.sockets.find(
          (socket) => !seen.has(socket) && socket.readyState === WebSocket.OPEN
        );
        const fresh = nextMessage(newbie);
        newbieUpstream.send("fresh");
        assert.equal(await fresh, "fresh");
        assert.equal(relay.child.exitCode, null);
        assert.equal(benign.readyState, WebSocket.OPEN);
      } finally {
        for (const client of clients) client.terminate();
        if (relay.child.exitCode === null && relay.child.signalCode === null) {
          relay.child.kill("SIGKILL");
          await new Promise((resolve) => relay.child.once("exit", resolve));
        }
        await new Promise((resolve) => upstream.wss.close(resolve));
        rmSync(relay.dir, { recursive: true, force: true });
      }
    });
  }
}
