import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 窗口图标必须在**装好之后也存在**（2026-11-09 用户报「桌面任务栏显示的图标
 * 不是应用图标」）。
 *
 * 当时的代码是 `icon: join(here, "build", "icon.ico")`。`here` 在 asar 根，
 * 而 `build/` 是打包器的**输入**目录（`win.icon` 从那里读、写进 exe 的资源段），
 * 它**不在 `build.files` 里**——所以装好之后 asar 内没有这个文件。
 *
 * 传一个不存在的 `icon` 不会报错。Electron 只是回退到默认图标，于是任务栏
 * 显示 Electron 的标志。这类缺陷没有任何运行时错误可抓：check:js 只查语法，
 * 打包器不校验，开发形态（`electron .`，`here` 是源码目录）里那个路径**恰好
 * 存在**，所以本地跑一遍也看不出来。
 *
 * 所以断言的是**路径落在一个会被打进 asar 的目录里**，而不是路径存在。
 */
const ROOT = path.join(import.meta.dirname, "..", "..");
const DESKTOP = path.join(ROOT, "desktop");

const readMain = () => readFileSync(path.join(DESKTOP, "main.js"), "utf8");
const readPkg = () => JSON.parse(readFileSync(path.join(DESKTOP, "package.json"), "utf8"));

/** `icon:` 那一行里出现的所有字符串路径片段（去掉平台分支）。 */
function iconPathParts(source) {
  const line = source.split("\n").find((entry) => entry.includes("icon: join(here,"));
  expect(line, "BrowserWindow 的 icon 应当是一句 join(here, …)").toBeDefined();
  return [...line.matchAll(/"([^"]+)"/g)]
    .map((match) => match[1])
    // 平台三元里的 `win32` 只是比较对象，不是路径片段。
    .filter((part) => part !== "win32");
}

/** `build.files` 里有没有一条 glob 能覆盖这个相对路径。 */
function coveredByFiles(relPath, files) {
  const posix = relPath.split(path.sep).join("/");
  return files.some((pattern) => {
    const glob = String(pattern);
    // `renderer/**/*` → 前缀 `renderer/` 且至少再一层。
    if (glob.endsWith("/**/*")) {
      const prefix = glob.slice(0, -"/**/*".length);
      return posix.startsWith(`${prefix}/`) && posix.length > prefix.length + 1;
    }
    // `*` / `**/*` 这类宽通配按「什么都覆盖」处理（当前的 files 里没有）。
    if (glob === "*" || glob === "**/*") return true;
    // 普通文件名：精确匹配，或 `dir/**` 覆盖其下。
    if (glob.endsWith("/**")) {
      const prefix = glob.slice(0, -"/**".length);
      return posix === prefix || posix.startsWith(`${prefix}/`);
    }
    return glob === posix;
  });
}

describe("窗口 / 任务栏图标", () => {
  it("icon 指向的每个文件都落在 build.files 覆盖范围内", () => {
    const files = readPkg().build.files;
    const parts = iconPathParts(readMain()).filter((part) => !part.includes("/"));
    const dirParts = iconPathParts(readMain()).filter((part) => !part.endsWith(".ico") && !part.endsWith(".png"));
    const dir = dirParts.join("/");
    const names = parts.filter((part) => part.endsWith(".ico") || part.endsWith(".png"));
    expect(names.length, "应当至少点名一个图标文件").toBeGreaterThan(0);
    for (const name of names) {
      const rel = `${dir}/${name}`;
      expect(
        coveredByFiles(rel, files),
        `icon 的 ${rel} 不在 build.files 里——装好之后 asar 内不会有它，` +
          "Electron 会静默回退到默认图标",
      ).toBe(true);
    }
  });

  it("那个文件在源码树里真的存在（开发形态也要能加载）", () => {
    const parts = iconPathParts(readMain());
    const dir = parts.filter((part) => !part.endsWith(".ico") && !part.endsWith(".png")).join("/");
    for (const name of parts.filter((part) => part.endsWith(".ico") || part.endsWith(".png"))) {
      const file = path.join(DESKTOP, dir, name);
      expect(existsSync(file), `${file} 不存在`).toBe(true);
    }
  });

  it("不再指向 build/ —— 那是打包器的输入目录，不进 asar", () => {
    // The regression this file exists for. `build/icon.ico` is electron-builder's
    // input (it becomes the exe's RT_GROUP_ICON); it is not packaged.
    const parts = iconPathParts(readMain());
    expect(parts).not.toContain("build");
    expect(readPkg().build.win.icon).toBe("build/icon.ico");
  });
});

/**
 * 运行时 AppUserModelID 按形态分工（2026-11-09 起因，2026-12-12 条件化，
 * 2026-12-13 改为「两个形态都不用 appId」）。
 *
 * 这一条守的是一个**只看代码看不出来**的缺陷：任务栏按钮的图标不读窗口
 * `icon`，它按运行时 AUMID 去找认领该 AUMID 的快捷方式，再用那个快捷方式的
 * 目标 exe 的图标。窗口图标与 exe 资源当时**都是对的**，所以怎么查图标文件都
 * 查不出来。
 *
 * 经过：先是把运行时 AUMID 改成 `build.appId`，指望与安装器的快捷方式对齐；
 * 实测不可靠——只要用户开始菜单里有**任何一条**认领同一 appId 的快捷方式
 * （本机那条开发期 `Electron.lnk` 指向 electron.exe），Windows 从两个认领者里
 * 选哪个没有公开规则，实际选中了 Electron.lnk，已安装的应用照样画原子。
 *
 * 现在的规则：**两个形态的运行时 AUMID 都不等于 `build.appId`**。没有人认领，
 * shell 就回落窗口图标（`renderer/assets/app.ico`），不依赖用户机器上有什么
 * 快捷方式。两个串仍分开，是为了让开发形态与安装版是两个任务栏按钮。
 *
 * 断言：两个常量都不是 appId；两者是 `.desktop` / `.dev` 两个同胞串；
 * `setAppUserModelId` 仍在 `whenReady` 内、第一个窗口之前调用。
 */
describe("运行时 AUMID 不被任何快捷方式认领（任务栏图标按它选图标）", () => {
  /** 从源码里取一个模块级 `const NAME = "…";` 的值。 */
  function constantValue(source, name) {
    const match = source.match(new RegExp(`const ${name} = "([^"]+)";`));
    expect(match, `main.js 应当声明 const ${name} = "…"`).not.toBeNull();
    return match[1];
  }

  /** `const NAME = app.isPackaged ? A : B;` 的两个分支名。 */
  function aumidBranches(source) {
    const match = source.match(/const \w+ = app\.isPackaged \? (\w+) : (\w+);/);
    expect(
      match,
      "main.js 里应当按 app.isPackaged 在两个 AUMID 常量间选择",
    ).not.toBeNull();
    return { packaged: match[1], dev: match[2] };
  }

  it("两个形态的 AUMID 都不等于 build.appId", () => {
    const appId = readPkg().build.appId;
    const branches = aumidBranches(readMain());
    const packaged = constantValue(readMain(), branches.packaged);
    const dev = constantValue(readMain(), branches.dev);
    // 等于 appId 时，任何认领 appId 的快捷方式（Electron.lnk 就是一个）
    // 都可能抢走任务栏图标；图标对不对变成用户机器状态的函数。
    expect(packaged, "安装形态不能复用 appId——快捷方式会认领它").not.toBe(appId);
    expect(dev, "开发形态不能复用 appId——遗留快捷方式会认领它").not.toBe(appId);
    expect(packaged, "两个形态必须是两个任务栏身份").not.toBe(dev);
  });

  it("安装串与开发串都以 appId + '.' 开头（可追溯到同一个产品）", () => {
    const appId = readPkg().build.appId;
    const branches = aumidBranches(readMain());
    const packaged = constantValue(readMain(), branches.packaged);
    const dev = constantValue(readMain(), branches.dev);
    const prefix = new RegExp(`^${appId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`);
    expect(packaged, "安装形态的 AUMID 应当是 appId 加子串").toMatch(prefix);
    expect(dev, "开发形态的 AUMID 应当是 appId 加子串").toMatch(prefix);
    // 两者是同胞串（`.desktop` / `.dev`），不是前缀关系：开发串已经被
    // 开发期快捷方式用过，改名会让那条快捷方式突然认领安装形态的串。
    expect(packaged.endsWith(".desktop"), `安装串应当以 .desktop 结尾：${packaged}`).toBe(true);
    expect(dev.endsWith(".dev"), `开发串应当以 .dev 结尾：${dev}`).toBe(true);
  });

  it("AUMID 在 whenReady 内、第一个窗口创建之前设置", () => {
    // 窗口创建之后再设 AUMID，Windows 已经按旧值给按钮分了组。
    const source = readMain();
    const readyAt = source.indexOf("app.whenReady()");
    // Search the **call**, not the bare name: two comments mention
    // `setAppUserModelId` by name, and a plain `indexOf` finds one of those
    // first — the assertion then measures a sentence, not the statement.
    const aumidAt = source.indexOf("app.setAppUserModelId(");
    const windowAt = source.indexOf("function startWindow(");
    expect(readyAt, "找不到 app.whenReady()").toBeGreaterThan(-1);
    expect(aumidAt, "setAppUserModelId 应当存在于文件中").toBeGreaterThan(-1);
    expect(aumidAt, "AUMID 必须在 whenReady 之后设").toBeGreaterThan(readyAt);
    expect(windowAt, "找不到 startWindow").toBeGreaterThan(-1);
    // `startWindow` 定义在模块作用域，`whenReady` 里调用它。AUMID 那行必须在
    // `whenReady` 回调内部、并且在它调用 `startWindow()` 之前——用两者在文件里
    // 出现的先后近似判断，够抓住「挪到窗口创建之后」这一类改动。
    const callAt = source.indexOf("startWindow();", readyAt);
    expect(callAt, "whenReady 里应当调用 startWindow()").toBeGreaterThan(-1);
    expect(aumidAt, "AUMID 必须在 startWindow() 之前设").toBeLessThan(callAt);
  });
});
