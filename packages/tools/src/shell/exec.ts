import { ToolDefinition, ToolPermission, ToolContext, ToolResult } from '@ontofelia/core';
import * as fs from 'fs';
import * as path from 'path';
import { SandboxAdapter } from '@ontofelia/sandbox';

export class ExecTool implements ToolDefinition {
  name = 'exec';
  description = 'Run a shell command (in the sandbox when active)';
  category = 'shell' as const;
  permissions: ToolPermission[] = ['shell:exec'];
  sandboxOnly = false;
  hostOnly = true;

  // Default per-command timeout when the caller does not pass one.
  static readonly DEFAULT_TIMEOUT_MS = 30_000;
  // Hard ceiling a single command may run before its process tree is torn down.
  // The per-call `timeout` is clamped to this.
  static readonly MAX_TIMEOUT_MS = 15 * 60 * 1000; // 15 min

  // Executor-level safety net. ToolExecutor times a tool out at `tool.timeoutMs
  // || 30000`; leaving this unset made it cap EVERY exec at 30s and silently
  // ignore the per-call `timeout` — so long-runners (installs/builds) could
  // never finish and the agent looped on the "timed out" failure. Set it just
  // above MAX_TIMEOUT_MS so exec's own timeout always fires first and returns a
  // clean timedOut result; the executor only intervenes if the tool truly hangs.
  timeoutMs = ExecTool.MAX_TIMEOUT_MS + 10_000;

  // Commands that would let the agent restart or kill its OWN gateway/runtime.
  // A self-restart from inside the tool loop terminates the in-flight reply (the
  // user never gets an answer) and has been observed to leave the Telegram
  // channel detached. The gateway lifecycle is owned externally (Docker restart
  // policy / the operator), never by the agent — so we refuse these outright.
  private static readonly FORBIDDEN_PATTERNS: RegExp[] = [
    /\bgateway\s+(re)?start\b/i,                       // "... gateway restart" / "gateway start"
    /\bgateway\s+stop\b/i,                             // "... gateway stop"
    /\brun-gateway(\.sh)?\b/i,                         // the launch wrapper (with or without extension)
    /ontofelia-docker\/run\.sh/i,                      // the container (re)create script
    /\bdocker\s+(restart|stop|kill|rm|down)\b[\s\S]{0,40}ontofelia/i,
    /\bdocker(?:-|\s+)compose\s+(down|stop|kill|rm)\b/i,     // compose teardown (with or without the target)
    /\bfuser\s+-k\b/i,                                       // fuser -k <port>/tcp kills the gateway's listener
    /\b(pkill|killall)\b[\s\S]{0,30}\bnode\b/i,        // kill the node runtime
    /\b(pkill|killall)\b[\s\S]{0,40}\b(ontofelia|gateway)\b/i, // kill the gateway by name
    /\bkill\b\s+(-?\w+\s+)?1\b/i,                      // kill PID 1 (the gateway in-container)
    /\bkill\b[\s\S]{0,80}\b(pgrep|pidof)\b[\s\S]{0,40}\b(node|ontofelia|gateway)\b/i, // kill $(pgrep ...)
    // systemctl/service operations on the gateway unit, in either word order.
    /\bsystemctl\b[\s\S]{0,40}\b(stop|restart|kill|disable|mask)\b[\s\S]{0,40}ontofelia/i,
    /\bsystemctl\b[\s\S]{0,40}ontofelia[\s\S]{0,40}\b(stop|restart|kill|disable|mask)\b/i,
    /\bservice\b[\s\S]{0,40}ontofelia[\s\S]{0,40}\b(stop|restart|reload|kill)\b/i,
  ];

  /** Returns the matched pattern source if the command is self-destructive, else null. */
  static forbiddenReason(command: string): string | null {
    for (const re of ExecTool.FORBIDDEN_PATTERNS) {
      if (re.test(command)) return re.source;
    }
    return null;
  }

  // Install/build-like commands. Two overlapping runs on the same workspace
  // corrupt each other (node_modules, dist, target) and stack up on retries.
  //
  // This is a narrow, explicit heuristic, not a shell parser. It looks at each
  // segment of a command chained with `&&`, `||`, `;`, `|` or a newline, after
  // optional leading `VAR=value` assignments. Between the package manager and
  // the verb it accepts any number of option tokens (`-r`, `--long`,
  // `--long=value`) and the value-taking options `--filter`/`-F`, `--dir`/`-C`,
  // `--prefix`, `--cwd`, `-w`, `--workspace` followed by one value; for yarn also
  // `workspace <pkg>`. A value-taking option is first read as taking a value
  // and, if that leaves no verb, as a plain flag (so `pnpm -w install` still
  // matches). Consequence: a package literally named like a verb, as in
  // `pnpm --filter build test`, is read as a plain flag followed by the verb
  // `build` and is refused as a build. That false refusal is accepted; the
  // opposite error (letting a real build through) is not.
  // It does NOT see through subshells, `bash -c "..."`, wrapper scripts, flags
  // between `run` and `build` (`pnpm run --filter x build`), `make`,
  // `docker build` and the like: those are simply not guarded. Arbitrary other
  // commands are never affected.
  private static readonly BUILD_SEGMENT_PATTERNS: RegExp[] = (() => {
    const env = String.raw`^(?:\w+=\S*\s+)*`;
    const end = String.raw`(?=\s|$)`;
    const valueOpt = String.raw`(?:--filter|-F|--dir|-C|--prefix|--cwd|-w|--workspace)\s+\S+`;
    const opts = String.raw`(?:\s+(?:${valueOpt}|-\S+))*`;
    const verb = String.raw`\s+(?:install|i|ci|add|build|rebuild|run\s+build)${end}`;
    return [
      new RegExp(`${env}(?:pnpm|npm|yarn)${opts}${verb}`),
      new RegExp(`${env}yarn${opts}\\s+workspace\\s+\\S+\\s+(?:install|add|build|rebuild|run\\s+build)${end}`),
      new RegExp(`${env}turbo\\s+(?:run\\s+)?build${end}`),
      new RegExp(`${env}cargo\\s+build${end}`),
      new RegExp(`${env}npx\\s+tsc\\s+-b${end}`),
    ];
  })();

  /** True if any chained part of the command is an install/build-like run. */
  static isBuildLike(command: string): boolean {
    return command
      .split(/&&|\|\||[;|\n]/)
      .map((seg) => seg.trim())
      .some((seg) => ExecTool.BUILD_SEGMENT_PATTERNS.some((re) => re.test(seg)));
  }

  // Lock keys (workspace or repo roots) that currently have an install/build
  // running. Module level state, shared by every ExecTool instance in this
  // process. It guards only within one process: a CLI run beside the gateway
  // is not covered.
  private static readonly activeBuilds = new Set<string>();

  /** True if `dir` is a workspace or repo root marker location. */
  private static isRootMarkerDir(dir: string): boolean {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return true;
    // `.git` is a directory in a clone and a file in a git worktree.
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as unknown;
      if (pkg && typeof pkg === 'object' && 'workspaces' in pkg) {
        const ws = (pkg as { workspaces?: unknown }).workspaces;
        if (ws && typeof ws === 'object') return true;
      }
    } catch {
      // missing, unreadable or invalid package.json: not a marker
    }
    return false;
  }

  /**
   * Lock key: the workspace or repo root of the working directory. The cwd is
   * resolved (symlinks included) and the walk goes up to the first directory
   * holding pnpm-workspace.yaml, a package.json with a `workspaces` field, or
   * .git (directory or file). Without any marker the key is the cwd itself.
   *
   * Two runs from the root and from a package directory of one workspace touch
   * the same node_modules and lockfile, so they must share one key. The
   * consequence is conservative: two separate projects inside one git repo
   * also share a lock. Over-locking is the accepted direction. Synchronous on
   * purpose: the caller checks and acquires without an await in between.
   */
  static buildLockKey(cwd: string): string {
    const abs = path.resolve(cwd);
    let start = abs;
    try {
      start = fs.realpathSync(abs);
    } catch {
      // cwd does not exist (yet): fall back to the resolved path
    }
    let dir = start;
    for (;;) {
      if (ExecTool.isRootMarkerDir(dir)) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) return start;
      dir = parent;
    }
  }

  /**
   * Directories a build-like command targets: the run cwd, every `cd <dir>`
   * segment and the `--dir`/`-C`/`--prefix` option of pnpm, npm and yarn, each
   * resolved against the cwd in effect at that point (so `cd a && cd b` works).
   * Plain whitespace split with one level of matching quotes stripped; this is
   * not a shell parser. `~`, `$VAR`, command substitution and subshells are
   * left unresolved and yield no directory. Over-collecting only over-locks.
   */
  static buildTargetDirs(command: string, runCwd: string): string[] {
    const dirs = [path.resolve(runCwd)];
    let cwd = dirs[0];
    const unquote = (t: string): string => t.replace(/^(["'])(.*)\1$/, '$2');
    const usable = (d: string): boolean => d !== '' && !/^~|[$`(]/.test(d);
    const add = (d: string): string | null => {
      if (!usable(d)) return null;
      const abs = path.resolve(cwd, d);
      dirs.push(abs);
      return abs;
    };
    for (const seg of command.split(/&&|\|\||[;|\n]/)) {
      const tokens = seg.trim().split(/\s+/).filter(Boolean).map(unquote);
      while (tokens.length > 0 && /^\w+=/.test(tokens[0])) tokens.shift();
      if (tokens[0] === 'cd' && tokens.length > 1) {
        const next = add(tokens[1]);
        if (next !== null) cwd = next;
      } else if (tokens[0] === 'pnpm' || tokens[0] === 'npm' || tokens[0] === 'yarn') {
        for (let i = 1; i < tokens.length; i++) {
          const t = tokens[i];
          if ((t === '--dir' || t === '-C' || t === '--prefix') && i + 1 < tokens.length) add(tokens[++i]);
          else if (t.startsWith('--dir=')) add(unquote(t.slice(6)));
          else if (t.startsWith('--prefix=')) add(unquote(t.slice(9)));
        }
      }
    }
    return dirs;
  }

  inputSchema = {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The shell command to run' },
      cwd: { type: 'string', description: 'Working directory (optional)' },
      timeout: { type: 'number', description: `Timeout in ms (default: ${ExecTool.DEFAULT_TIMEOUT_MS}, max: ${ExecTool.MAX_TIMEOUT_MS}). Pass a larger value for long-running commands such as installs or builds; on timeout the whole process tree is terminated.` }
    },
    required: ['command']
  };

  constructor(private sandbox: SandboxAdapter) {}

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const data = input as { command: string; cwd?: string; timeout?: number };

    // Guardrail: never let the agent restart/kill its own runtime (see above).
    const forbidden = ExecTool.forbiddenReason(data.command ?? '');
    if (forbidden) {
      const message =
        'Refused: this command would restart or kill Ontofelia\'s own gateway/runtime. ' +
        'That terminates the in-flight reply and can detach the messaging channels. ' +
        'The gateway lifecycle is managed externally (Docker restart policy / the operator), ' +
        'not from the agent\'s tool loop.';
      return {
        success: false,
        output: { exitCode: 126, stdout: '', stderr: message, timedOut: false, durationMs: 0 },
        auditEntry: {
          toolName: this.name,
          timestamp: new Date().toISOString(),
          duration: 0,
          input,
          output: { exitCode: 126, blocked: true, pattern: forbidden },
          success: false,
          permissions: this.permissions,
        },
      };
    }

    // Same cwd the command will run in (see the sandbox.exec call below).
    const runCwd = data.cwd || context.workspacePath || process.cwd();
    let lockKeys: string[] = [];
    if (ExecTool.isBuildLike(data.command ?? '')) {
      const keys = [...new Set(ExecTool.buildTargetDirs(data.command ?? '', runCwd).map((d) => ExecTool.buildLockKey(d)))];
      const held = keys.find((k) => ExecTool.activeBuilds.has(k));
      if (held !== undefined) {
        const message =
          `A build or install is already running in ${held}; ` +
          'wait for it to finish instead of starting another.';
        return {
          success: false,
          output: { exitCode: 126, stdout: '', stderr: message, timedOut: false, durationMs: 0 },
          auditEntry: {
            toolName: this.name,
            timestamp: new Date().toISOString(),
            duration: 0,
            input,
            output: { exitCode: 126, blocked: true, reason: 'build-in-progress' },
            success: false,
            permissions: this.permissions,
          },
        };
      }
      // Check all keys, then add them, without an await in between, so it is atomic.
      for (const k of keys) ExecTool.activeBuilds.add(k);
      lockKeys = keys;
    }

    try {
      return await this.runCommand(data, input, context, runCwd);
    } finally {
      for (const k of lockKeys) ExecTool.activeBuilds.delete(k);
    }
  }

  private async runCommand(
    data: { command: string; cwd?: string; timeout?: number },
    input: unknown,
    context: ToolContext,
    runCwd: string,
  ): Promise<ToolResult> {
    const sandboxConfig = context.sandboxConfig || { scope: 'off' as const, workspaceAccess: 'rw' as const };
    const instance = await this.sandbox.getOrCreate(
      context.agentId,
      context.sessionId,
      sandboxConfig,
      context.workspacePath
    );
    
    // Honor the caller's timeout end-to-end, clamped to a sane ceiling. (The
    // executor no longer preempts this at a flat 30s — see `timeoutMs` above.)
    const requestedTimeout =
      typeof data.timeout === 'number' && Number.isFinite(data.timeout)
        ? data.timeout
        : ExecTool.DEFAULT_TIMEOUT_MS;
    const effectiveTimeout = Math.min(
      Math.max(1, requestedTimeout),
      ExecTool.MAX_TIMEOUT_MS,
    );

    const startTime = Date.now();
    const result = await this.sandbox.exec(instance, data.command, {
      // Default to the agent's real workspace (which exists); fall back to the
      // process cwd. The previous hard-coded '/workspace' does not exist outside
      // a Docker-sandbox mount and caused `spawn /bin/sh ENOENT`.
      cwd: runCwd,
      timeoutMs: effectiveTimeout,
      // Forward the executor's cancellation signal so a tool-timeout actually
      // kills the child process (whole tree) instead of leaving it running.
      signal: context.signal
    });

    // On timeout, tell the agent what happened and how to succeed, so it raises
    // the timeout instead of blindly re-running the same command in a loop.
    const timeoutNote = result.timedOut
      ? `Command timed out after ${effectiveTimeout}ms and its process tree was terminated. `
        + `For long-running commands (e.g. installs or builds) pass a larger \`timeout\` in ms `
        + `(up to ${ExecTool.MAX_TIMEOUT_MS}).`
      : '';

    return {
      success: result.exitCode === 0,
      output: {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: timeoutNote ? `${timeoutNote}\n${result.stderr}` : result.stderr,
        timedOut: result.timedOut,
        durationMs: result.durationMs
      },
      auditEntry: {
        toolName: this.name,
        timestamp: new Date().toISOString(),
        duration: Date.now() - startTime,
        input,
        output: { exitCode: result.exitCode },
        success: result.exitCode === 0,
        permissions: this.permissions
      }
    };
  }
}
