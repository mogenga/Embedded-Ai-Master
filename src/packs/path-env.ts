import path from "node:path";
import { packBinDirs } from "./registry.js";

/**
 * The environment a `shell` / `terminal_bg` child gets, with the app-installed
 * toolchain packs appended to `PATH`.
 *
 * **Appended, never prepended.** The packs are pinned versions the app can
 * verify, but a project's own toolchain on `PATH` is what that project was
 * tested against. Putting a 15.3 compiler in front of a project that expects
 * 12.2 changes generated code silently. Appending gets the other half of the
 * value for free: when a tool exists nowhere on `PATH`, the managed copy makes
 * the command work instead of failing with ENOENT.
 *
 * Keil builds/flashes take the opposite order on purpose (`toolEnv()` in
 * `mcp-servers/keil/toolEnv.ts` prepends): `cbuild` needs an explicitly
 * registered compiler, and those call sites choose the pack.
 *
 * **Read on every spawn, not cached.** Installing a pack mid-session has to
 * take effect for the next command; a process-level cache would keep saying
 * the old answer, with nothing on screen explaining why.
 *
 * Never throws: an unreadable packs root (fresh install, permissions, a
 * half-written manifest) yields the base environment unchanged. A shell that
 * cannot see the packs is the status quo; a shell with a mangled `PATH` is a
 * new failure.
 */
export function envWithPackPath(base: NodeJS.ProcessEnv, dirs: () => string[]): NodeJS.ProcessEnv {
  let packDirs: string[];
  try {
    packDirs = dirs().filter((dir) => typeof dir === "string" && dir !== "");
  } catch {
    return base;
  }
  if (packDirs.length === 0) return base;

  // Windows spells the variable `Path`; a second `PATH` key would shadow it
  // (and `spawn` would pick whichever key it finds first).
  const existingKey = Object.keys(base).find((key) => key.toUpperCase() === "PATH");
  const key = existingKey ?? "PATH";
  const current = (base[key] ?? "").split(path.delimiter).filter((entry) => entry !== "");

  const seen = new Set(current.map((entry) => entry.replace(/[\\/]+$/, "").toLowerCase()));
  const appended: string[] = [];
  for (const dir of packDirs) {
    const normalized = dir.replace(/[\\/]+$/, "");
    const lowered = normalized.toLowerCase();
    if (normalized === "" || seen.has(lowered)) continue;
    seen.add(lowered);
    appended.push(normalized);
  }
  if (appended.length === 0) return base;

  return { ...base, [key]: [...current, ...appended].join(path.delimiter) };
}

/**
 * The same environment for the tools that spawn a shell: the process env plus
 * every installed pack's `bin` directory at the END of `PATH`.
 *
 * Kept as one call so `shell` and `terminal_bg` cannot drift — they must see
 * the same toolchain, or "it built in the shell tool but not in the background
 * terminal" becomes a per-tool mystery.
 */
export function shellEnv(): NodeJS.ProcessEnv {
  return envWithPackPath(process.env, () => {
    const dirs: string[] = [];
    for (const entries of packBinDirs().values()) {
      for (const entry of entries) if (!dirs.includes(entry.dir)) dirs.push(entry.dir);
    }
    return dirs;
  });
}
