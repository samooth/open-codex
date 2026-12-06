import type { ExecResult } from "./interface.js";
import type { SpawnOptions } from "child_process";

import { spawnSync } from "child_process";
import { existsSync, realpathSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";

import { exec as rawExec } from "./raw-exec.js";
import { CONFIG_DIR } from "../../config.js";
import { log } from "../log.js";

let bwrapAvailable: boolean | null = null;
let unshareAvailable: boolean | null = null;

function which(tool: string, args: Array<string>): boolean {
  try {
    const probe = spawnSync(tool, args, { stdio: "ignore" });
    return probe.error === undefined && probe.status === 0;
  } catch {
    return false;
  }
}

export function isBubblewrapAvailable(): boolean {
  if (bwrapAvailable === null) {
    bwrapAvailable = which("bwrap", ["--version"]);
  }
  return bwrapAvailable;
}

export function isUnshareAvailable(): boolean {
  if (unshareAvailable === null) {
    unshareAvailable = which("unshare", ["--version"]);
  }
  return unshareAvailable;
}

/** Whether any Linux sandbox mechanism is usable. */
export function isLinuxSandboxAvailable(): boolean {
  return isBubblewrapAvailable() || isUnshareAvailable();
}

function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function uniq(items: Array<string>): Array<string> {
  return [...new Set(items.filter((x) => x && existsSync(x)))];
}

function writableRootsFor(
  cwd: string,
  writableRoots: Array<string>,
): Array<string> {
  return uniq(
    [cwd, ...writableRoots, tmpdir(), CONFIG_DIR, process.cwd()].map(canonical),
  );
}

// ---------------------------------------------------------------------------
// bubblewrap (bwrap): read-only root + writable bind-mounts + no network
// ---------------------------------------------------------------------------

function buildBubblewrapArgs(
  cwd: string,
  writableRoots: Array<string>,
): Array<string> {
  const writable = writableRootsFor(cwd, writableRoots);
  const args: Array<string> = [
    "--unshare-all", // network + pid + ipc + uts + user + mount + cgroup
    "--die-with-parent",
    "--new-session",
    "--ro-bind",
    "/",
    "/", // whole filesystem read-only at same path
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];

  // Re-mount writable roots read-write.
  for (const root of writable) {
    args.push("--bind", root, root);
  }
  // /tmp is tmpfs; also allow writing a writable /tmp bind if requested.
  if (writable.includes(canonical(tmpdir()))) {
    args.push("--bind", tmpdir(), tmpdir());
  }

  args.push("--chdir", canonical(cwd));
  args.push("--"); // end of bwrap args; following argv is the command
  return args;
}

// ---------------------------------------------------------------------------
// unshare fallback: network + pid isolation (no Landlock write confinement).
// ---------------------------------------------------------------------------

function buildUnshareArgs(): Array<string> {
  // user+mount+net+pid+uts+ipc; --fork; map root; no network; /proc remount.
  return [
    "--user",
    "--map-root-user",
    "--mount",
    "--net",
    "--pid",
    "--ipc",
    "--uts",
    "--fork",
    "--mount-proc",
    "--propagation",
    "private",
  ];
}

/**
 * Run `cmd` inside a Linux sandbox.
 *
 * Order:
 *   1. bubblewrap (`bwrap`): read-only `/`, writable bind-mounts limited to
 *      `writableRoots` (+ cwd + tmp + ~/.open-codex), **network disabled**,
 *      fresh `/proc`, `/dev`, tmpfs `/tmp`, separate session, die-with-parent.
 *   2. `unshare` fallback: user + mount + **net** + pid + ipc + uts isolation
 *      + `--map-root-user`. Writable confinement relies on `bwrap`; with only
 *      `unshare`, writes are not path-confined (we warn). Still no network.
 *   3. If neither tool exists: **do NOT silently run unsandboxed.** We warn
 *      loudly and delegate to `rawExec` (caller is responsible); S2 requires
 *      `bwrap` or `unshare`. We do not pretend a sandbox exists.
 */
export async function execWithLinuxSandbox(
  cmd: Array<string>,
  opts: SpawnOptions,
  writableRoots: Array<string>,
  abortSignal?: AbortSignal,
  onOutput?: (chunk: string) => void,
): Promise<ExecResult> {
  // P1: on Windows, delegate to WSL2 + bubblewrap if available.
  if (process.platform === "win32" && (await isWslBwrapAvailable())) {
    return execWindowsWslBwrap(cmd, opts, writableRoots, abortSignal, onOutput);
  }

  const cwd = canonical(
    typeof opts.cwd === "string" ? opts.cwd : process.cwd(),
  );
  const innerShell = Boolean(opts.shell);

  // Strip shell wrapper: re-run inner command inside the sandboxed shell.
  const innerArgv = innerShell ? [] : [...cmd];
  const innerShellString = innerShell ? cmd.join(" ") : null;

  const { shell: _shell, ...rest } = opts;

  if (isBubblewrapAvailable()) {
    const bwrap = ["bwrap", ...buildBubblewrapArgs(cwd, writableRoots)];
    if (innerShell) {
      bwrap.push("/bin/sh", "-c", innerShellString ?? "");
    } else {
      bwrap.push(...innerArgv);
    }
    return rawExec(
      bwrap,
      { ...rest, shell: false, cwd },
      writableRoots,
      abortSignal,
      onOutput,
    );
  }

  if (isUnshareAvailable()) {
    log(
      "WARNING: bubblewrap not found; using `unshare` Linux sandbox " +
        "(network disabled, but writes are NOT path-confined). " +
        "Install bubblewrap for full S2 sandboxing.",
    );
    const un = ["unshare", ...buildUnshareArgs()];
    if (innerShell) {
      un.push("/bin/sh", "-c", innerShellString ?? "");
    } else {
      un.push(...innerArgv);
    }
    return rawExec(
      un,
      { ...rest, shell: false, cwd },
      writableRoots,
      abortSignal,
      onOutput,
    );
  }

  // No sandbox tool available. Be honest: do not claim a sandbox.
  log(
    "WARNING: Sandbox requested on Linux but neither `bwrap` nor `unshare` " +
      "is available. Running WITHOUT sandbox. Install bubblewrap, or run " +
      "inside Docker (see docs/LINUX_SANDBOX.md), or use approval modes.",
  );
  return rawExec(cmd, { ...opts, cwd }, writableRoots, abortSignal, onOutput);
}

let wslBwrapAvailable: boolean | null = null;

/** P1: Windows sandbox via WSL2 + bubblewrap. `wsl.exe ... bwrap`. */
export async function isWslBwrapAvailable(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  if (wslBwrapAvailable !== null) return wslBwrapAvailable;
  try {
    const probe = spawnSync("wsl.exe", ["-e", "bwrap", "--version"], {
      stdio: "ignore",
    });
    wslBwrapAvailable = probe.error === undefined && probe.status === 0;
  } catch {
    wslBwrapAvailable = false;
  }
  return wslBwrapAvailable;
}

/**
 * P1 · Windows sandbox: run inside WSL2 with bubblewrap. Best-effort and
 * honest (no native AppContainer). Requires `wsl.exe` + `bwrap` in WSL.
 * NOTE: not tested on Windows here; mirrors the Linux `bwrap` argv, wrapped
 * in `wsl.exe`. Windows paths under the workspace are passed through; WSL
 * sees `/mnt/c/...`.
 */
function execWindowsWslBwrap(
  cmd: Array<string>,
  opts: SpawnOptions,
  writableRoots: Array<string>,
  abortSignal?: AbortSignal,
  onOutput?: (chunk: string) => void,
): Promise<ExecResult> {
  const cwd = typeof opts.cwd === "string" ? opts.cwd : process.cwd();
  const innerShell = Boolean(opts.shell);
  const innerShellString = innerShell ? cmd.join(" ") : null;
  const { shell: _shell, ...rest } = opts;

  // Re-use the Linux bwrap argv builder; re-map cwd + roots to WSL paths.
  const wslCwd = windowsToWslPath(cwd);
  const wslWritable = writableRoots.map(windowsToWslPath);
  const bwrapArgs = buildBubblewrapArgs(wslCwd, wslWritable);

  const wsl: Array<string> = ["wsl.exe", "-e", "bwrap", ...bwrapArgs];
  if (innerShell) {
    wsl.push("/bin/sh", "-c", innerShellString ?? "");
  } else {
    wsl.push(...cmd);
  }

  return rawExec(
    wsl,
    { ...rest, shell: false, cwd },
    writableRoots,
    abortSignal,
    onOutput,
  );
}

/** Minimal `C:\foo` -> `/mnt/c/foo` for WSL. */
function windowsToWslPath(p: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (!m) return p.replace(/\\/g, "/");
  const drive = m[1]!.toLowerCase();
  const rest = (m[2] ?? "").replace(/\\/g, "/");
  return `/mnt/${drive}/${rest}`;
}
