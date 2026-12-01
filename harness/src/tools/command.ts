import { z } from "zod";
import { commandNetworkDenied } from "../policy";
import { realpathLoose, run, truncateMiddle } from "../util";
import { commandEnv, gitCommonDir, sandboxAvailable, sandboxed } from "./sandbox";
import type { ToolDef } from "./types";

const NO_SANDBOX_WARNING =
  "warning: sandbox-exec is unavailable here, so this command ran without an OS sandbox " +
  "(writes and network were not confined).";

export const runCommand: ToolDef<{ command: string; timeoutSec?: number }> = {
  name: "run_command",
  description:
    "Run a shell command (sh -c) in the project directory. The working directory is fixed to the project; " +
    "use relative paths. Returns exit code, stdout and stderr (long output is truncated in the middle). " +
    "Commands run sandboxed: writes are allowed only inside the project working directory, TMPDIR and " +
    "package caches; API keys and other secrets are not in the environment; network may be blocked.",
  inputSchema: z.object({
    command: z.string().min(1).describe("Shell command"),
    timeoutSec: z
      .number()
      .int()
      .positive()
      .max(1800)
      .default(120)
      .describe("Kill after this many seconds"),
  }),
  risk: "exec",
  maxOutput: 16_000,
  truncate(s) {
    return truncateMiddle(s, this.maxOutput);
  },
  async execute({ command, timeoutSec = 120 }, ctx) {
    const env = commandEnv();
    let argv = ["/bin/sh", "-c", command];
    const isSandboxed = await sandboxAvailable();
    if (isSandboxed) {
      const workRoot = realpathLoose(ctx.workRoot);
      argv = sandboxed(argv, {
        workRoot,
        tmpDir: env.TMPDIR,
        home: env.HOME,
        gitDir: await gitCommonDir(workRoot),
        denyNetwork: commandNetworkDenied(ctx.projectRoot),
      });
    }
    const r = await run(argv, {
      cwd: ctx.workRoot,
      timeoutMs: timeoutSec * 1000,
      signal: ctx.signal,
      env,
    });
    const parts = [r.timedOut ? `timed out after ${timeoutSec}s (killed)` : `exit code ${r.code}`];
    if (!isSandboxed) parts.unshift(NO_SANDBOX_WARNING);
    if (r.stdout.trim()) parts.push(`--- stdout ---\n${truncateMiddle(r.stdout, 12_000)}`);
    if (r.stderr.trim()) parts.push(`--- stderr ---\n${truncateMiddle(r.stderr, 6_000)}`);
    return parts.join("\n");
  },
};
