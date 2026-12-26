import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubprocessAcpAgentManager } from "../../src/acp/AcpAgentProcess.js";
import { MAX_ACP_NDJSON_LINE_BYTES } from "../../src/acp/ndJsonLineLimit.js";
import { defaultConfig } from "../../src/config/defaultConfig.js";
import {
  kyosoConfigSchema,
  type KyosoConfig,
} from "../../src/config/schema.js";
import { KyosoCancellationError } from "../../src/core/errors.js";
import type {
  AgentName,
  AgentProgressEvent,
  AgentRunInput,
  ModelExecutionIdentity,
} from "../../src/core/types.js";

describe("SubprocessAcpAgentManager ACP integration", () => {
  test("completes a happy-path ACP session and normalizes findings", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(fakeAcpConfig("happy"));
    let startEvents = 0;
    let startedIdentity: ModelExecutionIdentity | undefined;

    const result = await manager.runAgent(
      agentInput(cwd, {
        onStarted: (identity) => {
          startEvents += 1;
          startedIdentity = identity;
        },
      }),
    );

    expect(result.status).toBe("completed");
    expect(startEvents).toBe(1);
    expect(startedIdentity).toEqual({
      providerRoute: "codex_default",
      reportingStatus: "unknown",
    });
    expect(result.executionIdentity).toEqual(startedIdentity);
    expect(result.normalized?.summary).toContain("read snapshot context");
    expect(result.normalized?.findings[0]?.title).toBe(
      "Fake ACP subprocess finding",
    );
    expect(result.normalized?.testsToAdd).toContain("fake ACP subprocess test");
  });

  test.each([
    ["built-in", undefined, true],
    ["built-in", false, false],
    ["old pin", undefined, false],
    ["old pin", true, true],
  ] as const)(
    "Codex %s with ephemeral=%p",
    async (adapter, ephemeral, requested) => {
      const cwd = await fakeWorkspace();
      const eventsPath = join(cwd, "protocol-events.jsonl");
      const config = kyosoConfigSchema.parse(defaultConfig);
      const codex = config.agents.codex;
      if (adapter === "old pin")
        codex.args = ["-y", "@agentclientprotocol/codex-acp@2.16.0"];
      codex.ephemeral = ephemeral;
      codex.env.FAKE_ACP_PROTOCOL_EVENTS_FILE = eventsPath;
      if (adapter === "built-in")
        codex.env.FAKE_ACP_EPHEMERAL_CAPABILITY = "supported";
      await writeFile(
        join(cwd, "npx"),
        '#!/bin/sh\nexec "$BUN_PATH" run "$FIXTURE_PATH"\n',
        { mode: 0o755 },
      );
      codex.env.BUN_PATH = process.execPath;
      codex.env.FIXTURE_PATH = join(
        process.cwd(),
        "test/fixtures/fake-acp-agent.ts",
      );
      const result = await new SubprocessAcpAgentManager(config, {
        PATH: cwd,
      }).runAgent(agentInput(cwd));
      const events = readProtocolEvents(eventsPath);
      if (adapter === "old pin" && requested) {
        expect(result.status).toBe("failed");
        expect(result.error?.detail).toContain("ephemeral");
        expect(events).toEqual([]);
      } else {
        expect(result.status).toBe("completed");
        expect(events[0]?.params._meta).toHaveProperty("kyosoReadOnly", true);
        expect(events[0]?.params._meta?.codex).toEqual(
          requested ? { ephemeral: true } : undefined,
        );
      }
    },
  );

  test.each([undefined, false, true])(
    "custom Codex ACP with ephemeral=%s",
    async (ephemeral) => {
      const cwd = await fakeWorkspace();
      const eventsPath = join(cwd, "protocol-events.jsonl");
      const config = fakeAcpConfig("happy", {
        FAKE_ACP_PROTOCOL_EVENTS_FILE: eventsPath,
        FAKE_ACP_EPHEMERAL_CAPABILITY: "supported",
      });
      config.agents.codex.ephemeral = ephemeral;
      const result = await new SubprocessAcpAgentManager(config).runAgent(
        agentInput(cwd),
      );
      expect(result.status).toBe("completed");
      if (ephemeral)
        await waitFor(() => readProtocolEvents(eventsPath).length === 2);
      const events = readProtocolEvents(eventsPath);
      expect(events.map((event) => event.method)).toEqual(
        ephemeral ? ["session/new", "session/close"] : ["session/new"],
      );
      expect(events[0]?.params._meta).toEqual({
        kyosoTraceId: "tr_acp_integration",
        kyosoTool: "plan_review",
        kyosoNetworkMode: "model_only",
        kyosoReadOnly: true,
        ...(ephemeral ? { codex: { ephemeral: true } } : {}),
      });
      if (ephemeral) expect(events[1]?.params.sessionId).toBe("fake-session");
    },
  );

  test.each([
    ["missing", undefined],
    ["malformed", "malformed"],
    ["non-empty object", "nonempty"],
    ["array", "array"],
  ] as const)(
    "fails closed when ephemeral is requested with %s capability",
    async (_label, capability) => {
      const cwd = await fakeWorkspace();
      const eventsPath = join(cwd, "protocol-events.jsonl");
      const result = await new SubprocessAcpAgentManager(
        fakeAcpConfig(
          "happy",
          {
            ...(capability === undefined
              ? {}
              : { FAKE_ACP_EPHEMERAL_CAPABILITY: capability }),
            FAKE_ACP_PROTOCOL_EVENTS_FILE: eventsPath,
          },
          { ephemeral: true },
        ),
      ).runAgent(agentInput(cwd));

      expect(result.status).toBe("failed");
      expect(readProtocolEvents(eventsPath)).toEqual([]);
    },
  );

  test("does not retry an ephemeral session/new mismatch as persistent", async () => {
    const cwd = await fakeWorkspace();
    const eventsPath = join(cwd, "protocol-events.jsonl");
    const result = await new SubprocessAcpAgentManager(
      fakeAcpConfig(
        "happy",
        {
          FAKE_ACP_EPHEMERAL_CAPABILITY: "supported",
          FAKE_ACP_NEW_ERROR: "invalid_request",
          FAKE_ACP_PROTOCOL_EVENTS_FILE: eventsPath,
        },
        { ephemeral: true },
      ),
    ).runAgent(agentInput(cwd));

    expect(result.status).toBe("failed");
    expect(result.error?.detail).toContain("ephemeral");
    expect(readProtocolEvents(eventsPath).map((event) => event.method)).toEqual(
      ["session/new"],
    );
  });

  test.each([
    ["happy", "normal"],
    ["happy", "hang"],
    ["happy", "disconnect"],
    ["happy", "reject"],
    ["retry_then_auth_error", "disconnect"],
    ["retry_then_auth_error", "hang"],
    ["chunked", "reject"],
  ] as const)(
    "preserves %s when ephemeral close mode is %s",
    async (mode, closeMode) => {
      const cwd = await fakeWorkspace();
      const eventsPath = join(cwd, "protocol-events.jsonl");
      const pidPath = join(cwd, "agent.pid");
      const deadlineAtEpochMs = Date.now() + 1000;
      const config = fakeAcpConfig(
        mode,
        {
          FAKE_ACP_EPHEMERAL_CAPABILITY: "supported",
          FAKE_ACP_CLOSE_MODE: closeMode,
          FAKE_ACP_PROTOCOL_EVENTS_FILE: eventsPath,
          FAKE_ACP_PID_FILE: pidPath,
          ...(closeMode === "hang"
            ? { FAKE_ACP_PROMPT_RELEASE_AT: String(deadlineAtEpochMs - 150) }
            : {}),
        },
        { ephemeral: true },
      );
      const result = await new SubprocessAcpAgentManager(config).runAgent(
        agentInput(cwd, {
          deadlineAtEpochMs,
          ...(mode === "chunked" ? { maxOutputBytes: 3 } : {}),
        }),
      );
      if (mode === "happy") {
        expect(result).toMatchObject({
          status: "completed",
          stopReason: "end_turn",
          usage: { totalTokens: 20, inputTokens: 12, outputTokens: 8 },
        });
      } else if (mode === "chunked") {
        expect(result).toMatchObject({
          status: "failed",
          error: { code: "AGENT_OUTPUT_LIMIT" },
          rawText: "あ",
        });
      } else {
        expect(result.status).toBe("failed");
        expect(result.error?.code).toBe("AUTH_FAILED");
        expect(result.error?.detail).toContain("Authentication failed");
      }
      const pid = Number(await readFile(pidPath, "utf8"));
      await waitFor(() => !isProcessAlive(pid));
      expect(
        readProtocolEvents(eventsPath).map((event) => event.method),
      ).toEqual(["session/new", "session/close"]);
    },
  );

  test("keeps advisory notices out of review text and byte counts", async () => {
    const result = await new SubprocessAcpAgentManager(
      fakeAcpConfig("notice_then_final"),
    ).runAgent(agentInput(await fakeWorkspace()));
    expect(result.status).toBe("completed");
    expect(result.rawText).not.toContain("Model metadata");
    expect(result.warnings).toEqual([
      "Model metadata unavailable: Using fallback metadata.",
    ]);
    expect(result.messageBytes).toBe(Buffer.byteLength(result.rawText ?? ""));
  });

  test("preserves retry metrics when prompt rejects with an auth error", async () => {
    const result = await new SubprocessAcpAgentManager(
      fakeAcpConfig("retry_then_auth_error"),
    ).runAgent(agentInput(await fakeWorkspace()));
    expect(result.status).toBe("failed");
    expect(result.observedStreamRetries).toBe(1);
    expect(result.discardedRetryMessageBytes).toBe(15);
    expect(result.rawText).toBe("");
    expect(result.error?.message).toContain("authentication failed");
    expect(result.salvaged).toBeUndefined();
  });

  test("does not settle a spawned agent before asynchronous start tracing completes", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(fakeAcpConfig("happy"));
    let releaseStartedWrite: (() => void) | undefined;
    const startedWrite = new Promise<void>((resolve) => {
      releaseStartedWrite = resolve;
    });
    let onStartedCalled = false;

    const resultPromise = manager.runAgent(
      agentInput(cwd, {
        onStarted: () => {
          onStartedCalled = true;
          return startedWrite;
        },
      }),
    );

    await waitFor(() => onStartedCalled);
    let settled = false;
    void resultPromise.then(() => {
      settled = true;
    });
    await Bun.sleep(100);
    expect(settled).toBe(false);

    releaseStartedWrite?.();
    expect((await resultPromise).status).toBe("completed");
  });

  test("forwards the OpenRouter retry preset without exposing the key in output", async () => {
    const cwd = await fakeWorkspace();
    const key = "openrouter-subprocess-test-key";
    const manager = new SubprocessAcpAgentManager(
      openRouterAcpConfig(
        "happy",
        { OPENROUTER_API_KEY: key },
        { streamIdleTimeoutMs: 90_000 },
      ),
    );

    const result = await manager.runAgent(agentInput(cwd));

    expect(result.status).toBe("completed");
    expect(result.normalized?.summary).toContain(
      "OPENROUTER_API_KEY_PRESENT=true",
    );
    expect(result.normalized?.summary).toContain(
      "MODEL_PROVIDER=kyoso-openrouter",
    );
    expect(result.normalized?.summary).toContain(
      "CODEX_CONFIG_MODEL=openai/o4-mini",
    );
    expect(result.normalized?.summary).toContain(
      "CODEX_CONFIG_OPENROUTER_PRESET=true",
    );
    expect(result.normalized?.summary).toContain(
      "CODEX_CONFIG_STREAM_IDLE_TIMEOUT_MS=90000",
    );
    expect(JSON.stringify(result)).not.toContain(key);
    expect(result.executionIdentity).toEqual({
      providerRoute: "openrouter",
      requestedModel: "openai/o4-mini",
      reportingStatus: "requested_only",
    });
  });

  test("discards partial output when ACP reports a stream retry", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("retry_partial_then_final"),
    );
    const progress: AgentProgressEvent[] = [];
    const partial = '{"summary":"par';

    const result = await manager.runAgent(
      agentInput(cwd, { onProgress: (event) => progress.push(event) }),
    );

    expect(result.status).toBe("completed");
    expect(result.rawText).not.toContain(partial);
    expect(result.normalized?.findings[0]?.title).toBe(
      "Fake ACP subprocess finding",
    );
    expect(result.observedStreamRetries).toBe(1);
    expect(result.discardedRetryMessageBytes).toBe(
      Buffer.byteLength(partial, "utf8"),
    );
    const retries = progress.filter(
      (
        event,
      ): event is Extract<AgentProgressEvent, { type: "agent_retrying" }> =>
        event.type === "agent_retrying",
    );
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      type: "agent_retrying",
      agent: "codex",
      observedRetry: 1,
      attempt: 1,
      maxRetries: 3,
      reason: "Reconnecting... 1/3",
      discardedMessageBytes: Buffer.byteLength(partial, "utf8"),
    });
    expect(result.messageBytes).toBe(
      Buffer.byteLength(partial, "utf8") +
        Buffer.byteLength(result.rawText ?? "", "utf8"),
    );
    expect(JSON.stringify({ result, progress })).not.toContain(partial);
  });

  test("keeps only the final result across multiple stream retries", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("retry_twice_then_final"),
    );
    const progress: AgentProgressEvent[] = [];
    const firstPartial = '{"summary":"par';
    const secondPartial = '{"summary":"pas';

    const result = await manager.runAgent(
      agentInput(cwd, { onProgress: (event) => progress.push(event) }),
    );

    expect(result.status).toBe("completed");
    expect(result.rawText).not.toContain(firstPartial);
    expect(result.rawText).not.toContain(secondPartial);
    expect(result.normalized?.findings[0]?.title).toBe(
      "Fake ACP subprocess finding",
    );
    expect(result.observedStreamRetries).toBe(2);
    expect(result.discardedRetryMessageBytes).toBe(
      Buffer.byteLength(firstPartial, "utf8") +
        Buffer.byteLength(secondPartial, "utf8"),
    );
    expect(
      progress
        .filter(
          (
            event,
          ): event is Extract<AgentProgressEvent, { type: "agent_retrying" }> =>
            event.type === "agent_retrying",
        )
        .map((event) => event.observedRetry),
    ).toEqual([1, 2]);
  });

  test("uses an unknown-phase final retry epoch as a fallback", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("retry_then_unknown_final"),
    );
    const partial = '{"summary":"par';

    const result = await manager.runAgent(agentInput(cwd));

    expect(result.status).toBe("completed");
    expect(result.rawText).not.toContain(partial);
    expect(result.normalized?.findings[0]?.title).toBe(
      "Fake ACP subprocess finding",
    );
    expect(result.observedStreamRetries).toBe(1);
  });

  test("preserves retry metrics when output limit stops a retried ACP session", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("retry_then_overflow"),
    );
    const partial = '{"summary":"par';

    const result = await manager.runAgent(
      agentInput(cwd, {
        maxOutputBytes: Buffer.byteLength(partial, "utf8") + 1,
      }),
    );

    expect(result).toMatchObject({
      status: "failed",
      rawText: "{",
      error: { code: "AGENT_OUTPUT_LIMIT" },
      observedStreamRetries: 1,
      discardedRetryMessageBytes: Buffer.byteLength(partial, "utf8"),
    });
    expect(result.firstOutputAt).toBeDefined();
    expect(result.lastAcpUpdateAt).toBeDefined();
    expect(result.rawText).not.toContain(partial);
  });

  test("records only explicitly reported ACP provider and model metadata", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("happy", {
        FAKE_ACP_REPORTED_PROVIDER: "backend-provider",
        FAKE_ACP_REPORTED_MODEL: "backend-model-2026-07",
      }),
    );

    const result = await manager.runAgent(agentInput(cwd));

    expect(result.executionIdentity).toEqual({
      providerRoute: "codex_default",
      reportedProvider: "backend-provider",
      reportedModel: "backend-model-2026-07",
      reportingStatus: "reported",
    });
  });

  test("returns a structured failure before spawning an OpenRouter child when the key is missing", async () => {
    const cwd = await fakeWorkspace();
    const pidPath = join(cwd, "openrouter-agent.pid");
    const manager = new SubprocessAcpAgentManager(
      openRouterAcpConfig("happy", { FAKE_ACP_PID_FILE: pidPath }),
      { PATH: process.env.PATH ?? "" },
    );
    let startEvents = 0;

    const result = await manager.runAgent(
      agentInput(cwd, { onStarted: () => (startEvents += 1) }),
    );

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "OPENROUTER_KEY_MISSING" },
    });
    expect(result.error?.detail).toBeUndefined();
    expect(startEvents).toBe(0);
    expect(existsSync(pidPath)).toBe(false);
    expect(result.executionIdentity).toBeUndefined();
  });

  test("keeps a sanitized detail for an unexpected child-environment preflight failure", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(fakeAcpConfig("happy"), {});

    const result = await manager.runAgent(agentInput(cwd));

    expect(result).toMatchObject({
      status: "failed",
      error: {
        code: "AGENT_CONFIG_INVALID",
        detail: "PATH is required to launch ACP child agents.",
      },
    });
  });

  test("keeps malformed ACP output as a completed low-confidence parse fallback", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(fakeAcpConfig("garbage"));

    const result = await manager.runAgent(agentInput(cwd));

    expect(result.status).toBe("completed");
    expect(result.normalized?.findings[0]).toMatchObject({
      severity: "info",
      confidence: "low",
      title: "Agent output could not be parsed",
    });
    expect(result.normalized?.summary).toContain("No JSON object found");
  });

  test("counts streamed UTF-8 bytes exactly and cancels output above the cap", async () => {
    const cwd = await fakeWorkspace();
    const pidPath = join(cwd, "chunked-agent.pid");
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("chunked", { FAKE_ACP_PID_FILE: pidPath }),
    );

    const exact = await manager.runAgent(
      agentInput(cwd, { warnOutputBytes: 3, maxOutputBytes: 4 }),
    );
    expect(exact).toMatchObject({
      status: "completed",
      rawText: "あb",
      messageBytes: 4,
      thoughtBytes: 0,
      outputBytes: 4,
      outputWarningTriggered: true,
      usage: { totalTokens: 20, inputTokens: 12, outputTokens: 8 },
    });

    const over = await manager.runAgent(
      agentInput(cwd, { warnOutputBytes: 3, maxOutputBytes: 3 }),
    );
    expect(over).toMatchObject({
      status: "failed",
      rawText: "あ",
      messageBytes: 4,
      thoughtBytes: 0,
      outputBytes: 4,
      outputWarningTriggered: true,
      error: { code: "AGENT_OUTPUT_LIMIT" },
    });
    expect(over.error?.message).toContain("message: 4, thought: 0, total: 4");
    expect(over.error?.message).toContain(
      "user-global reviewBudget.maxAgentOutputBytes",
    );
    const pid = Number(await readFile(pidPath, "utf8"));
    await Bun.sleep(1_000);
    expect(isProcessAlive(pid)).toBe(false);
  });

  const cached = {
    totalTokens: 20,
    inputTokens: 12,
    outputTokens: 8,
    cachedReadTokens: 3,
    cachedWriteTokens: 2,
  };
  const zero = { totalTokens: 0, inputTokens: 0, outputTokens: 0 };
  for (const [name, usage, expected] of [
    ["cached", cached, cached],
    ["missing", undefined, undefined],
    ["null", null, undefined],
    [
      "invalid",
      { totalTokens: -1, inputTokens: "12", outputTokens: 1.5 },
      undefined,
    ],
    [
      "mixed",
      {
        totalTokens: 20,
        inputTokens: -1,
        outputTokens: 8,
        cachedReadTokens: "3",
      },
      { totalTokens: 20, outputTokens: 8 },
    ],
    ["zero", zero, zero],
  ] as const) {
    test(`normalizes ${name} prompt usage without counting session updates`, async () => {
      const config = fakeAcpConfig(
        "usage_compat",
        usage === undefined ? {} : { FAKE_ACP_USAGE: JSON.stringify(usage) },
      );
      const result = await new SubprocessAcpAgentManager(config).runAgent(
        agentInput(await fakeWorkspace()),
      );
      expect(result.status).toBe("completed");
      expect(result.usage).toEqual(expected);
    });
  }

  test("counts streamed thought text without retaining it as raw agent output", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("thought_chunked"),
    );

    const exact = await manager.runAgent(
      agentInput(cwd, { maxOutputBytes: 4 }),
    );
    expect(exact).toMatchObject({
      status: "completed",
      rawText: "b",
      messageBytes: 1,
      thoughtBytes: 3,
      outputBytes: 4,
      outputWarningTriggered: false,
    });

    const over = await manager.runAgent(agentInput(cwd, { maxOutputBytes: 3 }));
    expect(over).toMatchObject({
      status: "failed",
      rawText: "",
      messageBytes: 1,
      thoughtBytes: 3,
      outputBytes: 4,
      outputWarningTriggered: false,
      error: { code: "AGENT_OUTPUT_LIMIT" },
    });
  });

  test("salvages only complete strict JSON received before the hard breaker", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("valid_then_thought"),
    );
    const completed = await manager.runAgent(agentInput(cwd));
    const messageBytes = completed.messageBytes;
    expect(messageBytes).toBeGreaterThan(0);

    const limited = await manager.runAgent(
      agentInput(cwd, {
        warnOutputBytes: messageBytes,
        maxOutputBytes: messageBytes,
      }),
    );

    expect(limited).toMatchObject({
      status: "failed",
      error: { code: "AGENT_OUTPUT_LIMIT" },
      salvaged: true,
      messageBytes,
      thoughtBytes: 8,
      outputBytes: messageBytes! + 8,
      outputWarningTriggered: true,
      normalized: {
        summary: "salvaged output",
        testsToAdd: [
          "verify a complete primary finding remains after thought output crosses the hard limit",
        ],
        residualRisks: ["salvaged risk"],
        openQuestions: ["salvaged question"],
      },
    });
    expect(limited.normalized?.findings[0]?.title).toBe(
      "Salvaged complete finding",
    );
    expect(limited.outputBytes).toBe(
      (limited.messageBytes ?? 0) + (limited.thoughtBytes ?? 0),
    );
  });

  test("salvages an in-budget JSON prefix from an oversized message chunk", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("valid_with_overflow_suffix"),
    );
    const completed = await manager.runAgent(agentInput(cwd));
    const suffix = "あoverflow";
    expect(completed.rawText?.endsWith(suffix)).toBe(true);
    const jsonText = completed.rawText!.slice(0, -suffix.length);
    const maxOutputBytes = Buffer.byteLength(jsonText, "utf8") + 1;

    const limited = await manager.runAgent(agentInput(cwd, { maxOutputBytes }));

    expect(limited).toMatchObject({
      status: "failed",
      error: { code: "AGENT_OUTPUT_LIMIT" },
      salvaged: true,
      rawText: jsonText,
      messageBytes: completed.messageBytes,
      thoughtBytes: 0,
      outputBytes: completed.outputBytes,
      normalized: { summary: "salvaged output" },
    });
    expect(limited.normalized?.findings[0]?.title).toBe(
      "Salvaged complete finding",
    );
  });

  test("does not salvage partial JSON or a complete object missing required structure", async () => {
    const cwd = await fakeWorkspace();
    for (const mode of [
      "partial_then_thought",
      "invalid_then_thought",
    ] as const) {
      const manager = new SubprocessAcpAgentManager(fakeAcpConfig(mode));
      const completed = await manager.runAgent(agentInput(cwd));
      const messageBytes = completed.messageBytes;
      expect(messageBytes).toBeGreaterThan(0);

      const limited = await manager.runAgent(
        agentInput(cwd, { maxOutputBytes: messageBytes }),
      );
      expect(limited).toMatchObject({
        status: "failed",
        error: { code: "AGENT_OUTPUT_LIMIT" },
      });
      expect(limited.salvaged).toBeUndefined();
      expect(limited.normalized).toBeUndefined();
      expect(limited.outputBytes).toBe(
        (limited.messageBytes ?? 0) + (limited.thoughtBytes ?? 0),
      );
    }
  });

  test("rejects oversized ACP NDJSON lines before SDK buffering can grow unbounded", async () => {
    const cwd = await fakeWorkspace();
    const pidPath = join(cwd, "oversized-line-agent.pid");
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("oversized_ndjson_line", {
        FAKE_ACP_PID_FILE: pidPath,
        FAKE_ACP_LINE_BYTES: String(MAX_ACP_NDJSON_LINE_BYTES + 1),
      }),
    );

    const result = await manager.runAgent(
      agentInput(cwd, { timeoutMs: 10_000 }),
    );

    expect(result).toMatchObject({
      status: "failed",
      stopReason: "cancelled",
      error: { code: "AGENT_PROTOCOL_LIMIT" },
    });
    expect(result.error?.message).toContain(
      `${MAX_ACP_NDJSON_LINE_BYTES}-byte transport limit`,
    );
    const pid = Number(await readFile(pidPath, "utf8"));
    await Bun.sleep(1_000);
    expect(isProcessAlive(pid)).toBe(false);
  }, 15_000);

  test("classifies immediate ACP child crashes from stderr", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(fakeAcpConfig("crash"));
    let startEvents = 0;

    const result = await manager.runAgent(
      agentInput(cwd, { onStarted: () => (startEvents += 1) }),
    );

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("AUTH_FAILED");
    expect(result.error?.message).toContain("authentication failed");
    expect(result.error?.detail).toContain("auth failed");
    expect(startEvents).toBe(1);
  });

  test("does not relabel an unexpected launch error as a preflight failure", async () => {
    const cwd = await fakeWorkspace();
    const config = fakeAcpConfig("happy");
    const manager = new SubprocessAcpAgentManager({
      ...config,
      agents: {
        ...config.agents,
        codex: {
          ...config.agents.codex,
          args: ["\0"],
        },
      },
    });
    let startEvents = 0;

    const result = await manager.runAgent(
      agentInput(cwd, { onStarted: () => (startEvents += 1) }),
    );

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "AGENT_FAILED" },
    });
    expect(result.error?.code).not.toBe("AGENT_CONFIG_INVALID");
    expect(startEvents).toBe(0);
  });

  test.each(["plan", "default"])(
    "preserves existing Claude %s mode",
    async (mode) => {
      const cwd = await fakeWorkspace();
      const events = join(cwd, "setup-events");
      const manager = new SubprocessAcpAgentManager(
        fakeAcpConfig(
          "happy",
          {
            FAKE_ACP_CURRENT_MODE: mode,
            FAKE_ACP_REJECT_MODE: "1",
            FAKE_ACP_SETUP_EVENTS_FILE: events,
          },
          { agent: "claude" },
        ),
      );
      expect(
        (await manager.runAgent(agentInput(cwd, { agent: "claude" }))).status,
      ).toBe("completed");
      expect(setupEvents(events)).toEqual(["prompt"]);
    },
  );

  test.each(["missing", "unknown"])(
    "rejects %s Claude mode without prompting",
    async (mode) => {
      const cwd = await fakeWorkspace();
      const events = join(cwd, "setup-events");
      const manager = new SubprocessAcpAgentManager(
        fakeAcpConfig(
          "happy",
          {
            FAKE_ACP_OMIT_MODES: mode === "missing" ? "1" : "0",
            FAKE_ACP_CURRENT_MODE: "custom",
            FAKE_ACP_AVAILABLE_MODES: "custom",
            FAKE_ACP_SETUP_EVENTS_FILE: events,
          },
          { agent: "claude" },
        ),
      );
      const result = await manager.runAgent(
        agentInput(cwd, { agent: "claude" }),
      );
      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe("AGENT_MODE_UNAVAILABLE");
      expect(setupEvents(events)).toEqual([]);
    },
  );

  test("manual mode acknowledgement precedes every Claude prompt", async () => {
    const cwd = await fakeWorkspace();
    const events = join(cwd, "setup-events");
    const release = join(cwd, "mode-release");
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig(
        "happy",
        {
          FAKE_ACP_REQUIRE_MANUAL: "1",
          FAKE_ACP_SETUP_EVENTS_FILE: events,
          FAKE_ACP_MODE_RELEASE_FILE: release,
        },
        { agent: "claude" },
      ),
    );
    const result = manager.runAgent(agentInput(cwd, { agent: "claude" }));
    try {
      await waitFor(() => setupEvents(events).includes("mode-request:default"));
      expect(setupEvents(events)).toEqual(["mode-request:default"]);
    } finally {
      await writeFile(release, "release");
      await result;
    }
    expect((await result).status).toBe("completed");
    expect(setupEvents(events)).toEqual([
      "mode-request:default",
      "mode-acknowledged",
      "prompt",
    ]);
  });

  test("manual mode rejection prevents the Claude prompt", async () => {
    const cwd = await fakeWorkspace();
    const events = join(cwd, "setup-events");
    const pidPath = join(cwd, "agent.pid");
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig(
        "happy",
        {
          FAKE_ACP_SETUP_EVENTS_FILE: events,
          FAKE_ACP_REJECT_MODE: "1",
          FAKE_ACP_PID_FILE: pidPath,
        },
        { agent: "claude" },
      ),
    );
    const result = await manager.runAgent(agentInput(cwd, { agent: "claude" }));
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("AGENT_MODE_UNAVAILABLE");
    await waitFor(() => !isProcessAlive(Number(readFileSync(pidPath, "utf8"))));
    expect(setupEvents(events)).toEqual(["mode-request:default"]);
  });

  test.each(["mode", "effort"] as const)(
    "manual mode setup cancellation during %s prevents the Claude prompt",
    async (step) => {
      const cwd = await fakeWorkspace();
      const events = join(cwd, "setup-events");
      const pidPath = join(cwd, "agent.pid");
      const manager = new SubprocessAcpAgentManager(
        fakeAcpConfig(
          "happy",
          {
            FAKE_ACP_SETUP_EVENTS_FILE: events,
            FAKE_ACP_PID_FILE: pidPath,
            [step === "mode"
              ? "FAKE_ACP_MODE_RELEASE_FILE"
              : "FAKE_ACP_EFFORT_RELEASE_FILE"]: join(cwd, "unreleased"),
          },
          { agent: "claude", ...(step === "effort" ? { effort: "high" } : {}) },
        ),
      );
      const controller = new AbortController();
      const result = manager.runAgent(
        agentInput(cwd, {
          agent: "claude",
          signal: controller.signal,
        }),
      );
      const settled = result.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await waitFor(() =>
        setupEvents(events).includes(
          step === "mode" ? "mode-request:default" : "effort-request",
        ),
      );
      controller.abort(new KyosoCancellationError("cancel held setup"));
      expect(await settled).toMatchObject({
        error: { code: "REQUEST_CANCELLED" },
      });
      await waitFor(
        () => !isProcessAlive(Number(readFileSync(pidPath, "utf8"))),
      );
      expect(setupEvents(events)).not.toContain("prompt");
      if (step === "effort")
        expect(setupEvents(events)).toContain("mode-acknowledged");
    },
  );

  test("manual mode setup timeout prevents the Claude prompt", async () => {
    const cwd = await fakeWorkspace();
    const events = join(cwd, "setup-events");
    const pidPath = join(cwd, "agent.pid");
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig(
        "happy",
        {
          FAKE_ACP_SETUP_EVENTS_FILE: events,
          FAKE_ACP_PID_FILE: pidPath,
          FAKE_ACP_MODE_RELEASE_FILE: join(cwd, "unreleased"),
        },
        { agent: "claude" },
      ),
    );
    const result = await manager.runAgent(
      agentInput(cwd, { agent: "claude", timeoutMs: 1_000 }),
    );
    expect(result.status).toBe("timeout");
    expect(result.error?.code).toBe("AGENT_TIMEOUT");
    await waitFor(() => !isProcessAlive(Number(readFileSync(pidPath, "utf8"))));
    expect(setupEvents(events)).toEqual(["mode-request:default"]);
  });

  test("manual mode selection leaves Codex protocol unchanged", async () => {
    const cwd = await fakeWorkspace();
    const events = join(cwd, "setup-events");
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("happy", {
        FAKE_ACP_SETUP_EVENTS_FILE: events,
        FAKE_ACP_REJECT_MODE: "1",
      }),
    );
    expect((await manager.runAgent(agentInput(cwd))).status).toBe("completed");
    expect(setupEvents(events)).toEqual(["prompt"]);
  });

  test("manual mode remains required when optional Claude effort is rejected", async () => {
    const cwd = await fakeWorkspace();
    const events = join(cwd, "setup-events");
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig(
        "happy",
        {
          FAKE_ACP_REQUIRE_MANUAL: "1",
          FAKE_ACP_SETUP_EVENTS_FILE: events,
          FAKE_ACP_REJECT_CONFIG_OPTION: "1",
        },
        { agent: "claude", effort: "high" },
      ),
    );
    const result = await manager.runAgent(agentInput(cwd, { agent: "claude" }));
    expect(result.status).toBe("completed");
    expect(result.warnings).toHaveLength(1);
    expect(setupEvents(events)).toEqual([
      "mode-request:default",
      "mode-acknowledged",
      "effort-request",
      "prompt",
    ]);
  });

  test("forwards codex effort as reasoning_effort before prompting", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("happy", {}, { effort: "high" }),
    );

    const result = await manager.runAgent(agentInput(cwd));

    expect(result.status).toBe("completed");
    expect(result.normalized?.summary).toContain(
      "configOption=reasoning_effort:high",
    );
  });

  test("forwards claude effort as effort before prompting", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig("happy", {}, { agent: "claude", effort: "high" }),
    );

    const result = await manager.runAgent(agentInput(cwd, { agent: "claude" }));

    expect(result.status).toBe("completed");
    expect(result.normalized?.summary).toContain("configOption=effort:high");
  });

  test("does not send a session config option when effort is not configured", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(fakeAcpConfig("happy"));

    const result = await manager.runAgent(agentInput(cwd));

    expect(result.status).toBe("completed");
    expect(result.normalized?.summary).not.toContain("configOption=");
  });

  test("keeps the session running when the agent rejects the config option", async () => {
    const cwd = await fakeWorkspace();
    const manager = new SubprocessAcpAgentManager(
      fakeAcpConfig(
        "happy",
        { FAKE_ACP_REJECT_CONFIG_OPTION: "1" },
        { effort: "high" },
      ),
    );
    const originalError = console.error;
    const errorCalls: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errorCalls.push(args);
    };

    let result: Awaited<ReturnType<typeof manager.runAgent>>;
    try {
      result = await manager.runAgent(agentInput(cwd));
    } finally {
      console.error = originalError;
    }

    expect(result.status).toBe("completed");
    expect(result.normalized?.summary).not.toContain("configOption=");
    expect(errorCalls).toHaveLength(1);
    expect(errorCalls[0]?.[0]).toContain("configId=reasoning_effort");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings?.[0]).toContain("configId=reasoning_effort");
  });

  test.each([false, true])(
    "times out hung ACP sessions and terminates the child process (ephemeral=%p)",
    async (ephemeral) => {
      const cwd = await fakeWorkspace();
      const pidPath = join(cwd, "fake-agent.pid");
      const manager = new SubprocessAcpAgentManager(
        fakeAcpConfig(
          "hang",
          {
            FAKE_ACP_PID_FILE: pidPath,
            FAKE_ACP_EPHEMERAL_CAPABILITY: "supported",
          },
          { ephemeral },
        ),
      );

      const result = await manager.runAgent(
        agentInput(cwd, { timeoutMs: 200 }),
      );
      const pid = Number(await readFile(pidPath, "utf8"));

      expect(result.status).toBe("timeout");
      expect(result.error?.code).toBe("AGENT_TIMEOUT");
      expect(result.executionIdentity).toEqual({
        providerRoute: "codex_default",
        reportingStatus: "unknown",
      });
      await Bun.sleep(1_000);
      expect(isProcessAlive(pid)).toBe(false);
    },
  );

  test.each([false, true])(
    "cancels a hung ACP session and terminates its child process (ephemeral=%p)",
    async (ephemeral) => {
      const cwd = await fakeWorkspace();
      const pidPath = join(cwd, "cancelled-agent.pid");
      const manager = new SubprocessAcpAgentManager(
        fakeAcpConfig(
          "hang",
          {
            FAKE_ACP_PID_FILE: pidPath,
            FAKE_ACP_EPHEMERAL_CAPABILITY: "supported",
          },
          { ephemeral },
        ),
      );
      const controller = new AbortController();
      const progress: AgentProgressEvent[] = [];
      const result = manager.runAgent(
        agentInput(cwd, {
          signal: controller.signal,
          heartbeatMs: 10,
          onProgress: (event) => {
            progress.push(event);
          },
        }),
      );

      await waitFor(() => existsSync(pidPath));
      await waitFor(() =>
        progress.some((event) => event.type === "agent_waiting"),
      );
      controller.abort(new KyosoCancellationError("test cancellation"));

      await expect(result).rejects.toMatchObject({ code: "REQUEST_CANCELLED" });
      const pid = Number(await readFile(pidPath, "utf8"));
      await Bun.sleep(250);
      expect(isProcessAlive(pid)).toBe(false);
      expect(progress.some((event) => event.type === "agent_waiting")).toBe(
        true,
      );
    },
  );
});

type FakeAcpMode =
  | "happy"
  | "garbage"
  | "crash"
  | "hang"
  | "chunked"
  | "thought_chunked"
  | "valid_then_thought"
  | "invalid_then_thought"
  | "partial_then_thought"
  | "valid_with_overflow_suffix"
  | "notice_then_final"
  | "retry_then_auth_error"
  | "retry_partial_then_final"
  | "retry_twice_then_final"
  | "retry_then_unknown_final"
  | "retry_then_overflow"
  | "usage_compat"
  | "oversized_ndjson_line";

function fakeAcpConfig(
  mode: FakeAcpMode,
  env: Record<string, string> = {},
  options: { agent?: AgentName; effort?: string; ephemeral?: boolean } = {},
): KyosoConfig {
  const baseConfig = kyosoConfigSchema.parse(defaultConfig);
  const targetAgent = options.agent ?? "codex";
  const otherAgent: AgentName = targetAgent === "codex" ? "claude" : "codex";
  return {
    ...baseConfig,
    agents: {
      ...baseConfig.agents,
      [targetAgent]: {
        ...baseConfig.agents[targetAgent],
        command: "bun",
        args: ["run", join(process.cwd(), "test/fixtures/fake-acp-agent.ts")],
        env: {
          ...baseConfig.agents[targetAgent].env,
          FAKE_ACP_MODE: mode,
          ...env,
        },
        ...(targetAgent === "codex" && options.ephemeral !== undefined
          ? { ephemeral: options.ephemeral }
          : {}),
        ...(options.effort ? { effort: options.effort } : {}),
      },
      [otherAgent]: {
        ...baseConfig.agents[otherAgent],
        enabled: false,
      },
    },
  };
}

interface FakeAcpProtocolEvent {
  method: string;
  params: { _meta?: Record<string, unknown>; sessionId?: string };
}

function readProtocolEvents(path: string): FakeAcpProtocolEvent[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeAcpProtocolEvent);
}

function openRouterAcpConfig(
  mode: FakeAcpMode,
  env: Record<string, string> = {},
  openRouter: KyosoConfig["agents"]["codex"]["openRouter"] = {},
): KyosoConfig {
  const baseConfig = fakeAcpConfig(mode, env);
  return {
    ...baseConfig,
    agents: {
      ...baseConfig.agents,
      codex: {
        ...baseConfig.agents.codex,
        provider: "openrouter",
        model: "openai/o4-mini",
        openRouter,
      },
    },
  };
}

async function fakeWorkspace(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "kyoso-acp-"));
  await mkdir(join(cwd, "context"), { recursive: true });
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(
    join(cwd, "context/request.json"),
    JSON.stringify({ goal: "review plan" }),
    "utf8",
  );
  await writeFile(join(cwd, "src/foo.ts"), "export const foo = 1;\n", "utf8");
  return cwd;
}

function agentInput(
  workspaceDir: string,
  overrides: Partial<AgentRunInput> = {},
): AgentRunInput {
  return {
    traceId: "tr_acp_integration",
    agent: "codex",
    role: "combined_reviewer",
    tool: "plan_review",
    prompt: "review plan",
    workspaceDir,
    timeoutMs: 2_000,
    networkMode: "model_only",
    ...overrides,
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for condition");
}

function setupEvents(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}
