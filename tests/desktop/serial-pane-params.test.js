import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dictionaries } from "../../desktop/renderer/i18n.js";

/**
 * The serial pane's frame format (data bits / stop bits / parity).
 *
 * The host owns the port and re-opens it when these change; the renderer has
 * to (a) send all three on `serialOpen` and on a live change, (b) treat
 * `serial_state` / `serial_snapshot` as authoritative, and (c) print the
 * format as a datasheet token (`8N1`).
 *
 * No jsdom in this repo, so — like `serial-pane-opt37.test.js` — these read
 * the renderer sources as text. The pure functions that can be exercised
 * without a DOM are imported and run directly against a fake state object.
 */
const RENDERER = path.join(import.meta.dirname, "..", "..", "desktop", "renderer");
const read = (name) => readFileSync(path.join(RENDERER, name), "utf8");

/** The body of a top-level `function name(` block, up to its closing brace. */
function functionBody(source, marker) {
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n}", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

/** The body of `$("id").addEventListener("change"…` up to its closing `});`. */
function changeHandler(source, id) {
  const start = source.indexOf(`$("${id}").addEventListener("change"`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n});", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

/**
 * `serialFraming` and the select readers are renderer module code that touches
 * `document` at load time. Extract just the pure function and eval it, so the
 * test exercises the real implementation rather than a copy.
 */
function loadEval(source, names) {
  // eslint-disable-next-line no-new-func
  const factory = new Function(`${source}\nreturn { ${names.join(", ")} };`);
  return factory();
}

describe("串口帧格式控件（index.html）", () => {
  it("三个下拉都在，且选项值与宿主协议一致", () => {
    const html = read("index.html");
    expect(html).toContain('id="serial-data-bits"');
    expect(html).toContain('id="serial-stop-bits"');
    expect(html).toContain('id="serial-parity"');

    // Data bits: 5/6/7/8.
    for (const value of ["5", "6", "7", "8"]) {
      expect(html).toContain(`<option value="${value}">${value}</option>`);
    }
    // Stop bits: 1/1.5/2 — 1.5 keeps its dot, the protocol carries a number.
    for (const value of ["1", "1.5", "2"]) {
      expect(html).toContain(`<option value="${value}">${value}</option>`);
    }
    // Parity: the five protocol strings, each with an i18n key, no hard-coded
    // Chinese in the markup.
    for (const parity of ["none", "even", "odd", "mark", "space"]) {
      expect(html).toContain(`<option value="${parity}" data-i18n=`);
    }
  });

  it("行2 的标签走 i18n 键，不硬编码文案", () => {
    const html = read("index.html");
    for (const key of ["serialDataBits", "serialStopBits", "serialParity"]) {
      expect(html).toContain(`data-i18n="${key}"`);
    }
  });
});

describe("串口帧格式发送点", () => {
  it("serialOpen 带 dataBits / stopBits / parity", () => {
    const app = read("app.js");
    const start = app.indexOf('$("serial-toggle").addEventListener("click"');
    expect(start).toBeGreaterThan(-1);
    const end = app.indexOf("\n});", start);
    const handler = app.slice(start, end);
    expect(handler).toContain('cmd: "serialOpen"');
    expect(handler).toContain("dataBits: line.dataBits");
    expect(handler).toContain("stopBits: line.stopBits");
    expect(handler).toContain("parity: line.parity");
  });

  it("打开时改任一参数会发 serialLineParams，并带三个字段", () => {
    const app = read("app.js");
    const body = functionBody(app, "function serialLineParamsChanged(");
    // Closed: only remember the pick. Open: send immediately.
    expect(body).toContain("state.serial.open");
    expect(body).toContain('cmd: "serialLineParams"');
    expect(body).toContain("dataBits: line.dataBits");
    expect(body).toContain("stopBits: line.stopBits");
    expect(body).toContain("parity: line.parity");

    // The guard is `if (!state.serial.open) return;` before the send, so a
    // closed port never emits the command.
    const sendAt = body.indexOf('cmd: "serialLineParams"');
    const guardAt = body.indexOf("if (!state.serial.open) return;");
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(sendAt);
  });

  it("三个下拉都绑到同一个 change 处理函数", () => {
    const app = read("app.js");
    for (const id of ["serial-data-bits", "serial-stop-bits", "serial-parity"]) {
      const handler = changeHandler(app, id);
      expect(handler).toContain("serialLineParamsChanged");
    }
  });
});

describe("宿主是帧格式的权威", () => {
  it("applySerialLineParams 把宿主的值写进 state 与三个下拉", () => {
    const app = read("app.js");
    const body = functionBody(app, "function applySerialLineParams(");
    expect(body).toContain("serial.line.dataBits");
    expect(body).toContain("serial.line.stopBits");
    expect(body).toContain("serial.line.parity");
    // and the selects follow it.
    for (const id of ["serial-data-bits", "serial-stop-bits", "serial-parity"]) {
      expect(body).toContain(id);
    }
  });

  it("serial_state 与 serial_snapshot 两个事件分支都会同步帧格式", () => {
    const app = read("app.js");

    const snapshot = app.slice(app.indexOf('case "serial_snapshot":'));
    const snapshotBody = snapshot.slice(0, snapshot.indexOf("break;"));
    expect(snapshotBody).toContain("applySerialLineParams(message)");

    const stateStart = app.indexOf('case "serial_state":');
    const stateBody = app.slice(stateStart, app.indexOf("break;", stateStart));
    expect(stateBody).toContain("setSerialState(message)");

    // setSerialState is the one that copies the fields; it must call the same
    // sync helper rather than writing the three by hand in one place only.
    const setter = functionBody(app, "function setSerialState(");
    expect(setter).toContain("applySerialLineParams(message)");
  });

  it("fillSerialControls 打开时显示生效值、关闭时显示待用选择，且不禁用", () => {
    const body = functionBody(read("app.js"), "function fillSerialControls(");
    expect(body).toContain("state.serial.open ? state.serial.line : state.serial.selectedLine");
    for (const id of ["serial-data-bits", "serial-stop-bits", "serial-parity"]) {
      expect(body).toContain(id);
    }
    // Only the port is disabled while open; the format selects stay live.
    expect(body).toContain("portSelect.disabled = state.serial.open");
    expect(body).not.toContain("serial-data-bits\").disabled");
  });

  it("关闭时只记住选择，不进 state 的生效值", () => {
    const app = read("app.js");
    const body = functionBody(app, "function serialLineParamsChanged(");
    const rememberAt = body.indexOf("state.serial.selectedLine = ");
    const guardAt = body.indexOf("if (!state.serial.open) return;");
    // selectedLine is written before the guard, `line` after it: a closed port
    // must not claim a frame format the host never confirmed.
    expect(rememberAt).toBeGreaterThan(-1);
    expect(rememberAt).toBeLessThan(guardAt);
    expect(body.indexOf("state.serial.line = ")).toBeGreaterThan(guardAt);
  });
});

describe("帧格式 token（serialFraming）", () => {
  const source = read("app.js");
  const { serialFraming } = loadEval(
    source.slice(
      source.indexOf("const SERIAL_PARITY_LETTERS"),
      source.indexOf("const SERIAL_DATA_BITS"),
    ),
    ["serialFraming"],
  );

  const state = (dataBits, stopBits, parity) => ({ line: { dataBits, stopBits, parity } });

  it("8N1 / 7E2 / 8N1.5", () => {
    expect(serialFraming(state(8, 1, "none"))).toBe("8N1");
    expect(serialFraming(state(7, 2, "even"))).toBe("7E2");
    expect(serialFraming(state(8, 1.5, "none"))).toBe("8N1.5");
  });

  it("其余校验字母：O / M / S", () => {
    expect(serialFraming(state(8, 1, "odd"))).toBe("8O1");
    expect(serialFraming(state(8, 1, "mark"))).toBe("8M1");
    expect(serialFraming(state(8, 1, "space"))).toBe("8S1");
  });
});

describe("状态行帧格式", () => {
  it("连接态文案带帧格式与编码，不再只显示 baud", () => {
    const body = functionBody(read("app.js"), "function renderSerialStatus(");
    expect(body).toContain("serialFraming(serial)");
    expect(body).toContain("serialDisplayEncoding()");
    expect(body).toContain("t.serialConnected");
    // The old `${serial.baud}` figure no longer stands alone in that line.
    expect(body).not.toContain("${t.serialConnected} · ${serial.port} · ${serial.baud}");
  });

  it("状态点随连接/错误切换，断开保持中性", () => {
    const body = functionBody(read("app.js"), "function renderSerialStatus(");
    expect(body).toContain('classList.add("live")');
    expect(body).toContain('classList.toggle("bad"');
    const css = read("styles.css");
    expect(css).toContain(".serial-status-dot");
    expect(css).toContain(".serial-status-row.live .serial-status-dot");
    expect(css).toContain(".serial-status-row.bad .serial-status-dot");
  });
});

describe("空态提示 #serial-empty", () => {
  it("未连接且无日志时显示，其余时候隐藏，由渲染函数驱动", () => {
    const app = read("app.js");
    const body = functionBody(app, "function renderSerialEmpty(");
    expect(body).toContain('$("serial-empty")');
    expect(body).toContain("note.hidden");
    expect(body).toContain("state.serial.open");
    expect(body).toContain("state.serial.lines.length");
  });

  it("四条路径都重新判定：追加 / 重绘 / 清空事件 / 开新口与手动清空", () => {
    const app = read("app.js");
    expect(functionBody(app, "function appendSerialLines(")).toContain("renderSerialEmpty()");
    expect(functionBody(app, "function rerenderSerialLines(")).toContain("renderSerialEmpty()");
    expect(functionBody(app, "function setSerialState(")).toContain("renderSerialEmpty()");

    const cleared = app.slice(app.indexOf('case "serial_cleared":'));
    expect(cleared.slice(0, cleared.indexOf("break;"))).toContain("renderSerialEmpty()");

    const clearButton = app.slice(app.indexOf('$("serial-clear").addEventListener'));
    expect(clearButton.slice(0, clearButton.indexOf("\n});"))).toContain("renderSerialEmpty()");
  });
});

describe("帧格式文案（i18n）", () => {
  const keys = [
    "serialDataBits",
    "serialStopBits",
    "serialParity",
    "serialParityNone",
    "serialParityEven",
    "serialParityOdd",
    "serialParityMark",
    "serialParitySpace",
    "serialEmptyHint",
  ];

  it("两种语言都有且非空", () => {
    for (const locale of ["en", "zh"]) {
      for (const key of keys) {
        const text = dictionaries[locale][key];
        expect(typeof text, `${locale}.${key}`).toBe("string");
        expect(text.trim(), `${locale}.${key}`).not.toBe("");
      }
    }
  });

  it("英文里没有 CJK 字符", () => {
    for (const key of keys) {
      expect(dictionaries.en[key], key).not.toMatch(/[一-鿿]/);
    }
  });
});
