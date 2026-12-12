import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 2026-12-12: the config directory was renamed `~/.harness` → `~/.embedded`
 * and the old directory is deliberately NOT migrated (it may hold another
 * product's sessions and keys). That makes the upgrade notice load-bearing:
 * without it, an upgraded user opens the app, finds an empty configuration,
 * and cannot tell "renamed" from "lost".
 *
 * The notice lives in the host (`announceLegacyHarnessHome`), started with the
 * first-run seed. A behavioural case would have to spawn the host without
 * `HARNESS_HOME`, which would point it at the machine's real home directory —
 * exactly what D-170 forbids. So this pins the wiring instead, the same way
 * `main-navigation.test.js` does for the main process.
 */
const HOST = path.resolve(import.meta.dirname, "../../desktop/host/host.js");
const source = readFileSync(HOST, "utf8");

function functionBody(name) {
  const at = source.search(new RegExp(`function\\s+${name}\\s*\\(`));
  expect(at, `host.js 里没有 ${name}`).toBeGreaterThan(-1);
  const braceStart = source.indexOf("{", source.indexOf(")", at));
  let depth = 0;
  for (let cursor = braceStart; cursor < source.length; cursor += 1) {
    if (source[cursor] === "{") depth += 1;
    else if (source[cursor] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart + 1, cursor);
    }
  }
  return "";
}

describe("配置目录改名的升级提示", () => {
  it("有独立的提示函数，且只在 HARNESS_HOME 未显式设置时说话", () => {
    const body = functionBody("announceLegacyHarnessHome");
    // An explicit HARNESS_HOME means the user owns the location; a notice
    // about our default would be noise, and possibly wrong.
    expect(body).toContain("process.env.HARNESS_HOME");
    expect(body).toContain("existsSync(legacyHarnessHome())");
    expect(body).toContain("existsSync(harnessHome)");
    expect(body).toContain('type: "notice"');
    expect(body).toContain("level: \"warn\"");
    // Both paths have to be in the sentence: the user needs the old one to
    // copy from and the new one to paste into.
    expect(body).toContain("${harnessHome}");
    expect(body).toContain("${legacyHarnessHome()}");
  });

  it("随首次种子启动，而不是只在某个设置页打开时才说", () => {
    const seed = functionBody("seedFirstRun");
    expect(seed).toContain("announceLegacyHarnessHome()");
  });

  it("旧目录名只用作检测，不进入任何读写路径", () => {
    // `legacyHarnessHome()` 出现在提示函数里是唯一允许的位置。
    const uses = [...source.matchAll(/legacyHarnessHome\(\)/g)].length;
    const notice = functionBody("announceLegacyHarnessHome");
    const inNotice = [...notice.matchAll(/legacyHarnessHome\(\)/g)].length;
    expect(uses).toBe(inNotice);
  });
});
