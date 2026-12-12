/**
 * Line settings (data bits / stop bits / parity) for the serial bridge.
 *
 * `serialport` cannot change those three in place — `update()` only takes
 * baudRate — so `setLineParams` closes the handle and opens a new one with the
 * new settings, while the SESSION (ring, encoding, byte counters) survives.
 * These cases pin the contract the renderer relies on: the constructor really
 * receives the values, every outward payload carries the effective ones, a
 * swap emits exactly one `mode:"reconfigured"` and never an `open:false`, and
 * a failed swap is reported honestly (R3) rather than faked.
 *
 * A fake `serialport` is injected through the bridge's constructor: no COM
 * port is touched and nothing spawns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { SerialBridge, serialRingPath } = await import(
  "../../../desktop/host/serial-bridge.js"
);

const TEST_PORT = "/dev/TEST0";

/** Paths the fake driver pretends to have. */
const fakePaths = new Set();
/** Every constructed fake port, in order (so a re-open's instance is visible). */
let constructed = [];
/** Set to a predicate; a matching construction throws, like a refused open. */
let failConstruct = null;
/** Set to true to make `open()` fail instead of emitting `open`. */
let failOpen = false;
/** Set to true to hold `open()` callbacks until `releaseOpen()`. */
let holdOpens = false;
let heldOpens = [];

/** Minimal `serialport` v13 surface: EventEmitter + open/write/update/drain/close. */
class FakePort extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.path = options.path;
    this.baudRate = options.baudRate;
    this.isOpen = false;
    constructed.push(this);
    if (failConstruct !== null && failConstruct(options)) {
      throw new Error("driver refused these settings");
    }
  }
  open(callback) {
    const run = () => {
      if (failOpen || !fakePaths.has(this.path)) {
        callback?.(new Error("Port does not exist"));
        this.emit("error", new Error("Port does not exist"));
        return;
      }
      this.isOpen = true;
      callback?.(null);
      this.emit("open");
    };
    if (holdOpens) heldOpens.push(run);
    else setImmediate(run);
  }
  write(_chunk, _encoding, callback) {
    if (typeof callback === "function") setImmediate(() => callback(null));
    return true;
  }
  update(options, callback) {
    this.baudRate = options.baudRate;
    if (typeof callback === "function") setImmediate(() => callback(null));
    return true;
  }
  set(_options, callback) {
    if (typeof callback === "function") setImmediate(() => callback(null));
    return true;
  }
  drain(callback) {
    if (typeof callback === "function") setImmediate(() => callback(null));
    return true;
  }
  close(callback) {
    if (this.isOpen) {
      this.isOpen = false;
      setImmediate(() => {
        this.emit("close");
        callback?.(null);
      });
    } else if (typeof callback === "function") {
      setImmediate(() => callback(null));
    }
    return true;
  }
}

function makeBridge() {
  const events = [];
  const bridge = new SerialBridge((message) => events.push(message), FakePort);
  return { bridge, events };
}

/** Emit device bytes on the port instance the bridge currently owns. */
function deviceSend(text) {
  const port = constructed.filter((p) => p.path === TEST_PORT).at(-1);
  port.emit("data", Buffer.from(text, "utf8"));
}

function releaseOpen() {
  holdOpens = false;
  const pending = heldOpens;
  heldOpens = [];
  for (const run of pending) run();
}

function mirror() {
  return JSON.parse(fs.readFileSync(serialRingPath(), "utf8"));
}

let homeDir;
let prevHome;

beforeEach(() => {
  // The bridge mirrors its ring under `HARNESS_HOME`; keep it in a temp dir.
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "eam-serial-line-"));
  prevHome = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = homeDir;
  fakePaths.clear();
  constructed = [];
  failConstruct = null;
  failOpen = false;
  holdOpens = false;
  heldOpens = [];
  fakePaths.add(TEST_PORT);
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = prevHome;
  fs.rmSync(homeDir, { recursive: true, force: true });
  for (const port of constructed) {
    port.removeAllListeners();
    if (port.isOpen) port.close();
  }
  constructed = [];
});

describe("打开请求的线路参数", () => {
  it("dataBits / stopBits / parity 原样进入 SerialPort 构造参数", async () => {
    const { bridge } = makeBridge();
    const result = await bridge.open(TEST_PORT, 9600, { encoding: "utf-8", dataBits: 7, stopBits: 2, parity: "even" });
    expect(result.ok).toBe(true);
    expect(constructed.at(-1).options).toMatchObject({
      path: TEST_PORT,
      baudRate: 9600,
      dataBits: 7,
      stopBits: 2,
      parity: "even",
      autoOpen: false,
    });
    await bridge.closeAll();
  });

  it("缺省是 8N1，并真的写进构造参数", async () => {
    const { bridge } = makeBridge();
    await bridge.open(TEST_PORT, 115200);
    expect(constructed.at(-1).options).toMatchObject({ dataBits: 8, stopBits: 1, parity: "none" });
    await bridge.closeAll();
  });

  it("非法取值让 open 失败且不静默回落；端口没有被构造", async () => {
    const cases = [
      { dataBits: 4 },
      { dataBits: 9 },
      { stopBits: 3 },
      { stopBits: 0 },
      { parity: "bogus" },
    ];
    for (const options of cases) {
      const { bridge } = makeBridge();
      const result = await bridge.open(TEST_PORT, 115200, options);
      expect(result.ok).toBe(false);
      expect(String(result.error)).toContain("线路参数无效");
      expect(constructed).toHaveLength(0);
      expect(bridge.openPorts).toEqual([]);
    }
  });

  it("snapshot 携带三参数", async () => {
    const { bridge } = makeBridge();
    const result = await bridge.open(TEST_PORT, 115200, { dataBits: 6, stopBits: 1.5, parity: "odd" });
    expect(result.snapshot).toMatchObject({ open: true, port: TEST_PORT, baud: 115200, dataBits: 6, stopBits: 1.5, parity: "odd" });
    await bridge.closeAll();
  });

  it("ring 镜像条目携带三参数（agent 读到的线路设置是真的）", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8", dataBits: 7, stopBits: 2, parity: "space" });
    deviceSend("hello\r\n");
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "serial_lines")) throw new Error("no flush");
    });
    const entry = mirror().ports.find((p) => p.port === TEST_PORT);
    expect(entry).toMatchObject({ dataBits: 7, stopBits: 2, parity: "space", open: true });
    await bridge.closeAll();
  });
});

describe("运行中修改线路参数（关端口重开，保留会话）", () => {
  it("新参数进入新的构造参数；ring/编码/收发计数保留；只发一条 reconfigured", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8", dataBits: 8, stopBits: 1, parity: "none" });
    deviceSend("before\r\n");
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "serial_lines")) throw new Error("no first flush");
    });
    expect(bridge.write(TEST_PORT, "abc")).toBe(true);
    const oldPort = constructed.at(-1);

    const ok = await bridge.setLineParams(TEST_PORT, { dataBits: 7, stopBits: 2, parity: "even" });
    expect(ok).toBe(true);

    const newPort = constructed.at(-1);
    expect(newPort).not.toBe(oldPort);
    expect(newPort.options).toMatchObject({ path: TEST_PORT, baudRate: 115200, dataBits: 7, stopBits: 2, parity: "even" });
    // The old handle is really closed, not left around holding the COM port.
    expect(oldPort.isOpen).toBe(false);

    const state = bridge.sessionOf(TEST_PORT);
    expect(state.line).toEqual({ dataBits: 7, stopBits: 2, parity: "even" });
    expect(state.encoding).toBe("utf-8");
    expect(state.rxBytes).toBe("before\r\n".length);
    expect(state.txBytes).toBe(3);
    expect(bridge.ringTail(TEST_PORT, 5).lines.map((line) => line.text)).toContain("before");

    const configured = events.filter((event) => event.type === "serial_state" && event.mode === "reconfigured");
    expect(configured).toHaveLength(1);
    expect(configured[0]).toMatchObject({ open: true, port: TEST_PORT, baud: 115200, dataBits: 7, stopBits: 2, parity: "even", encoding: "utf-8" });
    expect(events.some((event) => event.type === "serial_state" && event.open === false)).toBe(false);

    // And the session still works on the new handle.
    deviceSend("after\r\n");
    await vi.waitFor(() => {
      const texts = events
        .filter((event) => event.type === "serial_lines")
        .flatMap((event) => event.lines.map((line) => line.text));
      if (!texts.includes("after")) throw new Error("no line after the swap");
    });
    await bridge.closeAll();
  });

  it("参数与当前完全相同是 no-op：不发事件，端口实例不变", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { dataBits: 8, stopBits: 1, parity: "none" });
    const port = constructed.at(-1);
    const before = events.length;
    expect(await bridge.setLineParams(TEST_PORT, { dataBits: 8, stopBits: 1, parity: "none" })).toBe(true);
    expect(constructed.at(-1)).toBe(port);
    expect(events.length).toBe(before);
    await bridge.closeAll();
  });

  it("非法参数返回 false，且不改动会话", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8" });
    const port = constructed.at(-1);
    const before = events.length;
    expect(await bridge.setLineParams(TEST_PORT, { dataBits: 4 })).toBe(false);
    expect(await bridge.setLineParams(TEST_PORT, { parity: "sideways" })).toBe(false);
    expect(constructed.at(-1)).toBe(port);
    expect(events.length).toBe(before);
    expect(bridge.sessionOf(TEST_PORT).line).toEqual({ dataBits: 8, stopBits: 1, parity: "none" });
    await bridge.closeAll();
  });

  it("重开失败（构造抛错）→ open:false + error，会话被拆除，不假装成功", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8" });
    failConstruct = (options) => options.dataBits === 7;
    const ok = await bridge.setLineParams(TEST_PORT, { dataBits: 7, stopBits: 1, parity: "none" });
    expect(ok).toBe(false);
    const failure = events.find((event) => event.type === "serial_state" && event.open === false);
    expect(failure).toBeDefined();
    expect(failure.error).toContain("driver refused these settings");
    expect(failure).toMatchObject({ port: TEST_PORT, baud: 115200, dataBits: 8, stopBits: 1, parity: "none" });
    expect(bridge.sessionOf(TEST_PORT)).toBeNull();
    expect(bridge.openPorts).toEqual([]);
  });

  it("重开失败（open 回调报错）→ open:false + error，会话被拆除", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8" });
    failOpen = true;
    const ok = await bridge.setLineParams(TEST_PORT, { dataBits: 7, stopBits: 1, parity: "none" });
    expect(ok).toBe(false);
    const failure = events.filter((event) => event.type === "serial_state" && event.open === false).at(-1);
    expect(failure.error).toContain("打开串口失败");
    expect(bridge.sessionOf(TEST_PORT)).toBeNull();
  });

  it("重开中并发 close()：干净拆会话，不留下打开的新端口", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8" });
    holdOpens = true;
    const swap = bridge.setLineParams(TEST_PORT, { dataBits: 7, stopBits: 1, parity: "none" });
    // The old handle has closed; the new port exists but has not come up.
    await vi.waitFor(() => {
      const last = constructed.at(-1);
      if (!(last.options.dataBits === 7 && heldOpens.length > 0)) throw new Error("new port not opening yet");
    });
    const newPort = constructed.at(-1);
    const closed = bridge.close(TEST_PORT);
    releaseOpen();
    expect(await swap).toBe(false);
    await closed;
    expect(bridge.sessionOf(TEST_PORT)).toBeNull();
    expect(bridge.openPorts).toEqual([]);
    await vi.waitFor(() => {
      if (newPort.isOpen) throw new Error("new port leaked open");
    });
    // Exactly one open:false, from the close — the abandoned swap is not a
    // second session going away.
    expect(events.filter((event) => event.type === "serial_state" && event.open === false)).toHaveLength(1);
    expect(events.some((event) => event.type === "serial_state" && event.mode === "reconfigured")).toBe(false);
  });

  it("关闭中/已关闭的端口调用返回 false", async () => {
    const { bridge } = makeBridge();
    expect(await bridge.setLineParams(TEST_PORT, { dataBits: 7 })).toBe(false); // never opened
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8" });
    await bridge.close(TEST_PORT);
    expect(await bridge.setLineParams(TEST_PORT, { dataBits: 7 })).toBe(false);
  });
});

describe("关闭/错误事件也带线路参数", () => {
  it("运行时串口错误发 open:false 时带生效中的三参数", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8", dataBits: 7, stopBits: 2, parity: "mark" });
    constructed.at(-1).emit("error", new Error("driver exploded"));
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "serial_state" && event.open === false && event.error)) throw new Error("none");
    });
    const state = events.find((event) => event.type === "serial_state" && event.open === false);
    expect(state).toMatchObject({ port: TEST_PORT, baud: 115200, dataBits: 7, stopBits: 2, parity: "mark" });
  });

  it("close 的 open:false 也带三参数", async () => {
    const { bridge, events } = makeBridge();
    await bridge.open(TEST_PORT, 115200, { encoding: "utf-8", dataBits: 6, stopBits: 1, parity: "even" });
    await bridge.close(TEST_PORT);
    const state = events.find((event) => event.type === "serial_state" && event.open === false);
    expect(state).toMatchObject({ port: TEST_PORT, dataBits: 6, stopBits: 1, parity: "even" });
  });
});
