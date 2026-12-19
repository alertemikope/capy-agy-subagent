import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", args, { cwd, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

export interface GitSnapshot {
  isRepo: boolean;
  root?: string;
  head?: string;
  status: string[];
  hashes: Map<string, string>;
}

function pathOf(line: string): string {
  const p = line.slice(3);
  const arrow = p.indexOf(" -> ");
  return (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"|"$/g, "");
}

function hashFile(root: string, rel: string): string {
  try {
    return createHash("sha1").update(readFileSync(join(root, rel))).digest("hex");
  } catch {
    return "missing";
  }
}

export async function snapshot(cwd: string): Promise<GitSnapshot> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!root) return { isRepo: false, status: [], hashes: new Map() };
  const head = (await git(cwd, ["rev-parse", "HEAD"]))?.trim();
  const status = ((await git(root, ["status", "--porcelain=v1", "--untracked-files=all"])) ?? "").split("\n").filter(Boolean);
  const hashes = new Map(status.map((l) => [pathOf(l), hashFile(root, pathOf(l))]));
  return { isRepo: true, root, head, status, hashes };
}

export interface GitChanges {
  isRepo: boolean;
  changedSinceStart: string[];
  status: string[];
  diffStat?: string;
  headMoved?: boolean;
}

export async function changes(cwd: string, before: GitSnapshot): Promise<GitChanges> {
  const after = await snapshot(cwd);
  if (!after.isRepo) return { isRepo: false, changedSinceStart: [], status: [] };
  const paths = new Set([...before.hashes.keys(), ...after.hashes.keys()]);
  const changedSinceStart = [...paths].filter((p) => (before.hashes.get(p) ?? "clean") !== (after.hashes.get(p) ?? "clean"));
  const diffStat = after.head ? (await git(after.root!, ["diff", "--stat", "HEAD"]))?.trim() : undefined;
  return { isRepo: true, changedSinceStart, status: after.status, diffStat, headMoved: before.head !== after.head };
}
