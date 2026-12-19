import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { listModels } from "./binary.js";
import { Manager, VERSION, doctor, report, type Run } from "./core.js";
import { loadConfig, Workspaces, type Task } from "./workspace.js";

const argv = process.argv.slice(2);
const configPath = argv[argv.indexOf("--config") + 1] && argv.includes("--config") ? argv[argv.indexOf("--config") + 1] : process.env.CAPY_AGY_CONFIG || "/etc/capy-agy/config.json";
if (argv.includes("--help") || argv.includes("-h")) {
  console.log("Usage: capy-agy-remote [--config /etc/capy-agy/config.json]\nServes the agy MCP tools over Streamable HTTP at /mcp with bearer-token auth. See README (Remote mode).");
  process.exit(0);
}
const cfg = loadConfig(configPath);
process.env.CAPY_AGY_MAX_CONCURRENT = String(cfg.max_concurrent);
delete process.env.CAPY_AGY_CONFIG;
const manager = new Manager("caller");
const ws = new Workspaces(cfg);

interface Launch {
  started?: Promise<void>;
}
const launches = new Map<string, Launch>();
const runOf = (t: Task): Run | undefined => (t.runId ? manager.runs.get(t.runId) ?? safeGet(t.runId) : undefined);
function safeGet(id: string) {
  try {
    return manager.get(id);
  } catch {
    return undefined;
  }
}
const running = (t: Task) => runOf(t)?.turns.at(-1)?.status === "running";
ws.isBusy = running;

function activeCount() {
  return [...ws.tasks.values()].filter((t) => t.state === "preparing" || running(t)).length;
}

function task(id: string): Task {
  const t = ws.tasks.get(id) ?? [...ws.tasks.values()].find((x) => x.runId === id);
  if (!t) throw new Error("Unknown task " + id + " (it may have been closed or cleaned up after " + cfg.task_ttl_hours + "h). Start a new agy_run.");
  t.lastUsed = Date.now();
  return t;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function waitTask(t: Task, seconds: number) {
  const deadline = Date.now() + seconds * 1000;
  const started = launches.get(t.id)?.started;
  if (started) await Promise.race([started, sleep(deadline - Date.now())]);
  const run = runOf(t);
  const left = Math.floor((deadline - Date.now()) / 1000);
  if (run && left > 0) await manager.wait(run, left, { untilPending: true });
}

async function taskReport(t: Task, events = 6) {
  const out: Record<string, unknown> = {
    task_id: t.id,
    repo: t.repo,
    base: t.base,
    base_sha: t.baseSha,
    caller_patch_applied: t.patchApplied,
  };
  const run = runOf(t);
  if (!run) {
    out.status = t.state === "failed" ? "failed" : "preparing";
    if (t.error) out.error = t.error;
    out.recent_events = t.events.slice(-events);
    if (out.status === "preparing") out.next = "Call agy_wait with this task_id.";
    return out;
  }
  const r = report(run, { events });
  delete r.cwd;
  delete r.git_status;
  delete r.diff_stat_vs_head;
  Object.assign(out, r);
  if (r.status !== "running" && t.state === "ready" && t.baselineTree) {
    try {
      const d = await ws.diff(t);
      out.files_in_diff = d.files;
      out.diff_stat = d.stat || "(no changes)";
      if (d.byproducts.length) out.byproducts_excluded = d.byproducts;
      out.diff_chars = d.diff.length;
      if (d.diff.length > cfg.max_inline_diff_chars) {
        out.diff = d.diff.slice(0, cfg.max_inline_diff_chars);
        out.diff_truncated = true;
        out.next = "The diff is truncated. Fetch it whole with agy_diff (offset/limit) before applying.";
      } else {
        out.diff = d.diff;
        out.diff_truncated = false;
      }
      if (d.diff) {
        out.how_to_apply =
          "Write diff verbatim to a file, then in your checkout at base_sha" + (t.patchApplied ? " that still has the uncommitted changes you sent as patch" : "") + " run: git apply --check <file> && git apply <file> (use git apply --3way <file> if your checkout moved). It contains only agy's changes" + (t.patchApplied ? ", relative to base + your patch." : ".");
      }
    } catch (e) {
      out.diff_error = String((e as Error).message);
    }
    if (t.pushed?.length) out.pushed = t.pushed;
  }
  out.recent_events = [...t.events.slice(-2), ...((out.recent_events as string[]) ?? [])].slice(-Math.max(events, 2));
  return out;
}

const json = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

async function guard(fn: () => Promise<unknown>) {
  try {
    return json(await fn());
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, true);
  }
}

const wait = z
  .number()
  .int()
  .min(0)
  .max(50)
  .optional()
  .describe("Seconds to block (max 50, default 45). Returns early when the turn ends or agy needs a decision.");

function buildServer() {
  const server = new McpServer({ name: "agy", version: VERSION });

  server.registerTool(
    "agy_run",
    {
      title: "Delegate a coding task to Antigravity (agy) on the remote agy server",
      description:
        "Run the person's official, signed-in Antigravity CLI (agy) on their remote agy server, in a fresh isolated git worktree of an allowlisted repository at a base branch or commit (plus an optional patch of your uncommitted changes). Returns within wait_seconds: status preparing/running plus task_id (then call agy_wait), pending_requests (answer with agy_decide), or the final result with agy's summary and a unified diff of only agy's changes that you apply locally with git apply. Review the diff and run the tests yourself. Use agy_repos to see the allowlist.",
      inputSchema: {
        repo: z.string().min(1).describe("Allowlisted repository as owner/name (see agy_repos)."),
        base: z.string().optional().describe("Pushed branch name or full 40-char commit sha to start from (default: the repo's default_base, usually main). Use the commit your local checkout is on."),
        patch: z
          .string()
          .optional()
          .describe("Optional unified diff applied on top of base before agy starts, e.g. the output of git diff --binary <base> for your uncommitted or unpushed work (max 5 MB)."),
        prompt: z.string().min(1).describe("Self-contained task for agy: goal, files, constraints, how to verify. agy does not see your conversation."),
        model: z.string().optional().describe("Model id from agy_models (e.g. gemini-4-neon-high). Default: agy's configured model."),
        effort: z.enum(["none", "low", "medium", "high", "xhigh", "max"]).optional(),
        mode: z.enum(["default", "plan"]).optional(),
        policy: z.enum(["workspace", "read-only", "trusted"]).optional().describe("Permission policy for what agy asks about (default workspace)."),
        timeout_minutes: z.number().int().min(1).max(240).optional().describe("Cancel the turn after this many minutes (default " + cfg.default_timeout_minutes + ", capped at " + cfg.max_timeout_minutes + ")."),
        ...(cfg.allow_no_sandbox ? { sandbox: z.boolean().optional().describe("agy acp --sandbox (default true).") } : {}),
        wait_seconds: wait,
      },
    },
    (a: any) =>
      guard(async () => {
        if (activeCount() >= cfg.max_concurrent) {
          throw new Error(cfg.max_concurrent + " agy tasks are already preparing or running on the server (quota guard). Wait for one to finish.");
        }
        const t = ws.create({ repo: a.repo, base: a.base, patch: a.patch });
        const timeout = Math.min(a.timeout_minutes ?? cfg.default_timeout_minutes, cfg.max_timeout_minutes);
        const launch: Launch = {};
        launch.started = t.ready!.then(async () => {
          if (t.state !== "ready") return;
          try {
            const run = await manager.start({
              prompt: a.prompt,
              cwd: t.dir,
              model: a.model,
              effort: a.effort,
              mode: a.mode,
              policy: a.policy,
              sandbox: cfg.allow_no_sandbox ? a.sandbox ?? true : true,
              timeoutMinutes: timeout,
            });
            t.runId = run.id;
            ws.save();
          } catch (e) {
            t.state = "failed";
            t.error = String((e as Error)?.message ?? e);
          }
        });
        launches.set(t.id, launch);
        await waitTask(t, a.wait_seconds ?? 45);
        return taskReport(t);
      }),
  );

  server.registerTool(
    "agy_wait",
    {
      title: "Wait for an agy task",
      description: "Wait up to wait_seconds for an agy task, then return progress, pending requests, or the final result with the diff.",
      inputSchema: {
        task_id: z.string().min(1),
        wait_seconds: wait,
        events: z.number().int().min(0).max(300).optional().describe("Recent progress events to include (default 10)."),
      },
    },
    ({ task_id, wait_seconds, events }) =>
      guard(async () => {
        const t = task(task_id);
        await waitTask(t, wait_seconds ?? 45);
        return taskReport(t, events ?? 10);
      }),
  );

  server.registerTool(
    "agy_decide",
    {
      title: "Answer an agy permission request or question",
      description: "Answer a pending request: choice allow or deny (one-time only), or one optionId for agy questions. Unanswered requests are denied after 120s.",
      inputSchema: {
        task_id: z.string().min(1),
        request_id: z.string().min(1),
        choice: z.string().min(1),
        note: z.string().optional(),
        wait_seconds: wait,
      },
    },
    ({ task_id, request_id, choice, note, wait_seconds }) =>
      guard(async () => {
        const t = task(task_id);
        if (!t.runId) throw new Error("Task " + task_id + " has no agy run yet.");
        manager.decidePending(t.runId, request_id, choice, note);
        await waitTask(t, wait_seconds ?? 20);
        return taskReport(t);
      }),
  );

  server.registerTool(
    "agy_follow_up",
    {
      title: "Follow up on an agy task",
      description: "Send another prompt in the same agy session and worktree (keeps context and earlier edits). The returned diff stays cumulative from base (+ your patch). The previous turn must have ended.",
      inputSchema: { task_id: z.string().min(1), prompt: z.string().min(1), wait_seconds: wait },
    },
    ({ task_id, prompt, wait_seconds }) =>
      guard(async () => {
        const t = task(task_id);
        if (!t.runId) throw new Error("Task " + task_id + " has no agy run yet.");
        if (!running(t) && activeCount() >= cfg.max_concurrent) throw new Error(cfg.max_concurrent + " agy tasks are already active on the server.");
        await manager.followUp(t.runId, prompt);
        launches.set(t.id, {});
        await waitTask(t, wait_seconds ?? 45);
        return taskReport(t);
      }),
  );

  server.registerTool(
    "agy_diff",
    {
      title: "Get an agy task's diff",
      description: "Return the task's unified diff (agy's changes vs base + your patch), in chunks for large diffs.",
      inputSchema: {
        task_id: z.string().min(1),
        offset: z.number().int().min(0).optional().describe("Character offset (default 0)."),
        limit: z.number().int().min(1).max(400_000).optional().describe("Characters to return (default 200000)."),
      },
    },
    ({ task_id, offset, limit }) =>
      guard(async () => {
        const t = task(task_id);
        if (running(t)) throw new Error("The agy turn is still running; wait for it first.");
        if (!t.baselineTree) throw new Error("Task " + task_id + " has no workspace.");
        const d = await ws.diff(t);
        const o = offset ?? 0;
        const l = limit ?? 200_000;
        return { task_id, diff_chars: d.diff.length, offset: o, next_offset: o + l < d.diff.length ? o + l : null, files_in_diff: d.files, diff: d.diff.slice(o, o + l) };
      }),
  );

  server.registerTool(
    "agy_push",
    {
      title: "Push an agy task's changes to a branch",
      description:
        "Commit the task's worktree (base + your patch + agy's changes, one commit on base_sha) and push it as a new branch on the repository, if pushing is enabled for it. Branch names must start with the server's prefix (default agy/). Never force-pushes.",
      inputSchema: { task_id: z.string().min(1), branch: z.string().optional(), message: z.string().optional() },
    },
    ({ task_id, branch, message }) =>
      guard(async () => {
        const t = task(task_id);
        if (running(t)) throw new Error("The agy turn is still running.");
        const run = runOf(t);
        return ws.push(t, branch, message?.trim() || "agy: " + (run?.title ?? t.id));
      }),
  );

  server.registerTool(
    "agy_cancel",
    { title: "Cancel an agy task's turn", description: "Cancel the running turn (ACP session/cancel). The worktree stays until agy_close.", inputSchema: { task_id: z.string().min(1) } },
    ({ task_id }) =>
      guard(async () => {
        const t = task(task_id);
        if (t.runId) await manager.cancel(t.runId);
        return taskReport(t, 5);
      }),
  );

  server.registerTool(
    "agy_close",
    { title: "Close an agy task", description: "Cancel the task if running and delete its worktree on the server. Do this once you've applied the diff.", inputSchema: { task_id: z.string().min(1) } },
    ({ task_id }) =>
      guard(async () => {
        const t = task(task_id);
        if (t.runId && running(t)) await manager.cancel(t.runId);
        await ws.close(t);
        launches.delete(t.id);
        return { task_id, closed: true };
      }),
  );

  server.registerTool(
    "agy_list",
    { title: "List agy tasks", description: "List the task workspaces on the server.", inputSchema: {} },
    () =>
      guard(async () =>
        [...ws.tasks.values()].map((t) => ({
          task_id: t.id,
          repo: t.repo,
          base: t.base,
          state: t.state,
          status: runOf(t)?.turns.at(-1)?.status ?? (t.runId ? "idle" : t.state),
          title: runOf(t)?.title,
          idle_minutes: Math.round((Date.now() - t.lastUsed) / 60000),
        })),
      ),
  );

  server.registerTool("agy_repos", { title: "List allowlisted repositories", description: "Repositories this agy server may work on, their default base and whether agy_push is enabled.", inputSchema: {} }, () => guard(() => ws.listRepos()));

  server.registerTool("agy_models", { title: "List agy models", description: "Models available to the signed-in agy account on the server.", inputSchema: {} }, () => guard(listModels));

  server.registerTool(
    "agy_doctor",
    { title: "Check the remote agy server", description: "Version, agy install and sign-in state (credentials are never read), ACP handshake, limits and allowlisted repos.", inputSchema: {} },
    () =>
      guard(async () => ({
        ...(await doctor()),
        mode: "remote",
        repos: await ws.listRepos(),
        limits: { max_concurrent: cfg.max_concurrent, default_timeout_minutes: cfg.default_timeout_minutes, max_timeout_minutes: cfg.max_timeout_minutes, task_ttl_hours: cfg.task_ttl_hours, max_tasks: cfg.max_tasks },
        tasks: ws.tasks.size,
        active: activeCount(),
      })),
  );

  return server;
}

let hashCache: { at: number; hash?: Buffer } = { at: 0 };
function expectedHash(): Buffer | undefined {
  if (Date.now() - hashCache.at < 10_000) return hashCache.hash;
  let hash: Buffer | undefined;
  try {
    const hex = readFileSync(cfg.token_sha256_file, "utf8").trim().split(/\s+/)[0];
    if (/^[0-9a-f]{64}$/i.test(hex)) hash = Buffer.from(hex, "hex");
  } catch {}
  hashCache = { at: Date.now(), hash };
  return hash;
}

const failures = new Map<string, { n: number; at: number }>();
function clientIp(req: IncomingMessage) {
  const peer = req.socket.remoteAddress ?? "?";
  const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  return (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") && fwd ? fwd : peer;
}

function authorized(req: IncomingMessage): boolean {
  const want = expectedHash();
  if (!want) return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ""));
  if (!m) return false;
  const got = createHash("sha256").update(m[1]).digest();
  return timingSafeEqual(got, want);
}

function send(res: ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function toolName(body: any): string {
  const items = Array.isArray(body) ? body : [body];
  return items.map((b) => (b?.method === "tools/call" ? "tools/call:" + b?.params?.name : b?.method)).join(",");
}

const http = createServer(async (req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  const ip = clientIp(req);
  if (path === "/healthz") return send(res, 200, { ok: true, service: "capy-agy-remote", version: VERSION });
  if (path !== "/mcp") return send(res, 404, { error: "not found" });
  const f = failures.get(ip);
  if (f && f.n >= 20 && Date.now() - f.at < 60_000) return send(res, 429, { error: "too many failed attempts" }, { "retry-after": "60" });
  if (!authorized(req)) {
    const cur = f && Date.now() - f.at < 60_000 ? f : { n: 0, at: Date.now() };
    cur.n++;
    failures.set(ip, cur);
    console.log(new Date().toISOString() + " " + ip + " " + req.method + " /mcp 401");
    return send(res, 401, { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: send Authorization: Bearer <token>" }, id: null }, { "www-authenticate": 'Bearer realm="capy-agy"' });
  }
  failures.delete(ip);
  if (req.method !== "POST") return send(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: POST only)" }, id: null }, { allow: "POST" });
  let body: unknown;
  try {
    body = await readBody(req, cfg.max_patch_bytes * 2 + 1024 * 1024);
  } catch (e: any) {
    return send(res, e?.status ?? 400, { jsonrpc: "2.0", error: { code: -32700, message: e?.message ?? "bad request" }, id: null });
  }
  const started = Date.now();
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close().catch(() => undefined);
    server.close().catch(() => undefined);
    console.log(new Date().toISOString() + " " + ip + " POST /mcp " + res.statusCode + " " + toolName(body) + " " + (Date.now() - started) + "ms");
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error("request failed: " + String((e as Error)?.message ?? e).slice(0, 300));
    if (!res.headersSent) send(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null });
  }
});

http.requestTimeout = 120_000;
http.headersTimeout = 30_000;
http.listen(cfg.port, cfg.host, () => {
  console.log("capy-agy-remote " + VERSION + " listening on http://" + cfg.host + ":" + cfg.port + "/mcp (" + Object.keys(cfg.repos).length + " allowlisted repos, max " + cfg.max_concurrent + " concurrent)");
  if (!expectedHash()) console.log("WARNING: " + cfg.token_sha256_file + " is missing or invalid; every request will be rejected.");
});

const sweeper = setInterval(() => ws.sweep(), 10 * 60_000);
sweeper.unref();

const stop = () => {
  ws.save();
  manager.shutdown();
  http.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
