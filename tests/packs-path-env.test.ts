import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { envWithPackPath, shellEnv } from "../src/packs/path-env.js";

/**
 * `shell` / `terminal_bg` see the installed toolchain packs — at the END of
 * `PATH`.
 *
 * The order is the whole decision. Prepending a pinned 15.3 compiler in front
 * of a project that was tested against 12.2 changes generated code silently;
 * appending gets the other half for free (a tool absent from PATH resolves to
 * the managed copy instead of ENOENT). Keil keeps prepending on purpose —
 * `cbuild` needs an explicitly registered compiler — so the two orders have to
 * stay distinguishable, and this file pins the shell side.
 *
 * `envWithPackPath` is pure (base env + a directory supplier), so the cases
 * below need no real packs and no spawned child.
 */

const SEP = path.delimiter;

function baseEnv(pathValue: string): NodeJS.ProcessEnv {
  return { PATH: pathValue, SystemRoot: "C:\\Windows", HOME: "/home/x" };
}

describe("envWithPackPath：pack bin 追加在 PATH 末尾", () => {
  it("追加而不是前置：PATH 上已有的工具链仍然先被找到", () => {
    const env = envWithPackPath(baseEnv(`/usr/bin${SEP}/opt/arm-12.2/bin`), () => ["/packs/gcc/bin"]);
    expect(env.PATH).toBe(`/usr/bin${SEP}/opt/arm-12.2/bin${SEP}/packs/gcc/bin`);
    // 原环境里 PATH 之外的一切都原样保留（不把 API key 之类发出去，
    // 也不顺手删掉调用方给的东西）。
    expect(env.SystemRoot).toBe("C:\\Windows");
    expect(env.HOME).toBe("/home/x");
  });

  it("没有 pack 时原样返回同一个对象（不制造无谓的新 env）", () => {
    const base = baseEnv("/usr/bin");
    expect(envWithPackPath(base, () => [])).toBe(base);
  });

  it("目录提供器抛错时原样返回：看不见 pack 是现状，PATH 被弄坏是新故障", () => {
    const base = baseEnv("/usr/bin");
    const env = envWithPackPath(base, () => {
      throw new Error("packs root unreadable");
    });
    expect(env).toBe(base);
  });

  it("去掉重复与空项，且大小写不敏感（Windows 路径）", () => {
    const env = envWithPackPath(
      baseEnv(`C:\\Windows${SEP}c:\\windows\\`),
      () => ["C:\\Windows", "", "C:\\packs\\bin", "c:\\packs\\bin\\"],
    );
    expect(env.PATH).toBe(`C:\\Windows${SEP}c:\\windows\\${SEP}C:\\packs\\bin`);
  });

  it("基础环境没有 PATH 时新建 PATH，且只有 pack 目录", () => {
    const env = envWithPackPath({ HOME: "/h" }, () => ["/packs/bin"]);
    expect(env.PATH).toBe("/packs/bin");
    expect(env.HOME).toBe("/h");
  });

  it("Windows 上沿用系统给的键名（Path 而不是再插一个 PATH）", () => {
    const env = envWithPackPath({ Path: "C:\\Windows", HOME: "C:\\Users\\x" }, () => ["C:\\packs\\bin"]);
    expect(env.Path).toBe(`C:\\Windows${SEP}C:\\packs\\bin`);
    // 第二个键会让 spawn 找到/找不到取决于枚举顺序。
    expect(Object.keys(env).filter((key) => key.toUpperCase() === "PATH")).toStrictEqual(["Path"]);
  });
});

describe("shellEnv：真实 packs 目录", () => {
  /** 一个只有 manifest 的 pack 目录；`pathPrepend` 指向 payload/bin。 */
  function installFakePack(root: string, id: string, pathPrepend: string[]): string {
    const dir = path.join(root, "packs", id);
    mkdirSync(path.join(dir, "payload", "bin"), { recursive: true });
    writeFileSync(path.join(dir, "payload", "bin", "arm-none-eabi-gcc.exe"), "x", "utf8");
    writeFileSync(
      path.join(dir, "pack.json"),
      JSON.stringify({
        schema: 1,
        id,
        name: id,
        version: "1.0.0",
        provider: "test",
        platform: process.platform,
        arch: process.arch,
        installedAt: new Date().toISOString(),
        sources: [{ url: "https://example.invalid/x.zip", archive: "zip", sha256: "0".repeat(64), bytes: 1 }],
        // license.url 必须是合法 URL（schema 要求非空字符串，但空串会通过
        // str() —— 这里给一个真实形态的地址，免得夹具与线上 manifest 分叉）。
        license: { name: "test", url: "https://example.invalid/license", separateProcess: true },
        provides: ["gcc-arm"],
        executables: [{ name: "arm-none-eabi-gcc", path: "bin/arm-none-eabi-gcc.exe", toolchain: "gcc-arm" }],
        env: { pathPrepend, vars: {} },
        // validation.command 必须是安全的相对路径且非空；expect 要是合法正则。
        validation: { command: "bin/arm-none-eabi-gcc.exe", args: ["--version"], expect: "gcc" },
        payload: { root: "payload", files: 1, bytes: 1, treeHash: "" },
      }),
      "utf8",
    );
    return dir;
  }

  it("装了一个 pack 后，它的 bin 目录出现在 PATH 末尾；移除后消失", () => {
    const home = mkdtempSync(path.join(tmpdir(), "eaim-pack-path-"));
    const previous = process.env.HARNESS_TOOLCHAIN_HOME;
    process.env.HARNESS_TOOLCHAIN_HOME = home;
    try {
      const before = shellEnv().PATH ?? "";
      expect(before.endsWith(path.join(home, "packs", "fake"))).toBe(false);

      const packDir = installFakePack(home, "fake", ["payload/bin"]);
      const after = shellEnv().PATH ?? "";
      expect(after.split(SEP).at(-1)).toBe(path.join(packDir, "payload", "bin"));
      // 前置的断言反过来：原 PATH 的第一段没有被挤掉。
      expect(after.startsWith(before.split(SEP)[0])).toBe(true);

      rmSync(packDir, { recursive: true, force: true });
      const removed = shellEnv();
      expect(removed.PATH).toBe(before);
    } finally {
      if (previous === undefined) delete process.env.HARNESS_TOOLCHAIN_HOME;
      else process.env.HARNESS_TOOLCHAIN_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
