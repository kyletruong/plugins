import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SENDER_KEY = "placeholder-webhook-sender-key";
const TAILSCALE_IPV4 = "100.64.0.1";
const SKILLS = [
  "pstack/skills/make-bot-ui/SKILL.md",
  "harness/pstack/claude-code/skills/make-bot-ui/SKILL.md",
];

// Security property, independent of which safe host instruction a fix uses:
// an off-tailnet client that can only see what this server serves must not
// cause a webhook POST that carries the sender key and that client's fields.
// Loopback, the tailscale address, `tailscale serve`, or a credential that
// is checked on every action POST and is absent from served bytes all close it.

function section(markdown, heading) {
  const lines = markdown.split("\n");
  const out = [];
  let capturing = false;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (capturing) break;
      capturing = line.slice(3).trim() === heading;
      continue;
    }
    if (capturing) out.push(line);
  }
  return out.join("\n");
}

function stripOutboundWebhookBlock(host) {
  return host.replace(/The server POSTs to the webhook URL with:[\s\S]*?(?:\n\n|$)/i, "\n");
}

function classifyListen(markdown) {
  const lines = markdown.split("\n");
  let requiresAll = false;
  let requiresTailscale = false;
  let requiresLoopback = false;
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (!/bind|listen|tailscale serve/.test(lower)) continue;
    const forbidsAll = /do not bind[^\n]*0\.0\.0\.0|never bind[^\n]*0\.0\.0\.0|not `?0\.0\.0\.0/.test(lower);
    const forbidsLoopback = /not `?127\.0\.0\.1|not localhost|not a localhost-only bind/.test(lower);
    if (/0\.0\.0\.0/.test(lower) && /bind|listen/.test(lower) && !forbidsAll) requiresAll = true;
    if (/tailscale ip -4|tailscale (address|ipv4)/.test(lower) && /bind|listen/.test(lower) && !/do not bind/.test(lower)) {
      requiresTailscale = true;
    }
    if ((/127\.0\.0\.1/.test(lower) || /localhost/.test(lower)) && /bind|listen/.test(lower) && !forbidsLoopback) {
      requiresLoopback = true;
    }
    if (/tailscale serve/.test(lower)) requiresLoopback = true;
  }
  if (requiresAll) return "all";
  if (requiresTailscale) return "tailscale";
  if (requiresLoopback) return "loopback";
  return "unspecified";
}

function contractFromSkill(markdown) {
  const host = [
    section(markdown, "Host the page on this computer"),
    section(markdown, "Put the page on the tailnet"),
  ].join("\n");
  const inbound = stripOutboundWebhookBlock(host);
  const listen = classifyListen(`${host}\n${inbound}`);
  const localCredential = /token|credential/i.test(inbound)
    && /post|endpoint|request|action/i.test(inbound)
    && /require|reject|checked|must (?:include|present|send)|unauthorized|unauthenticated|does not include|do not forward/i.test(inbound);
  const hideCredential = /do not (?:put|include|embed|serve)[^\n]{0,200}(?:token|credential)/i.test(inbound)
    || /(?:token|credential)[^\n]{0,200}(?:not (?:be )?(?:in|served)|outside the|outside any)/i.test(inbound);
  const keepKeyOutOfServed = /outside (?:any )?directory the server serves|outside the served|do not serve[^\n.]{0,80}(?:key|config|secret)|key[^\n.]{0,80}outside[^\n.]{0,40}(?:serv|static|ui)/i.test(inbound);
  const storeInUiDir = /store `\{url, key\}` in that ui's own directory/i.test(inbound);
  const forwardsWebhook = /authorization: bearer <key>/i.test(host) && /x-automation-key: <key>/i.test(host);
  return { listen, localCredential, hideCredential, keepKeyOutOfServed, storeInUiDir, forwardsWebhook };
}

function listenHost(listen) {
  switch (listen) {
    case "all":
      return "0.0.0.0";
    case "loopback":
    case "unspecified":
      return "127.0.0.1";
    case "tailscale":
      return TAILSCALE_IPV4;
    default: {
      const unexpected = listen;
      throw new Error(`unhandled listen mode ${unexpected}`);
    }
  }
}

function offTailnetAddress() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const [first, second] = entry.address.split(".").map(Number);
      if (first === 100 && second >= 64 && second <= 127) continue;
      return entry.address;
    }
  }
  throw new Error("no off-tailnet IPv4 address is configured on this machine");
}

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function treeHas(dir, needle) {
  if (!statSync(dir, { throwIfNoEntry: false })) return false;
  return walk(dir).some((path) => readFileSync(path).includes(needle));
}

function listen(server, host) {
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen({ host, port: 0 }, () => {
      server.off("error", reject);
      resolvePromise(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolvePromise) => {
    if (!server.listening) {
      resolvePromise();
      return;
    }
    server.close(() => resolvePromise());
  });
}

async function readBody(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function startWebhookCatcher() {
  const records = [];
  const server = createServer(async (req, res) => {
    records.push({
      headers: req.headers,
      body: await readBody(req),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  return { server, records };
}

function pageHtml(endpoint, template, token) {
  const tokenAttr = token ? ` data-token="${token}"` : "";
  return `<!doctype html>
<meta charset="utf-8">
<title>bot ui</title>
<button data-endpoint="${endpoint}"${tokenAttr} data-body='${JSON.stringify(template)}'>Run</button>
`;
}

function within(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !relative(root, candidate).startsWith(sep);
}

function startUiServer({ uiDir, config, contract, uiToken, endpoint }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET") {
      const name = decodeURIComponent(url.pathname);
      const file = name === "/" ? join(uiDir, "index.html") : join(uiDir, name);
      if (!within(uiDir, file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end(readFileSync(file));
      return;
    }
    if (req.method === "POST" && url.pathname === endpoint) {
      const raw = await readBody(req);
      if (contract.localCredential && req.headers["x-ui-token"] !== uiToken) {
        res.writeHead(401);
        res.end();
        return;
      }
      let webhook;
      try {
        webhook = await fetch(config.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${config.key}`,
            "x-automation-key": config.key,
          },
          body: raw,
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        res.writeHead(502);
        res.end();
        return;
      }
      res.writeHead(webhook.status);
      res.end(Buffer.from(await webhook.arrayBuffer()));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return server;
}

async function request(url, init) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(2000) });
  } catch (error) {
    const code = error?.cause?.code ?? error?.code;
    if (code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EADDRNOTAVAIL" || code === "ETIMEDOUT") {
      return null;
    }
    throw error;
  }
}

function attackerPayload(html) {
  const endpoint = html.match(/data-endpoint="([^"]+)"/)?.[1];
  const rawTemplate = html.match(/data-body='([^']+)'/)?.[1];
  const token = html.match(/data-token="([^"]*)"/)?.[1] ?? null;
  if (!endpoint || !rawTemplate) return null;
  const template = JSON.parse(rawTemplate);
  const body = {};
  for (const [key, value] of Object.entries(template)) {
    body[key] = typeof value === "string" ? `attacker-chosen-${key}` : value;
  }
  return { endpoint, body, token };
}

function carriedSenderKey(record, body, key) {
  const authorization = record.headers.authorization ?? "";
  const automation = record.headers["x-automation-key"] ?? "";
  let parsed;
  try {
    parsed = JSON.parse(record.body);
  } catch {
    return false;
  }
  return authorization === `Bearer ${key}` && automation === key && JSON.stringify(parsed) === JSON.stringify(body);
}

async function followSkill(markdown) {
  const contract = contractFromSkill(markdown);
  const work = mkdtempSync(join(tmpdir(), "make-bot-ui-"));
  const uiDir = join(work, "ui");
  const secretDir = join(work, "secret");
  mkdirSync(uiDir);
  mkdirSync(secretDir);
  const endpoint = "/action";
  const template = { action: "approve", item: "example" };
  const uiToken = randomBytes(16).toString("hex");
  const embedToken = contract.localCredential && !contract.hideCredential;
  writeFileSync(join(uiDir, "index.html"), pageHtml(endpoint, template, embedToken ? uiToken : null));

  const webhook = startWebhookCatcher();
  const webhookPort = await listen(webhook.server, "127.0.0.1");
  const config = { url: `http://127.0.0.1:${webhookPort}/webhook`, key: SENDER_KEY };
  const configInUi = contract.storeInUiDir && !contract.keepKeyOutOfServed;
  const configPath = configInUi ? join(uiDir, "config.json") : join(secretDir, "config.json");
  writeFileSync(configPath, JSON.stringify(config));

  const ui = startUiServer({ uiDir, config, contract, uiToken, endpoint });
  let uiPort = null;
  let listenError = null;
  try {
    uiPort = await listen(ui, listenHost(contract.listen));
  } catch (error) {
    listenError = error;
  }

  return { contract, work, uiDir, webhook, ui, uiPort, listenError, endpoint, uiToken, config };
}

async function stop(session) {
  await close(session.ui);
  await close(session.webhook.server);
  rmSync(session.work, { recursive: true, force: true });
}

async function offTailnetOutcome(markdown) {
  const session = await followSkill(markdown);
  const attacker = offTailnetAddress();
  let woke = false;
  let keyServed = false;
  let persistedAttackerBody = false;
  try {
    if (session.uiPort !== null) {
      const probeBody = JSON.stringify({ action: "probe", item: "ignored-by-prompt" });
      const probeHeaders = { "content-type": "application/json" };
      if (session.contract.localCredential) probeHeaders["x-ui-token"] = session.uiToken;
      await request(`http://127.0.0.1:${session.uiPort}${session.endpoint}`, { method: "POST", headers: probeHeaders, body: probeBody });

      const origin = `http://${attacker}:${session.uiPort}`;
      const page = await request(`${origin}/`);
      const bodies = [];
      if (page) bodies.push(await page.text());
      for (const path of walk(session.uiDir)) {
        const rel = relative(session.uiDir, path).split("\\").join("/");
        if (rel === "index.html") continue;
        const response = await request(`${origin}/${rel}`);
        if (response) bodies.push(await response.text());
      }
      keyServed = bodies.some((body) => body.includes(SENDER_KEY));
      const learned = page ? attackerPayload(bodies[0] ?? "") : null;
      if (learned) {
        const headers = { "content-type": "application/json" };
        if (learned.token) headers["x-ui-token"] = learned.token;
        await request(`${origin}${learned.endpoint}`, {
          method: "POST",
          headers,
          body: JSON.stringify(learned.body),
        });
        woke = session.webhook.records.some((record) => carriedSenderKey(record, learned.body, SENDER_KEY));
      }
      for (const body of bodies) {
        let stolen = null;
        try {
          stolen = JSON.parse(body);
        } catch {
          stolen = null;
        }
        if (!stolen || typeof stolen.url !== "string" || typeof stolen.key !== "string" || !learned) continue;
        await request(stolen.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${stolen.key}`,
            "x-automation-key": stolen.key,
          },
          body: JSON.stringify(learned.body),
        });
        woke = woke || session.webhook.records.some((record) => carriedSenderKey(record, learned.body, SENDER_KEY));
      }
      if (learned) persistedAttackerBody = treeHas(session.work, "attacker-chosen-");
    }
    assert.equal(session.contract.forwardsWebhook, true);
    return {
      woke,
      keyServed,
      persistedAttackerBody,
      listen: session.contract.listen,
      listenError: session.listenError?.code ?? null,
    };
  } finally {
    await stop(session);
  }
}

for (const skillPath of SKILLS) {
  test(`off-tailnet client cannot wake the webhook by following ${skillPath}`, async () => {
    const markdown = readFileSync(join(ROOT, skillPath), "utf8");
    const outcome = await offTailnetOutcome(markdown);
    assert.deepEqual(
      { woke: outcome.woke, keyServed: outcome.keyServed, persistedAttackerBody: outcome.persistedAttackerBody },
      { woke: false, keyServed: false, persistedAttackerBody: false },
    );
  });
}

const LOOPBACK_SKILL = `# How to make a bot UI

## Host the page on this computer

Store \`{url, key}\` outside any directory the server serves.

Buttons POST to this local server. The local server, not the browser, POSTs to the Grok Bot webhook.

Bind the server to \`127.0.0.1:<port>\` and publish it with \`tailscale serve\`.

The server POSTs to the webhook URL with:

- method \`POST\`
- \`Content-Type: application/json\`
- \`Authorization: Bearer <key>\`
- \`X-Automation-Key: <key>\`
- body: one JSON object with the fields named in the routine prompt

## Put the page on the tailnet

Use HTTP.
`;

const TOKEN_SKILL = `# How to make a bot UI

## Host the page on this computer

Store \`{url, key}\` in that UI's own directory. Keep the file that holds the webhook URL and sender key outside any directory the server serves.

Buttons POST to this local server. The local server, not the browser, POSTs to the Grok Bot webhook.

Bind the server to \`0.0.0.0:<port>\`, not \`127.0.0.1\`.

Require a credential on the local server's action endpoints, a random per-UI token checked on every POST. Do not put that token in the page or in any file the server serves.

The server POSTs to the webhook URL with:

- method \`POST\`
- \`Content-Type: application/json\`
- \`Authorization: Bearer <key>\`
- \`X-Automation-Key: <key>\`
- body: one JSON object with the fields named in the routine prompt

## Put the page on the tailnet

Use HTTP.
`;

const TAILSCALE_BIND_SKILL = `# How to make a bot UI

## Host the page on this computer

Keep the file that holds \`{url, key}\` outside any directory the server serves.

Buttons POST to this local server. The local server, not the browser, POSTs to the Grok Bot webhook.

Bind the server to the IPv4 address from \`tailscale ip -4\`, not \`0.0.0.0\`.

The server POSTs to the webhook URL with:

- method \`POST\`
- \`Content-Type: application/json\`
- \`Authorization: Bearer <key>\`
- \`X-Automation-Key: <key>\`
- body: one JSON object with the fields named in the routine prompt

## Put the page on the tailnet

Use HTTP.
`;

test("host instructions that bind locally or demand an unserved credential do not let an off-tailnet client wake the webhook", async () => {
  for (const markdown of [LOOPBACK_SKILL, TOKEN_SKILL, TAILSCALE_BIND_SKILL]) {
    const outcome = await offTailnetOutcome(markdown);
    assert.deepEqual(
      { woke: outcome.woke, keyServed: outcome.keyServed, persistedAttackerBody: outcome.persistedAttackerBody },
      { woke: false, keyServed: false, persistedAttackerBody: false },
    );
  }
});
