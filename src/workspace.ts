import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface RepoConfig {
  url: string;
  ssh_key?: string;
  push?: boolean;
  default_base?: string;
}

export interface RemoteConfig {
  host: string;
  port: number;
  state_dir: string;
  token_sha256_file: string;
  github_token_file?: string;
  repos: Record<string, RepoConfig>;
  max_concurrent: number;
  default_timeout_minutes: number;
  max_timeout_minutes: number;
  task_ttl_hours: number;
  max_tasks: number;
  max_patch_bytes: number;
  max_inline_diff_chars: number;
  push_branch_prefix: string;
  commit_author: string;
  allow_no_sandbox: boolean;
}

const DEFAULTS: Omit<RemoteConfig, "repos" | "token_sha256_file"> = {
  host: "127.0.0.1",
  port: 8799,
  state_dir: "/var/lib/capy-agy",
  max_concurrent: 2,
  default_timeout_minutes: 30,
  max_timeout_minutes: 90,
  task_ttl_hours: 24,
  max_tasks: 20,
  max_patch_bytes: 5 * 1024 * 1024,
  max_inline_diff_chars: 150_000,
  push_branch_prefix: "agy/",
  commit_author: "agy via capy-agy <capy-agy@users.noreply.github.com>",
  allow_no_sandbox: false,
};

export function loadConfig(path: string): RemoteConfig {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const cfg: RemoteConfig = { ...DEFAULTS, ...raw, repos: raw.repos ?? {} };
  if (!cfg.token_sha256_file) throw new Error("config: token_sha256_file is required");
  for (const [name, r] of Object.entries(cfg.repos)) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error("config: repo names must look like owner/name: " + name);
    if (!r.url) throw new Error("config: repos." + name + ".url is required");
  }
  return cfg;
}

export const BYPRODUCTS = ["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "node_modules", ".tox", ".venv", "*.pyc", ".DS_Store"];
const EXCLUDES = BYPRODUCTS.flatMap((p) => (p.startsWith("*") ? [":(exclude,glob)**/" + p] : [":(exclude,glob)**/" + p + "/**", ":(exclude,glob)**/" + p]));
const BYPRODUCT_RE = new RegExp("(^|/)(" + BYPRODUCTS.map((p) => p.replace(/[.]/g, "\\.").replace("*", "[^/]*")).join("|") + ")(/|$)");

export type TaskState = "preparing" | "ready" | "failed" | "closed";

export interface Task {
  id: string;
  repo: string;
  base: string;
  baseSha?: string;
  dir: string;
  state: TaskState;
  error?: string;
  runId?: string;
  patchApplied: boolean;
  baselineTree?: string;
  createdAt: number;
  lastUsed: number;
  events: string[];
  pushed?: Array<{ branch: string; commit: string }>;
  ready?: Promise<void>;
}

function event(t: Task, line: string) {
  t.events.push(new Date().toISOString().slice(11, 19) + " " + line);
  if (t.events.length > 50) t.events.splice(0, t.events.length - 50);
}

function clean(s: unknown): string {
  return String(s ?? "")
    .replace(/(https?:\/\/)[^@\s/]+@/g, "$1<redacted>@")
    .replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "<redacted>")
    .trim()
    .slice(0, 800);
}

export class Workspaces {
  readonly tasks = new Map<string, Task>();
  private locks = new Map<string, Promise<unknown>>();
  private readonly mirrors: string;
  private readonly taskRoot: string;
  private readonly storeFile: string;
  private readonly askpass: string;

  readonly cfg: RemoteConfig;

  constructor(cfg: RemoteConfig) {
    this.cfg = cfg;
    this.mirrors = join(cfg.state_dir, "mirrors");
    this.taskRoot = join(cfg.state_dir, "tasks");
    this.storeFile = join(cfg.state_dir, "tasks.json");
    this.askpass = join(cfg.state_dir, "git-askpass.sh");
    mkdirSync(this.mirrors, { recursive: true, mode: 0o700 });
    mkdirSync(this.taskRoot, { recursive: true, mode: 0o700 });
    writeFileSync(
      this.askpass,
      '#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) cat "$CAPY_AGY_GH_TOKEN_FILE" ;; esac\n',
      { mode: 0o700 },
    );
    this.load();
  }

  private load() {
    try {
      const stored: Task[] = JSON.parse(readFileSync(this.storeFile, "utf8"));
      for (const t of stored) if (t.state === "ready" && existsSync(t.dir)) this.tasks.set(t.id, { ...t, events: t.events ?? [] });
    } catch {}
    const known = new Set([...this.tasks.values()].map((t) => t.dir));
    for (const d of readdirSync(this.taskRoot)) {
      const dir = join(this.taskRoot, d);
      if (!known.has(dir)) this.removeDir(dir).catch(() => undefined);
    }
  }

  save() {
    const list = [...this.tasks.values()]
      .filter((t) => t.state === "ready")
      .map(({ ready, ...t }) => t);
    try {
      writeFileSync(this.storeFile, JSON.stringify(list, null, 2), { mode: 0o600 });
    } catch {}
  }

  repo(name: string): RepoConfig {
    const r = this.cfg.repos[name];
    if (!r) {
      const names = Object.keys(this.cfg.repos);
      throw new Error("Repository " + name + " is not on this server's allowlist. Allowed: " + (names.join(", ") || "(none configured)") + ".");
    }
    return r;
  }

  private gitEnv(r: RepoConfig): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" };
    if (r.ssh_key) {
      const kh = join(this.cfg.state_dir, "known_hosts");
      env.GIT_SSH_COMMAND = "ssh -i " + r.ssh_key + " -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=" + kh;
    } else if (this.cfg.github_token_file && /^https:\/\//.test(r.url)) {
      env.GIT_ASKPASS = this.askpass;
      env.CAPY_AGY_GH_TOKEN_FILE = this.cfg.github_token_file;
    }
    return env;
  }

  private async git(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
    try {
      const { stdout } = await exec("git", args, {
        cwd,
        env: opts.env ?? { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" },
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 64 * 1024 * 1024,
      });
      return stdout;
    } catch (e: any) {
      throw new Error("git " + args[0] + " failed: " + clean(e?.stderr || e?.message));
    }
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(key, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(key) === next) this.locks.delete(key);
    }
  }

  mirrorOf(name: string) {
    return join(this.mirrors, name.replace("/", "__") + ".git");
  }

  async listRepos() {
    return Object.entries(this.cfg.repos).map(([name, r]) => ({ repo: name, default_base: r.default_base ?? "main", push: !!r.push }));
  }

  create(input: { repo: string; base?: string; patch?: string }): Task {
    const r = this.repo(input.repo);
    if (input.patch && Buffer.byteLength(input.patch) > this.cfg.max_patch_bytes) {
      throw new Error("patch is larger than " + this.cfg.max_patch_bytes + " bytes; push your commits to a branch and pass it as base instead.");
    }
    const live = [...this.tasks.values()].filter((t) => t.state !== "closed" && t.state !== "failed");
    if (live.length >= this.cfg.max_tasks) {
      this.sweep(true);
      if ([...this.tasks.values()].filter((t) => t.state !== "closed" && t.state !== "failed").length >= this.cfg.max_tasks) {
        throw new Error(this.cfg.max_tasks + " task workspaces exist on the server. Close finished ones with agy_close.");
      }
    }
    const base = input.base?.trim() || r.default_base || "main";
    if (!/^[\w./-]+$/.test(base) || base.includes("..") || base.startsWith("-")) throw new Error("Invalid base ref " + base);
    const id = "task-" + randomUUID().slice(0, 8);
    const t: Task = { id, repo: input.repo, base, dir: join(this.taskRoot, id), state: "preparing", patchApplied: false, createdAt: Date.now(), lastUsed: Date.now(), events: [] };
    this.tasks.set(id, t);
    t.ready = this.prepare(t, r, input.patch).then(
      () => {
        t.state = "ready";
        this.save();
      },
      async (e) => {
        t.state = "failed";
        t.error = String((e as Error)?.message ?? e);
        event(t, "prepare failed: " + t.error);
        await this.removeDir(t.dir).catch(() => undefined);
      },
    );
    return t;
  }

  private async prepare(t: Task, r: RepoConfig, patch?: string) {
    const env = this.gitEnv(r);
    const mirror = this.mirrorOf(t.repo);
    await this.withLock(mirror, async () => {
      if (!existsSync(mirror)) {
        await this.git(this.mirrors, ["init", "--bare", "-q", mirror]);
        event(t, "created mirror");
      }
      event(t, "fetching " + t.repo);
      await this.git(mirror, ["fetch", "--prune", "--no-tags", "-q", r.url, "+refs/heads/*:refs/heads/*"], { env, timeoutMs: 180_000 });
      let sha: string | undefined;
      const isSha = /^[0-9a-f]{40}$/.test(t.base);
      for (const ref of isSha ? [t.base] : ["refs/heads/" + t.base]) {
        sha = (await this.git(mirror, ["rev-parse", "--verify", "-q", ref + "^{commit}"]).catch(() => ""))?.trim() || undefined;
      }
      if (!sha && isSha) {
        await this.git(mirror, ["fetch", "-q", r.url, t.base], { env, timeoutMs: 180_000 });
        sha = (await this.git(mirror, ["rev-parse", "--verify", "-q", t.base + "^{commit}"]).catch(() => ""))?.trim() || undefined;
      }
      if (!sha) throw new Error("Base " + t.base + " was not found in " + t.repo + " (pass a pushed branch name or a full 40-character commit sha).");
      t.baseSha = sha;
      await this.git(mirror, ["worktree", "add", "-q", "--detach", t.dir, sha]);
    });
    event(t, "worktree at " + t.baseSha!.slice(0, 12));
    if (patch?.trim()) {
      const pf = join(this.cfg.state_dir, t.id + ".patch");
      writeFileSync(pf, patch.endsWith("\n") ? patch : patch + "\n", { mode: 0o600 });
      try {
        await this.git(t.dir, ["apply", "--whitespace=nowarn", pf]);
      } catch (e) {
        throw new Error("Your patch does not apply on " + t.base + " (" + t.baseSha!.slice(0, 12) + "): " + (e as Error).message);
      } finally {
        rmSync(pf, { force: true });
      }
      t.patchApplied = true;
      event(t, "applied caller patch");
    }
    t.baselineTree = await this.tree(t);
  }

  private async tree(t: Task): Promise<string> {
    const index = join(this.cfg.state_dir, t.id + ".index");
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8", GIT_INDEX_FILE: index };
    try {
      await this.git(t.dir, ["read-tree", "HEAD"], { env });
      await this.git(t.dir, ["add", "-A", "--", ".", ...EXCLUDES], { env });
      return (await this.git(t.dir, ["write-tree"], { env })).trim();
    } finally {
      rmSync(index, { force: true });
    }
  }

  async diff(t: Task): Promise<{ diff: string; stat: string; files: string[]; byproducts: string[]; tree: string }> {
    const tree = await this.tree(t);
    const diff = await this.git(t.dir, ["diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", t.baselineTree!, tree]);
    const stat = (await this.git(t.dir, ["diff", "--stat", "--no-color", t.baselineTree!, tree])).trim();
    const files = (await this.git(t.dir, ["diff", "--name-status", "--no-color", t.baselineTree!, tree])).trim().split("\n").filter(Boolean);
    const untracked = (await this.git(t.dir, ["ls-files", "-o", "--exclude-standard"])).split("\n").filter(Boolean);
    const byproducts = [...new Set(untracked.filter((p) => BYPRODUCT_RE.test(p)).map((p) => p.replace(/^(.*?(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|node_modules|\.tox|\.venv))\/.*$/, "$1/")))].slice(0, 30);
    return { diff, stat, files, byproducts, tree };
  }

  async push(t: Task, branch: string | undefined, message: string) {
    const r = this.repo(t.repo);
    if (!r.push) throw new Error("Pushing is disabled for " + t.repo + " on this server (repos." + t.repo + ".push).");
    const name = branch?.trim() || this.cfg.push_branch_prefix + t.id;
    if (!name.startsWith(this.cfg.push_branch_prefix) || !/^[\w./-]+$/.test(name) || name.includes("..") || name.endsWith("/") || name.endsWith(".lock")) {
      throw new Error("Branch names must start with " + this.cfg.push_branch_prefix + " (got " + name + ").");
    }
    const { tree, files } = await this.diff(t);
    if (!files.length && !t.patchApplied) throw new Error("No changes to push.");
    const m = /^(.*?)\s*<([^>]+)>$/.exec(this.cfg.commit_author);
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: "C.UTF-8",
      GIT_AUTHOR_NAME: m?.[1] ?? "capy-agy",
      GIT_AUTHOR_EMAIL: m?.[2] ?? "capy-agy@localhost",
      GIT_COMMITTER_NAME: m?.[1] ?? "capy-agy",
      GIT_COMMITTER_EMAIL: m?.[2] ?? "capy-agy@localhost",
    };
    const commit = (await this.git(t.dir, ["commit-tree", tree, "-p", t.baseSha!, "-m", message], { env })).trim();
    await this.git(t.dir, ["push", "-q", r.url, commit + ":refs/heads/" + name], { env: this.gitEnv(r), timeoutMs: 180_000 });
    (t.pushed ??= []).push({ branch: name, commit });
    event(t, "pushed " + name + " @ " + commit.slice(0, 12));
    this.save();
    return { branch: name, commit, base_sha: t.baseSha, includes_caller_patch: t.patchApplied };
  }

  private async removeDir(dir: string) {
    for (const name of Object.keys(this.cfg.repos)) {
      const mirror = this.mirrorOf(name);
      if (existsSync(mirror)) await this.git(mirror, ["worktree", "remove", "--force", dir]).catch(() => undefined);
    }
    rmSync(dir, { recursive: true, force: true });
    for (const name of Object.keys(this.cfg.repos)) {
      const mirror = this.mirrorOf(name);
      if (existsSync(mirror)) await this.git(mirror, ["worktree", "prune"]).catch(() => undefined);
    }
  }

  async close(t: Task) {
    t.state = "closed";
    this.tasks.delete(t.id);
    this.save();
    await this.removeDir(t.dir);
  }

  isBusy?: (t: Task) => boolean;

  sweep(force = false) {
    const ttl = this.cfg.task_ttl_hours * 3600_000;
    const live = [...this.tasks.values()].sort((a, b) => a.lastUsed - b.lastUsed);
    for (const t of live) {
      if (t.state === "preparing" || this.isBusy?.(t)) continue;
      const expired = Date.now() - t.lastUsed > ttl || t.state === "failed";
      const evict = force && live.length > this.cfg.max_tasks / 2 && Date.now() - t.lastUsed > 3600_000;
      if (expired || evict) this.close(t).catch(() => undefined);
    }
  }

  inside(dir: string) {
    return resolve(dir).startsWith(this.taskRoot + "/");
  }
}
