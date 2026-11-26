// /palace for the web UI: the same "Memory Palace" snapshot Letta Code's TUI
// /palace writes (~/.letta/viewers/memory-<agentId>.html), built here because
// the TUI's generator isn't reachable from a channel plugin.
//
// The HTML template is taken from the running Letta bundle (process.argv[1]),
// so the page always matches the installed Letta version. Data collection
// mirrors src/web/generate-memory-viewer.ts + local-memory-context.ts
// (Letta Code 0.34.66), with backend calls replaced by App Server requests.

import { execFile as execFileCb } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

const MAX_COMMITS = 500;
const RECENT_DIFF_COUNT = 50;
const PER_DIFF_CAP = 100_000;
const TOTAL_PAYLOAD_CAP = 5_000_000;
const RECORD_SEP = "\x1e";
const REFLECTION_PATTERN = /\(reflection\)|🔮|reflection:/i;
const MAX_MESSAGES = 5000;

function configDir() {
  return process.env.LETTA_CONFIG_DIR ?? join(homedir(), ".letta");
}

function localBackendDir() {
  return process.env.LETTA_LOCAL_BACKEND_DIR ?? join(configDir(), "lc-local-backend");
}

export function viewersDir() {
  return join(configDir(), "viewers");
}

export function palacePath(agentId) {
  return join(viewersDir(), `memory-${encodeURIComponent(agentId)}.html`);
}

// ── Template (from the running Letta bundle) ───────────────────────────────

const TEMPLATE_MARKER = "var memory_viewer_template_default = `";
let templateCache = null;

function loadTemplate() {
  const candidates = [process.argv[1], join(homedir(), ".local/bin/letta")].filter(Boolean);
  for (const file of candidates) {
    if (templateCache?.file === file) return templateCache.html;
    let src;
    try {
      src = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const start = src.indexOf(TEMPLATE_MARKER);
    if (start < 0) continue;
    // The bundler emits the .txt as a template literal: find its closing
    // backtick (the first one not escaped by an odd number of backslashes).
    let i = start + TEMPLATE_MARKER.length;
    for (;;) {
      i = src.indexOf("`", i);
      if (i < 0) break;
      let bs = 0;
      for (let j = i - 1; src[j] === "\\"; j--) bs++;
      if (bs % 2 === 0) break;
      i++;
    }
    if (i < 0) continue;
    const literal = src.slice(start + TEMPLATE_MARKER.length - 1, i + 1);
    const html = new Function(`return ${literal};`)(); // trusted: Letta's own bundle
    if (typeof html === "string" && html.includes("<!--LETTA_DATA_PLACEHOLDER-->")) {
      templateCache = { file, html };
      return html;
    }
  }
  throw new Error("Memory Palace template not found in the Letta bundle");
}

// ── Memory files ───────────────────────────────────────────────────────────

function parseFrontmatter(raw) {
  if (!raw.startsWith("---")) return { frontmatter: {}, body: raw };
  const closingIdx = raw.indexOf("\n---", 3);
  if (closingIdx === -1) return { frontmatter: {}, body: raw };
  const fm = {};
  for (const line of raw.slice(4, closingIdx).split("\n")) {
    const c = line.indexOf(":");
    if (c > 0) {
      const key = line.slice(0, c).trim();
      if (key) fm[key] = line.slice(c + 1).trim();
    }
  }
  return { frontmatter: fm, body: raw.slice(closingIdx + 4).replace(/^\n/, "") };
}

function collectFiles(memoryRoot) {
  const v2 = existsSync(join(memoryRoot, "MEMORY.md")); // memfs-v2: root .md files are core memory
  const out = [];
  const walk = (dir, rel, depth) => {
    let names;
    try {
      names = readdirSync(dir).filter((n) => !n.startsWith("."));
    } catch {
      return;
    }
    const isDir = (n) => {
      try {
        return statSync(join(dir, n)).isDirectory();
      } catch {
        return false;
      }
    };
    names.sort((a, b) => {
      const ad = isDir(a);
      const bd = isDir(b);
      if (ad !== bd) return ad ? -1 : 1;
      if (ad && bd && depth === 0) {
        if (a === "system") return -1;
        if (b === "system") return 1;
      }
      return a.localeCompare(b);
    });
    for (const n of names) {
      const path = rel ? `${rel}/${n}` : n;
      if (isDir(n)) walk(join(dir, n), path, depth + 1);
      else if (n.endsWith(".md")) {
        let raw = "";
        try {
          raw = readFileSync(join(dir, n), "utf8");
        } catch {}
        const { frontmatter, body } = parseFrontmatter(raw);
        out.push({ path, isSystem: v2 ? !path.includes("/") : path.startsWith("system/"), frontmatter, content: body });
      }
    }
  };
  walk(memoryRoot, "", 0);
  return out;
}

// ── Git history ────────────────────────────────────────────────────────────

async function git(cwd, args) {
  try {
    const { stdout } = await execFile("git", args, { cwd, maxBuffer: 10 * 1024 * 1024, timeout: 60_000 });
    return stdout?.toString() ?? "";
  } catch {
    return "";
  }
}

function splitByHash(raw) {
  const map = new Map();
  for (const chunk of raw.split(RECORD_SEP)) {
    const s = chunk.replace(/^\n+/, "");
    const nl = s.indexOf("\n");
    if (nl === -1) continue;
    const hash = s.slice(0, nl).trim();
    if (/^[0-9a-f]{40}$/i.test(hash)) map.set(hash, s.slice(nl + 1));
  }
  return map;
}

async function collectCommits(repo) {
  const [meta, stats, diffs, count] = await Promise.all([
    git(repo, ["log", "-n", String(MAX_COMMITS), "--first-parent", `--format=${RECORD_SEP}%H%x00%an%x00%aI%x00%s%x00%b`]),
    git(repo, ["log", "-n", String(MAX_COMMITS), "--first-parent", `--format=${RECORD_SEP}%H`, "--stat"]),
    git(repo, ["log", "-n", String(RECENT_DIFF_COUNT), "--first-parent", `--format=${RECORD_SEP}%H`, "-p"]),
    git(repo, ["rev-list", "--count", "HEAD"]),
  ]);
  const statsMap = splitByHash(stats);
  const diffsMap = splitByHash(diffs);
  let total = 0;
  const commits = [];
  for (const record of meta.split(RECORD_SEP)) {
    const parts = record.replace(/^\n+/, "").split("\0");
    if (parts.length < 5) continue;
    const [hash, author, date, subject] = parts.map((p) => p.trim());
    const body = parts.slice(4).join("\0").trim();
    if (!/^[0-9a-f]{40}$/i.test(hash)) continue;
    let diff = diffsMap.get(hash);
    let truncated = false;
    if (diff !== undefined) {
      if (diff.length > PER_DIFF_CAP) {
        diff = `${diff.slice(0, PER_DIFF_CAP)}\n\n[diff truncated - exceeded ${Math.round(PER_DIFF_CAP / 1024)}KB]`;
        truncated = true;
      }
      total += diff.length;
      if (total > TOTAL_PAYLOAD_CAP) {
        diff = undefined;
        truncated = true;
      }
    }
    commits.push({
      hash,
      shortHash: hash.slice(0, 7),
      author,
      date,
      message: body ? `${subject}\n\n${body}` : subject,
      stats: (statsMap.get(hash) ?? "").trim(),
      diff,
      truncated,
      isReflection: REFLECTION_PATTERN.test(subject),
    });
  }
  const n = Number.parseInt(count.trim(), 10);
  return { commits, totalCommitCount: Number.isNaN(n) ? commits.length : n || commits.length };
}

// ── Context / conversations (App Server) ───────────────────────────────────

function compiledSystemPrompt(conversationId) {
  const id = Buffer.from(`conversation:${conversationId}`).toString("base64").replace(/=+$/, "");
  try {
    return JSON.parse(readFileSync(join(localBackendDir(), "conversations", id, "system-prompt.json"), "utf8")).content ?? "";
  } catch {
    return "";
  }
}

async function collectContext(app, agent, conversationId) {
  const out = {};
  const model = agent?.llm_config?.model ?? agent?.model ?? "unknown";
  if (conversationId) {
    const raw = [];
    for (let before = null; raw.length < MAX_MESSAGES; ) {
      const res = await app.request({
        type: "conversation_messages_list",
        conversation_id: conversationId,
        query: { limit: 200, order: "desc", ...(before ? { before } : {}) },
      });
      const batch = res.messages ?? [];
      raw.push(...batch);
      if (!res.has_more || !batch.length) break;
      before = res.next_before ?? batch[batch.length - 1].id;
    }
    raw.reverse();
    out.messages = raw.flatMap((m) =>
      m.id && m.date
        ? [{
            id: m.id,
            role: m.role ?? m.message_type ?? "unknown",
            content: typeof m.content === "string" || Array.isArray(m.content) ? m.content : m.content === undefined ? "" : [m.content],
            conversation_id: m.conversation_id ?? null,
            created_at: m.date,
          }]
        : [],
    );
    const system = Math.ceil(Buffer.byteLength(compiledSystemPrompt(conversationId), "utf8") / 4);
    const messages = Math.ceil(raw.reduce((t, m) => t + JSON.stringify(m).length, 0) / 4);
    out.context = {
      contextWindow: agent?.llm_config?.context_window ?? 0,
      usedTokens: system + messages,
      model,
      breakdown: { system, coreMemory: 0, externalMemory: 0, summaryMemory: 0, tools: 0, messages },
    };
  }
  try {
    const res = await app.request({
      type: "conversation_list",
      query: { agent_id: agent.id, limit: 10, order: "desc", order_by: "last_run_completion" },
    });
    out.conversations = (res.conversations ?? []).flatMap((c) =>
      c.id && c.created_at
        ? [{ id: c.id, created_at: c.created_at, last_run_completion: c.last_run_completion ?? null, label: c.label ?? c.summary ?? null }]
        : [],
    );
    // The selected conversation must be in the list for the Context tab to show it.
    if (conversationId && !out.conversations.some((c) => c.id === conversationId)) {
      const r = await app.request({ type: "conversation_retrieve", conversation_id: conversationId }).catch(() => null);
      const c = r?.conversation;
      if (c) out.conversations.unshift({ id: c.id, created_at: c.created_at, last_run_completion: c.last_run_completion ?? null, label: c.label ?? c.summary ?? null });
    }
  } catch {}
  return out;
}

// ── Public API ─────────────────────────────────────────────────────────────

/** Build the snapshot and write it where the TUI /palace does. Returns the file path. */
export async function generatePalace(app, agentId, conversationId) {
  const memoryRoot = join(localBackendDir(), "memfs", agentId, "memory");
  if (!existsSync(join(memoryRoot, ".git"))) throw new Error("Memory Palace requires memfs (no git-backed memory for this agent).");
  const template = loadTemplate();
  const agents = (await app.request({ type: "agent_list", query: { limit: 200 } })).agents ?? [];
  const agent = agents.find((a) => a.id === agentId) ?? { id: agentId };
  const [files, { commits, totalCommitCount }, ctx] = await Promise.all([
    Promise.resolve(collectFiles(memoryRoot)),
    collectCommits(memoryRoot),
    collectContext(app, agent, conversationId).catch(() => ({})),
  ]);
  const data = {
    agent: { id: agentId, name: agent.name || agentId, serverUrl: process.env.LETTA_BASE_URL || "https://api.letta.com" },
    generatedAt: new Date().toISOString(),
    totalCommitCount,
    files,
    commits,
    ...ctx,
    selectedConversationId: conversationId ?? undefined,
  };
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  const html = template.replace("<!--LETTA_DATA_PLACEHOLDER-->", () => json);
  mkdirSync(viewersDir(), { recursive: true, mode: 0o700 });
  try {
    chmodSync(viewersDir(), 0o700);
  } catch {}
  const file = palacePath(agentId);
  writeFileSync(file, html);
  chmodSync(file, 0o600);
  return file;
}
