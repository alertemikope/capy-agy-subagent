import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { client, ndJsonStream, type ClientConnection, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { agyEnv, resolveAgy, runAgy } from "./binary.js";
import { commandOf, decide, isQuestion, type PolicyName } from "./policy.js";
import { changes, snapshot, type GitChanges, type GitSnapshot } from "./git.js";

export const VERSION = "0.2.0";
export type RunStatus = "running" | "completed" | "failed" | "cancelled";
export type Backend = "acp" | "headless";
export type AskHandling = "caller" | "deny" | "allow";

export interface StartOptions {
  prompt: string;
  cwd: string;
  model?: string;
  effort?: string;
  mode?: "default" | "plan";
  policy?: PolicyName;
  addDirs?: string[];
  sandbox?: boolean;
  backend?: Backend | "auto";
  timeoutMinutes?: number;
  sessionId?: string;
}

export interface PendingRequest {
  id: string;
  kind: string;
  title: string;
  question: boolean;
  command?: string;
  reason: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  expiresAt: number;
  settle: (optionId: string | undefined, note: string) => void;
}

interface ToolCallState {
  title: string;
  kind: string;
  status: string;
  paths: string[];
}

interface Turn {
  prompt: string;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  stopReason?: string;
  text: string;
  toolCalls: Map<string, ToolCallState>;
  gated: Set<string>;
  permissions: Array<{ title: string; kind: string; outcome: string; reason: string }>;
  gitBefore: GitSnapshot;
  git?: GitChanges;
  error?: string;
  usage?: unknown;
  done: Promise<void>;
  finish: () => void;
}

export interface Run {
  id: string;
  sessionId?: string;
  backend: Backend;
  cwd: string;
  roots: string[];
  policy: PolicyName;
  sandbox: boolean;
  model?: string;
  effort?: string;
  confirmed: Record<string, string>;
  mode: "default" | "plan";
  title?: string;
  turns: Turn[];
  events: string[];
  pending: Map<string, PendingRequest>;
  replaying: boolean;
  timeoutMinutes: number;
  timer?: NodeJS.Timeout;
  turnOffset: number;
  resumed: boolean;
}

const MAX_EVENTS = 300;
const MAX_TEXT = 60_000;
const ASK_TIMEOUT_MS = 120_000;
const STATE_FILE = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "capy-agy-subagent", "runs.json");

const BOUNDARY = [
  "[Delegated by a Capy coding agent through capy-agy-subagent]",
  "Work only inside the workspace directory. Edit files and run local build/test commands as needed.",
  "Do not commit, push, create branches, change git history or config, publish packages, or touch credentials; the calling agent reviews and commits your changes.",
  "End with a short summary: what you changed (files), how you verified it, and anything left undone.",
  "Write the summary in the same language as the task below, and name files with plain repository-relative paths (no file:// links).",
  "",
  "Task:",
].join("\n");

function pushEvent(run: Run, line: string) {
  run.events.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS);
}

export function redact(s: string): string {
  return s
    .replace(/(ya29\.|1\/\/|AIza)[A-Za-z0-9_\-.]+/g, "<redacted>")
    .replace(/(token|secret|password|authorization|api[_-]?key)(["'\s:=]+)[^\s"',}]+/gi, "$1$2<redacted>");
}

function explain(err: unknown): string {
  const e = err as any;
  const msg = String(e?.message ?? e);
  if (e?.code === -32000 || /authentication required/i.test(msg)) {
    return "agy is not signed in. Ask the person to run `agy` (or `agy login`) in a terminal on this machine, then retry.";
  }
  if (e?.code === -32002 || /session not found/i.test(msg)) {
    return "agy session not found (unknown id, or created in another workspace). Start a new run instead.";
  }
  return redact(msg);
}

interface StoredRun {
  id: string;
  sessionId?: string;
  backend: Backend;
  cwd: string;
  roots: string[];
  policy: PolicyName;
  sandbox: boolean;
  model?: string;
  effort?: string;
  mode: "default" | "plan";
  title?: string;
  turnCount?: number;
  updatedAt: string;
}

function loadStore(): Record<string, StoredRun> {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function persist(run: Run) {
  try {
    const store = loadStore();
    store[run.id] = {
      id: run.id,
      sessionId: run.sessionId,
      backend: run.backend,
      cwd: run.cwd,
      roots: run.roots,
      policy: run.policy,
      sandbox: run.sandbox,
      model: run.model,
      effort: run.effort,
      mode: run.mode,
      title: run.title,
      turnCount: run.turnOffset + run.turns.length,
      updatedAt: new Date().toISOString(),
    };
    const entries = Object.values(store).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 200);
    mkdirSync(join(STATE_FILE, ".."), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(Object.fromEntries(entries.map((r) => [r.id, r])), null, 2), { mode: 0o600 });
  } catch {}
}

class AgyConnection {
  proc!: ChildProcess;
  conn!: ClientConnection;
  stderrTail = "";
  alive = false;
  ready: Promise<void>;

  constructor(private readonly manager: Manager, readonly sandbox: boolean, readonly cwd?: string) {
    this.ready = this.start();
  }

  private async start() {
    const bin = await resolveAgy();
    const args = ["acp"];
    if (this.sandbox) args.push("--sandbox");
    this.proc = spawn(bin.realPath, args, { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"], env: agyEnv(), detached: process.platform !== "win32" });
    this.alive = true;
    this.proc.stderr!.on("data", (d) => {
      this.stderrTail = (this.stderrTail + String(d)).slice(-4000);
    });
    const exited = new Promise<never>((_, reject) => {
      this.proc.on("exit", (code, signal) => {
        this.alive = false;
        const msg = `agy acp exited (code ${code}, signal ${signal}). ${redact(this.stderrTail.slice(-800))}`;
        this.manager.onConnectionLost(this, msg);
        reject(new Error(msg));
      });
      this.proc.on("error", (e) => {
        this.alive = false;
        reject(e);
      });
    });
    exited.catch(() => {});
    const stream = ndJsonStream(
      Writable.toWeb(this.proc.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(this.proc.stdout!) as unknown as ReadableStream<Uint8Array>,
    );
    const app = client({ name: "capy-agy-subagent" })
      .onRequest("session/request_permission", ({ params }) => this.manager.onPermission(params))
      .onNotification("session/update", ({ params }) => this.manager.onUpdate(params));
    this.conn = app.connect(stream);
    const init = (await Promise.race([
      this.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "capy-agy-subagent", version: VERSION },
      }),
      exited,
      new Promise((_, rej) => setTimeout(() => rej(new Error("agy acp initialize timed out after 60s")), 60_000)),
    ])) as any;
    if (init?.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version ${init?.protocolVersion}`);
  }

  kill() {
    this.alive = false;
    const pid = this.proc?.pid;
    if (!pid) return;
    try {
      if (process.platform !== "win32") process.kill(-pid, "SIGTERM");
      else this.proc.kill();
    } catch {
      this.proc.kill();
    }
  }
}

function flatValues(opt: any): Set<string> {
  return new Set<string>((opt?.options ?? []).flatMap((x: any) => (x.options ? x.options : [x])).map((x: any) => x.value));
}

function planConfig(model: string | undefined, effort: string | undefined, options: any[]) {
  const out: Array<{ configId: string; value: string }> = [];
  const modelOpt = options.find((o) => o.id === "model" || o.category === "model");
  const levelOpt = options.find((o) => o.id === "thought_level" || o.category === "thought_level");
  let level = effort;
  if (model) {
    if (!modelOpt) throw new Error("agy did not offer a model option for this session.");
    const mv = flatValues(modelOpt);
    if (mv.has(model)) out.push({ configId: modelOpt.id, value: model });
    else {
      const m = /^(.*)-(none|low|medium|high|xhigh|max)$/.exec(model);
      if (!m || !mv.has(m[1])) {
        throw new Error(`Unknown agy model "${model}". Available: ${[...mv].join(", ")} (optionally suffixed with -low/-medium/-high/-xhigh).`);
      }
      out.push({ configId: modelOpt.id, value: m[1] });
      level ??= m[2];
    }
  }
  if (level) {
    if (!levelOpt) throw new Error(`The selected agy model has no thinking-level option; drop effort "${level}".`);
    if (!flatValues(levelOpt).has(level)) throw new Error(`Unknown effort "${level}". Available: ${[...flatValues(levelOpt)].join(", ")}`);
    out.push({ configId: levelOpt.id, value: level });
  }
  return out;
}

function currentConfig(options: any[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const o of options ?? []) if (["model", "thought_level", "mode"].includes(o.id) && o.currentValue != null) out[o.id] = String(o.currentValue);
  return out;
}

export class Manager {
  private connections = new Map<string, AgyConnection>();
  readonly runs = new Map<string, Run>();
  private bySession = new Map<string, Run>();
  private headlessAbort = new Map<string, AbortController>();
  readonly maxConcurrent = Math.max(1, Number(process.env.CAPY_AGY_MAX_CONCURRENT ?? 2));

  constructor(readonly askHandling: AskHandling = "caller") {}

  private key(run: Run) {
    return `${run.sandbox ? "sandbox" : "open"}:${run.cwd}`;
  }

  private async connection(run: Run): Promise<AgyConnection> {
    const key = this.key(run);
    let c = this.connections.get(key);
    if (!c || !c.alive) {
      c = new AgyConnection(this, run.sandbox, run.cwd);
      this.connections.set(key, c);
      c.ready.catch(() => this.connections.delete(key));
    }
    await c.ready;
    return c;
  }

  onConnectionLost(c: AgyConnection, msg: string) {
    for (const [k, v] of this.connections) if (v === c) this.connections.delete(k);
    for (const run of this.runs.values()) {
      if (run.backend === "acp" && run.sandbox === c.sandbox && run.cwd === c.cwd && run.turns.at(-1)?.status === "running") {
        this.endTurn(run, "failed", undefined, msg);
      }
    }
  }

  async onPermission(params: any): Promise<RequestPermissionResponse> {
    const run = this.bySession.get(params.sessionId);
    const options: any[] = params.options ?? [];
    const select = (o: any): RequestPermissionResponse =>
      o ? { outcome: { outcome: "selected" as const, optionId: o.optionId } } : { outcome: { outcome: "cancelled" as const } };
    const rejectOpt = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
    const allowOpt = options.find((o) => o.kind === "allow_once");
    if (!run) return select(rejectOpt);
    const call = params.toolCall ?? {};
    const question = isQuestion(call);
    const d = decide(run.policy, call, run.roots, run.cwd);
    const title = String(call.title ?? call.kind ?? "tool");
    const turn = run.turns.at(-1);
    if (call.toolCallId) turn?.gated.add(call.toolCallId);
    const record = (outcome: string, reason: string) => {
      turn?.permissions.push({ title, kind: call.kind ?? "other", outcome, reason });
      pushEvent(run, `permission ${outcome.toUpperCase()} [${question ? "question" : call.kind ?? "other"}] ${title} (${reason})`);
    };
    if (d.verdict === "allow") {
      record(allowOpt ? "allow" : "deny", allowOpt ? d.reason : "no allow_once option offered");
      return select(allowOpt ?? rejectOpt);
    }
    if (d.verdict === "deny" || this.askHandling === "deny" || (this.askHandling === "allow" && question)) {
      record("deny", d.verdict === "deny" ? d.reason : `${d.reason}; no caller to ask (fail closed)`);
      return question ? { outcome: { outcome: "cancelled" as const } } : select(rejectOpt);
    }
    if (this.askHandling === "allow") {
      record("allow", `${d.reason}; allowed by --allow-asks`);
      return select(allowOpt ?? rejectOpt);
    }
    const id = `req-${randomUUID().slice(0, 6)}`;
    return new Promise<RequestPermissionResponse>((resolveReq) => {
      const timer = setTimeout(() => pending.settle(undefined, "no decision within 120s (fail closed)"), ASK_TIMEOUT_MS);
      const pending: PendingRequest = {
        id,
        kind: question ? "question" : call.kind ?? "other",
        title,
        question,
        command: commandOf(call),
        reason: d.reason,
        options: options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
        expiresAt: Date.now() + ASK_TIMEOUT_MS,
        settle: (optionId, note) => {
          clearTimeout(timer);
          run.pending.delete(id);
          const chosen = options.find((o) => o.optionId === optionId);
          if (!chosen) {
            record("deny", note);
            resolveReq(question ? { outcome: { outcome: "cancelled" as const } } : select(rejectOpt));
            return;
          }
          const safe = chosen.kind === "allow_always" ? allowOpt ?? chosen : chosen;
          record(question ? `answered "${safe.name}"` : safe.kind.startsWith("allow") ? "allow" : "deny", note);
          resolveReq(select(safe));
        },
      };
      run.pending.set(id, pending);
      pushEvent(run, `waiting for caller decision ${id}: [${pending.kind}] ${title}`);
    });
  }

  decidePending(runId: string, requestId: string, choice: string, note?: string) {
    const run = this.get(runId);
    const req = run.pending.get(requestId);
    if (!req) throw new Error(`No pending request ${requestId} on ${run.id} (it may have expired and been denied).`);
    let optionId: string | undefined;
    if (choice === "allow") optionId = req.options.find((o) => o.kind === "allow_once")?.optionId;
    else if (choice === "deny") optionId = req.options.find((o) => o.kind === "reject_once")?.optionId ?? req.options.find((o) => o.kind.startsWith("reject"))?.optionId;
    else optionId = req.options.find((o) => o.optionId === choice || o.name === choice)?.optionId;
    if (!optionId && choice !== "deny") throw new Error(`Unknown choice "${choice}". Use allow, deny, or one of: ${req.options.map((o) => o.optionId).join(", ")}`);
    req.settle(optionId, `decided by caller${note ? `: ${note}` : ""}`);
    return run;
  }

  onUpdate(params: any) {
    const run = this.bySession.get(params.sessionId);
    if (!run || run.replaying) return;
    const turn = run.turns.at(-1);
    const u = params.update ?? {};
    if (process.env.CAPY_AGY_DEBUG) console.error("UPDATE", JSON.stringify(u).slice(0, 400));
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (turn && u.content?.type === "text" && turn.text.length < MAX_TEXT) turn.text += u.content.text;
        break;
      case "tool_call":
      case "tool_call_update": {
        if (!turn) break;
        const prev = turn.toolCalls.get(u.toolCallId);
        const paths = Array.isArray(u.locations) && u.locations.length ? u.locations.map((l: any) => relative(run.cwd, resolve(run.cwd, String(l.path))) || ".") : prev?.paths ?? [];
        const next = { title: u.title ?? prev?.title ?? u.toolCallId, kind: u.kind ?? prev?.kind ?? "other", status: u.status ?? prev?.status ?? "pending", paths };
        turn.toolCalls.set(u.toolCallId, next);
        if (!prev || prev.status !== next.status) pushEvent(run, `tool [${next.kind}] ${next.title}: ${next.status}`);
        break;
      }
      case "plan":
        pushEvent(run, `plan: ${(u.entries ?? []).map((e: any) => `[${e.status}] ${e.content}`).join(" | ").slice(0, 600)}`);
        break;
      case "session_info_update":
        if (u.title) run.title = u.title;
        break;
      case "config_option_update":
        if (u.configOptions) Object.assign(run.confirmed, currentConfig(u.configOptions));
        break;
      case "usage_update":
        if (turn && u._meta?.antigravity?.turnUsage) turn.usage = u._meta.antigravity.turnUsage;
        break;
    }
  }

  private async endTurn(run: Run, status: RunStatus, stopReason?: string, error?: string) {
    const turn = run.turns.at(-1);
    if (!turn || turn.status !== "running") return;
    if (run.timer) clearTimeout(run.timer);
    for (const p of [...run.pending.values()]) p.settle(undefined, "turn ended");
    turn.status = status;
    turn.stopReason = stopReason;
    turn.error = error;
    turn.endedAt = Date.now();
    pushEvent(run, `turn ${status}${stopReason ? ` (${stopReason})` : ""}${error ? `: ${error}` : ""}`);
    turn.git = await changes(run.cwd, turn.gitBefore).catch(() => undefined);
    persist(run);
    turn.finish();
  }

  private running(): number {
    return [...this.runs.values()].filter((r) => r.turns.at(-1)?.status === "running").length;
  }

  async start(opts: StartOptions): Promise<Run> {
    const cwd = resolve(opts.cwd);
    const roots = [cwd, ...(opts.addDirs ?? []).map((d) => resolve(cwd, d))];
    for (const d of roots) if (!statSync(d, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a directory: ${d}`);
    if (roots.some((d) => d === "/" || d === homedir())) throw new Error("Refusing to use / or the home directory as the agy workspace; pass a project directory.");
    if (this.running() >= this.maxConcurrent) {
      throw new Error(`${this.maxConcurrent} agy runs are already in progress (personal quota guard). Wait for one to finish or raise CAPY_AGY_MAX_CONCURRENT.`);
    }
    const run: Run = {
      id: `agy-${randomUUID().slice(0, 8)}`,
      backend: "acp",
      cwd,
      roots,
      policy: opts.policy ?? "workspace",
      sandbox: opts.sandbox ?? process.env.CAPY_AGY_SANDBOX !== "0",
      model: opts.model,
      effort: opts.effort,
      confirmed: {},
      mode: opts.mode ?? "default",
      turns: [],
      events: [],
      pending: new Map(),
      replaying: false,
      timeoutMinutes: opts.timeoutMinutes ?? 30,
      turnOffset: 0,
      resumed: !!opts.sessionId,
    };
    if (opts.sessionId) {
      const prior = Object.values(loadStore()).find((r) => r.sessionId === opts.sessionId);
      if (prior) {
        run.id = prior.id;
        run.title = prior.title;
        run.turnOffset = prior.turnCount ?? 1;
      }
    }
    const backend = opts.backend ?? (process.env.CAPY_AGY_BACKEND as Backend | undefined) ?? "auto";
    if (backend === "headless") {
      run.backend = "headless";
      run.sessionId = opts.sessionId;
    } else {
      try {
        await this.openAcpSession(run, opts.sessionId);
      } catch (err) {
        const why = explain(err);
        if (backend === "acp" || /not signed in|Unknown agy model|Unknown effort|no thinking-level|session not found/i.test(why)) throw new Error(why);
        pushEvent(run, `ACP unavailable, falling back to headless agy -p: ${why.slice(0, 300)}`);
        run.backend = "headless";
        run.sessionId = opts.sessionId;
      }
    }
    this.runs.set(run.id, run);
    await this.prompt(run, opts.prompt);
    return run;
  }

  private async openAcpSession(run: Run, resumeId?: string) {
    const c = await this.connection(run);
    const base = { cwd: run.cwd, mcpServers: [], ...(run.roots.length > 1 ? { additionalDirectories: run.roots.slice(1) } : {}) };
    let res: any;
    if (resumeId) {
      this.bySession.set(resumeId, run);
      run.sessionId = resumeId;
      try {
        res = await c.conn.agent.request("session/resume" as any, { ...base, sessionId: resumeId } as any);
      } catch (e: any) {
        if (e?.code === -32002) throw e;
        run.replaying = true;
        try {
          res = await c.conn.agent.request("session/load", { ...base, sessionId: resumeId } as any);
        } finally {
          run.replaying = false;
        }
      }
    } else {
      res = await c.conn.agent.request("session/new", base as any);
      run.sessionId = res.sessionId;
      this.bySession.set(res.sessionId, run);
    }
    let options: any[] = res?.configOptions ?? [];
    run.confirmed = currentConfig(options);
    for (const set of planConfig(run.model, run.effort, options)) {
      const r: any = await c.conn.agent.request("session/set_config_option" as any, { sessionId: run.sessionId, configId: set.configId, value: set.value } as any);
      if (r?.configOptions) options = r.configOptions;
      run.confirmed = { ...run.confirmed, ...currentConfig(options) };
    }
    if (run.mode === "plan") {
      await c.conn.agent.request("session/set_mode", { sessionId: run.sessionId!, modeId: "plan" });
      run.confirmed.mode = "plan";
    }
    pushEvent(run, `ACP session ${resumeId ? "resumed" : "created"}: ${run.sessionId} ${JSON.stringify(run.confirmed)}`);
    persist(run);
  }

  private async prompt(run: Run, prompt: string) {
    if (run.turns.at(-1)?.status === "running") throw new Error(`Run ${run.id} is still running; wait for it or cancel it first.`);
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    const turn: Turn = {
      prompt,
      startedAt: Date.now(),
      status: "running",
      text: "",
      toolCalls: new Map(),
      gated: new Set(),
      permissions: [],
      gitBefore: await snapshot(run.cwd),
      done,
      finish,
    };
    run.turns.push(turn);
    pushEvent(run, `turn ${run.turnOffset + run.turns.length} started (${run.backend}${run.sandbox ? ", sandbox" : ""})`);
    if (run.timeoutMinutes > 0) {
      run.timer = setTimeout(() => {
        pushEvent(run, `timeout after ${run.timeoutMinutes} min, cancelling`);
        this.cancel(run.id).catch(() => undefined);
      }, run.timeoutMinutes * 60_000);
    }
    const text = run.turns.length === 1 && !run.resumed ? `${BOUNDARY}\n${prompt}` : prompt;
    if (run.backend === "headless") {
      this.runHeadless(run, turn, text).catch((e) => this.endTurn(run, "failed", undefined, explain(e)));
      return;
    }
    const c = await this.connection(run);
    c.conn.agent
      .request("session/prompt", { sessionId: run.sessionId!, prompt: [{ type: "text", text }] })
      .then((r: any) => {
        turn.usage = r?.usage ?? turn.usage;
        return this.endTurn(run, r?.stopReason === "cancelled" ? "cancelled" : "completed", r?.stopReason);
      })
      .catch((e: any) => this.endTurn(run, "failed", undefined, explain(e)));
  }

  private async runHeadless(run: Run, turn: Turn, text: string) {
    const args = ["-p", text, "--output-format", "json"];
    if (run.policy === "read-only" || run.mode === "plan") args.push("--mode", "plan");
    if (run.model) args.push("--model", run.model);
    if (run.effort) args.push("--effort", run.effort);
    if (run.sandbox) args.push("--sandbox");
    if (run.sessionId) args.push("--conversation", run.sessionId);
    for (const d of run.roots.slice(1)) args.push("--add-dir", d);
    const bin = await resolveAgy();
    const ac = new AbortController();
    this.headlessAbort.set(run.id, ac);
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((res, rej) => {
      const p = spawn(bin.realPath, args, { cwd: run.cwd, env: agyEnv(), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
      ac.signal.addEventListener("abort", () => {
        try {
          process.kill(-p.pid!, "SIGTERM");
        } catch {
          p.kill();
        }
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
      p.on("error", rej);
      p.on("close", () => res({ stdout: out, stderr: err }));
    }).finally(() => this.headlessAbort.delete(run.id));
    const line = stdout.trim().split("\n").filter((l) => l.startsWith("{")).at(-1);
    if (!line) throw new Error(`agy -p produced no JSON. ${redact(stderr.slice(-600))}`);
    const json = JSON.parse(line);
    run.sessionId = json.conversation_id ?? run.sessionId;
    turn.text = String(json.response ?? "").slice(0, MAX_TEXT);
    turn.usage = json.usage;
    const denied = stderr.split("\n").filter((l) => /denied|requires approval|permission/i.test(l)).slice(-10);
    for (const l of denied) turn.permissions.push({ title: redact(l.trim()).slice(0, 200), kind: "headless", outcome: "deny", reason: "soft-denied by agy headless mode" });
    const ok = json.status === "SUCCESS";
    await this.endTurn(run, ok ? "completed" : json.status === "CANCELED" ? "cancelled" : "failed", json.status, ok ? undefined : redact(String(json.error ?? json.status)));
  }

  get(runId: string): Run {
    const live = this.runs.get(runId) ?? [...this.runs.values()].find((x) => x.sessionId === runId);
    if (live) return live;
    const stored = loadStore()[runId] ?? Object.values(loadStore()).find((r) => r.sessionId === runId);
    if (!stored) throw new Error(`Unknown run ${runId}.`);
    const run: Run = { ...stored, confirmed: {}, turns: [], events: [], pending: new Map(), replaying: false, timeoutMinutes: 30, turnOffset: stored.turnCount ?? 0, resumed: true };
    this.runs.set(run.id, run);
    return run;
  }

  async followUp(runId: string, prompt: string) {
    const run = this.get(runId);
    if (this.running() >= this.maxConcurrent && run.turns.at(-1)?.status !== "running") {
      throw new Error(`${this.maxConcurrent} agy runs are already in progress (personal quota guard).`);
    }
    if (run.backend === "acp" && (!this.bySession.has(run.sessionId!) || !this.connections.get(this.key(run))?.alive)) {
      try {
        await this.openAcpSession(run, run.sessionId);
      } catch (e) {
        throw new Error(explain(e));
      }
    }
    await this.prompt(run, prompt);
    return run;
  }

  async cancel(runId: string) {
    const run = this.get(runId);
    const turn = run.turns.at(-1);
    if (turn?.status !== "running") return run;
    if (run.backend === "headless") {
      this.headlessAbort.get(run.id)?.abort();
      await this.endTurn(run, "cancelled", "cancelled");
      return run;
    }
    for (const p of [...run.pending.values()]) p.settle(undefined, "run cancelled");
    await this.connections.get(this.key(run))?.conn.agent.notify("session/cancel", { sessionId: run.sessionId! }).catch(() => undefined);
    await Promise.race([turn.done, new Promise((r) => setTimeout(r, 15_000))]);
    if (turn.status === "running") await this.endTurn(run, "cancelled", "cancelled (forced)");
    return run;
  }

  async wait(run: Run, seconds: number, opts: { untilPending?: boolean } = {}) {
    const turn = run.turns.at(-1);
    if (!turn || turn.status !== "running" || seconds <= 0) return;
    const deadline = Date.now() + seconds * 1000;
    while (turn.status === "running" && Date.now() < deadline) {
      if (opts.untilPending && run.pending.size) return;
      await Promise.race([turn.done, new Promise((r) => setTimeout(r, Math.min(1000, deadline - Date.now())))]);
    }
  }

  shutdown() {
    for (const run of this.runs.values()) for (const p of [...run.pending.values()]) p.settle(undefined, "server shutting down");
    for (const c of this.connections.values()) c.kill();
  }
}

export function report(run: Run, opts: { events?: number } = {}) {
  const turn = run.turns.at(-1);
  const result: Record<string, unknown> = {
    run_id: run.id,
    session_id: run.sessionId,
    backend: run.backend,
    status: turn?.status ?? "idle",
    turn: run.turnOffset + run.turns.length,
    title: run.title,
    cwd: run.cwd,
    policy: run.policy,
    sandbox: run.sandbox,
    model: { requested: run.model ?? null, effort_requested: run.effort ?? null, confirmed: run.confirmed },
  };
  if (!turn) return result;
  result.elapsed_seconds = Math.round(((turn.endedAt ?? Date.now()) - turn.startedAt) / 1000);
  const toolCalls = [...turn.toolCalls.values()];
  if (run.pending.size) {
    result.pending_requests = [...run.pending.values()].map((p) => ({
      request_id: p.id,
      kind: p.kind,
      title: p.title,
      command: p.command,
      reason: p.reason,
      options: p.options,
      expires_in_seconds: Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000)),
      how_to_answer: p.question ? "agy_decide with choice = one optionId" : "agy_decide with choice allow or deny",
    }));
  }
  if (turn.status === "running") {
    result.progress = {
      tool_calls: toolCalls.length,
      active: toolCalls.filter((t) => t.status === "in_progress" || t.status === "pending").map((t) => t.title),
      partial_message: turn.text.slice(-1500),
    };
  } else {
    if (turn.stopReason) result.stop_reason = turn.stopReason;
    if (turn.error) result.error = turn.error;
    const denied = turn.permissions.filter((p) => p.outcome === "deny");
    result.summary =
      turn.text.trim() ||
      (denied.length
        ? `(agy ended the turn without a final message right after a denied request: ${denied.at(-1)!.title}. agy stops its turn when a permission is denied; send a follow-up to continue within the workspace.)`
        : "(agy returned no final message)");
    const edited = new Set<string>();
    for (const [, t] of turn.toolCalls) if (["edit", "delete", "move"].includes(t.kind) && t.status === "completed") for (const p of t.paths) edited.add(p);
    result.files_edited_by_agy = [...edited];
    result.files_changed = turn.git?.changedSinceStart ?? [];
    if (turn.git?.error) result.git_error = turn.git.error;
    if (turn.git?.isRepo) {
      result.diff_stat_vs_head = turn.git.diffStat;
      result.git_status = turn.git.status;
      if (turn.git.headMoved) result.warning = "HEAD moved during the run: agy created or switched commits. Inspect git log.";
    }
    result.actions = [...turn.toolCalls.entries()].slice(-40).map(([id, t]) => `[${t.kind}] ${t.title}: ${t.status}${turn.gated.has(id) ? "" : " (no permission request: ran under agy's own rules)"}`);
    result.usage = turn.usage;
  }
  result.permissions = turn.permissions.map((p) => `${p.outcome} [${p.kind}] ${p.title}: ${p.reason}`);
  if (opts.events) result.recent_events = run.events.slice(-opts.events);
  return result;
}

export async function doctor() {
  const out: Record<string, unknown> = { capy_agy_subagent: VERSION };
  try {
    out.binary = await resolveAgy();
  } catch (e) {
    out.binary_error = String((e as Error).message);
    return out;
  }
  try {
    await runAgy(["login", "--status"], { timeoutMs: 30_000 });
    out.signed_in = true;
  } catch {
    out.signed_in = false;
    out.hint = "Run `agy` (or `agy login`) in a terminal on this machine to sign in, then retry.";
    return out;
  }
  const m = new Manager("deny");
  const c = new (AgyConnection as any)(m, true) as AgyConnection;
  try {
    await c.ready;
    out.acp = "ok";
  } catch (e) {
    out.acp = `unavailable (headless fallback will be used): ${explain(e).slice(0, 400)}`;
  } finally {
    c.kill();
  }
  return out;
}
