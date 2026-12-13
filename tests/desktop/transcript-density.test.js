import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dictionaries } from "../../desktop/renderer/i18n.js";

/**
 * Transcript density: a run of tool calls folds to one line.
 *
 * No jsdom in this repo, so the rules are exercised two ways. The pure
 * functions are evaled straight out of `app.js` (the same trick
 * `serial-pane-params.test.js` uses for `serialFraming`), so the test runs the
 * real implementation rather than a copy. The wiring — that the group node
 * carries `data-expanded`, that a click flips only its own group, that a
 * failure opens the group, that the stylesheet folds the rows — is asserted
 * as text against the sources, because that is the shape of the bug these
 * are guarding against: a rule that exists but nothing calls.
 */
const RENDERER = path.join(import.meta.dirname, "..", "..", "desktop", "renderer");
const read = (name) => readFileSync(path.join(RENDERER, name), "utf8");

/**
 * The body of a top-level `function name(` block, through its closing brace.
 *
 * These functions have no nested block that starts a line with `}`, so the
 * first line-starting brace is the function's own.
 */
function functionBody(source, marker) {
  const start = source.indexOf(marker);
  expect(start, `missing ${marker}`).toBeGreaterThan(-1);
  const end = source.indexOf("\n}", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end + 2);
}

const app = read("app.js");

/**
 * The three pure rules, evaled from the real source. Their bodies reference
 * only their arguments and each other, so a source slice imports cleanly.
 */
const pureSource =
  `${functionBody(app, "function toolGroupSummary(")}\n` +
  `${functionBody(app, "function toolGroupExpanded(")}\n` +
  `${functionBody(app, "function nextToolGroupExpanded(")}\n` +
  "return { toolGroupSummary, toolGroupExpanded, nextToolGroupExpanded };";
// eslint-disable-next-line no-new-func
const { toolGroupSummary, toolGroupExpanded, nextToolGroupExpanded } = new Function(pureSource)();

const tally = (total, done, failed = 0) => ({ total, done, failed });

describe("toolGroupSummary：折叠成一行说什么", () => {
  it("0 个调用：只有计数，不说失败", () => {
    // 空组不该出现在转录里（CSS 把 header 藏起来），但函数本身要是完备的，
    // 不能让一个空组读出「undefined 个调用」。
    expect(toolGroupSummary(tally(0, 0), [], dictionaries.en)).toBe("0 tool calls");
    expect(toolGroupSummary(tally(0, 0), [], dictionaries.zh)).toBe("0 个工具调用");
  });

  it("3 个调用 + 名字：计数在前，名字按序跟在后面", () => {
    expect(toolGroupSummary(tally(3, 3), ["shell", "read", "grep"], dictionaries.en)).toBe(
      "3 tool calls · shell · read · grep",
    );
  });

  it("单个调用用单数，不说「1 tool calls」", () => {
    expect(toolGroupSummary(tally(1, 1), ["shell"], dictionaries.en)).toBe("1 tool call · shell");
  });

  it("含失败时点名失败数，且计数仍是总数", () => {
    expect(toolGroupSummary(tally(3, 2, 1), ["shell", "read"], dictionaries.en)).toBe(
      "3 tool calls · 1 failed · shell · read",
    );
  });

  it("没有内核名字时省略那一段，不留下空的 ` · `", () => {
    expect(toolGroupSummary(tally(2, 2), [], dictionaries.en)).toBe("2 tool calls");
    // 空串与 undefined 同「没有名字」处理，不能拼出 `·  · ` 这类空段。
    expect(toolGroupSummary(tally(2, 2), ["", undefined], dictionaries.en)).toBe("2 tool calls");
  });

  it("中文文案：计数与失败都说中文", () => {
    expect(toolGroupSummary(tally(3, 2, 1), ["shell"], dictionaries.zh)).toBe(
      "3 个工具调用 · 1 个失败 · shell",
    );
  });
});

describe("toolGroupExpanded：组默认该开还是该折", () => {
  it("有调用仍在跑：展开，让读者看见正在跑什么", () => {
    expect(toolGroupExpanded(tally(3, 1))).toBe(true);
    expect(toolGroupExpanded(tally(1, 0))).toBe(true);
  });

  it("全部结束且无失败：折叠成一行", () => {
    expect(toolGroupExpanded(tally(3, 3))).toBe(false);
  });

  it("有失败：即使全结束也保持展开（R3：不许把失败藏进折叠行）", () => {
    expect(toolGroupExpanded(tally(3, 3, 1))).toBe(true);
    // 失败且还有在跑的，同样展开。
    expect(toolGroupExpanded(tally(3, 1, 1))).toBe(true);
  });

  it("空组或没有 tally：折叠", () => {
    expect(toolGroupExpanded(tally(0, 0))).toBe(false);
    expect(toolGroupExpanded(null)).toBe(false);
    expect(toolGroupExpanded(undefined)).toBe(false);
  });
});

describe("nextToolGroupExpanded：点击落到哪一态", () => {
  it("折叠态点击展开，展开态点击折叠", () => {
    expect(nextToolGroupExpanded("false")).toBe(true);
    expect(nextToolGroupExpanded("true")).toBe(false);
  });

  it("属性缺失或拼错当折叠，点一下就展开", () => {
    for (const attr of [undefined, null, "", "TRUE", "1"]) {
      expect(nextToolGroupExpanded(attr)).toBe(true);
    }
  });
});

describe("组节点的接线（静态）", () => {
  it("组节点写入自己的 data-expanded，不是全局开关", () => {
    const body = functionBody(app, "function setToolGroupExpanded(");
    expect(body).toContain("group.dataset.expanded");
    expect(body).not.toContain("document.documentElement");
    expect(body).not.toContain("transcript.dataset");
  });

  it("点击处理只改本组：从按钮向上取自己的组", () => {
    const body = functionBody(app, "function toolGroupHeader(");
    expect(body).toContain("button.parentElement");
    expect(body).toContain("nextToolGroupExpanded(group.dataset.expanded)");
    // 点击记下这是读者的选择，之后的 tool_end 不能把他们的选择翻回去。
    expect(body).toContain('group.dataset.userToggled = "true"');
  });

  it("失败时组不折叠：updateToolGroup 在失败首次出现时清掉读者的折叠", () => {
    const body = functionBody(app, "function updateToolGroup(");
    expect(body).toContain("tally.failed > 0");
    expect(body).toContain('group.dataset.failureSeen !== "true"');
    expect(body).toContain("delete group.dataset.userToggled");
  });

  it("单个调用不成组：一行本来就是一行，标题会丢掉它的参数", () => {
    const body = functionBody(app, "function updateToolGroup(");
    expect(body).toContain("tally.total <= 1");
    // 单行组保持展开，不画标题。
    expect(body.slice(body.indexOf("tally.total <= 1"), body.indexOf("tally.total <= 1") + 200)).toContain(
      "setToolGroupExpanded(group, true)",
    );
  });

  it("verbose 视图下组默认展开，别把 verbose 已展开的输出再折起来", () => {
    const body = functionBody(app, "function updateToolGroup(");
    expect(body).toContain('state.transcriptView === "verbose"');
    // 读者的点击仍然优先：verbose 是默认，不是锁。三元的第一支是读者的选择，
    // verbose 在第二支里。
    const userIdx = body.indexOf("userToggled\n");
    const verboseIdx = body.indexOf('state.transcriptView === "verbose"');
    expect(userIdx).toBeGreaterThan(-1);
    expect(verboseIdx).toBeGreaterThan(userIdx);
  });

  it("只看证据时组会展开，不把证据行留在折叠的组里", () => {
    const body = functionBody(app, "function revealEvidenceOutput(");
    expect(body).toContain('row.closest(".tool-group")');
    expect(body).toContain("setToolGroupExpanded(group, true)");
  });

  it("tool_end 与 session_loaded 两个入口都重新结算组", () => {
    const end = app.slice(app.indexOf('case "tool_end"'), app.indexOf('case "tool_output"'));
    expect(end).toContain("updateToolGroup(row.closest(\".tool-group\"))");
    const replay = app.slice(app.indexOf('case "session_loaded"'));
    expect(replay).toContain("updateToolGroup(row.closest(\".tool-group\"))");
    // 重放的动作行带上工具名，否则重新打开的组数得出调用却点不出名字。
    expect(replay).toContain("row.dataset.tool = item.name");
  });

  it("运行中新增调用会更新组头（addToolRow 里调用 updateToolGroup）", () => {
    const body = functionBody(app, "function addToolRow(");
    expect(body).toContain("updateToolGroup(group)");
    expect(body).toContain("row.dataset.tool = name");
  });

  it("工具组跳过尾部的进度行，心跳不会把一组调用拆成两段", () => {
    const body = functionBody(app, "function toolGroup(");
    expect(body).toContain('last.classList.contains("turn-progress")');
    expect(body).toContain("last.previousElementSibling");
  });

  it("语言切换后组头重绘（它的文案没有 data-i18n 可扫）", () => {
    const locale = app.slice(app.indexOf("function applyLocale("));
    expect(locale).toContain('transcript.querySelectorAll(".tool-group").forEach((group) => updateToolGroup(group))');
  });
});

describe("折叠态的样式规则存在（静态）", () => {
  const css = read("styles.css");

  it("折叠时组里的行与输出都藏起来", () => {
    // 三个选择器共用一个 `display: none` 规则；逐个点名，少一个就会漏掉一种
    // 子节点（带输出的是 `.tool-item`，不带的是裸 `.tool-row`）。
    for (const child of [".tool-item", ".tool-row", ".inline-diff"]) {
      expect(css).toContain(`.tool-group[data-expanded="false"] > ${child}`);
    }
    const rule = css.slice(css.indexOf('.tool-group[data-expanded="false"] > .tool-item'));
    expect(rule.slice(0, 200)).toContain("display: none");
  });

  it("组头是块级一行、可点击，且有自己的类前缀", () => {
    expect(css).toContain(".tool-group-toggle");
    expect(css).toContain(".tool-group-chevron");
    // 全局 svg 尺寸会把图标压成 16px，组件必须显式写回。
    const chevron = css.slice(css.indexOf(".tool-group-chevron {"));
    expect(chevron.slice(0, 200)).toContain("width: 12px");
    expect(chevron.slice(0, 200)).toContain("height: 12px");
  });

  it("含失败调用的组头转成失败色（折叠行也要能看出失败）", () => {
    expect(css).toContain(":has(.tool-row.failed)");
  });
});

describe("i18n：两种语言都有组头文案", () => {
  for (const key of ["toolGroupCount", "toolGroupFailed"]) {
    it(`${key} 两本字典都有且非空`, () => {
      for (const locale of ["en", "zh"]) {
        expect(typeof dictionaries[locale][key], `${locale}.${key}`).toBe("function");
        expect(dictionaries[locale][key](2).trim(), `${locale}.${key}`).not.toBe("");
      }
    });
  }

  it("英文文案里没有 CJK 字符", () => {
    expect(dictionaries.en.toolGroupCount(2)).not.toMatch(/[一-鿿]/);
    expect(dictionaries.en.toolGroupFailed(1)).not.toMatch(/[一-鿿]/);
  });

  it("中文文案是中文", () => {
    expect(dictionaries.zh.toolGroupCount(2)).toMatch(/[一-鿿]/);
    expect(dictionaries.zh.toolGroupFailed(1)).toMatch(/[一-鿿]/);
  });
});
