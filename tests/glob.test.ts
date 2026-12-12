import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { globTool, matchesGlob } from "../src/tools/glob.js";
import { isIgnoredDirectory, MAX_SCANNED_FILES, walkFiles } from "../src/tools/fs-walk.js";
import type { ToolCtx } from "../src/tools/types.js";

const SCAN_HINT =
  "[the scan stopped before finishing - results are incomplete; narrow it with a subdirectory path or a glob filter]";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

type ReaddirWithTypes = (dir: string, options: { withFileTypes: true }) => Promise<Dirent[]>;

const readdirMock = vi.mocked(readdir as unknown as ReaddirWithTypes);
const passthrough = readdirMock.getMockImplementation();

const tempDirs: string[] = [];
const signal = new AbortController().signal;

function makeWorkdir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "eam-glob-"));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(workdir: string): ToolCtx {
  return { sessionId: "test", cwd: workdir };
}

function writeAt(workdir: string, relative: string, content = ""): void {
  const absolute = path.join(workdir, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function run(
  workdir: string,
  input: Parameters<typeof globTool.execute>[0],
  signalOverride: AbortSignal = signal,
) {
  return globTool.execute(input, makeCtx(workdir), signalOverride);
}

function fakeFile(name: string): Dirent {
  return {
    name,
    parentPath: "",
    path: "",
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  } as unknown as Dirent;
}

afterEach(() => {
  if (passthrough) readdirMock.mockImplementation(passthrough);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("globTool 元数据与 schema", () => {
  it("名称与注解", () => {
    expect(globTool.name).toBe("glob");
    expect(globTool.annotations).toEqual({ readOnly: true });
  });

  it.each([{}, { pattern: "" }, { pattern: 1 }, { pattern: "a", path: 1 }])(
    "拒绝非法输入 %j",
    (input) => {
      expect(globTool.schema.safeParse(input).success).toBe(false);
    },
  );

  it("接受最小输入与可选 path", () => {
    expect(globTool.schema.safeParse({ pattern: "*" }).success).toBe(true);
    expect(globTool.schema.safeParse({ pattern: "*", path: "src" }).success).toBe(true);
  });

  it("description 明确 pattern 相对 workdir 且匹配隐藏文件", () => {
    expect(globTool.description).toContain("workdir");
    expect(globTool.description).toContain("隐藏");
  });
});

describe("matchesGlob", () => {
  it("**/*.ts 匹配根级与子目录", () => {
    expect(matchesGlob("a.ts", "**/*.ts")).toBe(true);
    expect(matchesGlob("src/a.ts", "**/*.ts")).toBe(true);
    expect(matchesGlob("src/deep/a.ts", "**/*.ts")).toBe(true);
  });

  it("*.md 只匹配根级", () => {
    expect(matchesGlob("a.md", "*.md")).toBe(true);
    expect(matchesGlob("src/a.md", "*.md")).toBe(false);
  });

  it("? 匹配单字符且不跨目录", () => {
    expect(matchesGlob("a.ts", "?.ts")).toBe(true);
    expect(matchesGlob("ab.ts", "?.ts")).toBe(false);
    expect(matchesGlob("src/a.ts", "?.ts")).toBe(false);
  });

  it("** 可匹配零个或多个目录段", () => {
    expect(matchesGlob("a/b.ts", "a/**/b.ts")).toBe(true);
    expect(matchesGlob("a/x/b.ts", "a/**/b.ts")).toBe(true);
    expect(matchesGlob("a/x/y/b.ts", "a/**/b.ts")).toBe(true);
    expect(matchesGlob("a/x/y", "a/**")).toBe(true);
  });

  it("正则特殊字符按字面量匹配", () => {
    expect(matchesGlob("a+b.ts", "a+b.ts")).toBe(true);
    expect(matchesGlob("aab.ts", "a+b.ts")).toBe(false);
    expect(matchesGlob("[x].ts", "[x].ts")).toBe(true);
  });

  it("空 pattern 与 NUL 返回 false", () => {
    expect(matchesGlob("a.ts", "")).toBe(false);
    expect(matchesGlob("a.ts", "a\0b")).toBe(false);
  });

  it("** 单独匹配任意深度", () => {
    expect(matchesGlob("a", "**")).toBe(true);
    expect(matchesGlob("a/b/c", "**")).toBe(true);
  });

  it("段内 ** 按 * 处理且不跨目录", () => {
    expect(matchesGlob("ab.ts", "a**b.ts")).toBe(true);
    expect(matchesGlob("aXYZb.ts", "a**b.ts")).toBe(true);
    expect(matchesGlob("a/b.ts", "a**b.ts")).toBe(false);
    expect(matchesGlob("a/x/b", "a/**b")).toBe(false);
    expect(matchesGlob("a/x/b", "a/*/b")).toBe(true);
  });

  it("Windows 反斜杠 pattern 规范化为 /", () => {
    expect(matchesGlob("src/a.ts", "src\\*.ts")).toBe(true);
    expect(matchesGlob("src/nested/a.ts", "src\\**\\*.ts")).toBe(true);
  });

  /**
   * `*` 与 `**` 都匹配点开头的隐藏文件（D-081）。
   *
   * 这与常见 shell glob 的默认行为相反，是**有意保留**的：`description` 已写明，
   * 忽略的是 `.git` / `.embedded` 这类整个目录（走忽略表），而根级 `.env` 这类
   * 文件应该能被模型看到。
   *
   * 若将来要对齐 shell 语义（增加 `dot` 选项或默认排除），改这条断言的同时按
   * D-081 的修复建议同步 `description` 与 design。
   */
  it("* 匹配隐藏文件且大小写敏感", () => {
    expect(matchesGlob(".env", "*")).toBe(true);
    expect(matchesGlob("src/.env", "*")).toBe(false);
    expect(matchesGlob("A.TS", "*.ts")).toBe(false);
  });

  it("** 也匹配点开头的目录与文件（D-081 的有意决定）", () => {
    expect(matchesGlob(".hidden/x.ts", "**/*.ts")).toBe(true);
    expect(matchesGlob("src/.env", "**/*")).toBe(true);
  });

  it("pattern 长度超过 256 返回 false", () => {
    expect(matchesGlob("a".repeat(256), "a".repeat(256))).toBe(true);
    expect(matchesGlob("a".repeat(257), "a".repeat(257))).toBe(false);
  });

  it("pattern 段数超过 64 返回 false", () => {
    const allowed = Array.from({ length: 64 }, () => "a").join("/");
    const tooMany = Array.from({ length: 65 }, () => "a").join("/");
    expect(matchesGlob(allowed, allowed)).toBe(true);
    expect(matchesGlob(tooMany, tooMany)).toBe(false);
  });

  it("连续 **/ 折叠只发生在完整段边界", () => {
    expect(matchesGlob("aX/b/x", "a**/**/x")).toBe(true);
    expect(matchesGlob("aX/y", "a**/**/x")).toBe(false);
    expect(matchesGlob("a/b/x", "**/**/x")).toBe(true);
    expect(matchesGlob("a/b/c/x", "**/**/**/x")).toBe(true);
  });

  it("折叠连续 **/ 后不长时间回溯", () => {
    const pattern = `${"**/".repeat(10)}x`;
    expect(matchesGlob(`${"a/".repeat(20)}x`, pattern)).toBe(true);
    expect(matchesGlob("a/b/c/x", "**/**/**/x")).toBe(true);
    const started = Date.now();
    expect(matchesGlob(`${"a/".repeat(20)}y`, pattern)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("isIgnoredDirectory 排除清单", () => {
  it.each([
    ".git",
    "node_modules",
    ".embedded",
    // 改名前的项目配置目录；清单里同时保留两个名字。
    ".harness",
    "dist",
    "coverage",
    "build",
    "out",
    "target",
    ".pio",
    ".mypy_cache",
    "__pycache__",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    ".venv",
    "venv",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    ".parcel-cache",
    ".gradle",
    ".idea",
    ".svelte-kit",
  ])("忽略 %s", (name) => {
    expect(isIgnoredDirectory(name)).toBe(true);
  });

  it.each(["cmake-build-debug", "cmake-build-release"])("忽略前缀目录 %s", (name) => {
    expect(isIgnoredDirectory(name)).toBe(true);
  });

  it.each(["foo.egg-info", "my_pkg.egg-info"])("按后缀忽略 %s", (name) => {
    expect(isIgnoredDirectory(name)).toBe(true);
  });

  it.each(["src", ".vscode", "vendor", "docs", "readme", "egg-info"])(
    "不忽略 %s（排除清单是刻意列举的）",
    (name) => {
      expect(isIgnoredDirectory(name)).toBe(false);
    },
  );

  it.skipIf(process.platform !== "win32")("win32 新忽略名同样大小写不敏感", () => {
    expect(isIgnoredDirectory("__PYCACHE__")).toBe(true);
    expect(isIgnoredDirectory(".MYPY_CACHE")).toBe(true);
    expect(isIgnoredDirectory("FOO.EGG-INFO")).toBe(true);
    expect(isIgnoredDirectory(".Vscode")).toBe(false);
  });
});

describe("walkFiles 广度优先", () => {
  it("按层序产出：根文件先于子目录文件，深层最后", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "deep/a/b/leaf.txt");
    writeAt(workdir, "deep/mid.txt");
    writeAt(workdir, "root.txt");

    const seen: string[] = [];
    const outcome = await walkFiles(
      workdir,
      workdir,
      (_absolute, relative) => {
        seen.push(relative);
      },
    );

    expect(outcome.error).toBeUndefined();
    expect(seen).toEqual(["root.txt", "deep/mid.txt", "deep/a/b/leaf.txt"]);
  });

  it("预算耗尽时优先覆盖根与浅层文件（问题场景回归）", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "README.md");
    // 模拟根条目里排在前面的缓存目录;旧实现会先递归进去把预算耗尽。
    for (let index = 0; index < 20; index++) writeAt(workdir, `.mypy_cache/x/f${index}.json`);
    writeAt(workdir, "src/app.py");
    writeAt(workdir, "src/nested/z.py");

    const seen: string[] = [];
    const outcome = await walkFiles(
      workdir,
      workdir,
      (_absolute, relative) => {
        seen.push(relative);
      },
      2,
    );

    expect(outcome.error).toBeUndefined();
    expect(seen).toEqual(["README.md", "src/app.py"]);
    expect(outcome.state.scanTruncated).toBe(true);
  });

  it("同一层内按名字排序后入队，readdir 顺序不影响结果", async () => {
    const workdir = makeWorkdir();
    const unsorted = [fakeFile("z.txt"), fakeFile("a.txt"), fakeFile("m.txt")];
    readdirMock.mockImplementation(async (dir) => {
      if (path.resolve(dir) === path.resolve(workdir)) return unsorted;
      return [];
    });

    const seen: string[] = [];
    const outcome = await walkFiles(
      workdir,
      workdir,
      (_absolute, relative) => {
        seen.push(relative);
      },
    );

    expect(outcome.error).toBeUndefined();
    expect(seen).toEqual(["a.txt", "m.txt", "z.txt"]);
  });
});

describe("glob 执行", () => {
  it("递归结果相对 workdir、POSIX 且按字典序排序", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "b.ts");
    writeAt(workdir, "a.ts");
    writeAt(workdir, "src/c.ts");
    writeAt(workdir, "src/nested/d.ts");
    writeAt(workdir, "z.md");

    const r = await run(workdir, { pattern: "**/*.ts" });

    expect(r.isError).toBe(false);
    expect(r.code).toBe("ok");
    expect(r.text).toBe("a.ts\nb.ts\nsrc/c.ts\nsrc/nested/d.ts");
    expect(r.text).not.toContain("\\");
  });

  it("path 限定根, 匹配仍相对 workdir", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "src/c.ts");
    writeAt(workdir, "src/nested/d.ts");
    writeAt(workdir, "other/e.ts");

    const scoped = await run(workdir, { pattern: "**/*.ts", path: "src" });
    expect(scoped.text).toBe("src/c.ts\nsrc/nested/d.ts");

    const rootOnly = await run(workdir, { pattern: "*.ts", path: "src" });
    expect(rootOnly.text).toBe("(no matches)");
  });

  it("无匹配 → (no matches) 且不报错", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "a.ts");

    const r = await run(workdir, { pattern: "*.zzz" });

    expect(r.isError).toBe(false);
    expect(r.code).toBe("ok");
    expect(r.text).toBe("(no matches)");
  });

  it("跳过 .git/node_modules/.embedded/dist/coverage", async () => {
    const workdir = makeWorkdir();
    for (const dir of [".git", "node_modules", ".embedded", "dist", "coverage"]) {
      writeAt(workdir, `${dir}/x.ts`);
    }
    writeAt(workdir, "src/keep.ts");

    const r = await run(workdir, { pattern: "**/*.ts" });

    expect(r.text).toBe("src/keep.ts");
  });

  it.skipIf(process.platform !== "win32")("win32 忽略目录名大小写归一", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "NODE_MODULES/x.ts");
    writeAt(workdir, "BUILD/y.ts");
    writeAt(workdir, "CMAKE-BUILD-Debug/z.ts");
    writeAt(workdir, "src/keep.ts");

    const r = await run(workdir, { pattern: "**/*.ts" });

    expect(r.text).toBe("src/keep.ts");
  });

  it("不跟随 symlink 目录与文件", async (ctx) => {
    const workdir = makeWorkdir();
    writeAt(workdir, "real/a.ts");

    let dirLinked = false;
    try {
      symlinkSync(
        path.join(workdir, "real"),
        path.join(workdir, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
      dirLinked = true;
    } catch {
      dirLinked = false;
    }

    let fileLinked = false;
    try {
      symlinkSync(path.join(workdir, "real", "a.ts"), path.join(workdir, "linked-file.ts"));
      fileLinked = true;
    } catch {
      fileLinked = false;
    }

    if (!dirLinked && !fileLinked) ctx.skip();

    const r = await run(workdir, { pattern: "**/*.ts" });

    expect(r.text).toBe("real/a.ts");
  });

  it("结果上限 200 条并标记 truncated", async () => {
    const workdir = makeWorkdir();
    for (let index = 0; index < 250; index++) {
      writeAt(workdir, `f${String(index).padStart(3, "0")}.ts`);
    }

    const r = await run(workdir, { pattern: "*.ts" });
    const lines = r.text.split("\n");

    expect(lines).toHaveLength(201);
    expect(lines[0]).toBe("f000.ts");
    expect(lines[199]).toBe("f199.ts");
    expect(lines[200]).toBe("[truncated]");
    expect(r.detail).toMatchObject({ matched: 250, returned: 200, truncated: true });
  });

  it("扫描文件数上限 5000，同时披露结果不完整与收窄建议", async () => {
    const workdir = makeWorkdir();
    const files = Array.from({ length: 5001 }, (_, index) => fakeFile(`f${index}.zzz`));
    readdirMock.mockImplementation(async (dir) => {
      if (path.resolve(dir) === path.resolve(workdir)) return files;
      return [];
    });

    const r = await run(workdir, { pattern: "*.ts" });

    expect(r.text).toBe(
      ["(no matches)", `[scan truncated at ${MAX_SCANNED_FILES} files]`, SCAN_HINT].join("\n"),
    );
    expect(r.detail).toMatchObject({ scanned: 5000, scanTruncated: true });
  });

  it("未截断时不输出收窄建议", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "a.ts");

    const r = await run(workdir, { pattern: "**/*.ts" });

    expect(r.text).toBe("a.ts");
    expect(r.text).not.toContain(SCAN_HINT);
    expect(r.detail).toMatchObject({ scanTruncated: false });
  });

  it("非法 pattern → invalid_pattern", async () => {
    const workdir = makeWorkdir();

    const empty = await run(workdir, { pattern: "" });
    expect(empty.isError).toBe(true);
    expect(empty.code).toBe("invalid_pattern");

    const nul = await run(workdir, { pattern: "a\0b" });
    expect(nul.isError).toBe(true);
    expect(nul.code).toBe("invalid_pattern");

    const tooLong = await run(workdir, { pattern: "a".repeat(257) });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.code).toBe("invalid_pattern");

    const tooManySegments = await run(workdir, {
      pattern: Array.from({ length: 65 }, () => "a").join("/"),
    });
    expect(tooManySegments.isError).toBe(true);
    expect(tooManySegments.code).toBe("invalid_pattern");
  });

  it("path 越界 → path_outside_workdir", async () => {
    const workdir = makeWorkdir();

    const r = await run(workdir, { pattern: "*", path: "../outside" });

    expect(r.isError).toBe(true);
    expect(r.code).toBe("path_outside_workdir");
  });

  it("不可读目录跳过并在 text 末尾披露", async () => {
    const workdir = makeWorkdir();
    mkdirSync(path.join(workdir, "locked"));
    writeAt(workdir, "ok.txt");

    readdirMock.mockImplementation(async (dir, options) => {
      if (path.basename(dir) === "locked") {
        const error = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      return passthrough ? passthrough(dir, options) : [];
    });

    const r = await run(workdir, { pattern: "**/*.txt" });

    expect(r.isError).toBe(false);
    expect(r.text).toBe("ok.txt\n[skipped 1 unreadable entries]");
    expect(r.detail).toMatchObject({ skipped: 1 });
  });

  it("跳过 build/out/target/.pio/cmake-build-* 并保留源码", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "src/a.c");
    writeAt(workdir, "src/b.c");
    for (let index = 0; index < 200; index++) writeAt(workdir, `build/obj/f${index}.o`);
    writeAt(workdir, "out/x.c");
    writeAt(workdir, "target/y.c");
    writeAt(workdir, ".pio/z.c");
    writeAt(workdir, "cmake-build-debug/w.c");
    writeAt(workdir, "cmake-build-release/v.c");

    const r = await run(workdir, { pattern: "**/*.c" });

    expect(r.text).toBe("src/a.c\nsrc/b.c");
  });

  it("恰好 5000 个文件不标记 scanTruncated", async () => {
    const workdir = makeWorkdir();
    const files = Array.from({ length: 5000 }, (_, index) => fakeFile(`f${index}.zzz`));
    readdirMock.mockImplementation(async (dir) => {
      if (path.resolve(dir) === path.resolve(workdir)) return files;
      return [];
    });

    const r = await run(workdir, { pattern: "*.ts" });

    expect(r.text).toBe("(no matches)");
    expect(r.detail).toMatchObject({ scanned: 5000, scanTruncated: false });
  });

  it("根不可读 → (no matches) 且披露 skipped", async () => {
    const workdir = makeWorkdir();
    readdirMock.mockImplementation(async (dir) => {
      if (path.resolve(dir) === path.resolve(workdir)) {
        const error = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      return [];
    });

    const r = await run(workdir, { pattern: "*" });

    expect(r.isError).toBe(false);
    expect(r.text).toBe("(no matches)\n[skipped 1 unreadable entries]");
    expect(r.detail).toMatchObject({ skipped: 1 });
  });

  it("path 不存在/为文件/空串", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "a.txt");

    const missing = await run(workdir, { pattern: "*", path: "missing" });
    expect(missing.isError).toBe(true);
    expect(missing.code).toBe("not_found");

    const file = await run(workdir, { pattern: "*", path: "a.txt" });
    expect(file.isError).toBe(true);
    expect(file.code).toBe("not_a_directory");

    const empty = await run(workdir, { pattern: "*", path: "" });
    expect(empty.isError).toBe(true);
    expect(empty.code).toBe("path_invalid");
  });

  it("资源错误 EMFILE → read_failed", async () => {
    const workdir = makeWorkdir();
    mkdirSync(path.join(workdir, "busy"));
    writeAt(workdir, "ok.txt");

    readdirMock.mockImplementation(async (dir, options) => {
      if (path.basename(dir) === "busy") {
        const error = new Error("EMFILE: too many open files") as NodeJS.ErrnoException;
        error.code = "EMFILE";
        throw error;
      }
      return passthrough ? passthrough(dir, options) : [];
    });

    const r = await run(workdir, { pattern: "**/*.txt" });

    expect(r.isError).toBe(true);
    expect(r.code).toBe("read_failed");
  });

  it("显式 path 根为 symlink 目录时跟随", async (ctx) => {
    const workdir = makeWorkdir();
    writeAt(workdir, "real/a.ts");
    try {
      symlinkSync(
        path.join(workdir, "real"),
        path.join(workdir, "link"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      ctx.skip();
    }

    const r = await run(workdir, { pattern: "**/*.ts", path: "link" });

    expect(r.text).toBe("link/a.ts");
  });

  it("已取消 signal 时返回 aborted", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "a.ts");
    const controller = new AbortController();
    controller.abort();

    const r = await run(workdir, { pattern: "**/*.ts" }, controller.signal);

    expect(r).toMatchObject({ isError: true, code: "aborted" });
  });
});

describe("walkFiles 取消", () => {
  it("遍历中 abort 会中断并抛 AbortError", async () => {
    const workdir = makeWorkdir();
    writeAt(workdir, "a.ts");
    writeAt(workdir, "b.ts");
    const controller = new AbortController();
    const seen: string[] = [];

    await expect(
      walkFiles(
        workdir,
        workdir,
        (_absolute, relative) => {
          seen.push(relative);
          controller.abort();
        },
        5000,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(1);
  });
});
