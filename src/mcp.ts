import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Manager, VERSION, doctor, report } from "./core.js";
import { listModels } from "./binary.js";

const manager = new Manager("caller");
const server = new McpServer({ name: "agy", version: VERSION });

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
  .max(55)
  .optional()
  .describe("Seconds to block (max 55, default 50). Returns early when the turn ends or agy needs a decision.");

server.registerTool(
  "agy_run",
  {
    title: "Delegate a coding task to Antigravity (agy)",
    description:
      "Start a coding run with the person's official, signed-in Antigravity CLI (agy) over ACP, scoped to one workspace directory. Returns within wait_seconds: the final result (agy summary, files_changed this turn, diff_stat_vs_head, actions) if the turn ended, otherwise run_id + progress; then call agy_wait until status is not running. If pending_requests appear, answer them with agy_decide. Always review the diff yourself afterwards.",
    inputSchema: {
      prompt: z.string().min(1).describe("Self-contained task for agy: goal, files, constraints, how to verify. agy does not see your conversation."),
      cwd: z.string().min(1).describe("Absolute path of the workspace (repository root). agy may only touch paths inside it."),
      model: z.string().optional().describe("Model id from agy_models (e.g. gemini-4-neon-high, claude-sonnet-5-5-medium). Default: agy's configured model."),
      effort: z.enum(["none", "low", "medium", "high", "xhigh", "max"]).optional().describe("Thinking level, if the model offers one."),
      mode: z.enum(["default", "plan"]).optional().describe("plan makes agy plan before executing."),
      policy: z
        .enum(["workspace", "read-only", "trusted"])
        .optional()
        .describe(
          "workspace (default): reads/edits inside cwd and allowlisted build/test commands are approved, git mutations/credentials/out-of-workspace paths are denied, anything else comes back as a pending request. read-only: reads only. trusted: also approves other workspace commands.",
        ),
      add_dirs: z.array(z.string()).optional().describe("Extra directories agy may access."),
      sandbox: z.boolean().optional().describe("Run agy acp with --sandbox (default true): terminal limited to the workspace and tmp, no network."),
      timeout_minutes: z.number().int().min(0).max(240).optional().describe("Cancel the turn after this many minutes (default 30, 0 = none)."),
      session_id: z.string().optional().describe("Continue an existing agy session/conversation instead of starting a new one."),
      backend: z.enum(["auto", "acp", "headless"]).optional().describe("auto (default): ACP, falling back to headless agy -p."),
      wait_seconds: wait,
    },
  },
  (a) =>
    guard(async () => {
      const run = await manager.start({
        prompt: a.prompt,
        cwd: a.cwd,
        model: a.model,
        effort: a.effort,
        mode: a.mode,
        policy: a.policy,
        addDirs: a.add_dirs,
        sandbox: a.sandbox,
        timeoutMinutes: a.timeout_minutes,
        sessionId: a.session_id,
        backend: a.backend,
      });
      await manager.wait(run, a.wait_seconds ?? 50, { untilPending: true });
      return report(run, { events: 6 });
    }),
);

server.registerTool(
  "agy_wait",
  {
    title: "Wait for an agy run",
    description: "Wait up to wait_seconds for an agy run, then return progress, pending requests, or the final result.",
    inputSchema: {
      run_id: z.string().min(1),
      wait_seconds: wait,
      events: z.number().int().min(0).max(300).optional().describe("Recent progress events to include (default 10)."),
    },
  },
  ({ run_id, wait_seconds, events }) =>
    guard(async () => {
      const run = manager.get(run_id);
      await manager.wait(run, wait_seconds ?? 50, { untilPending: true });
      return report(run, { events: events ?? 10 });
    }),
);

server.registerTool(
  "agy_decide",
  {
    title: "Answer an agy permission request or question",
    description:
      "Answer a pending request from agy_run/agy_wait. For permissions use choice allow or deny (always one-time; never persisted). For agy questions pass one optionId. Unanswered requests are denied after 120s.",
    inputSchema: {
      run_id: z.string().min(1),
      request_id: z.string().min(1),
      choice: z.string().min(1).describe("allow, deny, or an optionId from the request."),
      note: z.string().optional().describe("Why, recorded in the run log."),
      wait_seconds: wait,
    },
  },
  ({ run_id, request_id, choice, note, wait_seconds }) =>
    guard(async () => {
      const run = manager.decidePending(run_id, request_id, choice, note);
      await manager.wait(run, wait_seconds ?? 20, { untilPending: true });
      return report(run, { events: 6 });
    }),
);

server.registerTool(
  "agy_follow_up",
  {
    title: "Follow up on an agy run",
    description: "Send another prompt in the same agy session (keeps its context), e.g. to address your review. The previous turn must have ended.",
    inputSchema: {
      run_id: z.string().min(1).describe("run_id (or session_id) from agy_run."),
      prompt: z.string().min(1),
      wait_seconds: wait,
    },
  },
  ({ run_id, prompt, wait_seconds }) =>
    guard(async () => {
      const run = await manager.followUp(run_id, prompt);
      await manager.wait(run, wait_seconds ?? 50, { untilPending: true });
      return report(run, { events: 6 });
    }),
);

server.registerTool(
  "agy_cancel",
  {
    title: "Cancel an agy run",
    description: "Cancel the running turn (ACP session/cancel). Edits already written stay on disk.",
    inputSchema: { run_id: z.string().min(1) },
  },
  ({ run_id }) => guard(async () => report(await manager.cancel(run_id), { events: 5 })),
);

server.registerTool(
  "agy_list",
  { title: "List agy runs", description: "List agy runs started by this server process.", inputSchema: {} },
  () =>
    guard(async () =>
      [...manager.runs.values()].map((r) => ({ run_id: r.id, session_id: r.sessionId, status: r.turns.at(-1)?.status ?? "idle", turns: r.turns.length, title: r.title, cwd: r.cwd })),
    ),
);

server.registerTool(
  "agy_models",
  { title: "List agy models", description: "List models available to the signed-in agy account (from `agy models`).", inputSchema: {} },
  () => guard(listModels),
);

server.registerTool(
  "agy_doctor",
  {
    title: "Check the agy installation",
    description: "Check that the official, Google-signed agy binary is installed and signed in (credentials are never read) and that agy acp answers the ACP handshake.",
    inputSchema: {},
  },
  () => guard(doctor),
);

await server.connect(new StdioServerTransport());
const stop = () => {
  manager.shutdown();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.stdin.on("close", stop);
