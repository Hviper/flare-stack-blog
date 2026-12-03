import { beforeEach, expect, it, vi } from "vitest";
import * as AiAssistant from "./services/ai-assistant.service";
import type { ApiContext } from "@/lib/orpc/context";

const mocks = vi.hoisted(() => ({
  quota: vi.fn(),
  run: vi.fn(),
  upload: vi.fn(),
}));
vi.mock("@/features/media/service/media.service", () => ({
  upload: mocks.upload,
}));
vi.mock("@/lib/do/rate-limiter-binding", () => ({
  getRateLimiter: () => ({ tryConsumeAiQuota: mocks.quota }),
}));

const context = (enabled?: string) =>
  ({
    env: { AI_ASSISTANT_ENABLED: enabled, AI: { run: mocks.run } },
  }) as unknown as ApiContext;
beforeEach(() => {
  mocks.quota.mockReset().mockResolvedValue(true);
  mocks.run.mockReset();
});

it("never calls AI while disabled", async () => {
  expect(
    await AiAssistant.generate(context(), { kind: "text", content: "text" }),
  ).toEqual({ status: "disabled" });
  expect(mocks.quota).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  const missingBinding = {
    env: { AI_ASSISTANT_ENABLED: "true" },
  } as unknown as ApiContext;
  expect(
    await AiAssistant.generate(missingBinding, {
      kind: "text",
      content: "text",
    }),
  ).toEqual({ status: "disabled" });
  expect(mocks.quota).not.toHaveBeenCalled();
});

it("blocks calls after quota is exhausted", async () => {
  mocks.quota.mockResolvedValue(false);
  expect(
    await AiAssistant.generate(context("true"), {
      kind: "image",
      content: "text",
    }),
  ).toEqual({ status: "quota" });
  expect(mocks.quota).toHaveBeenCalledWith("image", 5);
  expect(mocks.run).not.toHaveBeenCalled();
});

it("limits input and output and returns generated text", async () => {
  mocks.run.mockResolvedValue({
    response: '{"summary":"摘要","tags":["标签"]}',
  });
  const result = await AiAssistant.generate(context("true"), {
    kind: "text",
    content: "a".repeat(5000),
  });
  expect(result).toMatchObject({
    status: "ok",
    summary: "摘要",
    tags: ["标签"],
  });
  expect(mocks.quota).toHaveBeenCalledWith("text", 20);
  const [model, request] = mocks.run.mock.calls[0];
  expect(model).toBe("@cf/qwen/qwen3.8-27b");
  expect(request.max_tokens).toBe(400);
  expect(request.messages[1].content).toHaveLength(4000);
});

it("degrades when inference fails", async () => {
  mocks.run.mockRejectedValue(new Error("offline"));
  expect(
    await AiAssistant.generate(context("true"), {
      kind: "text",
      content: "text",
    }),
  ).toEqual({ status: "failed" });
});

it("degrades when inference times out", async () => {
  vi.useFakeTimers();
  try {
    mocks.run.mockReturnValue(new Promise(() => {}));
    const result = AiAssistant.generate(context("true"), {
      kind: "text",
      content: "text",
    });
    await vi.advanceTimersByTimeAsync(20000);
    expect(await result).toEqual({ status: "failed" });
  } finally {
    vi.useRealTimers();
  }
});

it("cleans generated control characters before an editor can save them", async () => {
  mocks.run.mockResolvedValue({
    response: JSON.stringify({ summary: "摘\u0000要", tags: ["标\u0000签"] }),
  });
  expect(
    await AiAssistant.generate(context("true"), {
      kind: "text",
      content: "text",
    }),
  ).toMatchObject({ status: "ok", summary: "摘要", tags: ["标签"] });
});

it("stores generated covers through the media service", async () => {
  mocks.run.mockResolvedValue({ image: btoa("image bytes") });
  mocks.upload.mockResolvedValue({ data: { id: 7 } });
  const result = await AiAssistant.generate(context("true"), {
    kind: "image",
    content: "article",
  });
  expect(result).toMatchObject({ status: "ok", cover: { id: 7 } });
  expect(mocks.run).toHaveBeenCalledWith(
    "@cf/black-forest-labs/flux-1-schnell",
    { prompt: "article", steps: 4 },
  );
  expect(mocks.upload).toHaveBeenCalledOnce();
});
