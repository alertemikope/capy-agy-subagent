import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { Manager, report, doctor } from "./core.js";
import { listModels } from "./binary.js";

const USAGE = `capy-agy: delegate a coding task to the official Antigravity CLI (agy) over ACP.

Usage:
  capy-agy run --cwd <dir> [options] <prompt | -> 
  capy-agy models
  capy-agy doctor

Run options:
  --cwd <dir>            Workspace (repo root). agy may only edit inside it. Default: current directory.
  --model <id>           agy model id (see \`capy-agy models\`), e.g. gemini-4-neon-high
  --effort <level>       low | medium | high | xhigh
  --plan                 Ask agy to plan before executing
  --policy <name>        workspace (default) | read-only | trusted
  --add-dir <dir>        Extra allowed directory (repeatable)
  --no-sandbox           Run agy acp without --sandbox (default: sandboxed terminal, no network)
  --session <id>         Continue an earlier agy session (follow-up); also accepts a run_id
  --approve-asks         Approve requests the policy would hand to a caller (unlisted workspace
                         commands, network). Default: deny them (fail closed).
  --prompt-file <file>   Read the prompt from a file (or pass - to read stdin)
  --timeout <minutes>    Cancel after N minutes (default 30, 0 = none)
  --backend <b>          auto (default) | acp | headless
  --quiet                Do not stream progress to stderr

Prints progress to stderr and a JSON result to stdout: summary, files_changed (this turn),
diff_stat_vs_head (cumulative), session_id, permissions, actions.
For long tasks run it in the background and wait for it; follow up with --session <session_id>.
Exit code: 0 completed, 1 failed, 2 usage error, 130 cancelled.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      cwd: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      plan: { type: "boolean" },
      policy: { type: "string" },
      "add-dir": { type: "string", multiple: true },
      "no-sandbox": { type: "boolean" },
      "approve-asks": { type: "boolean" },
      session: { type: "string" },
      "prompt-file": { type: "string" },
      timeout: { type: "string" },
      backend: { type: "string" },
      quiet: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 2);
  }
  if (cmd === "models" || cmd === "doctor") {
    console.log(JSON.stringify(cmd === "models" ? await listModels() : await doctor(), null, 2));
    process.exit(0);
  }
  if (cmd !== "run") {
    console.error(USAGE);
    process.exit(2);
  }
  let prompt = rest.join(" ");
  if (values["prompt-file"]) prompt = readFileSync(values["prompt-file"] === "-" ? 0 : values["prompt-file"], "utf8");
  else if (prompt === "-") prompt = readFileSync(0, "utf8");
  if (!prompt.trim()) {
    console.error("A prompt is required.\n\n" + USAGE);
    process.exit(2);
  }
  const policy = values.policy ?? "workspace";
  if (!["workspace", "read-only", "trusted"].includes(policy)) throw new Error(`Unknown policy ${policy}`);

  const manager = new Manager(values["approve-asks"] ? "allow" : "deny");
  let sessionId = values.session;
  if (sessionId?.startsWith("agy-")) sessionId = manager.get(sessionId).sessionId;
  const task = await manager.start({
    prompt,
    cwd: values.cwd ?? process.cwd(),
    model: values.model,
    effort: values.effort,
    mode: values.plan ? "plan" : "default",
    policy: policy as any,
    addDirs: values["add-dir"],
    sandbox: values["no-sandbox"] ? false : undefined,
    sessionId,
    timeoutMinutes: values.timeout ? Number(values.timeout) : undefined,
    backend: values.backend as any,
  });
  let cancelling = false;
  const onSignal = async () => {
    if (cancelling) process.exit(130);
    cancelling = true;
    console.error("capy-agy: cancelling agy turn...");
    await manager.cancel(task.id);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let printed = 0;
  const turn = task.turns.at(-1)!;
  while (turn.status === "running") {
    await manager.wait(task, 2);
    if (!values.quiet) {
      for (const line of task.events.slice(printed)) console.error(`[agy] ${line}`);
      printed = task.events.length;
    }
  }
  if (!values.quiet) for (const line of task.events.slice(printed)) console.error(`[agy] ${line}`);
  console.log(JSON.stringify(report(task), null, 2));
  manager.shutdown();
  process.exit(turn.status === "completed" ? 0 : turn.status === "cancelled" ? 130 : 1);
}

main().catch((e) => {
  console.error(`capy-agy: ${(e as Error)?.message ?? e}`);
  process.exit(1);
});
