import * as MediaService from "@/features/media/service/media.service";
import { getRateLimiter } from "@/lib/do/rate-limiter-binding";
import type { ApiContext } from "@/lib/orpc/context";
import { withoutControlCharacters } from "@/lib/unicode-text";

type AiEnvironment = {
  AI_ASSISTANT_ENABLED?: string;
  AI?: {
    run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
  };
};

export async function generate(
  context: ApiContext,
  input: { kind: "text" | "image"; content: string },
) {
  const env = context.env as unknown as AiEnvironment;
  if (env.AI_ASSISTANT_ENABLED !== "true" || !env.AI)
    return { status: "disabled" as const };
  try {
    const limiter = await getRateLimiter("workers-ai-daily-quota");
    if (
      !(await limiter.tryConsumeAiQuota(
        input.kind,
        input.kind === "text" ? 20 : 5,
      ))
    )
      return { status: "quota" as const };
    const content = input.content.slice(0, 4000);
    const operation =
      input.kind === "text"
        ? env.AI.run("@cf/qwen/qwen3.8-27b", {
            messages: [
              {
                role: "system",
                content:
                  '请用中文生成摘要及标签，仅返回 JSON 对象，格式为 {"summary":"摘要","tags":["标签"]}。',
              },
              { role: "user", content },
            ],
            max_tokens: 400,
          })
        : env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
            prompt: content.slice(0, 2048),
            steps: 4,
          });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("AI timeout")), 20000);
      }),
    ]).finally(() => clearTimeout(timer));
    if (input.kind === "text") {
      const response = (result as { response?: string }).response;
      const parsed: unknown = JSON.parse(response ?? "");
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !("summary" in parsed) ||
        !("tags" in parsed)
      )
        throw new Error("Invalid AI response");
      const { summary, tags } = parsed as { summary: unknown; tags: unknown };
      if (
        typeof summary !== "string" ||
        !Array.isArray(tags) ||
        !tags.every((tag) => typeof tag === "string")
      )
        throw new Error("Invalid AI response");
      return {
        status: "ok" as const,
        summary: withoutControlCharacters(summary, { emoji: true }),
        tags: (tags.slice(0, 8) as string[]).map((tag) =>
          withoutControlCharacters(tag, { emoji: true }),
        ),
      };
    }
    const image = (result as { image?: string }).image;
    if (!image) throw new Error("Missing AI image");
    const bytes = Uint8Array.from(atob(image), (character) =>
      character.charCodeAt(0),
    );
    const uploaded = await MediaService.upload(context, {
      file: new File([bytes], "ai-cover.jpg", { type: "image/jpeg" }),
    });
    if (!uploaded.data) throw new Error("AI image upload failed");
    return { status: "ok" as const, cover: uploaded.data };
  } catch {
    return { status: "failed" as const };
  }
}
