import os from "node:os";
import path from "node:path";

/**
 * 测试运行器的环境标记。出现任一即视为「在测试进程里」。
 *
 * `VITEST` 由 vitest 注入；`NODE_ENV=test` 覆盖其他以 Node 约定标记测试的运行器。
 * 供需要 D-170 防污染约定的模块复用（如 `src/packs/paths.ts`），检测始终基于
 * 传入的 env 而非 `process.env`——测试可以用空 env 显式绕开，但忘传时兜底生效。
 */
export function testRunner(env: NodeJS.ProcessEnv): string | undefined {
  const vitest = env.VITEST?.trim();
  if (vitest !== undefined && vitest !== "") return `VITEST=${vitest}`;
  if (env.NODE_ENV === "test") return "NODE_ENV=test";
  return undefined;
}

/**
 * 缺省的配置目录名（用户目录下）。2026-12-12 由 `.harness` 改为 `.embedded`。
 *
 * 改名时**没有**自动迁移旧目录：`~/.harness` 里可能是**另一个同名产品**留下的
 * 配置（本机核查过并不可靠），把别人的会话与密钥复制进我们的目录，比让用户
 * 重新配一次更糟。升级用户会看到一个空的配置目录——这件事必须由宿主告知
 * （`startup_notice`，见 `announceLegacyHarnessHome`），不能静默。
 */
export const HARNESS_HOME_DIRNAME = ".embedded";

/**
 * 升级前的目录名。只用于「检测旧目录并提示」，不参与任何读写路径。
 */
export const LEGACY_HARNESS_HOME_DIRNAME = ".harness";

/**
 * 工作目录下的项目级配置目录名（`<workdir>/.embedded/`）。
 *
 * 与用户级目录同步改名（2026-12-12）：一个项目里的 `hooks.json` / `mcp.json` /
 * `permissions.json` / `skills/` 都属于同一个产品，名字分开只会让用户在
 * 「哪个目录是哪个工具的」上多猜一次。旧的 `.harness/` 仍留在扫描忽略清单里
 * （`src/tools/fs-walk.ts`）——别人的仓库里可能已经有那个目录。
 */
export const PROJECT_CONFIG_DIRNAME = ".embedded";

/** 升级前的默认目录（完整路径），只用于「旧目录还在」的提示。 */
export function legacyHarnessHome(): string {
  return path.join(os.homedir(), LEGACY_HARNESS_HOME_DIRNAME);
}

/**
 * 解析 `$HARNESS_HOME`：显式配置优先，否则用用户目录下的 `.embedded`。
 *
 * **测试环境例外（D-170）**：在测试进程里，没有显式 `HARNESS_HOME` 时直接抛错，
 * 而不是返回用户的真实配置目录。理由是该失败模式不可逆——测试 fixture 会静默写进
 * 用户真实配置（`~/.embedded/mcp.json`、`run.json` 曾因此被污染），事后只能靠文件内容
 * 反推来源。把「忘了隔离」变成硬失败，比让它写穿更诚实（R3）。
 *
 * 非测试环境行为不变。
 */
export function resolveHarnessHome(env: NodeJS.ProcessEnv = process.env): string {
  const configuredHome = env.HARNESS_HOME?.trim();
  if (configuredHome) return configuredHome;

  const runner = testRunner(env);
  if (runner !== undefined) {
    throw new Error(
      `resolveHarnessHome() 拒绝在测试环境返回默认 home：检测到 ${runner}，但没有设置 HARNESS_HOME。`
      + "测试必须显式传 harnessHome（或把 HARNESS_HOME 指向临时目录），"
      + "否则配置与会话会写进用户的真实配置目录（D-170）。",
    );
  }

  return path.join(os.homedir(), HARNESS_HOME_DIRNAME);
}
