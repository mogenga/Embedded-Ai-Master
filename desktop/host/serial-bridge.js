/**
 * Serial bridge for the host — in-process, backed by the `serialport` package.
 *
 * History: this was a PowerShell child process ("pump") to avoid a native
 * dependency. It died four times in the field — PS event quirks, orphaned
 * pumps wedging the CH340 driver, `$script:` scoping crashes, and finally
 * Kaspersky killing inline `-Command` scripts mid-session plus UTF-8
 * corruption on multi-byte characters split across read boundaries. The
 * user's verdict was right: mature serial assistants all use `serialport`,
 * so the bridge now opens the port directly in the host process. No child,
 * no AV interaction, native binary-safe reads.
 *
 * The external contract is unchanged:
 *   open/close/write/setLine/setBaud/setLineParams/ringTail/listSerialPorts
 *   events: serial_lines (debounced batches) | serial_stats | serial_state | serial_snapshot
 *   ring mirror: the agent's embed_serial MCP tool reads ring.json
 */

import { SerialPort } from "serialport";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Ring kept by the host so an agent can read the tail without owning the port. */
export const RING_MAX_LINES = 500;
/** One `serial_lines` event carries at most this many lines. */
const FLUSH_MAX_LINES = 200;
/** Idle time before a partial batch flushes anyway. */
const FLUSH_DEBOUNCE_MS = 150;
/**
 * Where the ring is mirrored for the agent. The MCP server is a separate
 * process — it cannot read this host's memory — so every flush rewrites one
 * small JSON file (atomic via rename) and `embed_serial` reads that. Global,
 * not per-session: the monitor outlives any one conversation.
 */
export function serialRingPath(home = process.env.HARNESS_HOME?.trim() || path.join(os.homedir(), ".embedded")) {
  return path.join(home, "serial", "ring.json");
}

/**
 * Where the agent's MCP server drops write requests for the panel's session.
 *
 * The panel owns the COM handle, so `embed_serial write` cannot open a second
 * one — Windows refuses. The MCP tool therefore writes a request file and the
 * host, which already owns the port, executes it and writes the reply. One
 * consumer per file: the host drains the requests directory every tick.
 */
export function serialMailboxDir(home = process.env.HARNESS_HOME?.trim() || path.join(os.homedir(), ".embedded")) {
  return path.join(home, "serial", "requests");
}
/** Max characters buffered for one line. */
const LINE_MAX_CHARS = 8192;
/**
 * Bytes to gather before auto-detecting the RX codec. A full line usually
 * arrives well inside this; the cap stops a device that never sends a newline
 * from holding data hostage while waiting for one.
 */
const AUTO_PROBE_BYTES = 512;
/** How long the port gets to report open success before the open is declared failed. */
const READY_TIMEOUT_MS = 8000;

/** Characters U+FFFD left by a failed decode; used to compare two codecs. */
function countReplacement(text) {
  let count = 0;
  for (const ch of text) if (ch === "�") count += 1;
  return count;
}

/**
 * Normalize a caller's encoding name to the two the decoder supports.
 * Unknown names (and `auto`) fall back to detection rather than failing the
 * open: the port is still usable, and the pane shows what it decoded.
 */
function normalizeEncoding(value) {
  const name = String(value ?? "").trim().toLowerCase().replace(/[_-]/g, "");
  if (name === "gbk" || name === "gb2312" || name === "gb18030") return "gbk";
  if (name === "utf8") return "utf-8";
  // `auto` (and anything unrecognized) means "decide from the bytes".
  return "auto";
}

/**
 * Data bits / stop bits / parity accepted by `serialport` 13. The values are
 * the ones its win32 binding's `ToParityEnum` / `ToStopBitEnum` understand
 * (`desktop/node_modules/@serialport/bindings-cpp/src/serialport.cpp`), not
 * arbitrary numbers: a typo must fail the open, not silently fall back to 8N1.
 */
const DATA_BITS = new Set([5, 6, 7, 8]);
const STOP_BITS = new Set([1, 1.5, 2]);
const PARITIES = new Set(["none", "even", "odd", "mark", "space"]);

/**
 * Normalize the line settings of an open request. Missing values default to
 * 8N1 — the same default the pane's dropdowns show — and anything else is
 * refused, so the caller learns about the typo instead of getting a port
 * whose wire settings are not the ones it asked for (R3).
 */
function normalizeLineParams(input = {}) {
  const dataBits = input.dataBits === undefined ? 8 : Number(input.dataBits);
  const stopBits = input.stopBits === undefined ? 1 : Number(input.stopBits);
  const parity = input.parity === undefined ? "none" : String(input.parity).trim().toLowerCase();
  if (!DATA_BITS.has(dataBits) || !STOP_BITS.has(stopBits) || !PARITIES.has(parity)) return null;
  return { dataBits, stopBits, parity };
}

/** The invalid values, spelled out for the `线路参数无效` error. */
function describeLineParams(input = {}) {
  const shown = `dataBits=${String(input.dataBits ?? 8)} stopBits=${String(input.stopBits ?? 1)} parity=${String(input.parity ?? "none")}`;
  return `${shown}（允许 5/6/7/8、1/1.5/2、none/even/odd/mark/space）`;
}

/** Line settings as every outward payload carries them. */
function lineOf(session) {
  return { dataBits: session.line.dataBits, stopBits: session.line.stopBits, parity: session.line.parity };
}

/**
 * Level classification for the log gutter. Matches the renderer's filters
 * (全部 / 警告+ / 错误) — the same heuristic the pump used to apply.
 */
function levelOf(text) {
  const t = String(text).toLowerCase();
  if (t.includes("error") || t.includes("err") || t.includes("fail") || t.includes("assert") || t.includes("panic") || t.includes("hardfault") || t.includes("oops")) return "error";
  // "[W]" / "W:" prefixes are common MCU log styles alongside the full word.
  if (t.includes("warn") || t.includes("[w]") || t.startsWith("w:") || t.includes("注意") || t.includes("警告")) return "warn";
  return "info";
}

export async function listSerialPorts() {
  try {
    const ports = await SerialPort.list();
    return ports
      .map((p) => ({ path: p.path, vendorId: p.vendorId ?? "", productId: p.productId ?? "", friendly: p.friendlyName ?? p.path }))
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  } catch (error) {
    // R3: report the failure instead of an empty list that reads as "none".
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Split a text chunk into complete lines. A line ends on CR, LF or CRLF; the
 * final unterminated fragment is returned as `rest` and held until more bytes
 * arrive or the port closes. Binary chunks that don't decode as UTF-8 are
 * passed through with replacement characters rather than dropped.
 */
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== "\r" && ch !== "\n") continue;
    let end = i;
    if (ch === "\r" && text[i + 1] === "\n") i += 1;
    lines.push(text.slice(start, end));
    start = i + 1;
  }
  return { lines, rest: text.slice(start) };
}

/**
 * One open port per `open`; torn down by `close` or when the port errors.
 * Events leave through the `send` callback the host provides.
 */
export class SerialBridge {
  /** @type {Map<string, {port: object, name: string, baud: number, line: {dataBits: number, stopBits: number, parity: string}, ring: object[], dropped: number, dead: boolean, ready: boolean, reconfiguring: boolean, pending: object[], flushTimer: any, partial: string, rxBytes: number, txBytes: number}>} */
  #sessions = new Map();
  /** Ring-mirror write failures since construction; surfaced for honesty. */
  #mirrorFailures = 0;
  /** @type {(message: object) => void} */
  #send;
  /** Port constructor; injectable for tests (SerialPortMock). */
  #PortCtor;
  /** Mailbox poll timer; started lazily by `startMailbox`. */
  #mailboxTimer = null;

  constructor(send, portCtor = SerialPort) {
    this.#send = send ?? (() => {});
    this.#PortCtor = portCtor;
  }

  /**
   * Start serving the agent's write requests.
   *
   * The MCP server cannot open the panel's port, so `embed_serial write`
   * leaves a request file here; this loop — running in the process that does
   * own the handle — executes it and writes the answer beside it. Started by
   * the host at boot and never stopped: an idle tick costs one readdir.
   */
  startMailbox(intervalMs = 120) {
    if (this.#mailboxTimer !== null) return;
    this.#mailboxTimer = setInterval(() => this.#drainMailbox(), intervalMs);
    this.#mailboxTimer.unref?.();
  }

  stopMailbox() {
    if (this.#mailboxTimer === null) return;
    clearInterval(this.#mailboxTimer);
    this.#mailboxTimer = null;
  }

  /** Handle every pending request; each one is deleted after its reply lands. */
  #drainMailbox() {
    const dir = serialMailboxDir();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return; // No directory yet: nobody has asked for a write.
    }
    for (const name of entries) {
      if (!name.endsWith(".req.json")) continue;
      const requestPath = path.join(dir, name);
      const replyPath = path.join(dir, name.replace(/\.req\.json$/, ".res.json"));
      let request;
      try {
        request = JSON.parse(readFileSync(requestPath, "utf8"));
      } catch {
        // A half-written request (the writer renames atomically, but an old
        // file from a crashed writer is possible) is dropped, not retried
        // forever.
        try { renameSync(requestPath, `${requestPath}.bad`); } catch { /* ignore */ }
        continue;
      }
      const answer = this.#serveMailboxRequest(request);
      try {
        const tmp = `${replyPath}.tmp`;
        writeFileSync(tmp, JSON.stringify(answer), "utf8");
        renameSync(tmp, replyPath);
        unlinkSync(requestPath);
      } catch {
        // If the reply cannot land, leave the request for the next tick
        // rather than losing the write silently.
      }
    }
  }

  /** Execute one request against the panel's live session (R3: never fake it). */
  #serveMailboxRequest(request) {
    const port = String(request.port ?? "");
    const session = this.#sessions.get(port);
    if (request.op === "open") {
      // The agent opened the port through the panel: the panel becomes the
      // owner, so the user sees the same data and can type into it. A second
      // open of a port this bridge already holds is answered, not attempted.
      if (session !== undefined) {
        return { ok: true, port, already: true, baud: session.baud, ...lineOf(session) };
      }
      const baud = Number(request.baud ?? 115200);
      // Detached: the mailbox drain is synchronous and the open resolves on
      // its own `open` event. The reply says it started; the caller polls
      // `status`. The pane is told through the same events a click produces,
      // so the toolbar and the counters follow along without a second path.
      void this.open(port, baud, { encoding: request.encoding, dataBits: request.dataBits, stopBits: request.stopBits, parity: request.parity }).then((result) => {
        if (result.ok) {
          this.#send({ type: "serial_snapshot", ...result.snapshot });
        } else {
          this.#send({ type: "serial_state", open: false, port, baud, dataBits: request.dataBits, stopBits: request.stopBits, parity: request.parity, error: result.error });
        }
      }).catch(() => undefined);
      return { ok: true, port, opening: true, baud };
    }
    if (request.op === "close") {
      if (session === undefined) {
        // Not held in memory — still scrub the mirror so a stale entry from a
        // previous run stops advertising this port as open.
        this.#writeClosedMirror(port);
        return { ok: true, port, already: true };
      }
      void this.close(port).catch(() => undefined);
      return { ok: true, port, closing: true };
    }
    if (request.op === "status") {
      // What the caller needs is "is it open yet", not the ring (the ring has
      // its own mirror file). Absent session reads as not-ready, never as an
      // error — the open is racing this poll by design.
      return session === undefined
        ? { ok: true, port, open: false, ready: false }
        : { ok: true, port, open: session.ready && !session.dead, ready: session.ready && !session.dead, baud: session.baud, ...lineOf(session) };
    }
    if (session === undefined || !session.ready || session.dead) {
      return { ok: false, error: `面板未打开 ${port}（或已断开）；先在面板里开始串口` };
    }
    const before = session.rxBytes;
    if (request.op === "write") {
      const data = String(request.data ?? "");
      // Write FIRST: a refused write must not leave a TX row (or an animation)
      // for bytes that never went out. The replay event goes out only when the
      // write was accepted, so the pane animates a real transmission.
      const ok = this.write(port, data, { hex: request.hex === true });
      if (!ok) return { ok: false, error: "写入失败：面板拒绝（会话已断、数据为空或 hex 非法）" };
      this.#send({
        type: "serial_agent_write",
        port,
        data,
        hex: request.hex === true,
        source: String(request.source ?? "agent"),
      });
      return { ok: true, port, wrote: data.length, rxBefore: before };
    }
    if (request.op === "setLine") {
      const ok = this.setLine(port, String(request.line ?? ""), request.value === true);
      return ok ? { ok: true, port } : { ok: false, error: "设置 DTR/RTS 失败" };
    }
    if (request.op === "setEncoding") {
      const ok = this.setEncoding(port, String(request.encoding ?? ""));
      return ok ? { ok: true, port, encoding: session.encoding } : { ok: false, error: "切换编码失败" };
    }
    return { ok: false, error: `未知请求 op=${String(request.op)}` };
  }

  /** Ports this bridge currently holds. */
  get openPorts() {
    return [...this.#sessions.keys()];
  }

  sessionOf(port) {
    return this.#sessions.get(port) ?? null;
  }

  /**
   * Ring tail for the agent. `maxLines` from the end, or everything after
   * ring index `since` — the ring index, not `line.at`, is the cursor
   * because burst arrivals can share a timestamp.
   */
  ringTail(port, maxLines, since = 0) {
    const session = this.#sessions.get(port);
    if (session === undefined) return null;
    const ring = session.ring;
    const start = since > 0 ? Math.min(since, ring.length) : Math.max(0, ring.length - maxLines);
    return {
      port: session.name,
      baud: session.baud,
      ...lineOf(session),
      connected: session.ready && !session.dead,
      lines: ring.slice(start, start + maxLines),
      total: ring.length,
      dropped: session.dropped,
    };
  }

  /**
   * Open `port` at `baud`. Answers `{ok:true, snapshot}` or `{ok:false, error}`;
   * the snapshot is what the renderer's first `serial_snapshot` carries.
   *
   * `options.encoding` picks the RX text codec: `utf-8` (default) or `gbk`.
   * Keil and most Chinese MCU tutorials print in GBK, and decoding those bytes
   * as UTF-8 turns every Chinese message into replacement characters — the
   * board's output is correct, the codec was wrong.
   *
   * `options.dataBits` / `stopBits` / `parity` are the wire settings; missing
   * ones default to 8N1 and any value `serialport` would not accept fails the
   * open instead of silently falling back.
   */
  async open(port, baud, options = {}) {
    if (this.#sessions.has(port)) {
      return { ok: false, error: `端口已被本宿主打开：${port}` };
    }
    const rate = Number(baud);
    if (!Number.isInteger(rate) || rate < 300 || rate > 4_000_000) {
      return { ok: false, error: `波特率无效：${baud}` };
    }
    const line = normalizeLineParams(options);
    if (line === null) {
      return { ok: false, error: `线路参数无效：${describeLineParams(options)}` };
    }
    const encoding = normalizeEncoding(options.encoding);
    const session = {
      port: null,
      name: port,
      baud: rate,
      line,
      encoding,
      /** Raw bytes gathered while `encoding` is still `auto`. */
      probe: null,
      ring: [],
      dropped: 0,
      dead: false,
      ready: false,
      pending: [],
      /** Raw bytes (latin1, one byte per char) not yet assigned to a line. */
      rawQueue: [],
      flushTimer: null,
      partial: "",
      rxBytes: 0,
      txBytes: 0,
      /** True while `setLineParams` is replacing this session's port. */
      reconfiguring: false,
      // Streaming decoder: the TextDecoder carries partial multi-byte
      // sequences between chunks, so a character split across reads
      // reassembles. Node ships built-in decoders for utf-8 and gbk.
    };
    // Under `auto` the decoder is provisional until `#autoDetect` decides; it
    // is never used to emit lines before then.
    session.decoder = new TextDecoder(encoding === "gbk" ? "gbk" : "utf-8");

    // False positives only: paths in server / kernel error strings stay ASCII.
    /* eslint-disable-next-line no-irregular-whitespace */
    const result = await this.#openPort(session, line);
    if (!result.ok) return result;
    // The port can fail between its `open` event and this resumption; the
    // session was not published yet, so `#portWentAway` only marked it dead.
    if (session.dead) return { ok: false, error: "串口在打开后立即断开" };
    this.#sessions.set(port, session);
    return { ok: true, snapshot: { open: true, port, baud: rate, ...lineOf(session), encoding: session.encoding, lines: session.ring, dropped: session.dropped } };
  }

  /**
   * Build a port with these line parameters and wait for it to come up.
   *
   * The port's own events route through this session, so the same wiring
   * serves the first open and the re-open `setLineParams` performs. `settle`
   * answers `{ok:true}` — the caller sends the snapshot, which differs between
   * the two paths — or `{ok:false, error}`. Once `ok` answers, a later error /
   * close on this exact port tears the session down and says so over
   * `serial_state`; only the session's current port may do so, so a port the
   * re-open already replaced cannot tear down its successor.
   */
  #openPort(session, line) {
    const port = session.name;
    session.ready = false;
    return new Promise((resolve) => {
      let settled = false;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        resolve(result);
      };
      const readyTimer = setTimeout(() => {
        session.dead = true;
        settle({ ok: false, error: `打开串口超时（${READY_TIMEOUT_MS}ms）` });
        try { sp?.close(); } catch { /* already gone */ }
      }, READY_TIMEOUT_MS);

      let sp;
      try {
        sp = new this.#PortCtor({
          path: port,
          baudRate: session.baud,
          dataBits: line.dataBits,
          stopBits: line.stopBits,
          parity: line.parity,
          autoOpen: false,
        });
      } catch (error) {
        settle({ ok: false, error: `无法创建串口：${error instanceof Error ? error.message : String(error)}` });
        return;
      }
      session.port = sp;

      sp.on("open", () => {
        session.ready = true;
        settle({ ok: true });
      });

      sp.on("error", (error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!settled) {
          session.dead = true;
          clearTimeout(readyTimer);
          settle({ ok: false, error: `打开串口失败：${message}` });
          return;
        }
        this.#portWentAway(session, sp, `串口错误：${message}`);
      });

      sp.on("close", () => {
        if (!settled) {
          session.dead = true;
          clearTimeout(readyTimer);
          settle({ ok: false, error: "串口在打开过程中被关闭" });
          return;
        }
        this.#portWentAway(session, sp, undefined);
      });

      // Binary-safe RX: decode per-chunk with a streaming TextDecoder held in
      // the session, so multi-byte UTF-8 sequences split across reads
      // reassemble (the pump's fatal flaw). Invalid bytes become U+FFFD.
      //
      // Which codec is not the operator's problem to solve: Keil projects and
      // most Chinese MCU tutorials print GBK while everything else prints
      // UTF-8, and picking wrong turns every Chinese line into boxes. Until
      // the session has enough evidence the chunk is buffered raw and BOTH
      // decoders run over it; the one that produces fewer replacement
      // characters wins and is kept for the rest of the session.
      sp.on("data", (chunk) => {
        // A re-open marks the old port dead first, but a queued listener can
        // still fire: only the port this session currently owns may append.
        if (session.dead || sp !== session.port) return;
        session.rxBytes += chunk.length;
        // The raw bytes ride along so HEX view can show what the wire carried:
        // re-encoding decoded text with TextEncoder shows UTF-8 bytes even
        // when the line was GBK, which is not what a logic analyzer saw.
        session.rawQueue.push(chunk.toString("latin1"));
        if (session.encoding === "auto") {
          this.#autoDetect(session, chunk, port);
          this.#sendStats(session);
          return;
        }
        const text = session.decoder.decode(chunk, { stream: true });
        const { lines, rest } = splitLines(text);
        const buffer = session.partial + (lines.length > 0 ? lines.shift() : "");
        session.partial = rest;
        if (buffer.length > 0 || lines.length > 0) {
          this.#acceptLine(session, buffer, lines);
        }
        this.#sendStats(session);
      });

      // The error listener above already answers the failure; this callback
      // must not answer twice (a second answer was silently ignored anyway).
      sp.open(() => {});
    });
  }

  /**
   * Error / close on a port the session had already come up on.
   *
   * Skipped when the session is already gone or the port is no longer the one
   * it owns — the re-open's old port lands here once `setLineParams` has
   * swapped in its successor, and a bogus `open:false` would tear down the
   * session it just replaced. `reconfiguring` covers the moment before the new
   * port replaces `session.port`.
   */
  #portWentAway(session, sp, error) {
    if (session.dead || sp !== session.port) return;
    if (session.reconfiguring) return;
    // Still inside `open()`'s await (not published yet): let the caller answer
    // the failure instead of reporting a session nobody was told about.
    if (this.#sessions.get(session.name) !== session) {
      session.dead = true;
      return;
    }
    this.#teardown(session);
    this.#sessions.delete(session.name);
    this.#writeClosedMirror(session.name);
    this.#send({ type: "serial_state", open: false, port: session.name, baud: session.baud, ...lineOf(session), ...(error === undefined ? {} : { error }) });
  }

  /**
   * Write text (UTF-8) or raw bytes (`hex: true`). Returns false when the
   * port is not ours or the data is empty; the caller surfaces the refusal.
   */
  write(port, data, { hex = false } = {}) {
    const session = this.#sessions.get(port);
    if (session === undefined || !session.ready || session.dead) return false;
    const text = String(data ?? "");
    if (text.length === 0) return false;
    try {
      if (hex) {
        const clean = text.replace(/\s+/g, "");
        if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0) return false;
        const bytes = Buffer.from(clean, "hex");
        if (bytes.length === 0) return false;
        session.port.write(bytes);
        session.txBytes += bytes.length;
      } else {
        const bytes = Buffer.from(text, "utf8");
        session.port.write(bytes);
        session.txBytes += bytes.length;
      }
      this.#sendStats(session);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Toggle a modem line (board reset).
   *
   * `serialport` v13 removed `setDTR`/`setRTS` from the port: modem lines now
   * go through `set()`, which forwards the options to the native binding. The
   * callback form mirrors `update()`; a throw means the driver refused.
   */
  setLine(port, line, value) {
    const session = this.#sessions.get(port);
    if (session === undefined || !session.ready || session.dead) return false;
    if (line !== "dtr" && line !== "rts") return false;
    try {
      session.port.set({ [line]: Boolean(value) }, () => {});
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Switch the RX text codec on a live session. The decoder is replaced (not
   * flushed): a half-received character in the old codec would otherwise
   * poison the first line after the switch.
   */
  /**
   * Switch the RX text codec on a live session. The decoder is replaced (not
   * flushed): a half-received character in the old codec would otherwise
   * poison the first line after the switch.
   */
  setEncoding(port, encoding) {
    const session = this.#sessions.get(port);
    if (session === undefined || !session.ready || session.dead) return false;
    const next = normalizeEncoding(encoding);
    session.encoding = next;
    session.decoder = new TextDecoder(next === "gbk" ? "gbk" : "utf-8");
    session.partial = "";
    // Back to `auto`: throw away the evidence from the previous codec and let
    // the next arrival decide again. Explicit choices keep their buffer.
    session.probe = next === "auto" ? null : session.probe;
    // A codec switch is NOT a new session: the pane must keep its transcript.
    this.#send({ type: "serial_state", open: true, port, baud: session.baud, ...lineOf(session), encoding: next, mode: "reconfigured" });
    return true;
  }

  /** Change baud rate without dropping the line. */
  setBaud(port, baud) {
    const session = this.#sessions.get(port);
    if (session === undefined || !session.ready || session.dead) return false;
    const rate = Number(baud);
    if (!Number.isInteger(rate) || rate < 300 || rate > 4_000_000) return false;
    try {
      session.port.update({ baudRate: rate });
      session.baud = rate;
      // A baud change keeps the session (and its ring) alive — not a new session.
      this.#send({ type: "serial_state", open: true, port, baud: rate, ...lineOf(session), mode: "reconfigured" });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Change data bits / stop bits / parity on a live session.
   *
   * `serialport` cannot reconfigure those three in place (`update()` only
   * takes baudRate), so the port is closed and a new one is opened with the
   * new settings. The SESSION survives: ring, dropped, encoding, byte counters
   * and the held partial belong to the user's transcript, not to the handle.
   * Thus the old port's own `close` must not tear the session down — the
   * `reconfiguring` flag makes `#portWentAway` ignore it — and exactly one
   * `serial_state` with `mode:"reconfigured"` marks the swap.
   *
   * Answers false for an absent / not-ready session or invalid values; true
   * with no event when the values already match. A failed re-open cannot be a
   * silent success (R3): the session is torn down and `open:false` says why.
   */
  async setLineParams(port, params = {}) {
    const session = this.#sessions.get(port);
    if (session === undefined || !session.ready || session.dead || session.reconfiguring) return false;
    const current = session.line;
    // A field the caller does not name keeps its current value; the renderer
    // sends all three, but a partial request must not silently reset 8N1.
    const next = normalizeLineParams({
      dataBits: params.dataBits ?? current.dataBits,
      stopBits: params.stopBits ?? current.stopBits,
      parity: params.parity ?? current.parity,
    });
    if (next === null) return false;
    if (next.dataBits === current.dataBits && next.stopBits === current.stopBits && next.parity === current.parity) {
      return true; // Nothing to re-open; an event here would just be noise.
    }

    const old = session.port;
    session.reconfiguring = true;
    session.ready = false;
    // Close the old handle and WAIT for it: Windows refuses a second open of
    // the same path while the previous handle is still closing. No listener is
    // stripped — `#portWentAway` ignores the old port's own close because
    // `reconfiguring` is set and the port is no longer `session.port`.
    await new Promise((resolve) => {
      try {
        old.close(() => resolve());
      } catch {
        resolve();
      }
      // A wedged driver must not hold the swap forever; force it.
      setTimeout(resolve, 1500).unref();
    });

    // A close() / closeAll() during the swap wins: the session is gone by the
    // time the old handle is, so there is nothing to resurrect.
    if (!this.#sessions.has(port)) {
      session.reconfiguring = false;
      return false;
    }

    const result = await this.#openPort(session, next);
    // `close` / `closeAll` took the session while the new port was coming up;
    // the new handle must not be left open (and no `open:false` is owed — the
    // close already reported the session gone).
    if (!this.#sessions.has(port)) {
      try { session.port?.close(() => {}); } catch { /* already closed */ }
      return false;
    }
    if (!result.ok) {
      session.reconfiguring = false;
      session.dead = true;
      this.#sessions.delete(port);
      this.#writeClosedMirror(port);
      this.#send({ type: "serial_state", open: false, port, baud: session.baud, ...lineOf(session), error: result.error });
      return false;
    }
    session.line = next;
    session.reconfiguring = false;
    this.#writeMirror();
    // `mode: "reconfigured"` is the contract the renderer uses to KEEP its
    // transcript: the port was re-opened, the session was not restarted.
    this.#send({ type: "serial_state", open: true, port, baud: session.baud, ...next, encoding: session.encoding, mode: "reconfigured" });
    return true;
  }

  /** Close one port; resolves once the session is gone. */
  async close(port) {
    const session = this.#sessions.get(port);
    if (session === undefined) return false;
    // Remove it before the awaits below: a `setLineParams` re-open in flight
    // must see the session gone and stop rather than resurrect it.
    if (!session.dead) {
      this.#teardown(session);
    }
    this.#sessions.delete(port);
    await new Promise((resolve) => {
      try {
        session.port.drain(() => {
          session.port.close(() => resolve());
        });
      } catch {
        resolve();
      }
      // A wedged driver must not hold the close forever; force it.
      setTimeout(resolve, 1500).unref();
    });
    try { session.port.close(() => {}); } catch { /* second close is a no-op */ }
    // The mirror must not keep advertising a port nobody holds.
    this.#writeClosedMirror(port);
    this.#send({ type: "serial_state", open: false, port, baud: session.baud, ...lineOf(session) });
    return true;
  }

  /** Shutdown path: every session goes, and the pending tails flush first. */
  closeAll() {
    const ports = [...this.#sessions.keys()];
    return Promise.all(ports.map((port) => this.close(port)));
  }

  /** Halt further RX & flush the held partial. `keep` survives the teardown. */
  #teardown(session) {
    session.dead = true;
    // A held-back partial line is real received data: flush it as a line with
    // a "no newline" marker before the session goes, or the tail disappears
    // from the ring, the mirror and the pane at once.
    if (session.partial.length > 0) {
      const text = session.partial.length > LINE_MAX_CHARS ? session.partial.slice(0, LINE_MAX_CHARS) : session.partial;
      const line = { text, at: Date.now(), level: levelOf(text), tail: true };
      const consumed = this.#takeRaw(session, text.length);
      if (consumed.length > 0) line.raw = consumed;
      session.ring.push(line);
      if (session.ring.length > RING_MAX_LINES) {
        const excess = session.ring.length - RING_MAX_LINES;
        session.ring.splice(0, excess);
        session.dropped += excess;
      }
      session.pending.push(line);
      session.partial = "";
    }
    this.#flushPending(session);
    if (session.flushTimer !== null) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
  }

  /**
   * Accept one complete line (the carried partial) plus any further complete
   * lines from the same chunk. The pending batch flushes on count or debounce.
   *
   * Each line also takes its raw bytes (latin1, one byte per char) from
   * `rawQueue`: the decoded text lost the original encoding, and the HEX view
   * must show what the wire carried. When the queue runs dry (decode
   * reassembly across chunks) the line simply has no `raw`, and the pane
   * falls back to its old behaviour.
   */
  #acceptLine(session, first, rest) {
    const lines = first.length > 0 ? [first, ...rest] : rest;
    for (const raw of lines) {
      const text = raw.length > LINE_MAX_CHARS ? raw.slice(0, LINE_MAX_CHARS) : raw;
      const line = { text, at: Date.now(), level: levelOf(text) };
      if (session.rawQueue.length > 0) {
        // Bytes belonging to this line: everything up to and including the
        // line terminator in the raw queue.
        const consumed = this.#takeRaw(session, text.length + 1);
        if (consumed.length > 0) line.raw = consumed;
      }
      session.ring.push(line);
      if (session.ring.length > RING_MAX_LINES) {
        const excess = session.ring.length - RING_MAX_LINES;
        session.ring.splice(0, excess);
        session.dropped += excess;
      }
      session.pending.push(line);
    }
    if (session.pending.length >= FLUSH_MAX_LINES) {
      this.#flushPending(session);
    } else if (session.flushTimer === null) {
      // Small lines trickle: batch them, but never hold the tail hostage —
      // a 150ms debounce keeps bursts coalesced and stragglers visible.
      session.flushTimer = setTimeout(() => {
        session.flushTimer = null;
        this.#flushPending(session);
      }, FLUSH_DEBOUNCE_MS);
      session.flushTimer.unref?.();
    }
  }

  /**
   * Take `count` characters (≈ bytes, latin1) off the front of `rawQueue`,
   * joining chunk fragments as needed. Returns "" when the queue is empty.
   */
  #takeRaw(session, count) {
    let taken = "";
    while (taken.length < count && session.rawQueue.length > 0) {
      const head = session.rawQueue[0];
      const need = count - taken.length;
      if (head.length <= need) {
        taken += session.rawQueue.shift();
      } else {
        taken += head.slice(0, need);
        session.rawQueue[0] = head.slice(need);
      }
    }
    return taken;
  }

  /**
   * Pick a codec from the bytes actually arriving.
   *
   * Runs both decoders over the same buffer and compares replacement
   * characters. GBK is never "invalid" in the way UTF-8 is — any two-byte
   * pair maps to something — so counting U+FFFD alone would always favour
   * GBK. The tie-breaker is the other direction: text that decodes as UTF-8
   * *validly* is almost certainly UTF-8 (GBK Chinese is full of byte pairs
   * that are invalid UTF-8), so a clean UTF-8 decode wins outright.
   *
   * The decision needs one complete line, or the buffer to grow past a
   * threshold, so a two-byte first chunk cannot decide for the whole session.
   */
  #autoDetect(session, chunk, port) {
    session.probe = Buffer.concat([session.probe ?? Buffer.alloc(0), chunk]);
    const sample = session.probe;
    const hasNewline = sample.includes(0x0a);
    if (!hasNewline && sample.length < AUTO_PROBE_BYTES) return;

    // `fatal` distinguishes "valid UTF-8" from "mostly bytes that happened to
    // map to something"; a throwing decode is the strongest signal there is.
    let utf8Clean = true;
    let utf8Text = "";
    try {
      utf8Text = new TextDecoder("utf-8", { fatal: true }).decode(sample);
    } catch {
      utf8Clean = false;
      utf8Text = new TextDecoder("utf-8").decode(sample);
    }
    const gbkText = new TextDecoder("gbk").decode(sample);

    const utf8Bad = countReplacement(utf8Text);
    const gbkBad = countReplacement(gbkText);
    // Valid UTF-8 (no replacement chars, no throw) is decisive: GBK text that
    // survives as UTF-8 is vanishingly rare, while ASCII-only output is valid
    // either way and both decoders agree on it.
    const choice = utf8Clean && utf8Bad === 0 ? "utf-8" : gbkBad < utf8Bad ? "gbk" : utf8Bad < gbkBad ? "utf-8" : "utf-8";

    session.encoding = choice;
    session.decoder = new TextDecoder(choice === "gbk" ? "gbk" : "utf-8");
    session.probe = null;
    // Tell the pane, so the dropdown stops claiming a codec nobody chose.
    // `mode: "reconfigured"` keeps the pane from treating this as a new
    // session and wiping the transcript (auto-detect fires mid-session).
    this.#send({ type: "serial_state", open: true, port, baud: session.baud, ...lineOf(session), encoding: choice, detected: true, mode: "reconfigured" });

    const text = session.decoder.decode(sample, { stream: true });
    const { lines, rest } = splitLines(text);
    const buffer = session.partial + (lines.length > 0 ? lines.shift() : "");
    session.partial = rest;
    if (buffer.length > 0 || lines.length > 0) {
      this.#acceptLine(session, buffer, lines);
    }
  }

  /** Send the batch out and refresh the agent's ring mirror. */
  #flushPending(session) {
    if (session.flushTimer !== null) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    if (session.pending.length === 0) return;
    const batch = session.pending.splice(0, session.pending.length);
    this.#send({ type: "serial_lines", port: session.name, lines: batch, dropped: session.dropped });
    this.#writeMirror();
  }

  /** RX/TX byte counters for the status bar (XCOM's S:/R: pair). */
  #sendStats(session) {
    this.#send({ type: "serial_stats", port: session.name, rx: session.rxBytes, tx: session.txBytes });
  }

  /**
   * Mirror the whole ring to disk for the MCP side. Atomic via tmp+rename;
   * failures count but never throw — the mirror is a side channel, and the
   * failure surfaces through `mirrorState` instead of a silent success.
   */
  #writeMirror() {
    const file = serialRingPath();
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const ports = [...this.#sessions.values()].map((session) => ({
        port: session.name,
        baud: session.baud,
        dataBits: session.line.dataBits,
        stopBits: session.line.stopBits,
        parity: session.line.parity,
        owner: "panel",
        open: session.ready && !session.dead,
        total: session.ring.length,
        dropped: session.dropped,
        lines: session.ring.slice(-100),
      }));
      const payload = JSON.stringify({ updatedAt: Date.now(), ports }, null, 1);
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, payload, "utf8");
      renameSync(tmp, file);
    } catch {
      this.#mirrorFailures += 1;
    }
  }

  /**
   * Write a closed-session entry for `port` to the mirror. Called on close
   * paths so the agent's `status`/`read` stop reporting a dead port as open —
   * previously the last live frame lingered forever on disk.
   */
  #writeClosedMirror(port) {
    const file = serialRingPath();
    try {
      let payload = { updatedAt: Date.now(), ports: [] };
      try {
        const previous = JSON.parse(readFileSync(file, "utf8"));
        if (previous && Array.isArray(previous.ports)) {
          payload.ports = previous.ports.filter((entry) => entry?.port !== port);
        }
      } catch { /* no previous mirror: nothing to merge */ }
      payload.updatedAt = Date.now();
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 1), "utf8");
      renameSync(tmp, file);
    } catch {
      this.#mirrorFailures += 1;
    }
  }

  /** Mirror health for honesty surfaces: 0 means every write succeeded. */
  get mirrorState() {
    return { failures: this.#mirrorFailures };
  }
}
