import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspaces, type RemoteConfig } from "../src/workspace.ts";

const root = mkdtempSync(join(tmpdir(), "agy-ws-"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
git(root, "clone", "-q", join(root, "origin.git"), "src");
const src = join(root, "src");
writeFileSync(join(src, "a.txt"), "one\n");
git(src, "add", "-A");
git(src, "commit", "-qm", "init");
git(src, "push", "-q", "origin", "HEAD:main");

const cfg = {
  host: "127.0.0.1", port: 0, state_dir: join(root, "state"), token_sha256_file: "x",
  repos: { "local/repo": { url: join(root, "origin.git"), push: true }, "local/ro": { url: join(root, "origin.git") } },
  max_concurrent: 2, default_timeout_minutes: 30, max_timeout_minutes: 90, task_ttl_hours: 24, max_tasks: 5,
  max_patch_bytes: 1000, max_inline_diff_chars: 1000, push_branch_prefix: "agy/", commit_author: "bot <bot@example.com>", allow_no_sandbox: false,
} satisfies RemoteConfig;
const ws = new Workspaces(cfg);

test("only allowlisted repos and sane refs are accepted", () => {
  assert.throws(() => ws.create({ repo: "evil/repo" }), /not on this server's allowlist/);
  assert.throws(() => ws.create({ repo: "local/repo", base: "--upload-pack=x" }), /Invalid base/);
  assert.throws(() => ws.create({ repo: "local/repo", patch: "x".repeat(2000) }), /larger than/);
});

test("worktree at base + caller patch; diff contains only later edits, excluding by-products", async () => {
  const patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n one\n+two\n";
  const t = ws.create({ repo: "local/repo", base: "main", patch });
  await t.ready;
  assert.equal(t.state, "ready", t.error);
  assert.equal(readFileSync(join(t.dir, "a.txt"), "utf8"), "one\ntwo\n");
  let d = await ws.diff(t);
  assert.equal(d.diff, "");
  writeFileSync(join(t.dir, "b.txt"), "new\n");
  mkdirSync(join(t.dir, "__pycache__"));
  writeFileSync(join(t.dir, "__pycache__", "x.pyc"), "junk");
  d = await ws.diff(t);
  assert.deepEqual(d.files, ["A\tb.txt"]);
  assert.deepEqual(d.byproducts, ["__pycache__/"]);
  await assert.rejects(ws.push(t, "main", "m"), /must start with agy\//);
  const p = await ws.push(t, undefined, "agy: test");
  assert.equal(p.branch, "agy/" + t.id);
  assert.match(git(join(root, "origin.git"), "show", "--stat", "--format=%an %s", p.branch), /bot agy: test[\s\S]*a.txt[\s\S]*b.txt/);
  await ws.close(t);
  assert.equal(existsSync(t.dir), false);
});

test("bad base and non-applying patch fail cleanly and leave no worktree", async () => {
  const t1 = ws.create({ repo: "local/repo", base: "nope" });
  await t1.ready;
  assert.equal(t1.state, "failed");
  assert.match(t1.error!, /not found/);
  const t2 = ws.create({ repo: "local/repo", patch: "diff --git a/zz b/zz\n--- a/zz\n+++ b/zz\n@@ -1 +1 @@\n-a\n+b\n" });
  await t2.ready;
  assert.equal(t2.state, "failed");
  assert.match(t2.error!, /does not apply/);
  assert.equal(existsSync(t2.dir), false);
});

test("push is refused when disabled for the repo", async () => {
  const t = ws.create({ repo: "local/ro" });
  await t.ready;
  await assert.rejects(ws.push(t, undefined, "m"), /disabled/);
  await ws.close(t);
});
