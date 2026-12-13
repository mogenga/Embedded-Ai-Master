import { describe, expect, it } from "vitest";
import { buildMessages } from "../src/context/build.js";
import type { EventType, SessionEvent } from "../src/session/types.js";

function mk(
  seq: number,
  type: EventType,
  payload: Record<string, unknown>,
  parent?: number,
): SessionEvent {
  const event: SessionEvent = { seq, ts: "2026-10-18T00:00:00.000Z", type, payload };
  if (parent !== undefined) event.parent = parent;
  return event;
}

describe("buildMessages 投影重组", () => {
  it("线性事件投影: system/user/assistant/tool_result 重组", () => {
    const events: SessionEvent[] = [
      mk(0, "system", { content: "SYS" }),
      mk(1, "user", { content: "hello" }),
      mk(2, "assistant", {
        content: "calling",
        toolCalls: [{ id: "c1", name: "echo", arguments: { text: "x" } }],
      }),
      mk(3, "tool_result", { id: "c1", ok: true, text: "x" }, 2),
    ];

    const messages = buildMessages(events);

    expect(messages).toStrictEqual([
      { role: "system", content: "SYS" },
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: "calling",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "echo", arguments: '{"text":"x"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "x" },
    ]);
  });

  /**
   * 空的 `tool_calls` 原样投影（D-025）。
   *
   * 官方 OpenAI 允许 assistant 消息携带空数组；少数严格兼容网关可能拒绝。
   * 这是一个**决定**（不剥离），此前没有任何断言守着——改写 `projectAssistant`
   * 的人无从知道「省略空数组」是不是被修掉了一个 bug。
   *
   * 若将来接真实网关出现消息 400 且定位到空 `tool_calls`，改这条断言的同时按
   * D-025 的修复建议在空数组时省略该键。
   */
  it("空的 tool_calls 原样保留为空数组（D-025 的有意决定）", () => {
    const messages = buildMessages([mk(0, "assistant", { content: "done", toolCalls: [] })]);

    expect(messages).toStrictEqual([{ role: "assistant", content: "done", tool_calls: [] }]);
  });

  it("assistant 同时含 content 与 tool_calls 都保留", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "我先调用工具",
        toolCalls: [{ id: "c1", name: "echo", arguments: { text: "hi" } }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text: "hi" }, 0),
    ]);

    expect(messages[0]).toMatchObject({ role: "assistant", content: "我先调用工具" });
    expect(messages[0].tool_calls).toStrictEqual([
      { id: "c1", type: "function", function: { name: "echo", arguments: '{"text":"hi"}' } },
    ]);
  });

  it("多个 toolCalls 保持顺序,空数组仍带 tool_calls 字段", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [
          { id: "c1", name: "echo", arguments: { text: "a" } },
          { id: "c2", name: "echo", arguments: { text: "b" } },
        ],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text: "a" }, 0),
      mk(2, "tool_result", { id: "c2", ok: true, text: "b" }, 0),
      mk(3, "assistant", { content: "no tools", toolCalls: [] }),
    ]);

    expect(messages[0].tool_calls?.map((call) => call.id)).toEqual(["c1", "c2"]);
    expect(messages[0].tool_calls?.map((call) => call.function.arguments)).toEqual([
      '{"text":"a"}',
      '{"text":"b"}',
    ]);
    expect(messages[3].tool_calls).toStrictEqual([]);
  });

  it("invalid_json 标记的 toolCalls 回填的是一个合法 JSON 对象，raw 原文在字段里", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: { error: "invalid_json", raw: "{bad" }, invalidJson: true }],
      }),
      mk(1, "tool_result", { id: "c1", ok: false, text: "bad" }, 0),
    ]);

    // 原文原样回填会让网关 400（code 11133，每条消息都失败）：`arguments`
    // 必须是合法 JSON，模型仍要能看到坏参数的内容。
    const serialized = messages[0].tool_calls?.[0].function.arguments ?? "";
    expect(() => JSON.parse(serialized)).not.toThrow();
    expect(JSON.parse(serialized)).toEqual({ invalid_json: true, raw: "{bad" });
  });

  it("invalid_json raw 超长时截断并标记（D-028）", () => {
    const raw = `{bad${"x".repeat(10_000)}`;
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: { error: "invalid_json", raw }, invalidJson: true }],
      }),
      mk(1, "tool_result", { id: "c1", ok: false, text: "bad" }, 0),
    ]);

    const serialized = messages[0].tool_calls?.[0].function.arguments ?? "";
    expect(serialized.length).toBeLessThan(raw.length);
    // 截断后缀仍然可读，且整串仍是合法 JSON——两者缺一都会让下一轮请求被拒。
    expect(serialized).toContain("[truncated]");
    expect(() => JSON.parse(serialized)).not.toThrow();
  });

  it("未标记 invalidJson 的同形 arguments 按普通对象序列化(D-038)", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: { error: "invalid_json", raw: "{bad" } }],
      }),
      mk(1, "tool_result", { id: "c1", ok: false, text: "bad" }, 0),
    ]);

    expect(messages[0].tool_calls?.[0].function.arguments).toBe(
      '{"error":"invalid_json","raw":"{bad"}',
    );
  });

  it("整段会话回放时，每个 tool_call 的 arguments 都是合法 JSON（网关按协议层校验）", () => {
    // 真实事故（2026-12-13）：模型输出被 max_tokens 截断，tool_call 的 arguments
    // 不是合法 JSON；投影把它原样送回，网关对**任何** reasoning_effort 都回
    // 400 code 11133，该会话此后每条消息都失败。这里钉住投影的出口形状：
    // 只要消息里出现 tool_calls，`arguments` 就必须能被 JSON.parse 成对象。
    const events: SessionEvent[] = [
      mk(0, "system", { content: "SYS" }),
      mk(1, "user", { content: "go" }),
      mk(2, "assistant", {
        content: "",
        toolCalls: [
          { id: "c1", name: "shell", arguments: { command: "ls" } },
          {
            id: "c2",
            name: "shell",
            arguments: { error: "invalid_json", raw: '{"command": "cd /d \\"E:/x' },
            invalidJson: true,
          },
        ],
      }),
      mk(3, "tool_result", { id: "c1", ok: true, text: "ok" }, 2),
      mk(4, "tool_result", { id: "c2", ok: false, text: "bad" }, 2),
      mk(5, "user", { content: "?" }),
    ];

    const messages = buildMessages(events);
    const calls = messages.flatMap((message) => message.tool_calls ?? []);
    expect(calls.length).toBe(2);
    for (const call of calls) {
      const parsed: unknown = JSON.parse(call.function.arguments);
      expect(parsed).not.toBeNull();
      expect(typeof parsed).toBe("object");
      expect(Array.isArray(parsed)).toBe(false);
    }
    // 原文仍然可读，模型不至于丢掉「刚才那次调用参数是坏的」这条事实。
    expect(JSON.parse(calls[1]?.function.arguments ?? "{}")).toMatchObject({
      invalid_json: true,
      raw: '{"command": "cd /d \\"E:/x',
    });
  });

  it("usage/checkpoint/status/interrupted/compaction/todos 事件被丢弃", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "hi" }),
      mk(1, "usage", { promptTokens: 1, completionTokens: 2 }),
      mk(2, "checkpoint", { summary: "x" }),
      mk(3, "status", { status: "done", finishReason: "no_tool_calls" }),
      mk(4, "interrupted", { reason: "aborted" }),
      mk(5, "compaction", { summary: "compacted" }),
      mk(6, "todos", { callId: "c1", items: [{ content: "a", status: "pending" }] }),
    ]);

    expect(messages).toStrictEqual([{ role: "user", content: "hi" }]);
  });

  /**
   * 推理内容绝不进模型上下文。
   *
   * `assistant` 正文会被原样投影回下一次请求；把推理也塞进去等于让模型重复
   * 消费自己的思考——既浪费 token，也可能诱导它照抄上一轮的推理路径。这条
   * 断言是这条边界唯一的守卫：`buildMessages` 的 switch 有 `default: throw`，
   * 漏掉 `thinking_delta` 会先让整个会话不可投影（表现为「工具批次未闭合」
   * 之类的错误），修法若被顺手改成「并入 assistant 正文」则这条会红。
   */
  it("thinking_delta 不进投影结果（推理不得污染下一次请求）", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "串口没输出" }),
      mk(1, "thinking_delta", { text: "先确认波特率" }),
      mk(2, "thinking_delta", { text: "再看引脚" }),
      mk(3, "assistant", { content: "先查波特率。", toolCalls: [] }),
    ]);

    expect(messages).toStrictEqual([
      { role: "user", content: "串口没输出" },
      { role: "assistant", content: "先查波特率。", tool_calls: [] },
    ]);
    // 文本本身也不得出现在任何消息里——形状对、内容被偷偷带上同样算污染。
    const serialized = JSON.stringify(messages);
    expect(serialized).not.toContain("先确认波特率");
    expect(serialized).not.toContain("再看引脚");
  });

  it("thinking_delta 可以出现在工具批次中间（不得触发批次守卫）", () => {
    // 模型在 assistant 与 tool_result 之间再想一段是完全可能的；它与
    // `background_result` 同理，不能并进会在未闭合批次上抛错的那三类。
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "调用工具",
        toolCalls: [{ id: "c1", name: "echo", arguments: { text: "x" } }],
      }),
      mk(1, "thinking_delta", { text: "等结果" }),
      mk(2, "tool_result", { id: "c1", ok: true, text: "x" }, 0),
    ]);

    expect(messages.map((message) => message.role)).toStrictEqual(["assistant", "tool"]);
  });

  it("未知 type 事件抛错,不静默丢弃", () => {
    expect(() => buildMessages([mk(0, "mystery" as EventType, { content: "x" })])).toThrow();
  });

  it("tool_call 类型事件显式丢弃", () => {
    expect(buildMessages([mk(0, "tool_call", { id: "c1" })])).toStrictEqual([]);
  });

  it("事件 seq 必须严格递增", () => {
    expect(() =>
      buildMessages([
        mk(2, "user", { content: "b" }),
        mk(1, "user", { content: "a" }),
      ]),
    ).toThrow();
    expect(() =>
      buildMessages([
        mk(1, "user", { content: "a" }),
        mk(1, "user", { content: "b" }),
      ]),
    ).toThrow();
  });

  it("system/user 的 content 非字符串时抛错", () => {
    expect(() => buildMessages([mk(0, "system", { content: 1 })])).toThrow();
    expect(() => buildMessages([mk(0, "user", {})])).toThrow();
  });

  it("assistant 缺 toolCalls 或 toolCalls 非数组时抛错", () => {
    expect(() => buildMessages([mk(0, "assistant", { content: "x" })])).toThrow();
    expect(() =>
      buildMessages([mk(0, "assistant", { content: "x", toolCalls: "nope" })]),
    ).toThrow();
    expect(() =>
      buildMessages([mk(0, "assistant", { content: 1, toolCalls: [] })]),
    ).toThrow();
  });

  it("assistant toolCalls 字段非法时抛错", () => {
    expect(() =>
      buildMessages([mk(0, "assistant", { content: "", toolCalls: [{ id: 1, name: "echo", arguments: {} }] })]),
    ).toThrow();
    expect(() =>
      buildMessages([mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: 2, arguments: {} }] })]),
    ).toThrow();
    expect(() =>
      buildMessages([mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo" }] })]),
    ).toThrow();
    expect(() =>
      buildMessages([mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: [] }] })]),
    ).toThrow();
    expect(() =>
      buildMessages([mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: null }] })]),
    ).toThrow();
  });

  it("tool_result 的 parent 指向自身之后时抛错", () => {
    expect(() =>
      buildMessages([
        mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: {} }] }),
        mk(1, "tool_result", { id: "c1", text: "x" }, 2),
      ]),
    ).toThrow(/must precede it/);
  });

  it("tool_result 的 parent 更小但不存在时抛错", () => {
    expect(() =>
      buildMessages([mk(5, "tool_result", { id: "c1", text: "x" }, 3)]),
    ).toThrow(/not found/);
  });

  it("tool_result 的 parent 未指向 assistant 时抛错", () => {
    expect(() =>
      buildMessages([
        mk(0, "user", { content: "hi" }),
        mk(1, "tool_result", { id: "c1", text: "x" }, 0),
      ]),
    ).toThrow();
  });

  it("tool_result 无 parent 时抛错", () => {
    expect(() => buildMessages([mk(0, "tool_result", { id: "c1", text: "x" })])).toThrow(
      /must have a parent/,
    );
  });

  it("tool_result 的 id/text 非字符串时抛错", () => {
    expect(() =>
      buildMessages([
        mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: {} }] }),
        mk(1, "tool_result", { id: 1, text: "x" }, 0),
      ]),
    ).toThrow();
    expect(() =>
      buildMessages([
        mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: {} }] }),
        mk(1, "tool_result", { id: "c1" }, 0),
      ]),
    ).toThrow();
  });

  it("parent 按 seq 解析并允许 seq 间隔", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "hi" }),
      mk(5, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: {} }] }),
      mk(9, "tool_result", { id: "c1", ok: true, text: "x" }, 5),
    ]);

    expect(messages.map((message) => message.role)).toStrictEqual(["user", "assistant", "tool"]);
    expect(messages[2]).toStrictEqual({ role: "tool", tool_call_id: "c1", content: "x" });
  });

  it("tool_result 的 parent seq 必须先于自身", () => {
    expect(() =>
      buildMessages([
        mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: {} }] }),
        mk(1, "tool_result", { id: "c1", text: "x" }, 2),
      ]),
    ).toThrow(/must precede it/);
  });

  it("tool_result 的 id 必须属于 parent 的 toolCalls", () => {
    expect(() =>
      buildMessages([
        mk(0, "assistant", { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: {} }] }),
        mk(1, "tool_result", { id: "c2", text: "x" }, 0),
      ]),
    ).toThrow(/not found in parent/);
  });

  it("assistant 声明的 toolCalls 未全部收到结果时抛错", () => {
    expect(() =>
      buildMessages([
        mk(0, "assistant", {
          content: "",
          toolCalls: [
            { id: "c1", name: "echo", arguments: {} },
            { id: "c2", name: "echo", arguments: {} },
          ],
        }),
        mk(1, "tool_result", { id: "c1", text: "x" }, 0),
      ]),
    ).toThrow(/missing tool_result/);
  });

  it("tool_result 的 id 重复时抛错", () => {
    expect(() =>
      buildMessages([
        mk(0, "assistant", {
          content: "",
          toolCalls: [
            { id: "c1", name: "echo", arguments: {} },
            { id: "c2", name: "echo", arguments: {} },
          ],
        }),
        mk(1, "tool_result", { id: "c1", text: "x" }, 0),
        mk(2, "tool_result", { id: "c1", text: "x" }, 0),
      ]),
    ).toThrow(/duplicate/);
  });

  it("assistant 声明重复 tool call id 时抛错", () => {
    expect(() =>
      buildMessages([
        mk(0, "assistant", {
          content: "",
          toolCalls: [
            { id: "dup", name: "echo", arguments: {} },
            { id: "dup", name: "echo", arguments: {} },
          ],
        }),
      ]),
    ).toThrow(/duplicate tool call id/);
  });

  it("tool_result 乱序到达时按事件顺序投影", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "x" }),
      mk(1, "assistant", {
        content: "",
        toolCalls: [
          { id: "c1", name: "echo", arguments: {} },
          { id: "c2", name: "echo", arguments: {} },
        ],
      }),
      mk(2, "tool_result", { id: "c2", text: "b" }, 1),
      mk(3, "tool_result", { id: "c1", text: "a" }, 1),
    ]);

    expect(messages.map((message) => [message.role, message.tool_call_id ?? ""])).toEqual([
      ["user", ""],
      ["assistant", ""],
      ["tool", "c2"],
      ["tool", "c1"],
    ]);
  });

  it("tool 批次未完成时插入 user 抛错", () => {
    expect(() =>
      buildMessages([
        mk(0, "assistant", {
          content: "",
          toolCalls: [
            { id: "c1", name: "echo", arguments: {} },
            { id: "c2", name: "echo", arguments: {} },
          ],
        }),
        mk(1, "user", { content: "打断" }),
        mk(2, "tool_result", { id: "c1", text: "x" }, 0),
        mk(3, "tool_result", { id: "c2", text: "y" }, 0),
      ]),
    ).toThrow(/tool batch/);
  });

  it("system 出现在 user 之后时抛错", () => {
    expect(() =>
      buildMessages([
        mk(0, "user", { content: "hi" }),
        mk(1, "system", { content: "SYS" }),
      ]),
    ).toThrow(/system/);
  });

  it("microcompact 替换非 evidence 结果并保留 evidence 原文", () => {
    const evidenceText = `evidence body\n${"x".repeat(200)}`;
    const messages = buildMessages([
      mk(0, "system", { content: "SYS" }),
      mk(1, "assistant", {
        content: "",
        toolCalls: [
          { id: "c1", name: "reg_read", arguments: {} },
          { id: "c2", name: "echo", arguments: {} },
        ],
      }),
      mk(
        2,
        "tool_result",
        { id: "c1", ok: true, text: evidenceText, toolName: "reg_read", evidence: true },
        1,
      ),
      mk(
        3,
        "tool_result",
        { id: "c2", ok: true, text: `first line\nsecond line${"x".repeat(100)}`, toolName: "echo" },
        1,
      ),
      mk(4, "compaction", { kind: "microcompact", elidedSeqs: [2, 3], note: "trim" }),
    ]);

    expect(messages.map((message) => message.role)).toStrictEqual([
      "system",
      "assistant",
      "tool",
      "tool",
    ]);
    expect(messages[2]).toStrictEqual({ role: "tool", tool_call_id: "c1", content: evidenceText });
    expect(messages[3]).toStrictEqual({
      role: "tool",
      tool_call_id: "c2",
      content: "[tool result elided; echo: first line]",
    });
  });

  it("microcompact 对已有 artifactPath 的结果引用完整输出", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(
        1,
        "tool_result",
        { id: "c1", ok: true, text: `big output ${"x".repeat(100)}`, toolName: "echo", artifactPath: "/tmp/a.txt" },
        0,
      ),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "[tool result elided; full output at /tmp/a.txt]",
    });
  });

  it("多个 microcompact 的 elidedSeqs 取并集", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [
          { id: "c1", name: "echo", arguments: {} },
          { id: "c2", name: "echo", arguments: {} },
          { id: "c3", name: "echo", arguments: {} },
        ],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text: `one\n${"x".repeat(100)}`, toolName: "echo" }, 0),
      mk(2, "tool_result", { id: "c2", ok: true, text: `two\n${"y".repeat(100)}`, toolName: "echo" }, 0),
      mk(3, "tool_result", { id: "c3", ok: true, text: `three\n${"x".repeat(100)}`, toolName: "echo" }, 0),
      mk(4, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "a" }),
      mk(5, "compaction", { kind: "microcompact", elidedSeqs: [3], note: "b" }),
    ]);

    expect(messages[1].content).toBe("[tool result elided; echo: one]");
    expect(messages[2].content).toBe(`two\n${"y".repeat(100)}`);
    expect(messages[3].content).toBe("[tool result elided; echo: three]");
  });

  it("evidence 结果同时带 artifactPath 时可降级为 artifact 引用", () => {
    const text = `evidence body ${"x".repeat(100)}`;
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "reg_read", arguments: {} }],
      }),
      mk(
        1,
        "tool_result",
        { id: "c1", ok: true, text, toolName: "reg_read", artifactPath: "/tmp/a.txt", evidence: true },
        0,
      ),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "[tool result elided; full output at /tmp/a.txt]",
    });
  });

  it("toolName 缺失时占位使用 tool 回退", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text: `first line\n${"x".repeat(100)}` }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "[tool result elided; tool: first line]",
    });
  });

  it("elidedSeqs 中的浮点 seq 不参与替换", () => {
    const text = `keep me\n${"x".repeat(100)}`;
    const messages = buildMessages([
      mk(0, "user", { content: "hi" }),
      mk(0.5, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1.5, "tool_result", { id: "c1", ok: true, text, toolName: "echo" }, 0.5),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1.5], note: "trim" }),
    ]);

    expect(messages[2]).toStrictEqual({ role: "tool", tool_call_id: "c1", content: text });
  });

  it("summary 与 microcompact 同时生效", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "old" }),
      mk(1, "compaction", { kind: "summary", summary: "SUM", coversUpToSeq: 0 }),
      mk(2, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(3, "tool_result", { id: "c1", ok: true, text: `result\n${"x".repeat(100)}`, toolName: "echo" }, 2),
      mk(4, "compaction", { kind: "microcompact", elidedSeqs: [3], note: "trim" }),
      mk(5, "user", { content: "new" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "system", content: "[Conversation summary]\nSUM" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "[tool result elided; echo: result]" },
      { role: "user", content: "new" },
    ]);
  });

  it("microcompact 首行截断不切断代理对", () => {
    const firstLine = "a".repeat(119) + "😀" + "tail" + "z".repeat(100);
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text: firstLine, toolName: "echo" }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: `[tool result elided; echo: ${"a".repeat(119)}]`,
    });
  });

  it("microcompact 首行恰好 120 字符时不截断", () => {
    const firstLine = "a".repeat(120);
    const text = `${firstLine}\n${"x".repeat(200)}`;
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text, toolName: "echo" }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: `[tool result elided; echo: ${firstLine}]`,
    });
  });

  it("microcompact 首行按 CRLF 切分", () => {
    const text = `first line\r\n${"x".repeat(200)}`;
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text, toolName: "echo" }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "[tool result elided; echo: first line]",
    });
  });

  it("microcompact 首行遇到连续空行时只取第一行", () => {
    const text = `first line\n\n${"x".repeat(200)}`;
    const events: SessionEvent[] = [
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text, toolName: "echo" }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ];

    expect(() => buildMessages(events)).not.toThrow();
    expect(buildMessages(events)[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "[tool result elided; echo: first line]",
    });
  });

  it("microcompact 首行在文件末尾换行时正常提取", () => {
    const text = `first line\n${"x".repeat(200)}\n`;
    const events: SessionEvent[] = [
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text, toolName: "echo" }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ];

    expect(() => buildMessages(events)).not.toThrow();
    expect(buildMessages(events)[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "[tool result elided; echo: first line]",
    });
  });

  it("summary 保留 system 与尾部,并在最后 system 后插入摘要", () => {
    const messages = buildMessages([
      mk(0, "system", { content: "SYS1" }),
      mk(1, "system", { content: "SYS2" }),
      mk(2, "user", { content: "old" }),
      mk(3, "assistant", { content: "old answer", toolCalls: [] }),
      mk(4, "compaction", { kind: "summary", summary: "SUM", coversUpToSeq: 3 }),
      mk(5, "user", { content: "new" }),
      mk(6, "assistant", { content: "new answer", toolCalls: [] }),
    ]);

    expect(messages).toStrictEqual([
      { role: "system", content: "SYS1" },
      { role: "system", content: "SYS2" },
      { role: "system", content: "[Conversation summary]\nSUM" },
      { role: "user", content: "new" },
      { role: "assistant", content: "new answer", tool_calls: [] },
    ]);
  });

  it("summary 的 coversUpToSeq 落在批次中间时忽略该 summary", () => {
    const events: SessionEvent[] = [
      mk(0, "user", { content: "hi" }),
      mk(1, "assistant", {
        content: "",
        toolCalls: [
          { id: "c1", name: "echo", arguments: {} },
          { id: "c2", name: "echo", arguments: {} },
        ],
      }),
      mk(2, "tool_result", { id: "c1", ok: true, text: "a" }, 1),
      mk(3, "tool_result", { id: "c2", ok: true, text: "b" }, 1),
      mk(4, "compaction", { kind: "summary", summary: "SUM", coversUpToSeq: 1 }),
    ];

    const messages = buildMessages(events);

    expect(messages).toStrictEqual([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "echo", arguments: "{}" } },
          { id: "c2", type: "function", function: { name: "echo", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "a" },
      { role: "tool", tool_call_id: "c2", content: "b" },
    ]);
  });

  it("summary 覆盖 evidence 时忽略 summary 并保留 evidence 原文", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "old" }),
      mk(1, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(2, "tool_result", { id: "c1", ok: true, text: "EVIDENCE-BODY", evidence: true }, 1),
      mk(3, "compaction", { kind: "summary", summary: "BAD", coversUpToSeq: 2 }),
      mk(4, "user", { content: "new" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "user", content: "old" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "EVIDENCE-BODY" },
      { role: "user", content: "new" },
    ]);
  });

  it("无效 summary 回退到上一条有效 summary", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "old" }),
      mk(1, "compaction", { kind: "summary", summary: "OLD-VALID", coversUpToSeq: 0 }),
      mk(2, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(3, "tool_result", { id: "c1", ok: true, text: "EV", evidence: true }, 2),
      mk(4, "compaction", { kind: "summary", summary: "NEW-BAD", coversUpToSeq: 3 }),
      mk(5, "user", { content: "new" }),
    ]);

    expect(messages[0]).toStrictEqual({
      role: "system",
      content: "[Conversation summary]\nOLD-VALID",
    });
    expect(
      messages.some((message) => message.role === "tool" && message.content === "EV"),
    ).toBe(true);
    expect(messages.some((message) => message.content.includes("NEW-BAD"))).toBe(false);
  });

  it("summary 边界倒退时忽略较新的倒退 summary", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "u0" }),
      mk(1, "user", { content: "u1" }),
      mk(2, "user", { content: "u2" }),
      mk(3, "compaction", { kind: "summary", summary: "S1", coversUpToSeq: 2 }),
      mk(4, "user", { content: "u3" }),
      mk(5, "compaction", { kind: "summary", summary: "S2", coversUpToSeq: 1 }),
      mk(6, "user", { content: "u4" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "system", content: "[Conversation summary]\nS1" },
      { role: "user", content: "u3" },
      { role: "user", content: "u4" },
    ]);
  });

  it("较新有效 summary 覆盖旧有效 summary", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "u0" }),
      mk(1, "user", { content: "u1" }),
      mk(2, "user", { content: "u2" }),
      mk(3, "compaction", { kind: "summary", summary: "OLD", coversUpToSeq: 2 }),
      mk(4, "user", { content: "u4" }),
      mk(5, "compaction", { kind: "summary", summary: "NEW", coversUpToSeq: 4 }),
      mk(6, "user", { content: "u6" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "system", content: "[Conversation summary]\nNEW" },
      { role: "user", content: "u6" },
    ]);
  });

  it("边界覆盖完整工具批次时 summary 仍生效", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text: "result", toolName: "echo" }, 0),
      mk(2, "user", { content: "tail" }),
      mk(3, "compaction", { kind: "summary", summary: "SUM", coversUpToSeq: 1 }),
    ]);

    expect(messages).toStrictEqual([
      { role: "system", content: "[Conversation summary]\nSUM" },
      { role: "user", content: "tail" },
    ]);
  });

  it("coversUpToSeq 等于 summary 自身 seq 时拒绝", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "u0" }),
      mk(1, "compaction", { kind: "summary", summary: "BAD", coversUpToSeq: 1 }),
      mk(2, "user", { content: "u2" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "user", content: "u0" },
      { role: "user", content: "u2" },
    ]);
  });

  it("coversUpToSeq 大于 summary 自身 seq 且小于 lastSeq 时拒绝", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "u0" }),
      mk(1, "compaction", { kind: "summary", summary: "BAD", coversUpToSeq: 2 }),
      mk(2, "user", { content: "u2" }),
      mk(3, "user", { content: "u3" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "user", content: "u0" },
      { role: "user", content: "u2" },
      { role: "user", content: "u3" },
    ]);
  });

  it("coversUpToSeq 等于 lastSeq 但晚于 summary 自身 seq 时拒绝", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "u0" }),
      mk(1, "compaction", { kind: "summary", summary: "BAD", coversUpToSeq: 3 }),
      mk(2, "user", { content: "u2" }),
      mk(3, "user", { content: "u3" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "user", content: "u0" },
      { role: "user", content: "u2" },
      { role: "user", content: "u3" },
    ]);
  });

  it("elidedSeqs 非数组时忽略该 compaction", () => {
    const text = `first line\n${"x".repeat(200)}`;
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text, toolName: "echo" }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: 1, note: "bad" }),
    ]);

    expect(messages[1]).toStrictEqual({ role: "tool", tool_call_id: "c1", content: text });
  });

  it("toolName 非字符串时回退 tool", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text: `first line\n${"x".repeat(200)}`, toolName: 123 }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "[tool result elided; tool: first line]",
    });
  });

  it("artifactPath 非字符串时走首行占位", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(
        1,
        "tool_result",
        { id: "c1", ok: true, text: `first line\n${"x".repeat(200)}`, toolName: "echo", artifactPath: 123 },
        0,
      ),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "[tool result elided; echo: first line]",
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["空摘要", { kind: "summary", summary: "  ", coversUpToSeq: 2 }],
    ["非字符串摘要", { kind: "summary", summary: 42, coversUpToSeq: 2 }],
    ["非 number 边界", { kind: "summary", summary: "BAD", coversUpToSeq: "2" }],
    ["负边界", { kind: "summary", summary: "BAD", coversUpToSeq: -1 }],
    ["超过末条", { kind: "summary", summary: "BAD", coversUpToSeq: 99 }],
    ["非整数边界", { kind: "summary", summary: "BAD", coversUpToSeq: 1.5 }],
  ])("%s 的 summary 无效并回退到上一条", (_label, invalid) => {
    const messages = buildMessages([
      mk(0, "user", { content: "old" }),
      mk(1, "compaction", { kind: "summary", summary: "OLD-VALID", coversUpToSeq: 0 }),
      mk(2, "user", { content: "middle" }),
      mk(3, "compaction", invalid),
      mk(4, "user", { content: "new" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "system", content: "[Conversation summary]\nOLD-VALID" },
      { role: "user", content: "middle" },
      { role: "user", content: "new" },
    ]);
  });

  it("microcompact 不替换占位更长的短结果", () => {
    const messages = buildMessages([
      mk(0, "assistant", {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      }),
      mk(1, "tool_result", { id: "c1", ok: true, text: "ok", toolName: "echo" }, 0),
      mk(2, "compaction", { kind: "microcompact", elidedSeqs: [1], note: "trim" }),
    ]);

    expect(messages[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "ok",
    });
  });

  it("compaction 事件本身不产生消息", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "hi" }),
      mk(1, "compaction", { kind: "microcompact", elidedSeqs: [], note: "none" }),
      mk(2, "compaction", { kind: "failed", reason: "boom", stage: "summary" }),
      mk(3, "user", { content: "again" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "user", content: "hi" },
      { role: "user", content: "again" },
    ]);
  });

  it("approval_request 事件本身不产生消息", () => {
    const messages = buildMessages([
      mk(0, "user", { content: "hi" }),
      mk(1, "approval_request", {
        requestId: "req-1",
        callId: "c1",
        tool: "shell",
        action: "ask",
        reason: "needs approval",
        preset: "read-only",
        paramsDigest: "digest",
        paramsKeys: ["command"],
        deadlineAt: "2026-10-20T00:01:00.000Z",
      }),
      mk(2, "user", { content: "again" }),
    ]);

    expect(messages).toStrictEqual([
      { role: "user", content: "hi" },
      { role: "user", content: "again" },
    ]);
  });

  it("不修改输入事件", () => {
    const events: SessionEvent[] = [
      mk(0, "system", { content: "SYS" }),
      mk(1, "user", { content: "hello" }),
      mk(2, "assistant", {
        content: "calling",
        toolCalls: [{ id: "c1", name: "echo", arguments: { text: "x" } }],
      }),
      mk(3, "tool_result", { id: "c1", ok: true, text: "x" }, 2),
      mk(4, "compaction", { kind: "microcompact", elidedSeqs: [3], note: "trim" }),
      mk(5, "compaction", { kind: "summary", summary: "SUM", coversUpToSeq: 3 }),
    ];
    const snapshot = JSON.stringify(events);

    buildMessages(events);

    expect(JSON.stringify(events)).toBe(snapshot);
    expect(events.map((event) => event.seq)).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe("buildMessages 投影期注入 systemSections", () => {
  it("不传 options 与显式传 {} 的结果逐字节相同", () => {
    const events: SessionEvent[] = [
      mk(0, "system", { content: "SYS" }),
      mk(1, "user", { content: "hello" }),
      mk(2, "assistant", { content: "hi", toolCalls: [] }),
      mk(3, "user", { content: "again" }),
    ];

    expect(buildMessages(events, {})).toStrictEqual(buildMessages(events));
    expect(JSON.stringify(buildMessages(events, {}))).toBe(JSON.stringify(buildMessages(events)));
  });

  it("没有日志 system 事件时，环境节成为 messages[0] 且含环境事实", () => {
    const messages = buildMessages([mk(0, "user", { content: "hi" })], {
      systemSections: { environment: "Platform: win32\nShell: cmd.exe" },
    });

    expect(messages[0]!.role).toBe("system");
    expect(messages[0]!.content).toBe("# Environment\nPlatform: win32\nShell: cmd.exe");
    expect(messages[1]).toStrictEqual({ role: "user", content: "hi" });
  });

  it("有日志 system 事件时，节在日志 system 之后、user 之前", () => {
    const messages = buildMessages(
      [
        mk(0, "system", { content: "SYS" }),
        mk(1, "user", { content: "hi" }),
      ],
      { systemSections: { base: "B", environment: "E" } },
    );

    expect(messages.map((message) => message.role)).toStrictEqual([
      "system",
      "system",
      "system",
      "user",
    ]);
    expect(messages[0]!.content).toBe("SYS");
    expect(messages[1]!.content).toBe("# Base\nB");
    expect(messages[2]!.content).toBe("# Environment\nE");
    expect(messages[3]).toStrictEqual({ role: "user", content: "hi" });
  });

  it("有压缩摘要时摘要仍在最后一条 system，节插在摘要之前", () => {
    const messages = buildMessages(
      [
        mk(0, "system", { content: "SYS" }),
        mk(1, "user", { content: "old" }),
        mk(2, "compaction", { kind: "summary", summary: "SUM", coversUpToSeq: 1 }),
        mk(3, "user", { content: "new" }),
      ],
      { systemSections: { base: "B", environment: "E" } },
    );

    expect(messages.map((message) => message.role)).toStrictEqual([
      "system",
      "system",
      "system",
      "system",
      "user",
    ]);
    expect(messages[0]!.content).toBe("SYS");
    expect(messages[1]!.content).toBe("# Base\nB");
    expect(messages[2]!.content).toBe("# Environment\nE");
    expect(messages[3]!.content).toBe("[Conversation summary]\nSUM");
    expect(messages[4]).toStrictEqual({ role: "user", content: "new" });
  });

  it("没有日志 system 事件但有摘要时，节仍在摘要之前、user 之前", () => {
    const messages = buildMessages(
      [
        mk(0, "user", { content: "old" }),
        mk(1, "compaction", { kind: "summary", summary: "SUM", coversUpToSeq: 0 }),
        mk(2, "user", { content: "new" }),
      ],
      { systemSections: { environment: "E" } },
    );

    expect(messages.map((message) => message.role)).toStrictEqual([
      "system",
      "system",
      "user",
    ]);
    expect(messages[0]!.content).toBe("# Environment\nE");
    expect(messages[1]!.content).toBe("[Conversation summary]\nSUM");
    expect(messages[2]).toStrictEqual({ role: "user", content: "new" });
  });

  it("空字符串节不产生任何额外消息", () => {
    const events: SessionEvent[] = [mk(0, "user", { content: "hi" })];

    const plain = buildMessages(events);
    const withEmpty = buildMessages(events, {
      systemSections: { base: "", environment: "  \n ", tools: undefined, summary: undefined },
    });

    expect(withEmpty).toStrictEqual(plain);
    expect(withEmpty).toHaveLength(plain.length);
  });

  it("传空字符串节时消息条数与不传时相同（含日志 system 与摘要）", () => {
    const events: SessionEvent[] = [
      mk(0, "system", { content: "SYS" }),
      mk(1, "user", { content: "old" }),
      mk(2, "compaction", { kind: "summary", summary: "SUM", coversUpToSeq: 0 }),
      mk(3, "user", { content: "new" }),
    ];

    const plain = buildMessages(events);
    const withEmpty = buildMessages(events, { systemSections: { base: "" } });

    expect(withEmpty).toStrictEqual(plain);
    expect(withEmpty).toHaveLength(plain.length);
  });

  it("不修改入参事件数组", () => {
    const events: SessionEvent[] = [
      mk(0, "system", { content: "SYS" }),
      mk(1, "user", { content: "hi" }),
    ];
    const snapshot = JSON.stringify(events);

    buildMessages(events, {
      systemSections: { base: "B", environment: "E" },
    });

    expect(JSON.stringify(events)).toBe(snapshot);
    expect(events.map((event) => event.seq)).toEqual([0, 1]);
  });

  it("节不触发「system 必须在非 system 之前」守卫（插在最前面那段 system 区间内）", () => {
    const events: SessionEvent[] = [
      mk(0, "user", { content: "hi" }),
      mk(1, "assistant", { content: "ok", toolCalls: [] }),
    ];

    expect(() =>
      buildMessages(events, { systemSections: { base: "B" } }),
    ).not.toThrow();
    const messages = buildMessages(events, { systemSections: { base: "B" } });
    expect(messages[0]!.role).toBe("system");
    expect(messages[1]!.role).toBe("user");
  });
});
