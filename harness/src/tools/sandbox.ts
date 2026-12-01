/**
 * OS-level confinement for `run_command`.
 *
 *  - commandEnv(): an allow-listed environment, so approved commands can't read Vard's API keys or
 *    other secrets from the harness process.
 *  - sandboxProfile() / sandboxed(): a macOS `sandbox-exec` (Seatbelt) profile that allows reads
 *    (minus a few credential stores) but only allows writes under the work root, TMPDIR and package
 *    caches, and can deny outbound network except to localhost.
 *
 * On systems without a working `sandbox-exec` the caller runs the command unsandboxed and says so.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realpathLoose, run } from "../util";

// ---------- environment ----------

const PASS_EXACT = new Set(["PATH", "HOME", "USER", "LOGNAME", "LANG", "TERM", "TMPDIR", "SHELL"]);
const PASS_PREFIX = /^(LC_|GIT_)/;
/** Anything that looks like a credential, even when its prefix is allowed. */
const SECRET =
  /(^|_)(API_?KEY|KEY|KEYS|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIALS?|PRIVATE|AUTH)(_|$)|^AWS_/i;

export function isSecretEnvName(name: string): boolean {
  return SECRET.test(name);
}

/** The environment a shell command sees: an allow-list of `source`, minus secrets, plus fixed vars. */
export function commandEnv(
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (!PASS_EXACT.has(k) && !PASS_PREFIX.test(k)) continue;
    if (isSecretEnvName(k)) continue;
    env[k] = v;
  }
  env.TMPDIR ??= os.tmpdir();
  return { ...env, CI: "1", GIT_TERMINAL_PROMPT: "0", PAGER: "cat", GIT_PAGER: "cat" };
}

// ---------- sandbox profile ----------

export interface SandboxOptions {
  workRoot: string;
  /** Deny outbound network (localhost stays reachable). */
  denyNetwork?: boolean;
  /** The repository's git dir (`git rev-parse --git-common-dir`), writable except hooks/config. */
  gitDir?: string;
  home?: string;
  tmpDir?: string;
}

/** Quote a path as an SBPL string literal. */
const q = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Seatbelt matches resolved paths (/var → /private/var), so resolve what exists. */
const real = (p: string) => realpathLoose(path.resolve(p));

/** Writable cache directories under $HOME (package managers, compilers). */
const HOME_CACHES = [
  ".bun/install/cache",
  ".npm",
  ".cache",
  ".yarn",
  ".pnpm-store",
  "Library/Caches",
  "Library/pnpm",
];

/** Credential stores a project command has no business reading (dirs, then single files). */
const HOME_SECRET_DIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".config/gcloud",
  ".config/gh",
  "Library/Keychains",
];
const HOME_SECRET_FILES = [".docker/config.json", ".netrc"];

export function sandboxProfile(o: SandboxOptions): string {
  const home = real(o.home ?? os.homedir());
  const work = real(o.workRoot);
  const tmp = real(o.tmpDir ?? process.env.TMPDIR ?? os.tmpdir());
  const writable = [work, tmp, ...HOME_CACHES.map((c) => real(path.join(home, c)))];
  // macOS per-user temp lives in .../T; tools also write its sibling cache dir .../C.
  if (path.basename(tmp) === "T") writable.push(path.join(path.dirname(tmp), "C"));

  const denyWrite = [`(subpath ${q(path.join(work, ".vard"))})`];
  if (o.gitDir) {
    const g = real(o.gitDir);
    if (!writable.some((w) => g === w || g.startsWith(w + path.sep))) writable.push(g); // shared .git of a worktree: commits must reach objects/refs
    denyWrite.push(
      `(subpath ${q(path.join(g, "hooks"))})`,
      `(literal ${q(path.join(g, "config"))})`,
    );
  }

  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    ...writable.map((p) => `  (subpath ${q(p)})`),
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper")',
    '  (literal "/dev/stdout") (literal "/dev/stderr")',
    '  (regex #"^/dev/tty") (regex #"^/dev/fd/") (regex #"^/dev/ptmx$") (regex #"^/dev/ttys"))',
    // Later rules win: keep harness state, git hooks and git config out of reach.
    `(deny file-write* ${denyWrite.join(" ")})`,
    `(deny file-read* file-write* ${[
      ...HOME_SECRET_DIRS.map((s) => `(subpath ${q(path.join(home, s))})`),
      ...HOME_SECRET_FILES.map((s) => `(literal ${q(path.join(home, s))})`),
    ].join(" ")})`,
  ];
  if (o.denyNetwork)
    lines.push(
      '(deny network-outbound (remote ip "*:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
    );
  return lines.join("\n") + "\n";
}

// ---------- availability ----------

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
let available: Promise<boolean> | undefined;

/** Whether `sandbox-exec` exists and can apply a profile here (probed once). */
export function sandboxAvailable(): Promise<boolean> {
  available ??= (async () => {
    if (process.platform !== "darwin" || !fs.existsSync(SANDBOX_EXEC)) return false;
    try {
      const r = await run([SANDBOX_EXEC, "-p", "(version 1)(allow default)", "/usr/bin/true"], {
        cwd: os.tmpdir(),
        timeoutMs: 10_000,
        env: { PATH: "/usr/bin:/bin" },
      });
      return r.code === 0;
    } catch {
      return false;
    }
  })();
  return available;
}

/** For tests: forget the cached probe result. */
export function resetSandboxProbe(force?: boolean) {
  available = force === undefined ? undefined : Promise.resolve(force);
}

const gitDirs = new Map<string, Promise<string | undefined>>();

/** The shared git dir for `workRoot` (cached), or undefined outside a repository. */
export function gitCommonDir(workRoot: string): Promise<string | undefined> {
  let p = gitDirs.get(workRoot);
  if (!p) {
    p = run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: workRoot,
      timeoutMs: 10_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    })
      .then((r) => (r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined))
      .catch(() => undefined);
    gitDirs.set(workRoot, p);
  }
  return p;
}

/** Wrap `argv` in sandbox-exec with the profile for these options. */
export function sandboxed(argv: string[], o: SandboxOptions): string[] {
  return [SANDBOX_EXEC, "-p", sandboxProfile(o), ...argv];
}
