import * as fs from "fs";
import * as path from "path";

/**
 * Resolve `target` against `root` and guarantee the result stays inside
 * `root`. Throws if the resolved path escapes the workspace root.
 *
 * Defends against:
 *  - `..` traversal and absolute-path escape,
 *  - symlink escape: symlinks inside `root` pointing outside are resolved
 *    (via `realpath`) and rejected, even for not-yet-existing targets by
 *    resolving the longest existing ancestor.
 */
export function confinePath(root: string, target: string): string {
  const realBase = realpathSafe(path.resolve(root)) ?? path.resolve(root);
  const candidate = path.resolve(realBase, target);

  // Lexical check first (cheap, works for nonexistent paths).
  if (!isInside(realBase, candidate)) {
    throw new Error(`path escapes workspace root: ${target}`);
  }

  // Symlink check: resolve the longest existing ancestor and re-append the
  // remaining (not-yet-created) components.
  const realResolved = realpathSafeDeep(candidate);
  if (!isInside(realBase, realResolved)) {
    throw new Error(`path escapes workspace root (symlink): ${target}`);
  }

  return candidate;
}

function isInside(base: string, p: string): boolean {
  if (p === base) {
    return true;
  }
  const rel = path.relative(base, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function realpathSafe(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/** Realpath of longest existing ancestor + uncreated tail. */
function realpathSafeDeep(p: string): string {
  let existing = p;
  const tail: Array<string> = [];
  // Walk up until we find an existing ancestor.
  for (;;) {
    if (fs.existsSync(existing)) {
      break;
    }
    const parent = path.dirname(existing);
    if (parent === existing) {
      break;
    }
    tail.push(path.basename(existing));
    existing = parent;
  }
  const real = realpathSafe(existing) ?? existing;
  let out = real;
  for (let i = tail.length - 1; i >= 0; i--) {
    out = path.join(out, tail[i]!);
  }
  return out;
}
