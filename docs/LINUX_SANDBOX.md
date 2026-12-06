# S2 · Sandbox on Linux

`open-codex` runs sandboxed shell commands inside a **real Linux sandbox**.
Previously `SandboxType.LINUX_LANDLOCK` was declared but `getSandbox()` returned
`SandboxType.NONE` on Linux, silently running `full-auto` commands with **no
sandbox**. That is fixed.

---

## When the sandbox is used

`handleExecCommand()` → `canAutoApprove()`. A command is run in a sandbox when
`runInSandbox` is true, i.e. under **`full-auto`**, a non‑“known safe” command
gets `auto-approve` + `runInSandbox: true`. “Known safe” read‑only commands
(`ls`, `cat`, `rg`, `git status`, …) run `runInSandbox: false`. `suggest` /
`auto-edit` don’t force sandboxing. `apply_patch` / `edit_file` / `write_file`
/ `delete_file` don’t go through a shell; they are applied directly and
**workspace‑confined** (see `docs` + `path-confine.ts`), and `apply_patch`
adds nothing extra.

`getSandbox(true)` on **Linux** returns `SandboxType.LINUX_LANDLOCK`
(`execWithLinuxSandbox`). On **macOS** `MACOS_SEATBELT`. **Windows** (P1): no native sandbox. Best-effort **WSL2 + `bubblewrap`**
(`wsl.exe -e bwrap …`, `isWslBwrapAvailable()`, Windows→`/mnt/<drive>/`
path mapping, `execWindowsWslBwrap`); `getSandbox` returns `LINUX_LANDLOCK`
on `win32` when WSL2+`bwrap` are found, else `NONE` + `WARNING`. **Not
natively AppContainer/Landlock on Windows; not tested here.** Otherwise
**WSL2 + Docker**. No sandbox → `SandboxType.NONE`.

---

## Implementation (`codex-cli/src/utils/agent/sandbox/linux-sandbox.ts`)

No root, no native module, no patched binary required. Picks the first
available tool; **never silently pretends a sandbox exists**.

### 1. `bubblewrap` (`bwrap`) — preferred

```
bwrap
  --unshare-all          # network + pid + ipc + uts + user + mount + cgroup
  --die-with-parent
  --new-session
  --ro-bind / /          # whole filesystem READ-ONLY at same paths
  --proc /proc
  --dev /dev
  --tmpfs /tmp
  --bind <writableRoot> <writableRoot>   # re-mount writable roots RW
  --bind /tmp /tmp
  --chdir <cwd>
  -- <command...>        # or `-- /bin/sh -c <string>` when shell is needed
```

- **Read**: `/` is `ro-bind`, everything readable at original paths.
- **Write**: only `writableRoots` are `--bind` (RW). Default roots =
  `cwd`, `process.cwd()`, `os.tmpdir()`, `~/.open-codex` (`CONFIG_DIR`),
  plus `~/.pyenv`. Extra roots passed by the caller are merged. `/tmp` is a
  writable tmpfs. `apply_patch` etc. confine separately.
- **Network**: `--unshare-all` ⇒ **no network** inside the sandbox. The
  agent’s own LLM API calls are made by the parent `open-codex` process,
  **not** the sandboxed child. A sandboxed `npm install`, `curl`, `git push`,
  `git clone`, … cannot reach the network; `npm test`, `tsc`, `eslint`, `sh`
  with local files work. (`docs` previously suggested an `iptables` deny‑all;
  `--unshare-net` replaces that for `bwrap`.)
- **Symlinks**: `realpathSync` canonicalization; `--ro-bind` + `--bind`
  targets are canonical. (Also `confinePath` realpath for file tools.)
- **`apply_patch` / `edit_file` / `write_file` / `delete_file`**: not
  shell‑wrapped; workspace‑confined independently.

### 2. `unshare` — fallback

```
unshare --user --map-root-user --mount --net --pid --ipc --uts
        --fork --mount-proc --propagation private
        -- <command...>     # or `/bin/sh -c <string>`
```

- **No network** (`--net` + `--user --map-root-user`).
- user + mount + pid + ipc + uts isolation.
- **Writable confinement is NOT enforced** without `bwrap` (no bind‑mounts
  applied). Codex logs a warning. Install `bubblewrap` for full S2.

### 3. Neither `bwrap` nor `unshare`

**Does not silently run unsandboxed.** Logs a loud `WARNING`, returns honestly,
delegates to `rawExec`. `SandboxType` would report `LINUX_LANDLOCK`, but
`execWithLinuxSandbox` says no sandbox tool exists. Recommended: install
`bubblewrap`, **or** run `open-codex` inside Docker (below), **or** use
`suggest`/`auto-edit`, **or** `--dry-run`.

---

## Original “Landlock”

`SandboxType.LINUX_LANDLOCK = "linux.landlock"`. The original upstream used a
native `codex-linux-sandbox` (Landlock LSM) binary. This fork implements the
same **S2 guarantees** with **`bwrap`/`unshare`**, which are unprivileged and
available on mainstream distros, instead of shipping a native binary. No
kernel `landlock` probe is required; `bwrap` itself uses unprivileged user
namespaces + mounts + `seccomp` internally.

---

## Requirements

- Linux with unprivileged user namespaces enabled (`kernel.unprivileged_userns_clone=1`
  on Debian; `kernel.userns_restrict=0`/sysctl on Fedora; most distros OK).
- `bubblewrap` package (`apt install bubblewrap`, `dnf install bubblewrap`,
  `pacman -S bubblewrap`, `apk add bubblewrap`) for full confinement; **or**
  `unshare` (util-linux, usually present) for network isolation only.

Check:
```
which bwrap unshare
bwrap --version
```

---

## Defence in depth

Even with S2, `apply_patch`, `edit_file`, `write_file`, `delete_file`,
`read_file`, `read_file_lines`, `list_directory`, `list_files_recursive`,
`read_symbols`, `apply_patch`, and `serve` file/patch endpoints are
**workspace‑confined** (`confinePath` in `path-confine.ts`, realpath +
anti‑`..` + anti‑symlink; `confinePath` in `serve.ts`). 

**`exec_command`/shell is not additionally path‑confined by `open-codex`**
outside the sandbox; on Linux it is the `bwrap` sandbox that restricts
writes + network; without it, a `cat`/`rm`/`curl` runs as you. `read_file`
via `cat` reads confined paths but safe‑list `cat`/`find`/… can read inside
the root; on Linux `full-auto` sandboxed `cat` runs `runInSandbox:false` for
known‑safe reads. 

Use **Docker** for a second boundary. `codex-cli/scripts/run_in_container.sh`
builds/runs `Dockerfile`, `init_firewall.sh` denies egress, repo mounted
read‑write at same path, `open-codex` inside. `Dockerfile.serve` + `serve`.

`serve` mode adds its own hardening (`docs/CLI_README.md`, S1):
token/`Origin`/`Host`, no `*` CORS, `PATCH /config` allowlist, `approvalPolicy`
server‑side, `directory` confined, `mcpServers` not injectable, `restoreId`
confined, `approval` not `full-auto`‑escalatable, persistent‑approval
filtering, `SECRET_KEYS` redaction. `serve` is **not** itself a sandbox;
combine with S2 + Docker.

---

## `apply_patch` / file tools (not shell) still confine

`apply_patch`, `edit_file`, `write_file`, `delete_file`, `read_file`,
`read_file_lines`, `list_directory`, `list_files_recursive`, `read_symbols`,
`applyEdits`, and `serve` `confinePath`, `execApplyPatch`, `process_patch`:
`realpath` root, reject `..`, absolute‑outside, and **symlink** escape; throw
`path escapes workspace root`. Not sandboxed shell, but no filesystem
escape for those tools. `apply_commit_atomic` + rollback.

---

## Docs elsewhere

- `docs/LINUX_SANDBOX.md` (this file)
- `docs/DOCKER.md`, `codex-cli/Dockerfile`, `codex-cli/Dockerfile.serve`
- `codex-cli/scripts/run_in_container.sh`, `build_container.sh`, `init_firewall.sh`
- `approvals.ts` (`full-auto` expects sandbox), `handle-exec-command.ts`
  (`getSandbox`, `execWithLinuxSandbox`, `SandboxType`)
- README “Platform sandboxing details”.

---

## Windows (P1)

No nativo `SandboxType`. `win32` → `isWslBwrapAvailable()` (`wsl.exe -e bwrap
--version`) → `LINUX_LANDLOCK` (`execWindowsWslBwrap`, `wsl.exe -e bwrap …`,
`windowsToWslPath` `C:\x`→`/mnt/c/x`) o `NONE`+warning. `docs`. No se probó
en Windows. Alternativa Docker/WSL2. 

## P1 · `LINUX_LANDLOCK` nativo vs `bwrap`/`unshare`

`SandboxType.LINUX_LANDLOCK = "linux.landlock"` se satisface con
**`bwrap`** (namespaces + mounts + seccomp) **o `unshare`**. **No se ship
binario nativo** (`codex-linux-sandbox` Rust `landlock_create_ruleset` /
`landlock_add_rule` / `landlock_restrict_self`). Motivo: no-root, portable,
sin toolchain nativo en build; mismas garantías S2 (ro-FS, writable roots,
`--unshare-net`, …). Si se quiere **Landlock-LSM puro**, añadir helper
opcional que, cuando exista, tome precedencia, con fallback `bwrap`→`unshare`
→`NONE` honesto. `apply_patch`/`edit_file`/`write_file`/`delete_file` no shell,
confinados; `confinePath`.
