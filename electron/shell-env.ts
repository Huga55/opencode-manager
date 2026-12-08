import { spawn } from "node:child_process";

/**
 * Shell environment parity.
 *
 * The app never launches OpenCode directly: it goes through Git Bash. A login, non-interactive
 * shell (`bash -lc`) only reads `/etc/profile` and `~/.bash_profile|~/.profile`, while the user's
 * own Git Bash window is interactive and reads `~/.bashrc` too. Proxy settings (`HTTPS_PROXY`,
 * `ALL_PROXY`, …) and PATH additions often live in `.bashrc`, so `-lc` can send OpenCode out
 * through a different route than the user's terminal — which shows up as provider errors such as
 * "This model is not available in your country".
 *
 * This resolver captures the environment of the user's interactive login shell once and launches
 * later commands (the OpenCode server and sandbox helpers) with exactly that environment.
 * Only variable NAMES are ever logged; values are treated as secrets.
 */

export type ShellEnv = Record<string, string>;

const ENV_BEGIN = "__CHATV2_ENV_BEGIN__";
const ENV_END = "__CHATV2_ENV_END__";
const CAPTURE_TIMEOUT_MS = 12_000;

export type ShellLaunch = { args: string[]; env?: NodeJS.ProcessEnv };

export class ShellEnvResolver {
  private captured?: ShellEnv;
  private pending?: Promise<ShellEnv | undefined>;
  private logged = false;

  constructor(private opts: { bashPath?: string; log?: (message: string) => void }) {}

  /** Environment already captured (sync, for shutdown paths). */
  cached(): ShellEnv | undefined {
    return this.captured;
  }

  /** Environment of the user's interactive login shell, captured once. */
  get(): Promise<ShellEnv | undefined> {
    if (!this.pending) this.pending = this.capture();
    return this.pending;
  }

  /** Forget the captured environment so the next launch re-reads the shell profiles. */
  reset(): void {
    this.captured = undefined;
    this.pending = undefined;
    this.logged = false;
  }

  /**
   * Arguments + env for launching a command through Git Bash.
   * With a captured environment the profiles are not sourced again (the env already contains
   * everything they export), which also avoids interactive prompts in long-lived processes.
   */
  async launch(command: string, interactiveFallback: boolean): Promise<ShellLaunch> {
    const env = await this.get();
    if (env) return { args: ["--noprofile", "--norc", "-c", command], env: mergeWithProcessEnv(env) };
    return { args: [interactiveFallback ? "-lic" : "-lc", command] };
  }

  /** Same as `launch`, but only using an already captured environment (never spawns bash). */
  launchSync(command: string, interactiveFallback: boolean): ShellLaunch {
    if (this.captured) return { args: ["--noprofile", "--norc", "-c", command], env: mergeWithProcessEnv(this.captured) };
    return { args: [interactiveFallback ? "-lic" : "-lc", command] };
  }

  /** Process env to hand to a shell that still sources its rc files (e.g. the in-app terminal). */
  spawnEnv(): NodeJS.ProcessEnv | undefined {
    return this.captured ? mergeWithProcessEnv(this.captured) : undefined;
  }

  /**
   * Capture both shell flavours:
   *  - `-lic` (login + interactive) reads `/etc/profile` and `~/.bash_profile|~/.profile`;
   *  - `-ic` (interactive) reads `~/.bashrc`.
   * The user's Git Bash window is a login+interactive shell, so its final environment is profile
   * first and `.bashrc` second (`~/.bash_profile` commonly sources it). Merging in that order
   * reproduces it even when the profile does not chain to `.bashrc`.
   */
  private async capture(): Promise<ShellEnv | undefined> {
    const bash = this.opts.bashPath;
    if (!bash) return undefined;
    // `compgen -e` lists exported names; NUL separators survive newlines in values.
    const script = `set +eu 2>/dev/null; printf '${ENV_BEGIN}\\0'; for __chatv2_name in $(compgen -e); do printf '%s=%s\\0' "$__chatv2_name" "\${!__chatv2_name}"; done; printf '${ENV_END}\\0'`;
    const [login, interactive] = await Promise.all([
      captureFrom(bash, ["-lic", script], (message) => this.log(message)),
      captureFrom(bash, ["-ic", script], (message) => this.log(message)),
    ]);
    const merged: ShellEnv = { ...(login ?? {}), ...(interactive ?? {}) };
    if (!Object.keys(merged).length) {
      this.log("shell env capture produced no result; falling back to login shell");
      return undefined;
    }
    this.captured = merged;
    this.report(merged, { login: Boolean(login), interactive: Boolean(interactive) });
    return merged;
  }

  private report(env: ShellEnv, sources: { login: boolean; interactive: boolean }): void {
    if (this.logged) return;
    this.logged = true;
    const proxyKeys = Object.keys(env).filter((key) => /^(https?|all)_proxy$/i.test(key));
    const noProxy = Object.keys(env).filter((key) => /^no_proxy$/i.test(key));
    // Names only: proxy URLs may embed credentials.
    const summary = proxyKeys.length ? proxyKeys.join(", ") : "none";
    const from = [sources.login ? "login" : "", sources.interactive ? "interactive" : ""].filter(Boolean).join("+") || "none";
    this.log(`shell env captured (vars=${Object.keys(env).length}, proxy=${summary}${noProxy.length ? ", no_proxy set" : ""}, sources=${from})`);
    if (!proxyKeys.length) {
      this.log("no *_PROXY in the interactive shell: OpenCode will connect directly (add proxy exports to ~/.bashrc if your terminal uses one)");
    }
  }

  private log(message: string): void {
    this.opts.log?.(message);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run one shell flavour and parse its exported environment from the NUL-delimited markers. */
function captureFrom(bash: string, args: string[], log: (message: string) => void): Promise<ShellEnv | undefined> {
  return new Promise<ShellEnv | undefined>((resolve) => {
    let out = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (env?: ShellEnv) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(env);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bash, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      log(`shell env capture (${args[0]}) could not start: ${messageOf(error)}`);
      resolve(undefined);
      return;
    }
    timer = setTimeout(() => {
      log(`shell env capture (${args[0]}) timed out after ${CAPTURE_TIMEOUT_MS}ms`);
      try { child.kill(); } catch { /* */ }
      finish(undefined);
    }, CAPTURE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    // Startup banners go to stderr and may contain secrets; never log or parse them.
    child.stderr?.on("data", () => { /* intentionally ignored */ });
    child.once("error", (error) => {
      log(`shell env capture (${args[0]}) failed: ${messageOf(error)}`);
      finish(undefined);
    });
    child.once("close", () => {
      const begin = out.indexOf(ENV_BEGIN);
      const end = out.indexOf(ENV_END);
      if (begin < 0 || end <= begin) {
        finish(undefined);
        return;
      }
      const env: ShellEnv = {};
      for (const entry of out.slice(begin + ENV_BEGIN.length, end).split("\0")) {
        const separator = entry.indexOf("=");
        if (separator <= 0) continue;
        env[entry.slice(0, separator)] = entry.slice(separator + 1);
      }
      finish(Object.keys(env).length ? env : undefined);
    });
  });
}

/**
 * Merge the captured shell environment over the process environment.
 * Windows variable names are case-insensitive, so a duplicated name in another case is dropped
 * to avoid passing two conflicting entries to the child process.
 */
export function mergeWithProcessEnv(shellEnv: ShellEnv): NodeJS.ProcessEnv {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) merged[key] = value;
  }
  if (process.platform !== "win32") {
    return { ...merged, ...shellEnv };
  }
  const byUpper = new Map<string, string>();
  for (const key of Object.keys(merged)) byUpper.set(key.toUpperCase(), key);
  for (const [key, value] of Object.entries(shellEnv)) {
    const upper = key.toUpperCase();
    const previous = byUpper.get(upper);
    if (previous && previous !== key) delete merged[previous];
    merged[key] = value;
    byUpper.set(upper, key);
  }
  return merged;
}
