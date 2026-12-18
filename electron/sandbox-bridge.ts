import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * Persistent HTTP bridge inside the SBX sandbox.
 *
 * Running `sbx exec ... curl` for every REST call paid a full exec/VM round-trip per request
 * (hundreds of milliseconds) and spawned extra bash/curl processes in the memory-limited VM.
 * Instead a small pool of long-lived `sbx exec -i ... bash` workers keeps one connection open;
 * each worker reads framed curl arguments from stdin, runs curl locally inside the sandbox and
 * writes a length-prefixed framed response back. The server's own full context is untouched.
 */

export const BODY_FILE_PLACEHOLDER = "__CHATV2_BODY_FILE__";

export const SANDBOX_BRIDGE_SCRIPT = [
  "set +e",
  'bridge_dir=$(mktemp -d 2>/dev/null || { bridge_dir="/tmp/chatv2-bridge-$$"; mkdir -p "$bridge_dir"; })',
  "trap 'rm -rf \"$bridge_dir\"' EXIT",
  "while IFS= read -r header; do",
  '  case "$header" in __CHATV2_QUIT__) break ;; esac',
  '  read -r id body_len arg_count encoded <<< "$header"',
  '  [ -n "$id" ] || continue',
  '  [ -n "$arg_count" ] || continue',
  "  args=()",
  '  rest="$encoded"',
  "  j=0",
  '  while [ "$j" -lt "$arg_count" ]; do',
  '    token="${rest%% *}"',
  '    if [ "$token" = "$rest" ]; then rest=""; else rest="${rest#* }"; fi',
  '    value=$(printf "%s" "$token" | base64 -d 2>/dev/null)',
  '    args+=("$value")',
  "    j=$((j+1))",
  "  done",
  '  body_file="$bridge_dir/body.$id"',
  '  if [ "$body_len" -gt 0 ]; then head -c "$body_len" > "$body_file"; else : > "$body_file"; fi',
  '  for idx in "${!args[@]}"; do',
  `    if [ "\${args[$idx]}" = "${BODY_FILE_PLACEHOLDER}" ]; then args[$idx]="@$body_file"; fi`,
  "  done",
  '  out_file="$bridge_dir/out.$id"',
  '  err_file="$bridge_dir/err.$id"',
  '  curl "${args[@]}" > "$out_file" 2> "$err_file"',
  "  code=$?",
  '  out_len=$(wc -c < "$out_file" | tr -d " ")',
  '  err_len=$(wc -c < "$err_file" | tr -d " ")',
  "  printf '\\n@@BRIDGE %s %s %s %s\\n' \"$id\" \"$code\" \"$out_len\" \"$err_len\"",
  '  cat "$out_file"',
  '  cat "$err_file"',
  '  rm -f "$out_file" "$err_file" "$body_file"',
  "done",
].join("\n");

export type BridgeWorkerLaunch = {
  bashPath: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd: string;
  posix: boolean;
};

export type SandboxBridgeOptions = {
  spawnWorker: () => Promise<BridgeWorkerLaunch>;
  killChild: (child: ChildProcessWithoutNullStreams, posix: boolean) => void;
  maxWorkers?: number;
  log?: (message: string) => void;
  now?: () => number;
};

export type SandboxBridgeRequest = {
  /** Complete curl argv after `curl`, including URL and `--max-time`; may include the body placeholder. */
  curlArgs: string[];
  body?: string;
  timeoutMs: number;
};

export type SandboxBridgeResponse = {
  exitCode: number;
  output: string;
  stderr: string;
};

type Pending = {
  id: number;
  request: SandboxBridgeRequest;
  resolve: (value: SandboxBridgeResponse) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type Frame = {
  id: number;
  code: number;
  outRemaining: number;
  errRemaining: number;
  out: Buffer[];
  err: Buffer[];
};

type Worker = {
  child: ChildProcessWithoutNullStreams;
  posix: boolean;
  current?: Pending;
  header: string;
  state: "header" | "body";
  frame?: Frame;
  stderrTail: string;
  dead: boolean;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class SandboxBridge {
  private readonly maxWorkers: number;
  private readonly workers = new Set<Worker>();
  private readonly idle: Worker[] = [];
  private readonly queue: Pending[] = [];
  private starting = 0;
  private nextId = 1;
  private closed = false;

  constructor(private readonly opts: SandboxBridgeOptions) {
    this.maxWorkers = Math.max(1, opts.maxWorkers ?? 2);
  }

  request(request: SandboxBridgeRequest): Promise<SandboxBridgeResponse> {
    if (this.closed) return Promise.reject(new Error("Sandbox bridge is closed."));
    return new Promise<SandboxBridgeResponse>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, request, resolve, reject });
      this.pump();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const pending = this.queue.splice(0);
    for (const item of pending) item.reject(new Error("Sandbox bridge closed."));
    for (const worker of [...this.workers]) {
      this.removeWorker(worker, "Sandbox bridge closed.");
    }
    this.idle.length = 0;
  }

  private pump(): void {
    if (this.closed) return;
    while (this.idle.length && this.queue.length) {
      const worker = this.idle.pop()!;
      const pending = this.queue.shift()!;
      this.dispatch(worker, pending);
    }
    while (this.queue.length && this.workers.size + this.starting < this.maxWorkers) {
      this.starting += 1;
      void this.opts.spawnWorker()
        .then((launch) => {
          this.starting -= 1;
          if (this.closed) return;
          const child = spawn(launch.bashPath, launch.args, {
            cwd: launch.cwd,
            env: launch.env,
            windowsHide: true,
            detached: launch.posix,
            stdio: ["pipe", "pipe", "pipe"],
          });
          const worker: Worker = {
            child,
            posix: launch.posix,
            header: "",
            state: "header",
            stderrTail: "",
            dead: false,
          };
          this.workers.add(worker);
          child.stdin.on("error", () => { /* worker may exit between requests */ });
          child.stdout.on("data", (chunk: Buffer) => this.onStdout(worker, chunk));
          child.stderr.on("data", (chunk: Buffer) => {
            worker.stderrTail = (worker.stderrTail + chunk.toString("utf8")).slice(-4000);
          });
          child.once("error", (error) => {
            this.removeWorker(worker, `sandbox bridge worker error: ${errorMessage(error)}`);
          });
          child.once("close", (code, signal) => {
            const reason = worker.stderrTail.trim() || `sandbox bridge worker exited (code=${code ?? "null"}${signal ? `, signal=${signal}` : ""})`;
            this.removeWorker(worker, reason);
          });
          this.idle.push(worker);
          this.pump();
        })
        .catch((error: unknown) => {
          this.starting -= 1;
          const reason = `sandbox bridge failed to start: ${errorMessage(error)}`;
          this.opts.log?.(reason);
          if (this.queue.length) {
            const pending = this.queue.splice(0);
            for (const item of pending) item.reject(new Error(reason));
          }
        });
    }
  }

  private dispatch(worker: Worker, pending: Pending): void {
    if (worker.dead || this.closed) {
      pending.reject(new Error("Sandbox bridge is closed."));
      return;
    }
    worker.current = pending;
    const bodyBuffer = pending.request.body !== undefined ? Buffer.from(pending.request.body, "utf8") : Buffer.alloc(0);
    const encodedArgs = pending.request.curlArgs.map((argument) => Buffer.from(argument, "utf8").toString("base64"));
    const header = `${pending.id} ${bodyBuffer.length} ${encodedArgs.length} ${encodedArgs.join(" ")}\n`;
    pending.timer = setTimeout(() => {
      const error = new Error(`timeout after ${pending.request.timeoutMs}ms`);
      this.rejectPending(pending, error);
      this.removeWorker(worker, "sandbox bridge request timed out");
    }, Math.max(1, pending.request.timeoutMs));
    pending.timer.unref?.();
    try {
      worker.child.stdin.write(header);
      if (bodyBuffer.length) worker.child.stdin.write(bodyBuffer);
    } catch (error) {
      this.rejectPending(pending, new Error(`sandbox bridge write failed: ${errorMessage(error)}`));
      this.removeWorker(worker, "sandbox bridge write failed");
    }
  }

  private onStdout(worker: Worker, chunk: Buffer): void {
    if (worker.dead || this.closed) return;
    let offset = 0;
    while (offset < chunk.length) {
      if (worker.state === "header") {
        const newline = chunk.indexOf(0x0a, offset);
        if (newline < 0) {
          worker.header += chunk.subarray(offset).toString("utf8");
          return;
        }
        worker.header += chunk.subarray(offset, newline).toString("utf8");
        offset = newline + 1;
        const line = worker.header.trim();
        worker.header = "";
        if (!line.startsWith("@@BRIDGE ")) continue;
        const parts = line.split(" ");
        const id = Number(parts[1]);
        const code = Number(parts[2]);
        const outLength = Number(parts[3]);
        const errLength = Number(parts[4]);
        if (!Number.isInteger(id) || !Number.isInteger(code)
          || !Number.isInteger(outLength) || outLength < 0
          || !Number.isInteger(errLength) || errLength < 0) {
          this.opts.log?.(`sandbox bridge ignored malformed frame header: ${line.slice(0, 200)}`);
          continue;
        }
        worker.frame = { id, code, outRemaining: outLength, errRemaining: errLength, out: [], err: [] };
        worker.state = "body";
        if (outLength === 0 && errLength === 0) this.finishFrame(worker);
        continue;
      }
      const frame = worker.frame;
      if (!frame) {
        worker.state = "header";
        continue;
      }
      if (frame.outRemaining > 0) {
        const take = Math.min(frame.outRemaining, chunk.length - offset);
        frame.out.push(chunk.subarray(offset, offset + take));
        frame.outRemaining -= take;
        offset += take;
      } else if (frame.errRemaining > 0) {
        const take = Math.min(frame.errRemaining, chunk.length - offset);
        frame.err.push(chunk.subarray(offset, offset + take));
        frame.errRemaining -= take;
        offset += take;
      }
      if (frame.outRemaining === 0 && frame.errRemaining === 0) this.finishFrame(worker);
    }
  }

  private finishFrame(worker: Worker): void {
    const frame = worker.frame;
    worker.frame = undefined;
    worker.state = "header";
    if (!frame) return;
    const pending = worker.current;
    if (!pending || pending.id !== frame.id) {
      this.opts.log?.(`sandbox bridge frame id mismatch expected=${pending?.id ?? "(none)"} got=${frame.id}`);
      return;
    }
    worker.current = undefined;
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve({
      exitCode: frame.code,
      output: Buffer.concat(frame.out).toString("utf8"),
      stderr: Buffer.concat(frame.err).toString("utf8"),
    });
    if (!worker.dead && !this.closed) {
      this.idle.push(worker);
      this.pump();
    }
  }

  private rejectPending(pending: Pending, error: Error): void {
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(error);
  }

  private removeWorker(worker: Worker, reason: string): void {
    if (worker.dead) return;
    worker.dead = true;
    this.workers.delete(worker);
    const idleIndex = this.idle.indexOf(worker);
    if (idleIndex >= 0) this.idle.splice(idleIndex, 1);
    const pending = worker.current;
    worker.current = undefined;
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      const stderr = worker.stderrTail.trim();
      const detail = stderr ? ` (${stderr.slice(-400)})` : "";
      pending.reject(new Error(`${reason}${detail}`));
    }
    try { this.opts.killChild(worker.child, worker.posix); } catch { /* already gone */ }
    if (!this.closed) this.pump();
  }
}
