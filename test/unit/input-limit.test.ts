import { Effect } from "effect";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { afterEach, describe, expect, test, vi } from "vitest";

import { LangfuseClient, type LangfuseTraceState } from "../../src/langfuse.js";

const TRUNCATION_MARKER =
  /\[\.\.\.input truncated by opencode-observability-plugin: \+(\d+) bytes cut\]$/;

const originalEnvironment = {
  publicKey: process.env.LANGFUSE_PUBLIC_KEY,
  secretKey: process.env.LANGFUSE_SECRET_KEY,
  inputLimitBytes: process.env.LANGFUSE_INPUT_LIMIT_BYTES,
};

afterEach(() => {
  vi.doUnmock("../../src/langfuse.js");
  vi.resetModules();
  vi.unstubAllGlobals();
  globalThis.langfuseOpencodeRuntimeState = undefined;
  if (originalEnvironment.publicKey === undefined) {
    delete process.env.LANGFUSE_PUBLIC_KEY;
  } else {
    process.env.LANGFUSE_PUBLIC_KEY = originalEnvironment.publicKey;
  }
  if (originalEnvironment.secretKey === undefined) {
    delete process.env.LANGFUSE_SECRET_KEY;
  } else {
    process.env.LANGFUSE_SECRET_KEY = originalEnvironment.secretKey;
  }
  if (originalEnvironment.inputLimitBytes === undefined) {
    delete process.env.LANGFUSE_INPUT_LIMIT_BYTES;
  } else {
    process.env.LANGFUSE_INPUT_LIMIT_BYTES =
      originalEnvironment.inputLimitBytes;
  }
});

describe("observation input limiter", () => {
  test("truncates oversized generation input to the byte limit and appends the cut marker", async () => {
    const unlimited = await captureGenerationInput();
    const limited = await captureGenerationInput({ inputLimitBytes: 256 });
    const originalBytes = utf8Bytes(unlimited);
    const limitedBytes = utf8Bytes(limited);
    const marker = TRUNCATION_MARKER.exec(limited);

    expect(originalBytes).toBeGreaterThan(256);
    expect(limitedBytes).toBeLessThanOrEqual(256);
    expect(marker).not.toBeNull();
    expect(Number(marker?.[1])).toBe(
      originalBytes - utf8Bytes(limited.slice(0, marker?.index)),
    );
    expect(limited.startsWith(unlimited.slice(0, 1))).toBe(true);
  });

  test("omits tool input and does not throw when args are undefined and the limit is positive", async () => {
    const { client, exporter, provider } = createClient({
      inputLimitBytes: 256,
    });

    client.traceUserMessage({
      sessionID: "session-undef-args",
      messageID: "user-undef-args",
      parts: [textPart("session-undef-args", "user-undef-args", "hello")],
    });
    client.startActiveGenerationStep({
      sessionID: "session-undef-args",
      assistantMessageID: "assistant-undef-args",
      agent: "build",
      model: { id: "test-model", providerID: "test-provider" },
      started: Date.now(),
    });

    expect(() => {
      client.traceToolStart({
        sessionID: "session-undef-args",
        callID: "call-undef-args",
        tool: "read",
        args: undefined,
        messageID: "assistant-undef-args",
        started: Date.now(),
      });
    }).not.toThrow();

    client.endActiveToolObservations("session-undef-args");
    client.endActiveGenerationSteps("session-undef-args");
    client.endActiveTurnObservations("session-undef-args");
    await provider.forceFlush();

    const tool = exporter
      .getFinishedSpans()
      .find((span) => span.name === "read");

    expect(tool).toBeDefined();
    expect(tool?.attributes["langfuse.observation.input"]).toBeUndefined();
  });

  test("omits the input attribute when the limit is 0", async () => {
    const spans = await captureGenerationSpans({ inputLimitBytes: 0 });
    const generation = spans.find(
      (span) => span.name === "opencode.generation",
    );

    expect(generation).toBeDefined();
    expect(
      generation?.attributes["langfuse.observation.input"],
    ).toBeUndefined();
  });

  test("leaves generation input unlimited when the option is not set", async () => {
    const input = await captureGenerationInput();

    expect(utf8Bytes(input)).toBeGreaterThan(256);
    expect(input).not.toMatch(TRUNCATION_MARKER);
    expect(JSON.parse(input)).toEqual(expect.any(Array));
  });

  test("leaves generation input unlimited when the limit is negative", async () => {
    const input = await captureGenerationInput({ inputLimitBytes: -1 });

    expect(utf8Bytes(input)).toBeGreaterThan(256);
    expect(input).not.toMatch(TRUNCATION_MARKER);
    expect(JSON.parse(input)).toEqual(expect.any(Array));
  });

  test("treats whitespace-only LANGFUSE_INPUT_LIMIT_BYTES as unset", async () => {
    process.env.LANGFUSE_INPUT_LIMIT_BYTES = " ";
    const { resolveInputLimitBytes } = await import("../../src/input-limit.js");
    const input = await captureGenerationInput({
      inputLimitBytes: resolveInputLimitBytes({
        env: process.env.LANGFUSE_INPUT_LIMIT_BYTES,
      }),
    });

    expect(utf8Bytes(input)).toBeGreaterThan(256);
    expect(input).not.toMatch(TRUNCATION_MARKER);
    expect(JSON.parse(input)).toEqual(expect.any(Array));
  });

  test("applies the limit to every langfuse.observation.input attribute", async () => {
    const { client, exporter, provider } = createClient({
      inputLimitBytes: 180,
    });
    const huge = "tool-arg-".repeat(80);

    client.traceUserMessage({
      sessionID: "session-all",
      messageID: "user-all",
      parts: [textPart("session-all", "user-all", huge)],
    });
    client.traceEvent({
      id: "event-all",
      sessionID: "session-all",
      name: "opencode.retry",
      timestamp: Date.now(),
      input: { payload: huge },
    });
    client.startActiveGenerationStep({
      sessionID: "session-all",
      assistantMessageID: "assistant-all",
      agent: "build",
      model: { id: "test-model", providerID: "test-provider" },
      started: Date.now(),
    });
    client.traceToolStart({
      sessionID: "session-all",
      callID: "call-all",
      tool: "read",
      args: { path: huge },
      messageID: "assistant-all",
      started: Date.now(),
    });
    client.endActiveToolObservations("session-all");
    client.endActiveGenerationSteps("session-all");
    client.endActiveTurnObservations("session-all");
    await provider.forceFlush();

    const inputs = exporter
      .getFinishedSpans()
      .map((span) => span.attributes["langfuse.observation.input"])
      .filter((value) => value !== undefined);

    expect(inputs.length).toBeGreaterThanOrEqual(4);
    for (const value of inputs) {
      expect(typeof value).toBe("string");
      if (typeof value === "string") {
        expect(utf8Bytes(value)).toBeLessThanOrEqual(180);
        expect(value).toMatch(TRUNCATION_MARKER);
      }
    }
  });

  test("reads LANGFUSE_INPUT_LIMIT_BYTES when the plugin option is omitted", async () => {
    const clientInputs: { inputLimitBytes?: number }[] = [];
    mockClientFactory(clientInputs);
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    process.env.LANGFUSE_INPUT_LIMIT_BYTES = "1024";

    const { createLangfuseRuntime } = await import("../../src/runtime.js");
    await Effect.runPromise(createLangfuseRuntime({}));

    expect(clientInputs).toEqual([
      expect.objectContaining({ inputLimitBytes: 1024 }),
    ]);
  });

  test("lets the plugin option override LANGFUSE_INPUT_LIMIT_BYTES", async () => {
    const clientInputs: { inputLimitBytes?: number }[] = [];
    mockClientFactory(clientInputs);
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    process.env.LANGFUSE_INPUT_LIMIT_BYTES = "1024";

    const { createLangfuseRuntime } = await import("../../src/runtime.js");
    await Effect.runPromise(createLangfuseRuntime({ inputLimitBytes: 2048 }));

    expect(clientInputs).toEqual([
      expect.objectContaining({ inputLimitBytes: 2048 }),
    ]);
  });

  test("decodes inputLimitBytes from plugin options", async () => {
    const { decodePluginInputLimitBytes } =
      await import("../../src/runtime.js");

    expect(decodePluginInputLimitBytes({ inputLimitBytes: 16384 })).toBe(16384);
    expect(decodePluginInputLimitBytes({ inputLimitBytes: 0 })).toBe(0);
    expect(decodePluginInputLimitBytes({ inputLimitBytes: -1 })).toBe(-1);
    expect(decodePluginInputLimitBytes({})).toBeUndefined();
    expect(
      decodePluginInputLimitBytes({ inputLimitBytes: "16384" }),
    ).toBeUndefined();
  });
});

function utf8Bytes(value: string) {
  return Buffer.byteLength(value, "utf8");
}

function textPart(sessionID: string, messageID: string, text: string) {
  return {
    id: `${messageID}-part`,
    sessionID,
    messageID,
    type: "text",
    text,
  };
}

function mockClientFactory(clientInputs: { inputLimitBytes?: number }[]) {
  vi.doMock("../../src/langfuse.js", () => ({
    createLangfuseClient: (input: { inputLimitBytes?: number }) => {
      clientInputs.push(input);
      return Effect.succeed({ id: "limit-client" });
    },
  }));
}

function createClient(input: { inputLimitBytes?: number } = {}) {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const traceState: LangfuseTraceState = {
    tracerName: "opencode-langfuse-plugin",
    tracer: provider.getTracer("opencode-langfuse-plugin"),
    abortedSessions: new Set<string>(),
    tracedMessageIds: new Set<string>(),
    tracedGenerationIds: new Set<string>(),
    tracedEventIds: new Set<string>(),
    tracedReasoningIds: new Set<string>(),
    generationSpansByMessageId: new Map(),
    activeGenerationStepsByMessageId: new Map(),
    toolMessageIdsByCallId: new Map(),
    assistantParts: new Map(),
    turnObservationsByMessageId: new Map(),
    latestTurnObservationsBySession: new Map(),
    activeToolObservations: new Map(),
    finalizedToolCallIds: new Set<string>(),
    activeGenerationSteps: new Map(),
    generationParentSpans: new Map(),
    generationInputsBySession: new Map(),
    generationInputSnapshotsBySession: new Map(),
    sessionParentIds: new Map(),
    sessionHistories: new Map(),
    pendingUserMessageIdsBySession: new Map(),
  };

  return {
    exporter,
    provider,
    client: new LangfuseClient({
      baseUrl: "https://cloud.langfuse.com",
      traceState,
      forceFlush: Effect.tryPromise(() => provider.forceFlush()),
      ...input,
    }),
  };
}

async function captureGenerationSpans(
  input: { inputLimitBytes?: number } = {},
) {
  const { client, exporter, provider } = createClient(input);
  const huge = "prompt-body-".repeat(80);

  client.traceUserMessage({
    sessionID: "session-limit",
    messageID: "user-limit",
    parts: [textPart("session-limit", "user-limit", huge)],
  });
  client.startActiveGenerationStep({
    sessionID: "session-limit",
    assistantMessageID: "assistant-limit",
    agent: "build",
    model: { id: "test-model", providerID: "test-provider" },
    started: Date.now(),
  });
  client.endActiveGenerationSteps("session-limit");
  client.endActiveTurnObservations("session-limit");
  await provider.forceFlush();

  return exporter.getFinishedSpans();
}

async function captureGenerationInput(
  input: { inputLimitBytes?: number } = {},
) {
  const spans = await captureGenerationSpans(input);
  const generation = spans.find((span) => span.name === "opencode.generation");
  const value = generation?.attributes["langfuse.observation.input"];

  if (typeof value !== "string") {
    throw new Error("Expected generation span to include observation input");
  }

  return value;
}
