import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureSnapshotDir,
  getKbLayout,
  setCurrent,
} from "../../src/corpus/snapshot.js";

const HOST = path.join(import.meta.dirname, "..", "..", "desktop", "host", "host.js");
const REPO_ROOT = path.join(import.meta.dirname, "..", "..");
/**
 * Whether the kernel's probe module has been compiled.
 *
 * The host treats `dist/model/probe.js` as optional so a `dist/` that predates
 * it degrades to a message instead of killing the process. Two test states
 * follow from that, and they are not the same:
 *
 * - `dist/` was never built (a fresh clone): the probe tests cannot run, so
 *   they say so as skipped rather than green.
 * - `dist/` exists but has no `probe.js` while `src/` does: a stale build. The
 *   host's test button would never work in the shipped app, so that fails
 *   loudly instead of skipping.
 */
const PROBE_SOURCE = path.join(REPO_ROOT, "src", "model", "probe.ts");
const DIST_BUILT = existsSync(path.join(REPO_ROOT, "dist", "model", "openai.js"));
const PROBE_BUILT = existsSync(path.join(REPO_ROOT, "dist", "model", "probe.js"));
const PROBE_DIST = path.join(REPO_ROOT, "dist", "model", "probe.js");
/** Same split for the knowledge-base locator that `getKb` imports lazily. */
const KB_MODULE_BUILT = existsSync(path.join(REPO_ROOT, "dist", "server", "kb-locate.js"));
/**
 * Whether the compiled probe already accepts a directly-typed `apiKey`.
 *
 * The host forwards `payload.apiKey` unconditionally — it is the caller side of
 * a contract whose kernel half (`ProviderProbeOptions.apiKey`) lands in
 * `src/model/probe.ts` separately. A `dist/` compiled before that lands drops
 * the option, the probe sends no Authorization header, and the `Bearer <key>`
 * assertion below would fail for a reason that is a pending build, not a
 * regression. Match `options.apiKey` as a property access — `options.apiKeyEnv`
 * contains the same substring and must not count.
 */
const PROBE_FORWARDS_API_KEY = PROBE_BUILT
  && /options\.apiKey(?!\w)/.test(readFileSync(PROBE_DIST, "utf8"));
const PROVIDERS_DIST = path.join(REPO_ROOT, "dist", "config", "providers.js");
/**
 * Whether the compiled providers schema already knows the `apiKey` field.
 *
 * `saveProviders` validates with that schema before writing, so a `dist/` from
 * before the field landed silently drops it — the round-trip test would then
 * wait forever for a `settings` event that can never carry the key. Same
 * pending-build window as `PROBE_FORWARDS_API_KEY`, different module.
 */
const CONFIG_ACCEPTS_API_KEY = DIST_BUILT
  && existsSync(PROVIDERS_DIST)
  && /apiKey:/.test(readFileSync(PROVIDERS_DIST, "utf8"));
const COMPACT_DIST = path.join(REPO_ROOT, "dist", "context", "compact.js");
/**
 * Whether the compiled `compactSession` already understands `force: true`.
 *
 * The host passes `force: true` unconditionally — that is the caller side of a
 * contract whose kernel half (`CompactOptions.force`) lands in
 * `src/context/compact.ts` separately. A `dist/` compiled before it drops the
 * option and keeps returning early below the soft threshold, so a test that
 * asserts "the summary ran anyway" would fail for a reason that is a pending
 * build, not a regression. Same pending-build window as
 * `PROBE_FORWARDS_API_KEY`, different module.
 */
const COMPACT_FORCES = DIST_BUILT
  && existsSync(COMPACT_DIST)
  && /\bforce\b/.test(readFileSync(COMPACT_DIST, "utf8"));
/**
 * Whether `dist/context/breakdown.js` exists.
 *
 * The host imports it inside `compactModules()` on purpose: a `dist/` without
 * it must answer `/compact` with "run npm run build" instead of crashing, so
 * the import's absence is a supported state, not a failure. Tests that need a
 * split in the `state` event skip until the kernel is rebuilt — the same
 * pending-build window, stated rather than silently green.
 */
const BREAKDOWN_BUILT = DIST_BUILT
  && existsSync(path.join(REPO_ROOT, "dist", "context", "breakdown.js"));
/**
 * Whether the first-run seeding module has been compiled.
 *
 * The host imports `dist/corpus/seed.js` lazily and silently skips it when the
 * import fails: a `dist/` from before seeding landed must still boot, and the
 * knowledge base then behaves exactly as it did before. That makes "not built"
 * a supported state rather than a failure, so the two seeding cases skip and
 * say so — a green result here would otherwise claim a behaviour nobody ran.
 */
const SEED_BUILT = existsSync(path.join(REPO_ROOT, "dist", "corpus", "seed.js"))
  && existsSync(path.join(REPO_ROOT, "dist", "corpus", "snapshot.js"));
// 每个用例都要起一个 Node 宿主进程；满负载下会超过 vitest 的 5s 默认超时。
const HOST_TIMEOUT_MS = 30_000;
const tempDirs = [];
const servers = [];

/**
 * A local gateway that answers every completion with 400.
 *
 * A refused connection would be retried with exponential backoff for ~30 s;
 * an HTTP 400 is not retryable, so the run fails immediately. The session log
 * is still written before the model call, which is what the cursor test needs.
 */
async function failingGateway() {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "bad request (test)" } }));
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}/v1`;
}

/**
 * A local gateway that answers `/models` the way an OpenAI-compatible one does.
 *
 * `testProvider` probes this endpoint; the same server also accepts chat
 * completions so a probe that falls back to a completion still gets an answer.
 * Nothing leaves the machine.
 *
 * `requests` records what the gateway actually received (method, path,
 * headers and body): the Authorization header is the only place a key is
 * allowed to appear, so a test that wants to prove the key arrived — and that
 * nothing else did — has to see the wire, not the host's own event.
 */
async function healthyGateway() {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
    });
    if (req.url?.includes("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "flash" }, { id: "pro" }] }));
      return;
    }
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "completions not used by this test" } }));
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

/**
 * An address nothing listens on.
 *
 * Port 1 on loopback is reserved and never bound; the connection is refused
 * immediately, so the failure path is exercised without a test timeout.
 */
function unreachableBaseUrl() {
  return "http://127.0.0.1:1/v1";
}

/**
 * A local gateway that answers one chat completion as an SSE stream.
 *
 * The dedupe test needs the same event to have a chance to arrive twice: a
 * prompt that produces several log events (user, checkpoint, deltas,
 * assistant, usage, status) is what makes the file pump and the in-process
 * channel overlap. A 400 like `tempHome()`'s gateway ends the turn after three
 * events, which is too little to observe a double draw.
 */
async function streamingGateway(text = "你好，串口没输出通常是供电或时钟") {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "flash" }] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const frame = (payload) => `data: ${JSON.stringify(payload)}\n\n`;
      res.write(frame({ choices: [{ delta: { content: text }, finish_reason: null }] }));
      res.write(frame({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      res.write(
        frame({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } }),
      );
      res.end("data: [DONE]\n\n");
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}/v1`;
}

async function tempHome() {
  return tempHomeFor(await failingGateway());
}

/**
 * The same fixture pointed at a caller-supplied gateway.
 *
 * Exists so a case that must inspect the wire can use its own recording server
 * instead of `failingGateway`, which discards the request body.
 */
async function tempHomeFor(baseUrl) {
  const dir = await mkdtemp(path.join(tmpdir(), "eam-host-"));
  tempDirs.push(dir);
  await writeFile(
    path.join(dir, "providers.json"),
    JSON.stringify({
      gw: {
        protocol: "openai-chat-completions",
        baseUrl,
        models: { flash: { contextWindow: 8192, maxOutput: 512 } },
      },
    }),
  );
  return dir;
}

/**
 * Write a saved conversation by hand: one header plus one user event.
 *
 * Creating it through the host would tie its workdir to whichever folder that
 * host booted in. These cases need a session that *records* a different
 * project — which is exactly what a conversation opened from the sidebar is.
 *
 * `extraEvents` appends further log lines after the user event, numbered from
 * seq 1. Compaction reads the log's own events (a long assistant turn to leave
 * a summarizable prefix, a `usage` event to measure), so a test that wants
 * either has to write one; the host is not the only author of a session file.
 */
async function writeSession(home, { id, workdir, model, text = "旧会话", extraEvents = [] }) {
  const dir = path.join(home, "sessions", id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "header.json"),
    JSON.stringify({
      id,
      createdAt: new Date().toISOString(),
      status: "closed",
      ...(workdir === undefined ? {} : { workdir }),
      ...(model === undefined ? {} : { model }),
    }),
    "utf8",
  );
  const lines = [
    JSON.stringify({
      seq: 0,
      ts: new Date().toISOString(),
      type: "user",
      payload: { content: text },
    }),
    ...extraEvents.map((event, index) =>
      JSON.stringify({ seq: index + 1, ts: new Date().toISOString(), ...event }),
    ),
  ];
  await writeFile(path.join(dir, "session.v1.jsonl"), `${lines.join("\n")}\n`, "utf8");
  return dir;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise((resolve) => server.close(resolve)).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/**
 * Run the host as a child process and feed it NDJSON.
 *
 * The host owns stdin and a session runner, so this is the same surface the
 * Electron main process drives — not a re-implementation in the test.
 */
function runHost(home, commands, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOST], {
      cwd: options.cwd ?? path.dirname(HOST),
      env: {
        ...process.env,
        ...(options.env ?? {}),
        HARNESS_HOME: home,
        // `AGENTS_HOME` follows the same rule as `HARNESS_HOME`: a test process
        // must never read the machine's real `~/.agents/skills`. The store
        // refuses to default inside a test runner (D-170's rule, applied to
        // the skill CLI root), so every spawn has to carry one — otherwise the
        // host boots with a `problems` entry instead of an empty library and
        // `saveSkill` answers with an error about a missing test fixture.
        AGENTS_HOME: options.env?.AGENTS_HOME ?? path.join(home, ".agents-fixture"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const events = [];
    let buffer = "";
    let lastCommand;
    const timedOut = () => {
      child.kill();
      // The old message said only which event types had arrived, which does not
      // distinguish "the host never booted" from "it booted and then sat on the
      // command I just sent" — the two need different fixes. Name the last
      // command written, the last three events, and whether the process is
      // still alive, so a timeout row is diagnosable without a rerun.
      const tail = events.slice(-3).map((event) => JSON.stringify(event).slice(0, 300));
      return new Error([
        "host timed out",
        `last command: ${JSON.stringify(lastCommand)}`,
        `last events (${events.length} total): ${tail.join(" | ") || "(none)"}`,
        `process alive: ${child.exitCode === null && child.signalCode === null} (code ${child.exitCode}, signal ${child.signalCode})`,
        `stderr: ${events.filter((event) => event.type === "stderr").map((event) => event.text).join("") || "(none)"}`,
      ].join("\n"));
    };
    const timer = setTimeout(
      () => reject(timedOut()),
      options.timeoutMs ?? 20_000,
    );

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() === "") continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          events.push({ type: "unparsed", line });
        }
      }
      if (options.until !== undefined && options.until(events)) {
        child.stdin.write(`${JSON.stringify({ cmd: "shutdown" })}\n`);
      }
    });
    child.stderr.on("data", (chunk) => {
      events.push({ type: "stderr", text: chunk.toString("utf8") });
    });
    child.on("error", reject);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve(events);
    });

    for (const command of commands) {
      lastCommand = command;
      child.stdin.write(`${JSON.stringify(command)}\n`);
    }
  });
}

describe("desktop host", () => {
  it("握手：hello → state → ready → sessions → commands", async () => {
    const home = await tempHome();
    const events = await runHost(home, [{ cmd: "init", cwd: home }], {
      until: (all) => all.some((event) => event.type === "ready"),
    });
    const types = events.map((event) => event.type);
    expect(types[0]).toBe("hello");
    expect(types).toContain("ready");
    expect(types.indexOf("state")).toBeLessThan(types.indexOf("ready"));
    const state = events.find((event) => event.type === "state");
    expect(state.model).toBe("gw/flash");
    expect(state.models).toHaveLength(1);
    expect(state.mode).toBe("diagnose");
    // 没有会话目录时列表为空，而不是报错。
    const sessions = events.find((event) => event.type === "sessions");
    expect(sessions.sessions).toStrictEqual([]);
    expect(events.find((event) => event.type === "commands")).toStrictEqual({
      type: "commands",
      commands: [
        { name: "clear" },
        { name: "context" },
        { name: "compact" },
        { name: "hook" },
      ],
    });
  }, HOST_TIMEOUT_MS);

  it("listCommands 报四个内置命令，boot 与应答同一份清单", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "listCommands" }],
      {
        until: (all) =>
          all.some((event) => event.type === "ready") &&
          all.filter((event) => event.type === "commands").length >= 2,
      },
    );
    const commands = events.filter((event) => event.type === "commands");
    expect(commands).toHaveLength(2);
    const expected = [{ name: "clear" }, { name: "context" }, { name: "compact" }, { name: "hook" }];
    expect(commands[0].commands).toStrictEqual(expected);
    expect(commands[1].commands).toStrictEqual(expected);
  }, HOST_TIMEOUT_MS);

  it("compact 没有打开的会话时回 warn notice", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "compact" }],
      { until: (all) => all.some((event) => event.type === "notice") },
    );
    const notices = events.filter((event) => event.type === "notice");
    // Nothing ran and nothing was faked: no run_start, no run_end.
    expect(notices).toStrictEqual([{ type: "notice", level: "warn", text: "没有打开的会话" }]);
    expect(events.some((event) => event.type === "run_start")).toBe(false);
    expect(events.some((event) => event.type === "run_end")).toBe(false);
  }, HOST_TIMEOUT_MS);

  /**
   * `/compact` compacts whether or not the soft threshold was reached.
   *
   * The old behaviour answered a small session with "未达阈值，没有压缩" and
   * returned; the operator's button no longer loses to the threshold. This
   * case drives the path a small session now takes all the way to the summary
   * request: `tempHome()`'s gateway answers every completion with 400, so the
   * summary cannot succeed and the kernel's own reason is what must reach the
   * transcript — "未达阈值" must not appear anywhere.
   *
   * Guarded on the build, not on behaviour: the host passes `force: true`
   * unconditionally, and a `dist/` compiled before `CompactOptions.force`
   * landed still returns below the threshold. That is a pending build
   * (`COMPACT_FORCES`), not a regression, so the case skips until the kernel is
   * rebuilt — the same window `PROBE_FORWARDS_API_KEY` documents.
   */
  it.skipIf(!COMPACT_FORCES)("compact 未达阈值也一律压缩，失败时带内核给出的真实原因", async () => {
    const home = await tempHome();
    const sessionId = "sess-forced-compact";
    // Far below the 6553-token threshold (this whole log is ~2000), but with a
    // prefix the kernel can summarize and a tail outside `keepTailRatio`: the
    // forced run then reaches the summary request instead of stopping at
    // "no summarizable content", which is what makes the gateway's refusal the
    // reason the operator sees.
    await writeSession(home, {
      id: sessionId,
      workdir: home,
      text: "STM32 连不上",
      extraEvents: [
        { type: "assistant", payload: { content: "先查供电", toolCalls: [] } },
        { type: "user", payload: { content: "调试日志".repeat(2000) } },
      ],
    });

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: sessionId },
        { cmd: "compact" },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "session_loaded") &&
          all.some((event) => event.type === "run_end"),
      },
    );

    // The removed behaviour must be gone: no notice says the threshold held it
    // back, whatever else the run reported.
    const notices = events.filter((event) => event.type === "notice");
    expect(notices.some((notice) => notice.text.includes("未达阈值"))).toBe(false);

    // It ran as a command: the host held the busy state for its duration.
    expect(events.some((event) => event.type === "run_start")).toBe(true);
    expect(events.some((event) => event.type === "run_end")).toBe(true);

    // The gateway refuses completions with 400, so the summary failed. The
    // warning carries the kernel's reason (`Model API request failed with
    // status 400`), not a host-invented one.
    const warning = notices.find(
      (notice) => notice.level === "warn" && notice.text.includes("压缩"),
    );
    expect(warning).toBeDefined();
    expect(warning.text).toContain("status 400");
    expect(warning.text).not.toContain("未达阈值");
  }, HOST_TIMEOUT_MS);

  /**
   * The split produced for the post-compaction meter is the kernel's own.
   *
   * The summary fails on the 400 gateway, which does not stop the host from
   * re-measuring the log; the split travels on the `state` event and must
   * describe the same message build the total came from: `parts` sums to
   * `used`, and `used`/`window`/`compactAt` match the occupancy and threshold
   * the host reported.
   *
   * Guarded on `BREAKDOWN_BUILT` alone — that is the capability this case
   * needs. `force` is not: the state is sent whether or not the kernel
   * compacted anything, so a `dist/` with `breakdown.js` but without `force`
   * still reaches these assertions.
   */
  it.skipIf(!BREAKDOWN_BUILT)(
    "compact 之后的 state 带上自洽的分类拆分",
    async () => {
      const home = await tempHome();
      const sessionId = "sess-breakdown";
      await writeSession(home, { id: sessionId, workdir: home, text: "短会话" });

      const events = await runHost(
        home,
        [
          { cmd: "init", cwd: home },
          { cmd: "loadSession", id: sessionId },
          { cmd: "compact" },
        ],
        {
          until: (all) =>
            all.some((event) => event.type === "session_loaded") &&
            all.some((event) => event.type === "run_end"),
        },
      );

      // The last state is the one `handleCompact` sends after re-measuring.
      const state = events.filter((event) => event.type === "state").at(-1);
      expect(state).toBeDefined();
      const breakdown = state.contextBreakdown;
      expect(breakdown).toBeTruthy();
      // The configured window is 8192 and the soft ratio 0.8.
      expect(breakdown.window).toBe(8192);
      expect(breakdown.compactAt).toBe(Math.floor(8192 * 0.8));
      // The split describes the same measurement as the occupancy chip.
      expect(breakdown.used).toBe(state.context.tokens);
      expect(breakdown.percent).toBe(state.context.percent);
      // A single user message has one attributable bucket, so the parts must
      // add up to the total they describe — no slice invented, none dropped.
      const sum = breakdown.parts.reduce((total, part) => total + part.tokens, 0);
      expect(sum).toBe(breakdown.used);
      expect(breakdown.parts.every((part) => part.tokens > 0)).toBe(true);
    },
    HOST_TIMEOUT_MS,
  );

  /**
   * `/compact` on a session whose stored choice is a **tier**.
   *
   * `handleCompact` builds its own provider instead of going through
   * `runSession`, so it does not get the kernel's tier folding for free. The
   * adapter refuses anything outside the protocol vocabulary at construction
   * time, which turned "the operator picked Galaxy" into a compaction that
   * could not start at all (`reasoningEffort 非法: "galaxy"`). The host folds
   * the tier with the same `resolveEffortTier` the session uses.
   *
   * Asserted on the request the gateway received, because that is the only
   * place both halves are visible: the tier must not appear on the wire, and
   * the value it maps to must.
   */
  it("compact 用档位选择时按映射折算，不把档位名发给适配器", async () => {
    // A recording gateway: the assertion is about what left the process, and
    // `tempHome()`'s fixture answers 400 without keeping the body.
    const bodies = [];
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        // 2026-11-10：宿主启动后会抓一次 `GET /v1/models`（网关目录）。那是
        // 一个**没有 body** 的请求，记进来会让下面的 `JSON.parse` 炸在一个与
        // 本用例无关的地方。只收真的有 body 的请求。
        if (text !== "") bodies.push(text);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad request (test)" } }));
      });
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const home = await tempHomeFor(`http://127.0.0.1:${port}/v1`);
    const sessionId = "sess-tier-compact";
    // `run.json` holds the tier, the way a click on the slider leaves it.
    await writeFile(
      path.join(home, "run.json"),
      JSON.stringify({ reasoningEffortByModel: { "gw/flash": "galaxy" } }),
      "utf8",
    );
    await writeSession(home, {
      id: sessionId,
      workdir: home,
      model: "gw/flash",
      text: "STM32 连不上",
      extraEvents: [
        { type: "assistant", payload: { content: "先查供电", toolCalls: [] } },
        { type: "user", payload: { content: "调试日志".repeat(2000) } },
      ],
    });

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: sessionId },
        { cmd: "compact" },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "session_loaded") &&
          all.some((event) => event.type === "run_end"),
      },
    );

    const notices = events.filter((event) => event.type === "notice");
    // The adapter's construction-time refusal, if the fold were missing.
    expect(notices.some((notice) => notice.text.includes("reasoningEffort 非法"))).toBe(false);
    // The summary did reach the gateway with the mapped value; the gateway
    // answers 400, which is the kernel's failure to report, not the host's.
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(JSON.parse(body).reasoning_effort).toBe("high");
      // The tier name must not survive to the wire — the kernel's whitelist is
      // unchanged, and `galaxy` on a real gateway is a 400 or a silent no-op.
      expect(body).not.toContain("galaxy");
    }
  }, HOST_TIMEOUT_MS);

  /**
   * A stored `usage` event's split survives into the `state` of a reopened
   * conversation.
   *
   * No dist capability is involved: this is `lastMeasure` reading a log the
   * kernel wrote earlier, which is how a reopened conversation gets its meter
   * back rather than showing nothing. The figures below are hand-written so
   * the assertion can state them exactly; the same run also proves the split
   * is absent before that conversation is opened.
   */
  it("loadSession 把 usage 事件里的分类拆分带到 state", async () => {
    const home = await tempHome();
    const sessionId = "sess-stored-usage";
    const contextBreakdown = {
      used: 3277,
      window: 8192,
      percent: 40,
      compactAt: 6553,
      parts: [
        { key: "systemPrompt", tokens: 512 },
        { key: "messages", tokens: 2765 },
      ],
    };
    await writeSession(home, {
      id: sessionId,
      workdir: home,
      text: "带用量统计的旧会话",
      extraEvents: [
        {
          type: "usage",
          payload: {
            promptTokens: 3200,
            completionTokens: 77,
            context: { tokens: 3277, percent: 40, window: 8192 },
            contextBreakdown,
          },
        },
      ],
    });

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: sessionId },
      ],
      { until: loadedThenState },
    );

    // The boot `state` describes a session nobody has priced yet: whatever the
    // protocol's spelling of "no split" is, the stored one must not appear
    // before the conversation carrying it is opened.
    expect(events[0].type).toBe("hello");
    expect(events.find((event) => event.type === "state").contextBreakdown ?? null).toBeNull();
    // The one `loadSession` sends after the replay carries the stored split.
    const loadedAt = events.findIndex((event) => event.type === "session_loaded");
    const state = events.slice(loadedAt).find((event) => event.type === "state");
    expect(state.context).toStrictEqual({ tokens: 3277, percent: 40, window: 8192 });
    expect(state.contextBreakdown).toStrictEqual(contextBreakdown);
  }, HOST_TIMEOUT_MS);

  it("providers 缺失时仍走完 init 并提示去设置页", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "eam-host-empty-"));
    tempDirs.push(home);
    const events = await runHost(home, [{ cmd: "init", cwd: home }], {
      until: (all) => all.some((event) => event.type === "ready"),
    });
    // Regression: `loadProviders` throwing used to `fatal()` and `return`, so
    // no `state` and no `ready` were ever sent and the window stayed dead —
    // the settings page that would fix the file was unreachable.
    const types = events.map((event) => event.type);
    expect(types).toContain("state");
    expect(types).toContain("ready");
    expect(types).toContain("sessions");
    expect(types).toContain("commands");
    expect(types).toContain("setup_checklist");
    expect(types).toContain("locale");
    // A missing file is "not configured yet", not a corrupt one.
    expect(events.some((event) => event.type === "fatal")).toBe(false);

    const state = events.find((event) => event.type === "state");
    expect(state.model).toBe("");
    expect(state.models).toStrictEqual([]);
    const notice = events.find(
      (event) => event.type === "notice" && event.text.includes("设置"),
    );
    expect(notice).toStrictEqual({
      type: "notice",
      level: "dim",
      text: "尚未配置模型服务，请在设置 → 模型服务中填写",
    });
  }, HOST_TIMEOUT_MS);

  it("providers 文件损坏时发 fatal，但 init 仍然走完", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "eam-host-broken-"));
    tempDirs.push(home);
    await writeFile(path.join(home, "providers.json"), "{ not json", "utf8");
    const events = await runHost(home, [{ cmd: "init", cwd: home }], {
      until: (all) => all.some((event) => event.type === "ready"),
    });
    const fatal = events.find((event) => event.type === "fatal");
    expect(fatal).toBeDefined();
    expect(fatal.message).toContain("providers");
    // The fatal banner tells the user what is wrong; `ready` is what makes the
    // page that fixes it usable.
    expect(events.some((event) => event.type === "ready")).toBe(true);
    expect(events.some((event) => event.type === "state")).toBe(true);
  }, HOST_TIMEOUT_MS);

  it("不支持的命令显式 warn（R3，不静默）", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "gitCommit", message: "x" },
        { cmd: "terminalRun", command: "ls" },
      ],
      { until: (all) => all.filter((event) => event.type === "notice").length >= 2 },
    );
    const notices = events.filter((event) => event.type === "notice");
    expect(notices.map((notice) => notice.text)).toStrictEqual([
      "桌面宿主暂不支持该命令：gitCommit",
      "桌面宿主暂不支持该命令：terminalRun",
    ]);
    expect(notices.every((notice) => notice.level === "warn")).toBe(true);
  }, HOST_TIMEOUT_MS);

  it("setMode 在空闲时重建 runner 并更新 state", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "setMode", mode: "read-only" },
      ],
      {
        until: (all) =>
          all.filter((event) => event.type === "state").some((event) => event.mode === "read-only"),
      },
    );
    const modes = events.filter((event) => event.type === "state").map((event) => event.mode);
    expect(modes).toContain("diagnose");
    expect(modes).toContain("read-only");
  }, HOST_TIMEOUT_MS);

  it("setMode 收到内核以外的预设时忽略", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "setMode", mode: "bypassPermissions" },
        { cmd: "listSessions" },
      ],
      { until: (all) => all.some((event) => event.type === "sessions") },
    );
    // 数 **mode 为内核预设** 的 state，而不是「所有 state 恰好 1 条」：
    // `init` 在模型目录尚未抓取时会延迟补发一条 `state`（host.js 的
    // `refreshCatalog().then(() => send(stateEvent()))`），它与被拒的
    // `setMode` 谁先到没有保证。本地快网关下补发那条常常排在后面、
    // 在本次收集窗口之外，于是这条断言本地绿、CI 慢磁盘上偶发红
    // （2026-12-13 复现：单跑 3/3 绿，全量跑间歇红）。
    const modes = events.filter((event) => event.type === "state").map((event) => event.mode);
    expect(modes).toContain("diagnose");
    expect(modes).not.toContain("bypassPermissions");
  }, HOST_TIMEOUT_MS);

  it("prompt 创建会话、回放事件并以 run_end 收尾（模型不可达）", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "prompt", text: "串口没输出" },
      ],
      {
        until: (all) => all.some((event) => event.type === "run_end"),
        timeoutMs: 30_000,
      },
    );
    const types = events.map((event) => event.type);
    expect(types).toContain("run_start");
    // 提交时 renderer 已经画过用户消息：本轮不再用 session_loaded 重建转录。
    expect(types).not.toContain("session_loaded");
    // 用户事件不单独回显。
    expect(types).not.toContain("assistant_delta");
    // 模型不可达时本轮以 interrupted 事件收尾，并且必须给出 run_end。
    expect(types).toContain("notice");
    expect(types.filter((type) => type === "run_end")).toHaveLength(1);
    expect(events.find((event) => event.type === "state").sessionId).toBe("");

    const sessionsDir = path.join(home, "sessions");
    const dirs = await readdir(sessionsDir);
    expect(dirs).toHaveLength(1);
  }, HOST_TIMEOUT_MS);

  it("进程内事件通道与文件轮询共存时不重复投递同一条事件", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "eam-live-"));
    tempDirs.push(home);
    await writeFile(
      path.join(home, "providers.json"),
      JSON.stringify({
        gw: {
          protocol: "openai-chat-completions",
          baseUrl: await streamingGateway(),
          models: { flash: { contextWindow: 8192, maxOutput: 512 } },
        },
      }),
    );

    const events = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "prompt", text: "串口没输出" }],
      {
        // Wait past the turn, until the file pump has read the finished log
        // and sent its closing `sessions`. That is the point where both paths
        // have carried the same events: shutting down on `run_end` would stop
        // the pump before it could ever deliver a second copy, and the case
        // would pass without exercising anything.
        until: (all) => {
          const end = all.findIndex((event) => event.type === "run_end");
          return end >= 0 && all.slice(end).some((event) => event.type === "sessions");
        },
        timeoutMs: 30_000,
      },
    );

    // 这一轮确实产生了可被两条路径同时看到的流式事件（否则重复不可能发生，
    // 断言就只是空转）。
    const deltas = events.filter((event) => event.type === "assistant_delta");
    expect(deltas.length).toBeGreaterThan(0);
    // 内核把整段回答作为一个 `assistant` 事件写出、同时流式片段已经到达；
    // 协议层补齐的是「没流式过的部分」。同一条片段被两条通道各画一次的话，
    // 屏幕上会看到重复文字。把渲染器会追加的文本合起来，比对完整回答。
    const streamed = deltas.map((event) => event.text).join("");
    expect(streamed).toBe("你好，串口没输出通常是供电或时钟");

    // 每个事件只处理一次：一轮里只有一条 run_end。
    expect(events.filter((event) => event.type === "run_end")).toHaveLength(1);
  }, HOST_TIMEOUT_MS);

  it("prompt 把工作区 cwd 写进会话 header", async () => {
    const home = await tempHome();
    const workspace = await mkdtemp(path.join(tmpdir(), "eam-cwd-"));
    tempDirs.push(workspace);
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "setWorkspace", path: workspace },
        { cmd: "prompt", text: "看下这个工程" },
      ],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    expect(events.some((event) => event.type === "run_end")).toBe(true);

    const [sessionId] = await readdir(path.join(home, "sessions"));
    const header = JSON.parse(
      await readFile(path.join(home, "sessions", sessionId, "header.json"), "utf8"),
    );
    // The kernel records the run's cwd as the session's workdir; if the host
    // did not pass it, the run would have happened in the host's own folder
    // and the sidebar would group the session under the wrong project.
    expect(header.workdir).toBe(await realpath(path.resolve(workspace)));
  }, HOST_TIMEOUT_MS);

  it("loadSession 回放历史消息并设置游标", async () => {
    const home = await tempHome();
    const created = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "prompt", text: "症状" },
      ],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    expect(created.some((event) => event.type === "run_end")).toBe(true);
    const [sessionId] = await readdir(path.join(home, "sessions"));

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: sessionId },
      ],
      { until: (all) => all.some((event) => event.type === "session_loaded") },
    );
    const loaded = events.find((event) => event.type === "session_loaded");
    expect(loaded.messages[0]).toMatchObject({ role: "user", text: "症状" });
    expect(loaded.mode).toBe("diagnose");
  }, HOST_TIMEOUT_MS);

  it("loadSession 容忍日志尾部的半行（崩溃留下的写断点）", async () => {
    const home = await tempHome();
    const created = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "prompt", text: "症状" },
      ],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    expect(created.some((event) => event.type === "run_end")).toBe(true);
    const [sessionId] = await readdir(path.join(home, "sessions"));
    const { appendFile, readFile, writeFile } = await import("node:fs/promises");
    // Reproduce a crash: the header is still `open` and the last line was cut
    // mid-write. A closed session with a partial line is real corruption and
    // must still be refused.
    const headerPath = path.join(home, "sessions", sessionId, "header.json");
    const header = JSON.parse(await readFile(headerPath, "utf8"));
    await writeFile(headerPath, JSON.stringify({ ...header, status: "open" }), "utf8");
    const log = path.join(home, "sessions", sessionId, "session.v1.jsonl");
    await appendFile(log, '{"seq":99,"ts":"t","type":"assistant","payl', "utf8");

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: sessionId },
      ],
      { until: (all) => all.some((event) => event.type === "session_loaded") },
    );
    const loaded = events.find((event) => event.type === "session_loaded");
    expect(loaded).toBeDefined();
    expect(loaded.messages[0]).toMatchObject({ role: "user", text: "症状" });
  }, HOST_TIMEOUT_MS);

  /**
   * True once a `session_loaded` has been followed by a `state`.
   *
   * The `state` that matters is the one `loadSession` emits *after* replaying
   * the transcript; the boot handshake already sent one for the host's own
   * workspace, so "a state exists" would not prove anything.
   */
  function loadedThenState(all) {
    const loadedAt = all.findIndex((event) => event.type === "session_loaded");
    return loadedAt >= 0 && all.slice(loadedAt).some((event) => event.type === "state");
  }

  it("loadSession 把会话记录的工作目录切换为当前工作目录", async () => {
    const home = await tempHome();
    const project = await mkdtemp(path.join(tmpdir(), "eam-open-project-"));
    tempDirs.push(project);
    await writeFile(path.join(project, "main.c"), "int main(void){}\n", "utf8");
    const workdir = path.resolve(project);
    const sessionId = "sess-opened-in-project";
    await writeSession(home, { id: sessionId, workdir, text: "上个项目的问题" });

    const events = await runHost(
      home,
      [
        // The window boots in `home`; the conversation was recorded in `project`.
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: sessionId },
        { cmd: "getTree", path: "." },
        { cmd: "getFile", path: "main.c" },
      ],
      // Queued commands still run before the shutdown line behind them, so the
      // tree/file replies are read below without waiting on them here.
      { until: loadedThenState },
    );

    const loaded = events.find((event) => event.type === "session_loaded");
    expect(loaded.cwd).toBe(workdir);
    // The `state` that follows the replay is what the renderer's topbar obeys.
    const afterLoad = events.slice(events.indexOf(loaded)).filter((event) => event.type === "state");
    expect(afterLoad.at(-1).cwd).toBe(workdir);
    // And it stays that way: no later state falls back to the boot folder.
    expect(events.filter((event) => event.type === "state").at(-1).cwd).toBe(workdir);

    // The connected symptoms: `.` and a relative file name resolve against the
    // conversation's own project, not the folder the window happened to open in.
    const tree = events.find((event) => event.type === "tree");
    expect(tree.nodes.map((node) => node.name)).toContain("main.c");
    const file = events.find((event) => event.type === "file");
    expect(file.file).toStrictEqual({
      path: "main.c",
      content: "int main(void){}\n",
      truncated: false,
      binary: false,
    });
  }, HOST_TIMEOUT_MS);

  it("会话记录的工作目录已不存在时，保留原 cwd 并显式 warn", async () => {
    const home = await tempHome();
    const gone = path.join(home, "deleted-project");
    const sessionId = "sess-workdir-gone";
    await writeSession(home, { id: sessionId, workdir: gone, text: "项目已被删除" });

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: sessionId },
      ],
      { until: loadedThenState },
    );

    // R3: the mismatch is said out loud, with the path that no longer exists.
    const warning = events.find(
      (event) => event.type === "notice" && event.level === "warn" && event.text.includes(gone),
    );
    expect(warning).toBeDefined();
    // The transcript still opens; the record is honest about its own workdir.
    const loaded = events.find((event) => event.type === "session_loaded");
    expect(loaded).toBeDefined();
    expect(loaded.cwd).toBe(gone);
    // But the host does not point itself at a directory that is not there.
    // `init` only path.resolve()s its cwd — it does not expand an 8.3 short
    // temp path (`RUNNER~1`), so the raw resolved value is what it holds.
    expect(events.filter((event) => event.type === "state").at(-1).cwd).toBe(path.resolve(home));
  }, HOST_TIMEOUT_MS);

  it("setModel 只接受 providers.json 里的引用", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "setModel", model: "gw/nope" },
        { cmd: "setModel", model: "gw/flash" },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "notice" && event.text.includes("gw/nope"))
          && all.filter((event) => event.type === "state").length >= 2,
      },
    );
    const notices = events.filter((event) => event.type === "notice");
    expect(notices.map((notice) => notice.text)).toStrictEqual(["模型不在 providers.json 中：gw/nope"]);
    // 合法引用只更新 state，不重建出一个空列表。
    const states = events.filter((event) => event.type === "state");
    expect(states.at(-1).model).toBe("gw/flash");
    expect(states.at(-1).models).toHaveLength(1);
  }, HOST_TIMEOUT_MS);

  it("saveProviders 写盘后可读回，并回带 providerConfig 的 settings", async () => {
    const home = await tempHome();
    const baseUrl = await failingGateway();
    const providers = {
      gw: {
        protocol: "openai-chat-completions",
        baseUrl,
        models: { flash: { contextWindow: 8192, maxOutput: 512 } },
      },
    };
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        {
          cmd: "saveProviders",
          providers: {
            gw: providers.gw,
            backup: {
              protocol: "openai-chat-completions",
              baseUrl,
              models: { slow: { contextWindow: 4096, maxOutput: 256 } },
            },
          },
        },
      ],
      {
        until: (all) =>
          all.some(
            (event) =>
              event.type === "settings"
              && Object.keys(event.settings.providerConfig ?? {}).length === 2,
          ),
      },
    );

    // The file is the contract: a save that only updated memory would be lost
    // on the next boot.
    const onDisk = JSON.parse(await readFile(path.join(home, "providers.json"), "utf8"));
    expect(Object.keys(onDisk)).toStrictEqual(["gw", "backup"]);
    expect(onDisk.backup.models.slow.contextWindow).toBe(4096);

    const settings = events
      .filter((event) => event.type === "settings")
      .find((event) => Object.keys(event.settings.providerConfig ?? {}).length === 2);
    expect(settings.settings.providerConfig).toStrictEqual(onDisk);
    // `providers` stays the picker's flat list: `providerConfig` is the raw
    // object and the two must not collide.
    expect(settings.settings.providers.map((entry) => entry.id)).toStrictEqual(["gw", "backup"]);
    expect(settings.settings.configPaths.providers).toContain("providers.json");

    // The new model reaches the picker without a separate refreshModels.
    const models = events.filter((event) => event.type === "models").at(-1);
    expect(models.models.map((model) => model.id)).toContain("backup/slow");
  }, HOST_TIMEOUT_MS);

  it("saveProviders 收到非法对象时回 warn，磁盘原文件不变", async () => {
    const home = await tempHome();
    const before = await readFile(path.join(home, "providers.json"), "utf8");
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        // `protocol` is required and must be the one the adapter speaks.
        {
          cmd: "saveProviders",
          providers: { gw: { baseUrl: "not-a-url", models: {} } },
        },
        { cmd: "listSessions" },
      ],
      { until: (all) => all.some((event) => event.type === "sessions") },
    );
    const notice = events
      .filter((event) => event.type === "notice" && event.text.includes("模型配置未保存"))
      .at(-1);
    expect(notice).toBeDefined();
    expect(notice.level).toBe("warn");
    // Writing an invalid object over a working file would leave the user with
    // no model at all and no way back through the UI.
    expect(await readFile(path.join(home, "providers.json"), "utf8")).toBe(before);
    // A failed save does not claim success with a fresh settings snapshot.
    expect(
      events.filter((event) => event.type === "settings").length,
    ).toBe(0);
  }, HOST_TIMEOUT_MS);

  it("设置页保存失败带 domain:\"settings\" 与页面名，转录不会只留一条看不见的提示", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        // Four refusals, one per save handler: the dialog is a `showModal()`
        // over the transcript, so the renderer needs the page name to put each
        // sentence beside the form that sent it (OPT-08 / R3).
        { cmd: "saveProviders", providers: { gw: { baseUrl: "not-a-url", models: {} } } },
        { cmd: "savePermissions" },
        { cmd: "saveRunLimits" },
        { cmd: "saveMcpServer" },
        { cmd: "listSessions" },
      ],
      { until: (all) => all.some((event) => event.type === "sessions") },
    );
    const failures = events
      .filter((event) => event.type === "notice" && event.domain === "settings")
      .map((event) => ({ level: event.level, page: event.page, text: event.text }));
    expect(failures).toStrictEqual([
      { level: "warn", page: "connection", text: expect.stringContaining("模型配置未保存") },
      { level: "warn", page: "behavior", text: "缺少 permissions 对象" },
      { level: "warn", page: "behavior", text: "缺少 run 对象" },
      { level: "warn", page: "mcp", text: "缺少 server 对象" },
    ]);
  }, HOST_TIMEOUT_MS);

  it("refreshModels 重读 providers.json 并广播 models", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "refreshModels" },
      ],
      { until: (all) => all.some((event) => event.type === "models") },
    );
    const models = events.find((event) => event.type === "models");
    expect(models.models.map((model) => model.id)).toStrictEqual(["gw/flash"]);
    expect(models.source).toBe("providers.json");
  }, HOST_TIMEOUT_MS);

  it("同一宿主进程内，会话名在首轮结束后就出现（不缓存空标题）", async () => {
    // `runner.start()` 在 `onSession` 就返回，此刻 header 已写、**user 事件还没写**。
    // 宿主紧接着推的 `sessions` 事件读不到标题，旧实现把这个「空」缓存进了
    // `titleCache`；user 事件几毫秒后落盘，缓存却再也不会失效，侧栏一直显示 UUID
    // 直到宿主重启。这里在同一个进程里跑完一轮再要列表，标题必须已经出现。
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "prompt", text: "串口没输出" },
        { cmd: "listSessions" },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "run_end") &&
          all.filter((event) => event.type === "sessions").length >= 3 &&
          all.at(-1)?.type === "sessions",
        timeoutMs: 30_000,
      },
    );
    const rows = events
      .filter((event) => event.type === "sessions")
      .flatMap((event) => event.sessions)
      .filter((row) => row && typeof row.id === "string");
    const row = rows.at(-1);
    expect(row).toBeDefined();
    // 标题取首条 user 事件：不是 id、不是空串。
    expect(row.title).toBe("串口没输出");
    expect(row.summary).toBe("串口没输出");
  }, HOST_TIMEOUT_MS);

  it("searchSessions 按标题命中，不只按 id", async () => {
    const home = await tempHome();
    const created = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "prompt", text: "串口没输出" },
      ],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    expect(created.some((event) => event.type === "run_end")).toBe(true);

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "searchSessions", query: "串口" },
      ],
      { until: (all) => all.some((event) => event.type === "session_matches") },
    );
    const matches = events.find((event) => event.type === "session_matches");
    // Session ids are generated, so id-only matching made this useless.
    expect(matches.sessions).toHaveLength(1);
    expect(matches.sessions[0].title).toBe("串口没输出");
  }, HOST_TIMEOUT_MS);

  it("getSettings 带上 MCP/权限/运行上限，saveMcpServer 写盘后回新快照", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getSettings" },
        {
          cmd: "saveMcpServer",
          server: { name: "probe", command: "node", args: "probe.js --stdio", timeoutMs: 5000 },
        },
      ],
      {
        until: (all) => {
          const settings = all.filter((event) => event.type === "settings");
          // First-run seeding may have already wired the embedded MCP servers
          // (serial/keil/datasheet) before this save; the probe entry has to
          // be present alongside them, not the only row.
          return settings.length >= 2
            && settings.at(-1).settings.mcpServers?.some((entry) => entry.name === "probe");
        },
      },
    );
    const settings = events.filter((event) => event.type === "settings");
    // The first answer has no server yet and names the files it reads.
    expect(settings[0].settings.mcpServers).toStrictEqual([]);
    expect(settings[0].settings.configPaths.mcp).toContain("mcp.json");
    expect(settings[0].settings.permissions.preset).toBe("diagnose");
    expect(settings[0].settings.run.maxTurns).toBeNull();

    const written = settings.at(-1).settings.mcpServers;
    expect(written).toContainEqual({
      name: "probe", command: "node", args: ["probe.js", "--stdio"], timeoutMs: 5000, disabled: false,
    });
    // The file is the source of truth, not host memory: a fresh edit of
    // mcp.json reaches the next settings read.
    const onDisk = JSON.parse(await readFile(path.join(home, "mcp.json"), "utf8"));
    expect(onDisk.mcpServers.probe.command).toBe("node");
  }, HOST_TIMEOUT_MS);

  it("sessionFlags 写入标题，会话列表随之显示", async () => {
    const home = await tempHome();
    const created = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "prompt", text: "串口没输出" }],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    const sessionId = created.find((event) => event.type === "sessions" && event.sessions.length > 0)
      ?.sessions[0]?.id;
    expect(sessionId).toBeDefined();

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "sessionFlags", id: sessionId, title: "UART 无输出", pinned: true },
      ],
      {
        until: (all) =>
          all.some(
            (event) =>
              event.type === "sessions"
              && event.sessions.some((entry) => entry.title === "UART 无输出"),
          ),
      },
    );
    // The `init` handshake also sends a list, and it predates the rename; the
    // last row for the session is the one that carries the new title.
    const row = events
      .filter((event) => event.type === "sessions")
      .flatMap((event) => event.sessions)
      .filter((entry) => entry.id === sessionId)
      .at(-1);
    expect(row.title).toBe("UART 无输出");
    expect(row.pinned).toBe(true);

    const meta = JSON.parse(
      await readFile(path.join(home, "sessions", sessionId, "meta.json"), "utf8"),
    );
    // The kernel's header validator drops unknown fields, so the title has to
    // live beside the session rather than inside header.json.
    expect(meta.title).toBe("UART 无输出");
  }, HOST_TIMEOUT_MS);

  it("exportSession 从已打开的会话日志渲染 Markdown", async () => {
    const home = await tempHome();
    const created = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "prompt", text: "串口没输出" }],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    const sessionId = created
      .filter((event) => event.type === "sessions")
      .flatMap((event) => event.sessions)
      .at(-1)?.id;
    expect(sessionId).toBeDefined();

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: sessionId },
        { cmd: "exportSession" },
      ],
      { until: (all) => all.some((event) => event.type === "export_ready") },
    );
    const ready = events.find((event) => event.type === "export_ready");
    // The title is the first user message; the body comes from the log, not
    // from whatever the renderer happens to have drawn.
    expect(ready.markdown).toContain("# 串口没输出");
    expect(ready.markdown).toContain("## User");
    expect(ready.filename).toBe("串口没输出.md");
  }, HOST_TIMEOUT_MS);

  it("exportSession 在没有打开的会话时回 warn", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "exportSession" }],
      { until: (all) => all.some((event) => event.type === "notice") },
    );
    // 按内容挑而不是取最后一条：首次启动的种子化通知与命令回包没有先后保证。
    const notice = events
      .filter((event) => event.type === "notice" && event.text.includes("没有可导出"))
      .at(-1);
    expect(notice).toBeDefined();
    expect(notice.level).toBe("warn");
    expect(events.some((event) => event.type === "export_ready")).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("loadSession 拒绝非法 id", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: "../escape" },
      ],
      { until: (all) => all.some((event) => event.type === "error") },
    );
    const error = events.find((event) => event.type === "error");
    expect(error.message).toContain("非法的会话 id");
  }, HOST_TIMEOUT_MS);

  it("getUsage 汇总当前会话的 usage 事件", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getUsage" },
      ],
      { until: (all) => all.some((event) => event.type === "usage_summary") },
    );
    expect(events.find((event) => event.type === "usage_summary")).toStrictEqual({
      type: "usage_summary",
      days: 0,
      summary: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    });
  }, HOST_TIMEOUT_MS);

  it("getSetupChecklist 如实报告 providers 状态", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getSetupChecklist" },
      ],
      { until: (all) => all.some((event) => event.type === "setup_checklist") },
    );
    const checklist = events.find((event) => event.type === "setup_checklist");
    expect(checklist.checks.every((check) => check.ok)).toBe(true);
  }, HOST_TIMEOUT_MS);

  it("getTree 在临时目录上返回真实子项，目录在前", async () => {
    const home = await tempHome();
    await mkdir(path.join(home, "sessions"), { recursive: true });
    await mkdir(path.join(home, "src"), { recursive: true });
    await writeFile(path.join(home, "readme.md"), "# hi\n", "utf8");

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        // `.` means "the workspace", which is what the renderer sends on boot
        // and when the files pane opens.
        { cmd: "getTree", path: "." },
      ],
      { until: (all) => all.some((event) => event.type === "tree") },
    );
    const tree = events.find((event) => event.type === "tree");
    expect(tree.truncated).toBe(false);
    const names = tree.nodes.map((node) => node.name);
    expect(names).toContain("src");
    expect(names).toContain("readme.md");
    // Directories first: a flat list buried the folders the operator was
    // drilling into below every file in the folder.
    const types = tree.nodes.map((node) => node.type);
    expect(types.indexOf("file")).toBeGreaterThan(types.lastIndexOf("dir"));
    expect(tree.nodes.find((node) => node.name === "src")).toStrictEqual({
      name: "src",
      path: path.join(await realpath(home), "src"),
      type: "dir",
    });
  }, HOST_TIMEOUT_MS);

  it("getTree 越界时既发 warn 又发 tree 事件（不假装空目录）", async () => {
    const home = await tempHome();
    const outside = await mkdtemp(path.join(tmpdir(), "eam-tree-outside-"));
    tempDirs.push(outside);
    await mkdir(path.join(outside, "secret"), { recursive: true });

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getTree", path: outside },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "notice" && event.text.includes("目录读取失败"))
          && all.some((event) => event.type === "tree"),
      },
    );
    // R3: the notice carries the reason. The empty tree alone would read as
    // "this folder is empty" rather than "this folder was refused".
    //
    // **Pick the notice by its text, not by being first** (2026-11-10, CI).
    // Boot also emits unrelated notices — `seedFirstRun` says "已接入嵌入式
    // 工具" at `dim` when it writes the MCP seeds — and whether that one lands
    // before this one depends on which artifacts exist on the runner. Taking
    // `events.find(type === "notice")` asserted on the *first* notice, so the
    // test passed locally (seeds already present, no notice) and failed in CI
    // (`'dim' to be 'warn'`). The ordering was never the contract.
    const notice = events.find((event) => event.type === "notice" && event.text.includes("目录读取失败"));
    expect(notice, "找不到「目录读取失败」那条 notice").toBeDefined();
    expect(notice.level).toBe("warn");
    const tree = events.find((event) => event.type === "tree");
    // The empty tree is still required: the renderer parks `pendingTreeTarget`
    // until one arrives, so the expanded node would spin forever without it.
    expect(tree.nodes).toStrictEqual([]);
    expect(
      events.some((event) => event.type === "tree" && event.nodes.length > 0),
    ).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("setWorkspace 登记目录后 getTree 能列出它", async () => {
    const home = await tempHome();
    const workspace = await mkdtemp(path.join(tmpdir(), "eam-workspace-"));
    tempDirs.push(workspace);
    await mkdir(path.join(workspace, "drivers"), { recursive: true });
    await writeFile(path.join(workspace, "main.c"), "int main(void){}\n", "utf8");

    // Before registration the folder is not browsable.
    const before = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getTree", path: workspace },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "notice" && event.text.includes("目录读取失败")),
      },
    );
    expect(before.find((event) => event.type === "tree").nodes).toStrictEqual([]);

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "setWorkspace", path: workspace },
        { cmd: "getTree", path: workspace },
      ],
      {
        until: (all) => all.some((event) => event.type === "tree" && event.nodes.length > 0),
      },
    );
    const state = events.filter((event) => event.type === "state").at(-1);
    // The registered folder is also where the next session runs: the workspace
    // and the cwd must not be two different places.
    expect(state.cwd).toBe(await realpath(path.resolve(workspace)));

    const tree = events.filter((event) => event.type === "tree").at(-1);
    expect(tree.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "drivers", type: "dir" }),
        expect.objectContaining({ name: "main.c", type: "file" }),
      ]),
    );
  }, HOST_TIMEOUT_MS);

  it("setWorkspace 对不存在的目录回 warn 且不改 cwd", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "setWorkspace", path: path.join(home, "no-such-folder") },
        { cmd: "listSessions" },
      ],
      { until: (all) => all.some((event) => event.type === "sessions") },
    );
    const notice = events
      .filter((event) => event.type === "notice" && event.text.includes("工作区切换失败"))
      .at(-1);
    expect(notice).toBeDefined();
    expect(notice.level).toBe("warn");
    // A refused switch must not move the topbar — asserted on every state
    // rather than on "exactly one state": `init` may deliver a delayed
    // follow-up `state` once the model catalog resolves (host.js
    // `refreshCatalog().then(() => send(stateEvent()))`), and its arrival
    // time relative to the refused command is not fixed. Counting states
    // made this case local-green and CI-flaky (2026-12-13).
    const states = events.filter((event) => event.type === "state");
    expect(states.length).toBeGreaterThan(0);
    for (const state of states) {
      expect(state.cwd).toBe(path.resolve(home)); // `init` does not expand short paths
    }
  }, HOST_TIMEOUT_MS);

  it("listSessions 的 includeArchived:false 过滤掉归档会话", async () => {
    const home = await tempHome();
    const created = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "prompt", text: "串口没输出" }],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    const sessionId = created
      .filter((event) => event.type === "sessions")
      .flatMap((event) => event.sessions)
      .at(-1)?.id;
    expect(sessionId).toBeDefined();

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "sessionFlags", id: sessionId, archived: true },
        { cmd: "listSessions", includeArchived: false },
        { cmd: "listSessions", includeArchived: true },
      ],
      {
        until: (all) =>
          all.filter((event) => event.type === "sessions").length >= 4
          && all.filter((event) => event.type === "sessions").at(-1).sessions.length === 1,
      },
    );
    const lists = events.filter((event) => event.type === "sessions");
    // The boot list predates the archive, so the row is still in it.
    expect(lists[0].sessions).toHaveLength(1);
    // The push after `sessionFlags` reuses the default filter, so the row it
    // just archived is gone: otherwise the archive button looks inert.
    expect(lists[1].sessions).toStrictEqual([]);
    expect(lists[1].total).toBe(0);
    expect(lists[2].sessions).toStrictEqual([]);
    // Asking for archived rows brings the session back.
    expect(lists.at(-1).sessions).toHaveLength(1);
    expect(lists.at(-1).sessions[0].archived).toBe(true);
    expect(lists.at(-1).total).toBe(1);
  }, HOST_TIMEOUT_MS);

  it("archiveSessions 归档指定 id，默认列表清空、includeArchived 仍能看到", async () => {
    const home = await tempHome();
    await writeSession(home, { id: "sess-a", workdir: home, text: "a" });
    await writeSession(home, { id: "sess-b", workdir: home, text: "b" });
    // A session in another workspace must not be touched: the renderer sends
    // the ids of one group, and the host must act on exactly those.
    await writeSession(home, { id: "sess-other", workdir: path.join(home, "other"), text: "c" });

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "archiveSessions", ids: ["sess-a", "sess-b"] },
        { cmd: "listSessions", includeArchived: false },
        { cmd: "listSessions", includeArchived: true },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "sessions_archived")
          && all.filter((event) => event.type === "sessions").at(-1)?.sessions.length === 3,
      },
    );

    const result = events.find((event) => event.type === "sessions_archived");
    expect(result).toStrictEqual({ type: "sessions_archived", archived: 2, failed: [] });

    const lists = events.filter((event) => event.type === "sessions");
    // Boot list: all three rows.
    expect(lists[0].sessions).toHaveLength(3);
    // Push after the archive (default filter): only the untouched session.
    const afterPush = lists[1];
    expect(afterPush.sessions.map((session) => session.id)).toStrictEqual(["sess-other"]);
    // The explicit non-archived query agrees with the push.
    expect(afterPush.sessions).toHaveLength(1);
    // Asked for archived rows: all three, with the two flagged.
    const withArchived = lists.at(-1);
    expect(withArchived.sessions).toHaveLength(3);
    expect(
      withArchived.sessions
        .filter((session) => session.archived)
        .map((session) => session.id)
        .sort(),
    ).toStrictEqual(["sess-a", "sess-b"]);

    // Nothing was deleted: every session directory is still on disk.
    expect((await readdir(path.join(home, "sessions"))).sort()).toStrictEqual([
      "sess-a",
      "sess-b",
      "sess-other",
    ]);
  }, HOST_TIMEOUT_MS);

  it("archiveSessions 部分失败时报告失败清单，其余照常归档", async () => {
    const home = await tempHome();
    await writeSession(home, { id: "sess-ok", workdir: home, text: "ok" });
    // A directory that passes the id check but has no readable header: its
    // meta write fails after `readSessionHeader`, so it stands in for an
    // unwritable/vanished session without needing a read-only filesystem.
    const broken = path.join(home, "sessions", "sess-broken");
    await mkdir(broken, { recursive: true });

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "archiveSessions", ids: ["sess-ok", "sess-broken"] },
      ],
      { until: (all) => all.some((event) => event.type === "sessions_archived") },
    );

    const result = events.find((event) => event.type === "sessions_archived");
    expect(result.archived).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].id).toBe("sess-broken");
    expect(result.failed[0].reason).not.toBe("");
    // The session that could be archived really is archived.
    const list = events.filter((event) => event.type === "sessions").at(-1);
    expect(list.sessions.some((session) => session.id === "sess-ok")).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("archiveSessions 拒绝非法 id 并如实报告", async () => {
    const home = await tempHome();
    await writeSession(home, { id: "sess-ok", workdir: home, text: "ok" });

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "archiveSessions", ids: ["sess-ok", "../escape"] },
      ],
      { until: (all) => all.some((event) => event.type === "sessions_archived") },
    );

    const result = events.find((event) => event.type === "sessions_archived");
    expect(result.archived).toBe(1);
    expect(result.failed).toStrictEqual([{ id: "../escape", reason: "非法的会话 id" }]);
  }, HOST_TIMEOUT_MS);

  it("loadSession 打开已消失的会话报「不存在」而不是「header 无效」", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: "sess-gone" },
      ],
      { until: (all) => all.some((event) => event.type === "notice") },
    );

    const notices = events.filter((event) => event.type === "notice");
    // The boot handshake emits none on a healthy home, so the last one is the
    // answer to `loadSession`.
    const notice = notices.at(-1);
    expect(notice.level).toBe("warn");
    expect(notice.text).toContain("会话不存在");
    // The bug was the wording, so the wording is what this asserts: the
    // message must not claim the header is invalid (the file is gone, not
    // corrupt).
    expect(notice.text).not.toContain("损坏");
    expect(notice.text).not.toContain("Invalid session header");
    // It is a notice, not a run failure: the window must not flip to 错误.
    expect(events.some((event) => event.type === "error")).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("loadSession 打开 header 损坏的会话报损坏码，且不是「不存在」", async () => {
    const home = await tempHome();
    const dir = path.join(home, "sessions", "sess-bad");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "header.json"), "{not json", "utf8");
    await writeFile(path.join(dir, "session.v1.jsonl"), "", "utf8");

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "loadSession", id: "sess-bad" },
      ],
      { until: (all) => all.some((event) => event.type === "notice") },
    );

    const notice = events.filter((event) => event.type === "notice").at(-1);
    expect(notice.level).toBe("warn");
    expect(notice.text).toContain("invalid_header");
    expect(notice.text).not.toContain("会话不存在");
    expect(events.some((event) => event.type === "error")).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("listSessions 的 limit 只返回一页，total 是过滤后的全量", async () => {
    const home = await tempHome();
    // Two sessions: each prompt that creates one writes another directory.
    const created = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "prompt", text: "第一" }],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    expect(created.some((event) => event.type === "run_end")).toBe(true);
    await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "newSession" }, { cmd: "prompt", text: "第二" }],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    const dirs = await readdir(path.join(home, "sessions"));
    expect(dirs).toHaveLength(2);

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "listSessions", limit: 1 },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "sessions" && event.limit === 1 && event.total === 2),
      },
    );
    const page = events.find((event) => event.type === "sessions" && event.limit === 1);
    expect(page.sessions).toHaveLength(1);
    // total/all describe the filtered set, not the page: that is what the
    // sidebar's "load more" row counts down.
    expect(page.total).toBe(2);
    expect(page.all).toBe(2);
    // Paging is stable: the first page is the newest session.
    const ids = dirs.map((id) => path.join(home, "sessions", id));
    expect(ids).toContain(path.join(home, "sessions", page.sessions[0].id));
  }, HOST_TIMEOUT_MS);

  it("listSessions 的 cwd 过滤归一化大小写与分隔符", async () => {
    const home = await tempHome();
    const created = await runHost(
      home,
      [{ cmd: "init", cwd: home }, { cmd: "prompt", text: "症状" }],
      { until: (all) => all.some((event) => event.type === "run_end"), timeoutMs: 30_000 },
    );
    expect(created.some((event) => event.type === "run_end")).toBe(true);

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        // A different folder matches nothing; the session's own workdir matches.
        { cmd: "listSessions", cwd: path.join(home, "nope") },
        { cmd: "listSessions", cwd: home.replace(/\\/g, "/").toUpperCase() },
      ],
      {
        until: (all) => all.filter((event) => event.type === "sessions").length >= 3,
      },
    );
    const lists = events.filter((event) => event.type === "sessions");
    // Boot list, then the empty one, then the match.
    expect(lists[1].sessions).toStrictEqual([]);
    expect(lists[1].total).toBe(0);
    expect(lists[2].sessions).toHaveLength(1);
    expect(lists[2].total).toBe(1);
  }, HOST_TIMEOUT_MS);

  it("getFile 读工作目录内的文本，越界与二进制分别被拒/标出", async () => {
    const home = await tempHome();
    const outside = await mkdtemp(path.join(tmpdir(), "eam-outside-"));
    tempDirs.push(outside);
    await writeFile(path.join(outside, "secret.txt"), "outside", "utf8");
    await writeFile(path.join(home, "note.txt"), "寄存器 0x10 = 0", "utf8");
    // A NUL byte in the first 8 KiB marks the file as binary.
    await writeFile(path.join(home, "firmware.bin"), Buffer.from([0x7f, 0x45, 0x4c, 0x00, 0x01]));

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getFile", path: "note.txt" },
        { cmd: "getFile", path: path.join(outside, "secret.txt") },
        { cmd: "getFile", path: "firmware.bin" },
        { cmd: "getFile", path: "" },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "file" && event.file.path === "firmware.bin")
          && all.some((event) => event.type === "notice")
          && all.some((event) => event.type === "error"),
      },
    );
    const file = events.find((event) => event.type === "file");
    expect(file.file).toStrictEqual({
      path: "note.txt",
      content: "寄存器 0x10 = 0",
      truncated: false,
      binary: false,
    });

    const notices = events.filter((event) => event.type === "notice");
    const escape = notices.find((notice) => notice.text.includes("不在工作目录内"));
    expect(escape).toBeDefined();
    expect(escape.level).toBe("warn");
    // The escaped file is never read: no `file` event names it.
    const escaped = path.join(outside, "secret.txt");
    expect(events.filter((event) => event.type === "file" && event.file.path === escaped)).toHaveLength(0);
    expect(events.filter((event) => event.type === "file").map((event) => event.file.path)).toStrictEqual([
      "note.txt",
      "firmware.bin",
    ]);

    const binary = events.find(
      (event) => event.type === "file" && event.file.path === "firmware.bin",
    );
    expect(binary.file).toMatchObject({ content: "", binary: true });

    expect(events.find((event) => event.type === "error").message).toContain("文件路径");
  }, HOST_TIMEOUT_MS);

  it("getFile 对目录回 notice 而不是当作文件", async () => {
    const home = await tempHome();
    await mkdir(path.join(home, "sessions"), { recursive: true });
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getFile", path: "sessions" },
      ],
      { until: (all) => all.some((event) => event.type === "notice") },
    );
    const notice = events.filter((event) => event.type === "notice").at(-1);
    expect(notice.level).toBe("warn");
    expect(notice.text).toContain("不是普通文件");
    expect(events.some((event) => event.type === "file")).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("已构建过的 dist 里不能缺少 probe.js（陈旧构建）", () => {
    // A `dist/` that predates `src/model/probe.ts` answers every probe with
    // "not compiled" while the source says otherwise. A fresh clone has no
    // `dist/` at all and is not this case; this one is a build that must be
    // re-run, so it fails loudly instead of quietly skipping.
    const stale = DIST_BUILT && existsSync(PROBE_SOURCE) && !PROBE_BUILT;
    expect(stale).toBe(false);
  }, HOST_TIMEOUT_MS);

  it.skipIf(!PROBE_BUILT)("testProvider 打到本地假网关，回 provider_test 且带模型列表", async () => {
    const home = await tempHome();
    const { baseUrl } = await healthyGateway();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "testProvider", baseUrl, model: "flash" },
      ],
      {
        until: (all) => all.some((event) => event.type === "provider_test"),
        timeoutMs: 30_000,
      },
    );
    const event = events.find((entry) => entry.type === "provider_test");
    expect(event).toBeDefined();
    expect(event.ok).toBe(true);
    // The address the operator typed is what the settings page matches on.
    expect(event.baseUrl).toBe(baseUrl);
    expect(event.models).toContain("flash");
    expect(event.models).toContain("pro");
    expect(typeof event.latencyMs).toBe("number");
  }, HOST_TIMEOUT_MS);

  it.skipIf(!PROBE_FORWARDS_API_KEY)("testProvider 把 apiKey 送进 Authorization 头，事件里不回显", async () => {
    const key = "sk-host-probe-0123456789abcdef";
    const home = await tempHome();
    const { baseUrl, requests } = await healthyGateway();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "testProvider", baseUrl, apiKey: key },
      ],
      {
        until: (all) => all.some((event) => event.type === "provider_test"),
        timeoutMs: 30_000,
      },
    );

    // The wire is the evidence: the fake gateway has to have received exactly
    // this header, or the key never left the host.
    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0].headers.authorization).toBe(`Bearer ${key}`);

    const event = events.find((entry) => entry.type === "provider_test");
    expect(event.ok).toBe(true);
    expect(event.baseUrl).toBe(baseUrl);
    // Write-only: no event, on any path, carries the key back.
    expect(JSON.stringify(events)).not.toContain(key);
  }, HOST_TIMEOUT_MS);

  it.skipIf(!PROBE_FORWARDS_API_KEY)("apiKey 被网关拒绝时，失败原因里没有密钥原文", async () => {
    // A 401 on a directly-typed key is the case where a careless error path
    // would echo the credential into the event stream; the host must report
    // the reason without it.
    const key = "sk-rejected-0123456789abcdef";
    const rejected = createServer((req, res) => {
      req.resume();
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    });
    servers.push(rejected);
    await new Promise((resolve) => rejected.listen(0, "127.0.0.1", resolve));
    const { port } = rejected.address();
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "testProvider", baseUrl, apiKey: key },
      ],
      {
        until: (all) => all.some((event) => event.type === "provider_test"),
        timeoutMs: 30_000,
      },
    );

    const event = events.find((entry) => entry.type === "provider_test");
    expect(event.ok).toBe(false);
    expect(event.code).toBe("unauthorized");
    expect(typeof event.error).toBe("string");
    expect(event.error).toContain("401");
    expect(JSON.stringify(events)).not.toContain(key);
  }, HOST_TIMEOUT_MS);

  it.skipIf(!CONFIG_ACCEPTS_API_KEY)("apiKey 保存在 providers.json 时，saveProviders 读回与 settings 都原样带上", async () => {
    // The key is part of the file, not a side channel: the settings page saves
    // it with `saveProviders` and must read it back from `providerConfig`, or
    // the operator retypes a key the app already has. This does not probe.
    const key = "sk-file-backed-0123456789";
    const home = await tempHome();
    const baseUrl = await failingGateway();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        {
          cmd: "saveProviders",
          providers: {
            gw: {
              protocol: "openai-chat-completions",
              baseUrl,
              apiKey: key,
              models: { flash: { contextWindow: 8192, maxOutput: 512 } },
            },
          },
        },
      ],
      {
        until: (all) =>
          all.some(
            (event) =>
              event.type === "settings"
              && event.settings?.providerConfig?.gw?.apiKey === key,
          ),
      },
    );

    const onDisk = JSON.parse(await readFile(path.join(home, "providers.json"), "utf8"));
    expect(onDisk.gw.apiKey).toBe(key);
    const settings = events.find(
      (event) => event.type === "settings" && event.settings?.providerConfig?.gw?.apiKey === key,
    );
    expect(settings).toBeDefined();
    // The picker's flat list stays flat: it carries the address, not the key.
    expect(settings.settings.providers).toStrictEqual([{ id: "gw", baseUrl }]);
  }, HOST_TIMEOUT_MS);

  it.skipIf(!PROBE_BUILT)("testProvider 指向不可达地址时回 ok:false 且 error 非空", async () => {
    const home = await tempHome();
    const baseUrl = unreachableBaseUrl();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "testProvider", baseUrl },
      ],
      {
        until: (all) => all.some((event) => event.type === "provider_test"),
        timeoutMs: 30_000,
      },
    );
    const event = events.find((entry) => entry.type === "provider_test");
    expect(event).toBeDefined();
    // A refused connection is not a working gateway; claiming `ok` without a
    // probe would put a green card on a dead address (R3).
    expect(event.ok).toBe(false);
    expect(event.baseUrl).toBe(baseUrl);
    expect(typeof event.error).toBe("string");
    expect(event.error.trim()).not.toBe("");
    // And the failure has to be the gateway's, not "the probe was never
    // compiled": the degraded answer is a different fact, and letting it stand
    // in here would leave this test green with no probe implemented at all.
    expect(event.error).not.toContain("未编译");
    expect(event.models).toBeUndefined();
  }, HOST_TIMEOUT_MS);

  it.runIf(!PROBE_BUILT)("probe 未编译时回 ok:false 并说明先 npm run build", async () => {
    // The degraded path is a supported state during the window where the host
    // ships ahead of the kernel: the rest of the host keeps working and the
    // one command that cannot run says why, instead of killing the process at
    // import time.
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "testProvider", baseUrl: "http://127.0.0.1:1/v1" },
      ],
      {
        until: (all) => all.some((event) => event.type === "provider_test"),
        timeoutMs: 30_000,
      },
    );
    const event = events.find((entry) => entry.type === "provider_test");
    expect(event).toMatchObject({
      type: "provider_test",
      ok: false,
      baseUrl: "http://127.0.0.1:1/v1",
    });
    expect(event.error).toContain("npm run build");
    // The handshake still completed: a missing optional module is not fatal.
    expect(events.some((entry) => entry.type === "ready")).toBe(true);
  }, HOST_TIMEOUT_MS);

  it("testProvider 缺少 baseUrl 时回 ok:false，不去探测", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "testProvider", baseUrl: "" },
      ],
      {
        until: (all) => all.some((event) => event.type === "provider_test"),
        timeoutMs: 30_000,
      },
    );
    const event = events.find((entry) => entry.type === "provider_test");
    expect(event.ok).toBe(false);
    expect(event.baseUrl).toBe("");
    expect(event.error).toContain("baseUrl");
  }, HOST_TIMEOUT_MS);

  // 这里原本有两条产物用例（getArtifacts 空列表 / 列出并读取产物）。
  // 2026-11-09 `getArtifacts` / `getArtifact` / `revealArtifact` 三个 handler
  // 随产物面板一起删除，用例没有可调用的对象。

  it("setEffort 对未声明支持的模型回 warn 且不发 state", async () => {
    // `tempHome` 的模型没有声明 supportsReasoning；这仍必须是一条拒绝，
    // 因为请求确实不会携带该参数。接受与持久化的路径见 effort-host.test.js。
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "setEffort", effort: "high" },
        // A later command marks the end of the queue: `state` would have been
        // sent before it if `setEffort` had claimed to apply.
        { cmd: "listSessions" },
      ],
      { until: (all) => all.some((event) => event.type === "sessions") },
    );
    // 按内容挑，不取"最后一条"：首次启动的种子化也会发一条 dim notice
    // （「已接入嵌入式工具：…」），它与 setEffort 无先后保证——在 CI 上
    // 磁盘更慢，它就落在 warn 之后，取 `.at(-1)` 会误判成 dim（实测）。
    const notice = events
      .filter((event) => event.type === "notice" && event.text.includes("supportsReasoning"))
      .at(-1);
    expect(notice).toBeDefined();
    expect(notice.level).toBe("warn");
    // 拒绝必须点名模型与原因，用户才知道去 providers.json 改哪一行（R3）。
    expect(notice.text).toContain("gw/flash");
    expect(notice.text).toContain("supportsReasoning");
    // 断言的是「没有一个 state 声称 high 生效」，而不是「state 恰好 1 条」：
    // `init` 在模型目录抓取完成后会延迟补发一条 state，它与 setEffort 的
    // 先后没有保证（2026-12-13 复现：单跑 3/3 绿，全量跑间歇红）。
    for (const state of events.filter((event) => event.type === "state")) {
      expect(state.effort).not.toBe("high");
    }
  }, HOST_TIMEOUT_MS);

  it("saveSettings 只接受 locale，其他字段回 warn", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "saveSettings", settings: { locale: "en" } },
        { cmd: "saveSettings", settings: { theme: "dark" } },
        { cmd: "listSessions" },
      ],
      { until: (all) => all.some((event) => event.type === "sessions") },
    );
    const locale = events.filter((event) => event.type === "locale").at(-1);
    expect(locale).toStrictEqual({ type: "locale", locale: "en" });
    // The language switch also refreshes state so the chrome follows it.
    expect(events.filter((event) => event.type === "state").at(-1).locale).toBe("en");

    const notice = events.filter((event) => event.type === "notice").at(-1);
    expect(notice.level).toBe("warn");
    expect(notice.text).toContain("该设置没有后端");
    expect(notice.text).toContain("theme");
  }, HOST_TIMEOUT_MS);

  /**
   * Whether the locator this test is about has been compiled.
   *
   * `getKb` imports `dist/server/kb-locate.js` lazily for exactly this reason:
   * a `dist/` from before the locator landed still boots, and the command says
   * "not built" instead. Both states are asserted, so neither can pass as the
   * other — same split as the probe tests above.
   */
  it.runIf(KB_MODULE_BUILT)("getKb 按 KB_ROOT 报告根与树，失败不崩宿主", async () => {
    const home = await tempHome();
    const kbRoot = await mkdtemp(path.join(tmpdir(), "eam-host-kb-"));
    tempDirs.push(kbRoot);
    await mkdir(path.join(kbRoot, "protocols"), { recursive: true });
    await writeFile(path.join(kbRoot, "protocols", "uart.md"), "# uart\n");
    await writeFile(path.join(kbRoot, "top.md"), "# top\n");
    await writeFile(path.join(kbRoot, "index.yaml"), "entries: []\n");

    const events = await runHost(home, [{ cmd: "init", cwd: home }, { cmd: "getKb" }], {
      env: { KB_ROOT: kbRoot },
      until: (all) => all.some((event) => event.type === "kb"),
    });
    const event = events.find((entry) => entry.type === "kb");
    expect(event.kb).toMatchObject({
      root: path.resolve(kbRoot),
      source: "env",
      fileCount: 2,
      indexPresent: true,
      truncated: false,
    });
    expect(event.kb.error).toBeUndefined();
    expect(event.kb.tree.map((node) => [node.name, node.kind])).toStrictEqual([
      ["protocols", "dir"],
      ["index.yaml", "file"],
      ["top.md", "file"],
    ]);
  }, HOST_TIMEOUT_MS);

  it.runIf(KB_MODULE_BUILT)("getKb 的根不存在时保留候选并说明，而不是回空知识库", async () => {
    const home = await tempHome();
    // `tmpdir()` may hand back the 8.3 short form on Windows (`RUNNER~1`); the
    // leaf does not exist, so canonicalise the *base* and append the name.
    const missing = path.join(await realpath(tmpdir()), `eam-host-kb-missing-${Date.now()}`);
    const events = await runHost(home, [{ cmd: "init", cwd: home }, { cmd: "getKb" }], {
      env: { KB_ROOT: missing },
      until: (all) => all.some((event) => event.type === "kb"),
    });
    const event = events.find((entry) => entry.type === "kb");
    expect(event.kb.root).toBe(path.resolve(missing));  // `missing` is already canonical
    expect(event.kb.source).toBe("env");
    expect(event.kb.note).toContain("目录不存在");
    expect(event.kb.tree).toStrictEqual([]);
    expect(events.some((entry) => entry.type === "ready")).toBe(true);
  }, HOST_TIMEOUT_MS);

  it.runIf(!KB_MODULE_BUILT)("kb 未编译时 getKb 说明先 build，宿主照常握手", async () => {
    const home = await tempHome();
    const events = await runHost(home, [{ cmd: "init", cwd: home }, { cmd: "getKb" }], {
      until: (all) => all.some((event) => event.type === "kb"),
    });
    const notice = events.find(
      (entry) => entry.type === "notice" && entry.text.includes("知识库不可用"),
    );
    expect(notice.level).toBe("warn");
    expect(notice.text).toContain("npm run build");
    const event = events.find((entry) => entry.type === "kb");
    expect(event.kb).toMatchObject({ root: "", source: "none", tree: [] });
    expect(events.some((entry) => entry.type === "ready")).toBe(true);
  }, HOST_TIMEOUT_MS);

  /**
   * First-run seeding, end to end through the real host process.
   *
   * A checkout has no `resources/corpus/`, so the corpus half answers
   * `no_bundled_corpus` and leaves `~/.embedded/kb` absent — asserted first,
   * because "seeded a corpus into the developer's home" is the failure mode
   * that would be invisible until an OTA check started reporting odd versions.
   *
   * The MCP half is the one that must run in development: given a `current`
   * that OTA (or a previous install) put there, the host writes the `kb` server
   * entry, and `getKb` then reports the same root the OTA client writes to
   * instead of falling back to the checkout's corpus. Without this the settings
   * page shows an empty knowledge base next to an `unavailable` update state.
   */
  it.runIf(KB_MODULE_BUILT && SEED_BUILT)("首启：开发形态不塞内置语料，但把 kb 条目接到 OTA 的根", async () => {
    const home = await tempHome();
    const layout = getKbLayout(home);
    await ensureSnapshotDir(layout, 1);
    await setCurrent(layout, 1);
    await writeFile(path.join(layout.snapshotsDir, "v1", "index.yaml"), "version: 1\n");
    await writeFile(path.join(layout.snapshotsDir, "v1", "top.md"), "# top\n");

    const events = await runHost(home, [{ cmd: "init", cwd: home }, { cmd: "getKb" }], {
      // `KB_ROOT` pinned empty: an operator with that variable exported in
      // their shell would otherwise have the seeding step skip by design, and
      // this case would fail for a reason that is not the code under test.
      env: { KB_ROOT: "" },
      until: (all) => all.some((event) => event.type === "kb"),
    });

    // Development form: no bundled corpus was materialised, and nothing was
    // said about it (a skip is not the operator's problem).
    expect(existsSync(path.join(layout.snapshotsDir, "v2"))).toBe(false);
    expect(
      events.some((entry) => entry.type === "notice" && entry.text.includes("内置知识库")),
    ).toBe(false);
    expect(events.some((entry) => entry.type === "ready")).toBe(true);

    // The `kb` entry landed, pointing at the snapshot OTA maintains.
    // The embedded servers (serial/keil/datasheet) seed here too —
    // their dist-mcp stubs exist in this fixture's fake kernel root — but the
    // kb assertions below are what this case is about.
    const onDisk = JSON.parse(readFileSync(path.join(home, "mcp.json"), "utf8"));
    expect(Object.keys(onDisk.mcpServers)).toContain("kb");
    expect(onDisk.mcpServers.kb.env.KB_ROOT).toBe(layout.currentLink);
    expect(onDisk.mcpServers.kb.env.KB_INBOX_PATH).toBe(path.join(layout.inboxDir, "_inbox.md"));
    expect(onDisk.mcpServers.kb.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(onDisk.mcpServers.kb.command).toBe(process.execPath);
    expect(path.isAbsolute(onDisk.mcpServers.kb.args[0])).toBe(true);

    // And `getKb` reads it back: same root as the corpus, not the checkout's.
    const event = events.find((entry) => entry.type === "kb");
    expect(event.kb.source).toBe("mcp.json");
    expect(event.kb.root).toBe(layout.currentLink);
    expect(event.kb.fileCount).toBe(1);
  }, HOST_TIMEOUT_MS);

  /**
   * A home with no corpus at all must not get an `mcp.json` entry.
   *
   * Writing one would point `getKb` at a directory that does not exist, which
   * reads as "your knowledge base is missing" — worse than falling back to the
   * checkout's corpus, which at least holds something.
   */
  it.runIf(KB_MODULE_BUILT && SEED_BUILT)("首启：没有 current 时不写 mcp.json，getKb 照旧回落", async () => {
    const home = await tempHome();
    const events = await runHost(home, [{ cmd: "init", cwd: home }, { cmd: "getKb" }], {
      // Same pin as the case above: `KB_ROOT` would otherwise resolve `getKb`
      // to the operator's own corpus and change the expected `source`.
      env: { KB_ROOT: "" },
      until: (all) => all.some((event) => event.type === "kb"),
    });

    // No kb entry lands (no `current` to point at), but the embedded servers
    // seed regardless — they have no corpus prerequisite.
    expect(existsSync(path.join(home, "kb"))).toBe(false);
    const onDisk = JSON.parse(readFileSync(path.join(home, "mcp.json"), "utf8"));
    expect(Object.keys(onDisk.mcpServers)).toStrictEqual(["serial", "keil", "datasheet"]);
    const event = events.find((entry) => entry.type === "kb");
    expect(event.kb.source).toBe("default");
    // No warning: "you have no corpus yet" is a state, not a fault.
    expect(
      events.some((entry) => entry.type === "notice" && entry.text.includes("知识库")),
    ).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("无法解析的指令被拒绝而不是让宿主崩溃", async () => {
    const home = await tempHome();
    const child = spawn(process.execPath, [HOST], {
      cwd: path.dirname(HOST),
      env: {
        ...process.env,
        HARNESS_HOME: home,
        AGENTS_HOME: path.join(home, ".agents-fixture"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const events = [];
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() !== "") events.push(JSON.parse(line));
      }
      if (events.some((event) => event.type === "notice" && event.text.includes("无法解析"))) {
        child.stdin.end();
      }
    });
    child.stdin.write("not json\n");
    child.stdin.write('{"cmd":"init","cwd":"."}\n');
    await new Promise((resolve) => child.on("exit", resolve));
    expect(events[0].type).toBe("hello");
    expect(events.some((event) => event.type === "notice" && event.text.includes("无法解析"))).toBe(true);
    expect(events.some((event) => event.type === "ready")).toBe(true);
  }, HOST_TIMEOUT_MS);
});

/**
 * Whether the compiled skill store exists.
 *
 * `dist/skills/store.js` is the kernel half of the skills page and lands in
 * `src/skills/` separately from this host. The host imports it namespaced and
 * `catch`-ed, so a `dist/` from before it existed still boots and answers every
 * skill command with "run npm run build" — a supported state, not a failure.
 * These cases need the real store, so they skip until the kernel is rebuilt:
 * the same pending-build window `PROBE_BUILT` / `BREAKDOWN_BUILT` document.
 */
const SKILLS_BUILT = DIST_BUILT && existsSync(path.join(REPO_ROOT, "dist", "skills", "store.js"));

describe.skipIf(!SKILLS_BUILT)("skills", () => {
  /**
   * A skill file as the store writes it: front matter, then the body.
   *
   * Written by hand here on purpose — the test asserts what the *host* sends,
   * and building the fixture through `writeSkill` would let a store bug agree
   * with itself.
   */
  async function writeSkillFile(dir, name, { description = "", argumentHint = "", body = "" } = {}) {
    await mkdir(dir, { recursive: true });
    const front = [
      "---",
      ...(description === "" ? [] : [`description: ${description}`]),
      ...(argumentHint === "" ? [] : [`argumentHint: ${argumentHint}`]),
      "---",
      "",
      body,
    ];
    await writeFile(path.join(dir, `${name}.md`), `${front.join("\n")}\n`, "utf8");
  }

  it("init 发空 skills 事件，commands 只有四个内置命令", async () => {
    const home = await tempHome();
    // No `skills/` directory at all: a library nobody created is empty, not an
    // error, and the page's empty state is what the operator sees first.
    const events = await runHost(home, [{ cmd: "init", cwd: home }], {
      until: (all) => all.some((event) => event.type === "ready"),
    });
    const skills = events.find((event) => event.type === "skills");
    expect(skills).toStrictEqual({ type: "skills", skills: [], problems: [] });
    const commands = events.find((event) => event.type === "commands");
    expect(commands.commands).toStrictEqual([
      { name: "clear" },
      { name: "context" },
      { name: "compact" },
      { name: "hook" },
    ]);
    expect(events.some((event) => event.type === "fatal")).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("saveSkill 写盘后广播 skills 与带 source:skill 的 commands", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        {
          cmd: "saveSkill",
          skill: {
            name: "review",
            description: "Review a diff",
            argumentHint: "[path]",
            scope: "user",
            body: "Look at {{args}} and report findings.",
          },
        },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "skills" && event.skills.length > 0)
          && all.some(
            (event) =>
              event.type === "commands"
              && event.commands.some((command) => command.name === "review"),
          ),
      },
    );

    // The file is the contract: a save that only updated memory is lost on the
    // next boot, and the settings page would look saved until it wasn't.
    const file = path.join(home, "skills", "review.md");
    expect(existsSync(file)).toBe(true);
    const onDisk = await readFile(file, "utf8");
    expect(onDisk).toContain("Review a diff");
    expect(onDisk).toContain("Look at {{args}} and report findings.");

    const skills = events.filter((event) => event.type === "skills").at(-1);
    expect(skills.skills).toHaveLength(1);
    // Exactly the five keys the renderer reads — no store-internal field leaks
    // through, because the page would carry it into the edit form.
    expect(Object.keys(skills.skills[0]).sort()).toStrictEqual([
      "argumentHint",
      "body",
      "description",
      "name",
      "scope",
    ]);
    expect(skills.skills[0]).toMatchObject({
      name: "review",
      description: "Review a diff",
      argumentHint: "[path]",
      scope: "user",
    });
    // The body the store wrote came back: the event is a re-read from disk, not
    // an echo of the payload. Trimmed because a store may normalize the
    // trailing newline its own writer added.
    expect(skills.skills[0].body.trim()).toBe("Look at {{args}} and report findings.");
    expect(skills.problems).toStrictEqual([]);

    // The palette refreshes with the save: same event count as a boot plus the
    // one this command pushed, and the skill row is the one the renderer keys
    // its `/name ` insertion on.
    const commands = events.filter((event) => event.type === "commands").at(-1);
    const entry = commands.commands.find((command) => command.name === "review");
    expect(entry).toStrictEqual({
      name: "review",
      description: "Review a diff",
      argumentHint: "[path]",
      source: "skill",
    });
    // The builtins keep their bare shape — the renderer fills in their copy.
    expect(commands.commands.slice(0, 3)).toStrictEqual([
      { name: "clear" },
      { name: "context" },
      { name: "compact" },
    ]);
  }, HOST_TIMEOUT_MS);

  it("saveSkill 名称非法时回 warn notice，不广播 skills，也不落盘", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        // A path separator in the name would decide where the file lands.
        {
          cmd: "saveSkill",
          skill: { name: "../escape", description: "", argumentHint: "", scope: "user", body: "x" },
        },
        // A later command marks the end of the queue; a `skills` broadcast would
        // have been sent before it.
        { cmd: "listSessions" },
      ],
      { until: (all) => all.some((event) => event.type === "sessions") },
    );

    const notice = events.filter((event) => event.type === "notice").at(-1);
    expect(notice.level).toBe("warn");
    expect(notice.text).toContain("技能未保存");
    // Only the boot `skills` event: a broadcast after a refusal would redraw
    // the page as if the edit had landed.
    expect(events.filter((event) => event.type === "skills")).toHaveLength(1);
    // And no file, inside or outside the skills folder.
    expect(existsSync(path.join(home, "skills"))).toBe(false);
    expect(existsSync(path.join(home, "escape.md"))).toBe(false);
    expect(existsSync(path.join(path.dirname(home), "escape.md"))).toBe(false);
  }, HOST_TIMEOUT_MS);

  it("removeSkill 对不存在的名字回 warn，说明没找到", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "removeSkill", name: "ghost", scope: "user" },
        { cmd: "listSessions" },
      ],
      { until: (all) => all.some((event) => event.type === "sessions") },
    );

    const notice = events.filter((event) => event.type === "notice").at(-1);
    expect(notice.level).toBe("warn");
    // R3: "not found" is not "deleted". The row may have been removed by hand
    // a moment earlier, and a silent redraw would read as success.
    expect(notice.text).toContain("技能未删除");
    expect(notice.text).toContain("ghost");
    expect(notice.text).toContain("没有");
    expect(events.filter((event) => event.type === "skills")).toHaveLength(1);
  }, HOST_TIMEOUT_MS);

  it("project 存到 <cwd>/.embedded/skills，user 存到 <home>/skills", async () => {
    const home = await tempHome();
    const project = await mkdtemp(path.join(tmpdir(), "eam-skills-project-"));
    tempDirs.push(project);
    await writeFile(path.join(project, "main.c"), "int main(void){}\n", "utf8");

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: project },
        {
          cmd: "saveSkill",
          skill: { name: "board", description: "项目技能", argumentHint: "", scope: "project", body: "p" },
        },
        {
          cmd: "saveSkill",
          skill: { name: "notes", description: "用户技能", argumentHint: "", scope: "user", body: "u" },
        },
      ],
      {
        until: (all) =>
          all.some(
            (event) =>
              event.type === "skills"
              && event.skills.some((skill) => skill.name === "board")
              && event.skills.some((skill) => skill.name === "notes"),
          ),
      },
    );

    expect(existsSync(path.join(project, ".embedded", "skills", "board.md"))).toBe(true);
    expect(existsSync(path.join(home, "skills", "board.md"))).toBe(false);
    expect(existsSync(path.join(home, "skills", "notes.md"))).toBe(true);
    expect(existsSync(path.join(project, ".embedded", "skills", "notes.md"))).toBe(false);

    // Both scopes reach one list: the page draws a scope badge per row, so the
    // store's own split has to survive into the event.
    const skills = events.filter((event) => event.type === "skills").at(-1);
    const byName = Object.fromEntries(skills.skills.map((skill) => [skill.name, skill]));
    expect(byName.board.scope).toBe("project");
    expect(byName.notes.scope).toBe("user");
  }, HOST_TIMEOUT_MS);

  it("getSkills 遇到坏技能文件时不崩，problems 非空且照常回答", async () => {
    const home = await tempHome();
    // A front matter that opens and never closes: the store cannot tell where
    // the body begins, so the file is a problem rather than a skill.
    await mkdir(path.join(home, "skills"), { recursive: true });
    await writeFile(path.join(home, "skills", "broken.md"), "---\ndescription: x\n", "utf8");

    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getSkills" },
        { cmd: "listSessions" },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "sessions")
          && all.filter((event) => event.type === "skills").length >= 2,
      },
    );

    const skills = events.filter((event) => event.type === "skills").at(-1);
    expect(skills.problems.length).toBeGreaterThan(0);
    expect(typeof skills.problems[0].message).toBe("string");
    expect(skills.problems[0].message).not.toBe("");
    // The broken file is not a skill, and it did not take the request down.
    expect(skills.skills).toStrictEqual([]);
    expect(events.some((event) => event.type === "fatal")).toBe(false);
    // The release signal for a later command proves nothing hung.
    expect(events.some((event) => event.type === "sessions")).toBe(true);
  }, HOST_TIMEOUT_MS);
});

/**
 * The other side of the same pending-build window.
 *
 * `describe.skipIf(!SKILLS_BUILT)` above covers the built kernel; this covers a
 * `dist/` without the store, which is what most trees in the wild have today.
 * Both are asserted so neither can pass as the other: the degraded host must
 * say it cannot save and must not claim a library it never read.
 */
describe.runIf(!SKILLS_BUILT)("skills（内核未编译）", () => {
  it("getSkills / saveSkill / removeSkill 都回 warn 说先 build，宿主不崩", async () => {
    const home = await tempHome();
    const events = await runHost(
      home,
      [
        { cmd: "init", cwd: home },
        { cmd: "getSkills" },
        {
          cmd: "saveSkill",
          skill: { name: "review", description: "d", argumentHint: "", scope: "user", body: "b" },
        },
        { cmd: "removeSkill", name: "review", scope: "user" },
        { cmd: "listSessions" },
      ],
      {
        until: (all) =>
          all.some((event) => event.type === "sessions")
          && all.filter((event) => event.type === "skills").length >= 2,
      },
    );

    const notices = events.filter((event) => event.type === "notice");
    // One per command that needed the store; all three name the fix.
    expect(notices.length).toBeGreaterThanOrEqual(3);
    expect(notices.every((notice) => notice.level === "warn")).toBe(true);
    expect(notices.filter((notice) => notice.text.includes("npm run build"))).toHaveLength(3);

    // The release signal still arrives, with nothing invented: no skill, no
    // problem, and no file on disk that a "saved" claim would imply.
    const skills = events.filter((event) => event.type === "skills").at(-1);
    expect(skills).toStrictEqual({ type: "skills", skills: [], problems: [] });
    expect(existsSync(path.join(home, "skills", "review.md"))).toBe(false);

    // Boot still completed, and the builtins are still offered.
    expect(events.some((event) => event.type === "ready")).toBe(true);
    expect(events.some((event) => event.type === "fatal")).toBe(false);
    const commands = events.find((event) => event.type === "commands");
    expect(commands.commands).toStrictEqual([
      { name: "clear" },
      { name: "context" },
      { name: "compact" },
    ]);
  }, HOST_TIMEOUT_MS);
});
