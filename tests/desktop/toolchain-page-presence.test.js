import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { packPresence } from "../../desktop/renderer/settings.js";
import { settingsStrings } from "../../desktop/renderer/settings-i18n.js";

/**
 * "Already on this machine" chips on the Tools page, and the alignment of the
 * Advanced pane's install button with its source label.
 *
 * No jsdom in this repo (see `serial-pane-params.test.js`), so the wiring is
 * asserted against the sources as text and the decision itself is a pure
 * function imported straight from `settings.js`.
 */
const RENDERER = path.join(import.meta.dirname, "..", "..", "desktop", "renderer");
const read = (name) => readFileSync(path.join(RENDERER, name), "utf8");

const DETECTED = {
  tools: [
    { kind: "gcc-arm", path: "C:\\tools\\arm\\bin\\arm-none-eabi-gcc.exe", version: "12.2.1", source: "path" },
    { kind: "cmake", path: "C:\\Program Files\\CMake\\bin\\cmake.exe", version: "3.28.0", source: "path" },
  ],
  missing: ["pyocd"],
  searchPaths: [],
};

describe("packPresence（provides × 本机探测）", () => {
  it("全部命中：all 为 true，来源原样带出", () => {
    expect(packPresence(["gcc-arm"], DETECTED)).toEqual({ detected: [{ kind: "gcc-arm", source: "path" }], all: true });
  });

  it("部分命中：all 为 false，只列探测到的部分", () => {
    const detected = { tools: [{ kind: "cmake", source: "pack" }] };
    expect(packPresence(["gcc-arm", "cmake"], detected)).toEqual({
      detected: [{ kind: "cmake", source: "pack" }],
      all: false,
    });
  });

  it("全不命中：空列表，all 为 false", () => {
    expect(packPresence(["pyocd"], DETECTED)).toEqual({ detected: [], all: false });
  });

  it("detected 为 null：不把「没探测」当成「没有」", () => {
    expect(packPresence(["gcc-arm"], null)).toEqual({ detected: [], all: false });
    expect(packPresence(["gcc-arm"], undefined)).toEqual({ detected: [], all: false });
  });

  it("同一 kind 只出现一次，provides 里的非字符串被忽略", () => {
    const detected = {
      tools: [
        { kind: "gcc-arm", source: "path" },
        { kind: "gcc-arm", source: "pack" },
      ],
    };
    expect(packPresence(["gcc-arm", null, 42], detected).detected).toEqual([{ kind: "gcc-arm", source: "path" }]);
  });

  it("空的 provides 不算「全部命中」", () => {
    expect(packPresence([], DETECTED)).toEqual({ detected: [], all: false });
  });
});

describe("可安装条目行显示 chip", () => {
  const source = read("settings.js");

  it("render 的可安装行按 entry.provides 调 packPresence 并渲染 .pack-presence", () => {
    const start = source.indexOf("for (const entry of available) {");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("list.appendChild(row);", start);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    expect(body).toContain("presenceChip(entry.provides)");
    expect(body).toContain("title.appendChild(chip)");
  });

  it("packPresence 只在 chip 有内容时返回节点（没有命中就不写「未安装」）", () => {
    const start = source.indexOf("const presenceChip = ");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("const availableEntryFor", start);
    const body = source.slice(start, end);
    expect(body).toContain("packPresence(provides");
    expect(body).toContain("if (found.length === 0) return null;");
    expect(body).toContain('el("span", "pack-presence", text)');
    // 安装按钮保留，但本机已有时降级为弱化的「安装托管副本」（用户 2026-12-13
    // 的决定：PATH 上有工具 ≠ 本应用有钉死版本的托管副本）。
    expect(source).toContain('install.dataset.packAction = "install";');
    expect(source).toContain("s.packInstallManaged");
    expect(source).toContain("s.packInstallManagedHint");
  });

  it("已安装 pack 行只在探测来源不是 pack 时显示 chip", () => {
    const start = source.indexOf("for (const pack of packs.packs) {");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("list.appendChild(row);", start);
    const body = source.slice(start, end);
    expect(body).toContain("presenceChip(pack.manifest.provides, { excludePack: true })");
    expect(body).toContain("title.appendChild(chip)");
  });
});

describe("高级区对齐靠布局而非像素", () => {
  const css = read("settings.css");

  it(".tc-row 是 grid，且安装按钮与来源不再用 margin-top 猜位置", () => {
    const base = css.slice(css.indexOf(".tc-row {"), css.indexOf(".tc-row:has"));
    expect(base).toContain("display: grid;");
    expect(base).toContain("grid-template-columns: auto minmax(0, 1fr);");
    expect(base).toContain("align-items: center;");
    expect(base).not.toContain("align-items: flex-start;");
    // 来源与按钮存在时才是四列：全空的行留两列，不留下双倍 column-gap。
    const four = css.slice(css.indexOf(".tc-row:has"), css.indexOf(".tc-row:last-child"));
    expect(four).toContain(".tc-row:has(.tc-source, .tc-install)");
    expect(four).toContain("grid-template-columns: auto minmax(0, 1fr) auto auto;");

    const install = css.slice(css.indexOf(".tc-install {"), css.indexOf(".tc-install {") + 120);
    expect(install).not.toContain("margin-top");
    expect(install).toContain("justify-self: end;");

    const sourceLabel = css.slice(css.indexOf(".tc-source {"), css.indexOf(".tc-source {") + 160);
    expect(sourceLabel).not.toContain("margin-top");
    expect(sourceLabel).toContain("justify-self: end;");

    const dot = css.slice(css.indexOf(".tc-dot {"), css.indexOf(".tc-dot {") + 160);
    expect(dot).not.toContain("margin-top");
  });

  it("chip 只用既有令牌，不引入新颜色", () => {
    const chip = css.slice(css.indexOf(".pack-presence {"), css.indexOf(".pack-presence {") + 300);
    expect(chip).toContain("background: var(--surface-hover);");
    expect(chip).toContain("border: 1px solid var(--border);");
    expect(chip).toContain("color: var(--text-faint);");
    expect(chip).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});

describe("chip 文案（i18n）", () => {
  const keys = ["packPresent", "packPresentSome", "packPresentItem"];

  it("两种语言都有且非空", () => {
    for (const locale of ["en", "zh"]) {
      for (const key of keys) {
        const text = settingsStrings[locale][key];
        expect(typeof text, `${locale}.${key}`).toBe("string");
        expect(text.trim(), `${locale}.${key}`).not.toBe("");
      }
    }
  });

  it("占位符都在", () => {
    expect(settingsStrings.en.packPresent).toContain("{source}");
    expect(settingsStrings.zh.packPresent).toContain("{source}");
    expect(settingsStrings.en.packPresentSome).toContain("{list}");
    expect(settingsStrings.en.packPresentItem).toContain("{kind}");
    expect(settingsStrings.en.packPresentItem).toContain("{source}");
  });

  it("英文里没有 CJK 字符", () => {
    for (const key of keys) expect(settingsStrings.en[key], key).not.toMatch(/[一-鿿]/);
  });

  it("来源复用 tcSource 的措辞", () => {
    expect(settingsStrings.en.tcSource.path).toBe("PATH");
    expect(settingsStrings.zh.tcSource.path).toBe("PATH");
    expect(settingsStrings.zh.tcSource["install-root"]).toBe("安装目录");
  });
});
