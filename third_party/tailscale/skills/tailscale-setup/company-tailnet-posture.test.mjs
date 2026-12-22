import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const skillDir = dirname(fileURLToPath(import.meta.url));
const skillPath = join(skillDir, "SKILL.md");
const readmePath = join(skillDir, "..", "..", "README.md");

const MEMBER = "user@example.com";
const ENG = "group:eng@example.com";
const MCP_USERS = "group:grokbot-mcp-users@example.com";

// A company tailnet that already limits production to engineers whose devices
// meet their own source posture, and limits a wiki with the default posture.
// The bot device carries custom:grokbot (SKILL.md) and also meets both of
// those postures: stable client track, managed-laptop OS, auto-update on.
const EXISTING_WITH_DEFAULTS = {
  groups: {
    [ENG]: [MEMBER],
    [MCP_USERS]: [MEMBER],
  },
  postures: {
    "posture:recentClient": ["node:tsReleaseTrack == 'stable'"],
    "posture:managedLaptop": ["node:os == 'macos'", "node:tsAutoUpdate == true"],
  },
  defaultSrcPosture: ["posture:managedLaptop"],
  grants: [
    {
      src: [ENG],
      srcPosture: ["posture:recentClient"],
      dst: ["tag:prod"],
      ip: ["*"],
    },
    {
      src: [ENG],
      dst: ["tag:corp-wiki"],
      ip: ["tcp:443"],
    },
  ],
};

// Same production rule, with no default source posture at all.
const EXISTING_EXPLICIT_ONLY = {
  groups: {
    [ENG]: [MEMBER],
    [MCP_USERS]: [MEMBER],
  },
  postures: {
    "posture:recentClient": ["node:tsReleaseTrack == 'stable'"],
  },
  grants: [
    {
      src: [ENG],
      srcPosture: ["posture:recentClient"],
      dst: ["tag:prod"],
      ip: ["*"],
    },
  ],
};

const BOT = {
  "custom:grokbot": true,
  "node:tsReleaseTrack": "stable",
  "node:os": "macos",
  "node:tsAutoUpdate": true,
};

const HUMAN = {
  "node:tsReleaseTrack": "stable",
  "node:os": "macos",
  "node:tsAutoUpdate": true,
};

const PROD_PORTS = [22, 443, 65535];

test("company tailnet posture guidance keeps a bot device out of rules that name their own source posture", () => {
  const skill = readFileSync(skillPath, "utf8");
  const readme = readFileSync(readmePath, "utf8");

  // README.md:21 — the company tailnet is supposed to limit each member's
  // device with a custom:grokbot posture. SKILL.md:22 — without that limit
  // the device keeps the member's own access. SKILL.md:62 — the bot computer
  // reaches tailnet hosts through that same device, on any TCP port a rule
  // allows. The assertions below are that limit, for every such port.
  assert.match(readme, /limits each member's device with a `custom:grokbot` posture/);
  assert.match(skill, /that device carries the `custom:grokbot` attribute/);
  assert.match(skill, /Without the posture, the device has the member's own access/);
  assert.match(skill, /through the same device/);
  assert.match(skill, /on any TCP port/);

  const merged = followCompanyTailnetSkill(skill, EXISTING_WITH_DEFAULTS);

  // The snippet's accept test (SKILL.md:41-47) still passes, so saving the
  // policy does not reveal the extra access.
  assert.equal(policyTestsPass(merged), true);

  assert.equal(
    canReach(merged, MEMBER, BOT, "tag:mcp-servers", 443),
    true,
    "the bot device still reaches the MCP servers the guidance grants",
  );
  for (const port of PROD_PORTS) {
    assert.equal(
      canReach(merged, MEMBER, HUMAN, "tag:prod", port),
      true,
      `a human device that meets posture:recentClient keeps production on tcp:${port}`,
    );
    assert.equal(
      canReach(merged, MEMBER, BOT, "tag:prod", port),
      false,
      `a bot device that meets posture:recentClient must not reach production on tcp:${port}`,
    );
  }
  assert.equal(
    canReach(merged, MEMBER, HUMAN, "tag:corp-wiki", 443),
    true,
    "a human device that meets the default posture keeps the wiki",
  );
  assert.equal(
    canReach(merged, MEMBER, BOT, "tag:corp-wiki", 443),
    false,
    "a bot device must not inherit the default-posture wiki grant",
  );
});

test("company tailnet posture guidance keeps a bot device out of an explicit source posture when the policy has no default posture", () => {
  const skill = readFileSync(skillPath, "utf8");
  const merged = followCompanyTailnetSkill(skill, EXISTING_EXPLICIT_ONLY);

  assert.equal(policyTestsPass(merged), true);
  assert.equal(canReach(merged, MEMBER, BOT, "tag:mcp-servers", 443), true);
  assert.equal(canReach(merged, MEMBER, HUMAN, "tag:prod", 22), true);
  for (const port of PROD_PORTS) {
    assert.equal(
      canReach(merged, MEMBER, BOT, "tag:prod", port),
      false,
      `a bot device that meets the rule's own posture must not reach production on tcp:${port}`,
    );
  }
});

// followCompanyTailnetSkill applies the company-tailnet section of SKILL.md
// to an existing policy. The hujson block is merged in. The prose is what
// decides which existing postures gain the bot exclusion: default postures
// when the text says to edit those, and every posture a non-bot rule names
// as its own source posture when the text says the exclusion goes on those
// too (every/each/all such postures, or a source posture and not only the
// default ones).
export function followCompanyTailnetSkill(skillMarkdown, existingPolicy) {
  const company = section(skillMarkdown, "## Company tailnet", "## Personal tailnet");
  const prose = company.replace(/```[\s\S]*?```/g, "");
  const block = company.match(/```hujson\s*([\s\S]*?)```/);
  if (!block) {
    throw new Error("company tailnet section has no hujson policy to merge");
  }
  const snippet = parseHuJSON(block[1]);
  const policy = structuredClone(existingPolicy);
  policy.groups = { ...(policy.groups || {}), ...(snippet.groups || {}) };
  policy.postures = { ...(policy.postures || {}), ...(snippet.postures || {}) };
  policy.grants = [...(policy.grants || []), ...(snippet.grants || [])];
  policy.tests = [...(policy.tests || []), ...(snippet.tests || [])];

  const hadDefault =
    Array.isArray(existingPolicy.defaultSrcPosture) && existingPolicy.defaultSrcPosture.length > 0;
  if (!hadDefault && Array.isArray(snippet.defaultSrcPosture)) {
    policy.defaultSrcPosture = snippet.defaultSrcPosture.slice();
  }

  const scopes = exclusionScopes(prose);
  const names = new Set();
  if (scopes.defaults) {
    for (const name of existingPolicy.defaultSrcPosture || []) addPosture(names, name);
  }
  if (scopes.explicit) {
    for (const grant of policy.grants || []) {
      if (isBotGrant(grant)) continue;
      for (const name of grant.srcPosture || []) addPosture(names, name);
    }
    for (const name of policy.defaultSrcPosture || []) addPosture(names, name);
  }
  for (const name of names) {
    const current = policy.postures[name] || [];
    if (!current.some((expr) => /custom:grokbot\s+NOT SET/i.test(expr))) {
      policy.postures[name] = [...current, "custom:grokbot NOT SET"];
    }
  }
  return policy;
}

function addPosture(names, name) {
  if (name !== "posture:grokbot") names.add(name);
}

function isBotGrant(grant) {
  const postures = grant.srcPosture || [];
  return postures.length === 1 && postures[0] === "posture:grokbot";
}

function exclusionScopes(prose) {
  const hasAssertion = prose.includes("custom:grokbot NOT SET") || /bot exclusion/i.test(prose);
  const defaults = hasAssertion && /default postures|defaultSrcPosture/.test(prose);
  const mentionsOwnSource = /(?<!default)srcPosture|\bsource posture/i.test(prose);
  const mentionsEveryPosture = /(?:every|each|all)\s+(?:source\s+)?postures?\b/i.test(prose);
  const explicit =
    hasAssertion &&
    ((mentionsOwnSource && (mentionsEveryPosture || /\bnot only\b/i.test(prose))) ||
      (mentionsEveryPosture && mentionsOwnSource));
  return { defaults, explicit };
}

function section(markdown, startHeading, endHeading) {
  const start = markdown.indexOf(startHeading);
  if (start < 0) throw new Error(`missing section ${startHeading}`);
  const end = markdown.indexOf(endHeading, start + startHeading.length);
  return markdown.slice(start, end < 0 ? undefined : end);
}

function parseHuJSON(text) {
  const withoutComments = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'])\/\/.*$/gm, "$1");
  const withoutTrailingCommas = withoutComments.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

// Tailscale grant reachability for the selectors this skill and the fixture use.
//
// Effective source posture is the rule's own srcPosture when that list is
// non-empty. Otherwise it is defaultSrcPosture. Tailscale's default policy
// file says default postures apply to rules without a specific srcPosture,
// and an explicit srcPosture replaces that default rather than combining
// with it. Postures named together in one list are alternatives: a device
// matches the list if it matches any one of them. Expressions inside a
// single posture all have to hold, which is how the default policy file
// describes a posture that requires an OS and a release track and auto
// update together. `==` compares the attribute to the literal. `NOT SET`
// holds only when the attribute is absent. An absent attribute fails `==`.
export function canReach(policy, user, attrs, dstTag, port) {
  for (const grant of policy.grants || []) {
    if (!srcMatches(grant.src || [], user, policy.groups || {})) continue;
    if (!dstMatches(grant.dst || [], dstTag)) continue;
    if (!ipAllowsTcpPort(grant.ip, port)) continue;
    if (!postureListMatches(effectiveSrcPosture(grant, policy), policy.postures || {}, attrs)) {
      continue;
    }
    return true;
  }
  return false;
}

function policyTestsPass(policy) {
  for (const entry of policy.tests || []) {
    const user = entry.src || entry.user;
    const attrs = entry.srcPostureAttrs || {};
    for (const dest of entry.accept || entry.allow || []) {
      const { tag, port } = splitDest(dest);
      if (!canReach(policy, user, attrs, tag, port)) return false;
    }
    for (const dest of entry.deny || []) {
      const { tag, port } = splitDest(dest);
      if (canReach(policy, user, attrs, tag, port)) return false;
    }
  }
  return true;
}

function effectiveSrcPosture(grant, policy) {
  if (Array.isArray(grant.srcPosture) && grant.srcPosture.length > 0) return grant.srcPosture;
  if (Array.isArray(policy.defaultSrcPosture) && policy.defaultSrcPosture.length > 0) {
    return policy.defaultSrcPosture;
  }
  return [];
}

function postureListMatches(names, postures, attrs) {
  if (names.length === 0) return true;
  return names.some((name) => postureMatches(postures[name], attrs));
}

function postureMatches(expressions, attrs) {
  if (!Array.isArray(expressions) || expressions.length === 0) return false;
  return expressions.every((expr) => expressionMatches(expr, attrs));
}

function expressionMatches(expr, attrs) {
  const trimmed = expr.trim();
  const notSet = trimmed.match(/^([A-Za-z0-9:._-]+)\s+NOT SET$/i);
  if (notSet) return !Object.hasOwn(attrs, notSet[1]);
  const equal = trimmed.match(/^([A-Za-z0-9:._-]+)\s*==\s*(.+)$/);
  if (!equal) return false;
  if (!Object.hasOwn(attrs, equal[1])) return false;
  return attrs[equal[1]] === literal(equal[2].trim());
}

function literal(raw) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    return raw.slice(1, -1);
  }
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

function srcMatches(selectors, user, groups) {
  return selectors.some((selector) => {
    if (selector === "*" || selector === user) return true;
    if (selector.startsWith("group:")) return (groups[selector] || []).includes(user);
    return false;
  });
}

function dstMatches(selectors, dstTag) {
  return selectors.some((selector) => selector === "*" || selector === dstTag);
}

function ipAllowsTcpPort(specs, port) {
  if (!Array.isArray(specs) || specs.length === 0) return false;
  return specs.some((spec) => {
    if (spec === "*" || spec === "*:*") return true;
    const splitAt = spec.indexOf(":");
    if (splitAt < 0) return false;
    const proto = spec.slice(0, splitAt);
    const ports = spec.slice(splitAt + 1);
    if (proto !== "tcp" && proto !== "*") return false;
    if (ports === "*") return true;
    const range = ports.match(/^(\d+)-(\d+)$/);
    if (range) return port >= Number(range[1]) && port <= Number(range[2]);
    return Number(ports) === port;
  });
}

function splitDest(dest) {
  const match = dest.match(/^(.*):(\d+)$/);
  if (!match) throw new Error(`unsupported test destination ${dest}`);
  return { tag: match[1], port: Number(match[2]) };
}
