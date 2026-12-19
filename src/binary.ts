import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const GOOGLE_APPLE_TEAM_ID = "EQHXZ8M8AV";

export interface AgyBinary {
  path: string;
  realPath: string;
  version: string;
  signature: "google" | "unchecked" | "skipped";
}

function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  const fallback = join(process.env.HOME ?? "", ".local", "bin", name);
  try {
    accessSync(fallback, constants.X_OK);
    return fallback;
  } catch {}
  return undefined;
}

let cached: Promise<AgyBinary> | undefined;

export function resolveAgy(): Promise<AgyBinary> {
  cached ??= resolveAgyUncached().catch((err) => {
    cached = undefined;
    throw err;
  });
  return cached;
}

async function resolveAgyUncached(): Promise<AgyBinary> {
  const path = process.env.AGY_BIN || findOnPath("agy");
  if (!path) {
    throw new Error(
      "The official Antigravity CLI (agy) was not found on PATH. Install it from https://antigravity.google/docs/cli and run `agy login`, or set AGY_BIN.",
    );
  }
  const realPath = realpathSync(path);
  let signature: AgyBinary["signature"] = "unchecked";
  if (process.platform === "darwin") {
    if (process.env.AGY_SKIP_SIGNATURE_CHECK === "1") {
      signature = "skipped";
    } else {
      const { stderr } = await run("codesign", ["-dv", realPath]).catch((e) => ({ stderr: String(e?.stderr ?? e) }));
      const team = /TeamIdentifier=(\S+)/.exec(stderr)?.[1];
      if (team !== GOOGLE_APPLE_TEAM_ID) {
        throw new Error(
          `Refusing to run ${realPath}: it is not code-signed by Google (TeamIdentifier=${team ?? "none"}). Only the official agy binary is supported. Set AGY_SKIP_SIGNATURE_CHECK=1 to override at your own risk.`,
        );
      }
      signature = "google";
    }
  }
  const { stdout } = await run(realPath, ["--version"], { timeout: 30_000, env: agyEnv() });
  return { path, realPath, version: stdout.trim().split("\n")[0] ?? "unknown", signature };
}

const PRIVATE_ENV = ["CREDENTIALS_DIRECTORY", "CAPY_AGY_CONFIG", "CAPY_AGY_GH_TOKEN_FILE", "GIT_ASKPASS", "GIT_SSH_COMMAND", "GH_TOKEN", "GITHUB_TOKEN"];

export function agyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  for (const k of PRIVATE_ENV) delete env[k];
  return env;
}

export async function runAgy(args: string[], opts: { cwd?: string; timeoutMs?: number; input?: string } = {}) {
  const bin = await resolveAgy();
  return run(bin.realPath, args, {
    cwd: opts.cwd,
    env: agyEnv(),
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

export async function listModels(): Promise<Array<{ id: string; name: string }>> {
  const { stdout } = await runAgy(["models"], { timeoutMs: 60_000 });
  return stdout
    .split("\n")
    .map((l) => l.split("\t"))
    .filter((p) => p.length >= 2 && p[0].trim())
    .map(([id, name]) => ({ id: id.trim(), name: name.trim() }));
}
