import { Readable, Writable } from "node:stream";
import { join } from "node:path";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk/unstable";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

let initialized = false;
const mode = process.env.FAKE_ACP_MODE ?? "happy";
let manualAcknowledged = false;
let receivedConfigOption: { configId: string; value: unknown } | undefined;

if (process.env.FAKE_ACP_PID_FILE) {
  writeFileSync(process.env.FAKE_ACP_PID_FILE, String(process.pid));
}

if (mode === "hang_ignore_sigterm") {
  process.on("SIGTERM", () => undefined);
}

if (mode === "crash") {
  console.error("auth failed: fake ACP crash");
  process.exit(1);
}

if (mode === "oversized_ndjson_line") {
  const lineBytes = Number(process.env.FAKE_ACP_LINE_BYTES);
  if (!Number.isSafeInteger(lineBytes) || lineBytes <= 0) {
    throw new Error("FAKE_ACP_LINE_BYTES must be a positive integer");
  }
  process.stdout.write("x".repeat(lineBytes));
  await new Promise(() => {});
}

const app = agent({ name: "kyoso-fake-acp-agent" })
  .onRequest(methods.agent.initialize, () => {
    initialized = true;
    const markers: Record<string, unknown> = {
      supported: {},
      malformed: true,
      nonempty: { enabled: true },
      array: [],
    };
    const marker = markers[process.env.FAKE_ACP_EPHEMERAL_CAPABILITY ?? ""];
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        ...(marker === undefined
          ? {}
          : {
              sessionCapabilities: { close: {}, _meta: { ephemeral: marker } },
            }),
      },
      authMethods: [],
    };
  })
  .onRequest(methods.agent.session.new, (ctx) => {
    if (!initialized) {
      throw RequestError.internalError({ details: "Not initialized" });
    }
    recordProtocolEvent("session/new", ctx.params);
    if (process.env.FAKE_ACP_NEW_ERROR === "invalid_request") {
      throw RequestError.invalidRequest(
        undefined,
        "Codex did not create an ephemeral session.",
      );
    }
    return {
      sessionId: "fake-session",
      ...(process.env.FAKE_ACP_OMIT_MODES === "1"
        ? {}
        : {
            modes: {
              currentModeId: process.env.FAKE_ACP_CURRENT_MODE ?? "auto",
              availableModes: (
                process.env.FAKE_ACP_AVAILABLE_MODES ?? "auto,default,plan"
              )
                .split(",")
                .map((id) => ({ id, name: id })),
            },
          }),
    };
  })
  .onRequest(methods.agent.session.close, (ctx) => {
    recordProtocolEvent("session/close", ctx.params);
    const closeMode = process.env.FAKE_ACP_CLOSE_MODE;
    if (closeMode === "hang") return new Promise(() => {});
    if (closeMode === "disconnect") process.exit(0);
    if (closeMode === "reject") {
      throw RequestError.invalidRequest(undefined, "fake close was rejected");
    }
    return {};
  })
  .onRequest(methods.agent.session.setMode, async (ctx) => {
    recordSetupEvent(`mode-request:${ctx.params.modeId}`);
    if (
      ctx.params.sessionId !== "fake-session" ||
      ctx.params.modeId !== "default" ||
      process.env.FAKE_ACP_REJECT_MODE === "1"
    ) {
      throw RequestError.invalidRequest({ policy: "fake ACP mode rejected" });
    }
    await waitForSetupRelease(process.env.FAKE_ACP_MODE_RELEASE_FILE);
    manualAcknowledged = true;
    recordSetupEvent("mode-acknowledged");
    return {};
  })
  .onRequest(methods.agent.session.setConfigOption, async (ctx) => {
    recordSetupEvent("effort-request");
    await waitForSetupRelease(process.env.FAKE_ACP_EFFORT_RELEASE_FILE);
    if (process.env.FAKE_ACP_REJECT_CONFIG_OPTION === "1") {
      throw RequestError.invalidRequest({
        policy: "fake ACP config option rejected",
      });
    }
    receivedConfigOption = {
      configId: ctx.params.configId,
      value: ctx.params.value,
    };
    return { configOptions: [] };
  })
  .onRequest(methods.agent.session.prompt, async (ctx) => {
    recordSetupEvent("prompt");
    const releaseAt = Number(process.env.FAKE_ACP_PROMPT_RELEASE_AT);
    if (releaseAt > Date.now()) await Bun.sleep(releaseAt - Date.now());
    if (process.env.FAKE_ACP_REQUIRE_MANUAL === "1" && !manualAcknowledged) {
      throw RequestError.invalidRequest({ policy: "Manual mode required" });
    }
    const notifyMessageChunk = async (
      text: string,
      messageId: string,
      phase?: "commentary" | "final_answer",
    ): Promise<void> => {
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text },
          ...(phase === undefined ? {} : { _meta: { codex: { phase } } }),
        } as never,
      });
    };
    const notifyRetry = async (message: string): Promise<void> => {
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "session_info_update",
          _meta: { codex: { error: { willRetry: true, message } } },
        } as never,
      });
    };

    if (mode === "hang" || mode === "hang_ignore_sigterm") {
      await new Promise(() => {});
    }

    if (mode === "garbage") {
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "fake-message",
          content: {
            type: "text",
            text: "this is not json",
          },
        },
      });
      return { stopReason: "end_turn", usage: fakeUsage() };
    }

    if (mode === "chunked") {
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "fake-message",
          content: { type: "text", text: "あ" },
        },
      });
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "fake-message",
          content: { type: "text", text: "b" },
        },
      });
      return { stopReason: "end_turn", usage: fakeUsage() };
    }

    if (mode === "thought_chunked") {
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          messageId: "fake-thought",
          content: { type: "text", text: "あ" },
        },
      });
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "fake-message",
          content: { type: "text", text: "b" },
        },
      });
      return { stopReason: "end_turn", usage: fakeUsage() };
    }

    if (
      mode === "valid_then_thought" ||
      mode === "invalid_then_thought" ||
      mode === "partial_then_thought" ||
      mode === "valid_with_overflow_suffix"
    ) {
      const salvageOpinion = {
        summary: "salvaged output",
        findings: [
          {
            severity: "high",
            category: "test",
            title: "Salvaged complete finding",
            evidence: "the complete JSON arrived before the hard breaker",
            recommendation: "retain this finding while blocking the review",
            confidence: "high",
          },
        ],
        testsToAdd: [
          "verify a complete primary finding remains after thought output crosses the hard limit",
        ],
        residualRisks: ["salvaged risk"],
        openQuestions: ["salvaged question"],
      };
      const text =
        mode === "partial_then_thought"
          ? '{"summary":"partial","findings":['
          : mode === "valid_with_overflow_suffix"
            ? `${JSON.stringify(salvageOpinion)}あoverflow`
            : JSON.stringify(
                mode === "invalid_then_thought"
                  ? {
                      summary: salvageOpinion.summary,
                      findings: salvageOpinion.findings,
                      testsToAdd: salvageOpinion.testsToAdd,
                      residualRisks: salvageOpinion.residualRisks,
                    }
                  : salvageOpinion,
              );
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "fake-message",
          content: { type: "text", text },
        },
      });
      if (mode === "valid_with_overflow_suffix") {
        return { stopReason: "end_turn", usage: fakeUsage() };
      }
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          messageId: "fake-thought",
          content: { type: "text", text: "overflow" },
        },
      });
      return { stopReason: "end_turn", usage: fakeUsage() };
    }

    const promptText = promptToText(
      (ctx.params as { prompt?: unknown }).prompt,
    );
    if (promptText.includes("Role: finding_verifier")) {
      const verdict = process.env.FAKE_ACP_VERDICT ?? "confirmed";
      const verdicts = findingIdsFromPrompt(promptText).map((findingId) => ({
        findingId,
        verdict,
        reasoning: `fake verifier ${verdict}; KYOSO_CHILD_AGENT=${process.env.KYOSO_CHILD_AGENT ?? ""}`,
        evidence: "fake verifier evidence",
      }));
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "fake-message",
          content: {
            type: "text",
            text: JSON.stringify({ verdicts }),
          },
        },
      });
      return { stopReason: "end_turn", usage: fakeUsage() };
    }

    const manifest = await ctx.client.request(methods.client.fs.readTextFile, {
      sessionId: ctx.params.sessionId,
      path: "context/request.json",
    });
    const selectedFile = await ctx.client.request(
      methods.client.fs.readTextFile,
      {
        sessionId: ctx.params.sessionId,
        path: join(process.cwd(), "src/foo.ts"),
      },
    );
    const codexConfig = readCodexConfigMetadata();
    const baseSummary =
      manifest.content.includes("review plan") &&
      selectedFile.content.includes("export const foo = 1")
        ? `fake ACP subprocess read snapshot context and selected file; ANTHROPIC_MODEL=${process.env.ANTHROPIC_MODEL ?? ""}; OPENROUTER_API_KEY_PRESENT=${hasEnv("OPENROUTER_API_KEY")}; MODEL_PROVIDER=${process.env.MODEL_PROVIDER ?? ""}; CODEX_CONFIG_MODEL=${codexConfig.model}; CODEX_CONFIG_OPENROUTER_PRESET=${codexConfig.hasOpenRouterPreset}; CODEX_CONFIG_STREAM_IDLE_TIMEOUT_MS=${codexConfig.streamIdleTimeoutMs ?? ""}`
        : "fake ACP subprocess reviewed the prompt";
    const opinion = {
      summary: receivedConfigOption
        ? `${baseSummary}; configOption=${receivedConfigOption.configId}:${String(receivedConfigOption.value)}`
        : baseSummary,
      findings:
        process.env.FAKE_ACP_FINDING_SEVERITY === "none"
          ? []
          : [
              {
                severity: process.env.FAKE_ACP_FINDING_SEVERITY ?? "low",
                category: "test",
                title: "Fake ACP subprocess finding",
                evidence: "fake ACP agent completed the ACP session",
                recommendation: "Keep this integration contract under CI.",
                confidence: "high",
              },
            ],
      testsToAdd: ["fake ACP subprocess test"],
      residualRisks: ["fake ACP subprocess residual risk"],
      openQuestions: [],
    };
    if (mode === "notice_then_final") {
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Model metadata unavailable",
          description: "Using fallback metadata.",
        },
      });
    }
    if (mode === "retry_then_auth_error") {
      await notifyMessageChunk('{"summary":"par', "msg-a");
      await notifyRetry("Reconnecting... 1/3");
      throw RequestError.authRequired({ message: "Authentication failed" });
    }
    if (mode === "retry_partial_then_final") {
      await notifyMessageChunk('{"summary":"par', "msg-a");
      await notifyRetry("Reconnecting... 1/3");
      await notifyMessageChunk(
        JSON.stringify(opinion),
        "msg-b",
        "final_answer",
      );
      return { stopReason: "end_turn", usage: fakeUsage() };
    }
    if (mode === "retry_twice_then_final") {
      await notifyMessageChunk('{"summary":"par', "msg-a");
      await notifyRetry("Reconnecting... 1/3");
      await notifyMessageChunk('{"summary":"pas', "msg-b");
      await notifyRetry("Reconnecting... 2/3");
      await notifyMessageChunk(
        JSON.stringify(opinion),
        "msg-c",
        "final_answer",
      );
      return { stopReason: "end_turn", usage: fakeUsage() };
    }
    if (mode === "retry_then_unknown_final") {
      await notifyMessageChunk('{"summary":"par', "msg-a");
      await notifyRetry("Reconnecting... 1/3");
      await notifyMessageChunk(JSON.stringify(opinion), "msg-b");
      return { stopReason: "end_turn", usage: fakeUsage() };
    }
    if (mode === "retry_then_overflow") {
      await notifyMessageChunk('{"summary":"par', "msg-a");
      await notifyRetry("Reconnecting... 1/3");
      await notifyMessageChunk(
        JSON.stringify(opinion),
        "msg-b",
        "final_answer",
      );
      return { stopReason: "end_turn", usage: fakeUsage() };
    }
    await ctx.client.notify(methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "fake-message",
        content: {
          type: "text",
          text: JSON.stringify(opinion),
        },
      },
    });
    if (mode === "usage_compat") {
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "token_usage",
          usage: { totalTokens: 20 },
        },
      });
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 999,
          size: 1000,
          cumulativeUsage: { totalTokens: 999 },
        },
      });
      const raw = process.env.FAKE_ACP_USAGE;
      const usage: unknown = raw === undefined ? undefined : JSON.parse(raw);
      return { stopReason: "end_turn", usage };
    }
    return {
      stopReason: terminalStopReason(mode),
      usage: fakeUsage(),
      ...fakeExecutionMetadata(),
    };
  });

const stream = ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
);

const connection = app.connect(stream);
await connection.closed;

function promptToText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt)) return prompt.map(promptToText).join("\n");
  if (typeof prompt === "object" && prompt !== null) {
    const record = prompt as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if ("content" in record) return promptToText(record.content);
    return Object.values(record).map(promptToText).join("\n");
  }
  return "";
}

function findingIdsFromPrompt(prompt: string): string[] {
  return Array.from(prompt.matchAll(/^Finding ID: (.+)$/gm)).map(
    (match) => match[1] ?? "",
  );
}

function hasEnv(key: string): boolean {
  return (process.env[key]?.trim().length ?? 0) > 0;
}

function fakeUsage() {
  return { totalTokens: 20, inputTokens: 12, outputTokens: 8 };
}

function fakeExecutionMetadata(): {
  _meta?: { provider?: string; model?: string };
} {
  const provider = process.env.FAKE_ACP_REPORTED_PROVIDER;
  const model = process.env.FAKE_ACP_REPORTED_MODEL;
  return provider || model
    ? {
        _meta: {
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
        },
      }
    : {};
}

function terminalStopReason(value: string) {
  if (value === "max_tokens") return "max_tokens" as const;
  if (value === "max_turn_requests") return "max_turn_requests" as const;
  if (value === "refusal") return "refusal" as const;
  if (value === "cancelled") return "cancelled" as const;
  return "end_turn" as const;
}

function readCodexConfigMetadata(): {
  model: string;
  hasOpenRouterPreset: boolean;
  streamIdleTimeoutMs?: number;
} {
  const raw = process.env.CODEX_CONFIG;
  if (!raw) return { model: "", hasOpenRouterPreset: false };
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return { model: "", hasOpenRouterPreset: false };
    const providers = parsed.model_providers;
    const openRouterPreset =
      isRecord(providers) && isRecord(providers["kyoso-openrouter"])
        ? providers["kyoso-openrouter"]
        : undefined;
    return {
      model: typeof parsed.model === "string" ? parsed.model : "",
      hasOpenRouterPreset: openRouterPreset !== undefined,
      streamIdleTimeoutMs:
        typeof openRouterPreset?.stream_idle_timeout_ms === "number"
          ? openRouterPreset.stream_idle_timeout_ms
          : undefined,
    };
  } catch {
    return { model: "", hasOpenRouterPreset: false };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recordSetupEvent(event: string): void {
  if (process.env.FAKE_ACP_SETUP_EVENTS_FILE) {
    appendFileSync(process.env.FAKE_ACP_SETUP_EVENTS_FILE, `${event}\n`);
  }
}

function recordProtocolEvent(method: string, params: unknown): void {
  const path = process.env.FAKE_ACP_PROTOCOL_EVENTS_FILE;
  if (!path) return;
  appendFileSync(path, `${JSON.stringify({ method, params })}\n`);
}

async function waitForSetupRelease(path: string | undefined): Promise<void> {
  while (path && !existsSync(path)) await Bun.sleep(10);
}
