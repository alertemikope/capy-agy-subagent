import { basename, isAbsolute, relative, resolve } from "node:path";
import { realpathSync } from "node:fs";

export type PolicyName = "workspace" | "read-only" | "trusted";
export type Verdict = "allow" | "deny" | "ask";

export interface PermissionDecision {
  verdict: Verdict;
  reason: string;
}

export interface ToolCallLike {
  toolCallId?: string;
  title?: string | null;
  kind?: string | null;
  locations?: Array<{ path: string }> | null;
  rawInput?: unknown;
  content?: unknown;
}

const READ_KINDS = new Set(["read", "search", "think"]);
const WRITE_KINDS = new Set(["edit", "delete", "move"]);

const DENY_COMMANDS: Array<[RegExp, string]> = [
  [/\bsudo\b|\bdoas\b|\bsu\s/, "privilege escalation"],
  [/\bgit\s+(push|commit|rebase|merge|tag|cherry-pick|revert|am|stash|reset|clean|checkout|switch|restore|branch\s+-[dDmM]|remote|config|update-ref|filter-branch|gc)\b/, "git mutation (the calling Capy agent owns git)"],
  [/\bgh\s/, "GitHub CLI (the calling Capy agent owns publishing)"],
  [/\brm\s+(-[a-zA-Z]*\s+)*(\/|~|\$HOME|\.\.)(\s|\/|$)/, "delete outside the workspace"],
  [/\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/, "piping a download into a shell"],
  [/\b(mkfs|diskutil|dd\s+if=|shutdown|reboot|launchctl|crontab|osascript)\b/, "system-level command"],
  [/\bsecurity\s+(find|dump|export|unlock)/, "keychain access"],
  [/(\.gemini|antigravity|gcloud|application_default_credentials|oauth|\.config\/gh|\.ssh|\.aws|\.netrc|\.npmrc|\.pypirc|\.docker\/config)/i, "credential store access"],
  [/(^|[\s;&|])(printenv|env|set)\s*($|[;&|])/, "dumping the environment"],
  [/--dangerously-skip-permissions/, "permission bypass"],
  [/\b(npm|pnpm|yarn|bun)\s+(publish|login|adduser|token)\b/, "package registry publishing or login"],
];

const ALLOW_SEGMENT: RegExp[] = [
  /^(npm|pnpm|yarn|bun)\s+(run\s+)?(test|lint|build|typecheck|type-check|check|format|fmt|tsc|vitest|jest|eslint)(\s|:|$)/,
  /^(npm|pnpm|yarn)\s+(ls|list|why|outdated)\b/,
  /^(npx|pnpm\s+exec|bunx)\s+(tsc|eslint|prettier|vitest|jest|biome|mocha|ava|playwright\s+test)\b/,
  /^(python3?|uv\s+run)\s+(-m\s+(pytest|unittest|mypy|ruff|black|pyflakes|compileall)\b|-c\s)/,
  /^(pytest|mypy|ruff|black|flake8|pyright|tsc|eslint|prettier|biome|vitest|jest)\b/,
  /^go\s+(test|build|vet|fmt)\b/,
  /^cargo\s+(test|build|check|clippy|fmt)\b/,
  /^make(\s+(test|check|lint|build|fmt))?\s*$/,
  /^git\s+(status|diff|log|show|blame|ls-files|rev-parse|grep)\b/,
  /^(ls|cat|head|tail|wc|grep|rg|find|pwd|echo|sort|uniq|diff|file|stat|which|tree|sed\s+-n|awk)\b/,
  /^cd\s+\S+$/,
];

const SENSITIVE_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|[^/]*\.(pem|key|p12|pfx|keystore)|id_(rsa|ed25519|ecdsa|dsa)[^/]*|\.netrc|\.npmrc|\.pypirc|credentials(\.json)?|secrets?\.(json|ya?ml|toml))$/i;

function canonical(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let dir = abs;
  while (true) {
    try {
      return resolve(realpathSync(dir), ...tail);
    } catch {
      const parent = resolve(dir, "..");
      if (parent === dir) return abs;
      tail.unshift(basename(dir));
      dir = parent;
    }
  }
}

export function isInside(path: string, roots: string[]): boolean {
  const target = canonical(path);
  return roots.some((root) => {
    const rel = relative(canonical(root), target);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

const PATH_KEY = /(path|file|dir|cwd|directory|target|destination|source)$/i;

export function collectPaths(call: ToolCallLike, cwd: string): string[] {
  const out = new Set<string>();
  const add = (p: string) => out.add(resolve(cwd, p.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")));
  for (const loc of call.locations ?? []) if (loc?.path) add(loc.path);
  const visit = (value: unknown, key: string, depth: number) => {
    if (depth > 4 || value == null) return;
    if (typeof value === "string") {
      if (PATH_KEY.test(key) && /^(\/|~|\.)/.test(value)) add(value);
      return;
    }
    if (Array.isArray(value)) value.forEach((v) => visit(v, key, depth + 1));
    else if (typeof value === "object") for (const [k, v] of Object.entries(value)) visit(v, k, depth + 1);
  };
  visit(call.rawInput, "", 0);
  if (Array.isArray(call.content)) for (const c of call.content as any[]) if (c?.type === "diff" && typeof c.path === "string") add(c.path);
  return [...out];
}

export function commandOf(call: ToolCallLike): string | undefined {
  const raw = call.rawInput as Record<string, unknown> | undefined;
  const cmd = raw?.CommandLine ?? raw?.commandLine ?? raw?.command ?? raw?.cmd ?? raw?.Command;
  if (typeof cmd === "string") return cmd;
  if (Array.isArray(cmd)) return cmd.join(" ");
  return undefined;
}

export function isAllowlistedCommand(cmd: string): boolean {
  if (/[`]|\$\(|>\s*[^&\s]|<\(/.test(cmd.replace(/2>&1|>\s*\/dev\/null/g, ""))) return false;
  const segments = cmd.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
  return segments.length > 0 && segments.every((s) => ALLOW_SEGMENT.some((re) => re.test(s)));
}

export function isQuestion(call: ToolCallLike): boolean {
  return typeof call.toolCallId === "string" && call.toolCallId.startsWith("interaction_");
}

export function decide(policy: PolicyName, call: ToolCallLike, roots: string[], cwd: string): PermissionDecision {
  if (isQuestion(call)) return { verdict: "ask", reason: "agy is asking the caller a question" };
  const kind = call.kind ?? "other";
  const paths = collectPaths(call, cwd);
  const outside = paths.filter((p) => !isInside(p, roots));
  if (outside.length) return { verdict: "deny", reason: `path outside the workspace: ${outside.slice(0, 3).join(", ")}` };
  const sensitive = paths.filter((p) => SENSITIVE_FILE.test(p));
  if (sensitive.length) return { verdict: "deny", reason: `sensitive file: ${sensitive.slice(0, 3).join(", ")}` };

  if (READ_KINDS.has(kind)) return { verdict: "allow", reason: `${kind} inside the workspace` };
  if (policy === "read-only") return { verdict: "deny", reason: `read-only policy rejects ${kind}` };
  if (WRITE_KINDS.has(kind)) return { verdict: "allow", reason: `${kind} inside the workspace` };

  if (kind === "execute") {
    const cmd = commandOf(call) ?? call.title ?? "";
    for (const [re, why] of DENY_COMMANDS) if (re.test(cmd)) return { verdict: "deny", reason: `blocked command: ${why}` };
    if (isAllowlistedCommand(cmd)) return { verdict: "allow", reason: "allowlisted build/test/read command" };
    if (policy === "trusted") return { verdict: "allow", reason: "trusted policy allows workspace commands" };
    return { verdict: "ask", reason: "command not on the allowlist" };
  }
  if (kind === "switch_mode") return { verdict: "deny", reason: "the caller controls agy's mode" };
  if (kind === "fetch") return policy === "trusted" ? { verdict: "allow", reason: "trusted policy" } : { verdict: "ask", reason: "network access" };
  return policy === "trusted" ? { verdict: "allow", reason: "trusted policy" } : { verdict: "ask", reason: `unclassified tool kind ${kind}` };
}
