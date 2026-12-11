import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { PRESET_LLM_MODELS, PRESET_VISION_MODELS } from "../src/keyboards";
import { DEFAULT_MODEL, defaultsFor } from "../src/settings";

describe("типові моделі OpenRouter", () => {
  it("без змінних у конфігу береться DEFAULT_MODEL", () => {
    const defaults = defaultsFor({} as Env);
    expect(defaults.llmModel).toBe(DEFAULT_MODEL);
    expect(defaults.visionModel).toBe(DEFAULT_MODEL);
  });

  it("типова модель є першою в обох списках вибору", () => {
    expect(PRESET_LLM_MODELS[0]).toBe(DEFAULT_MODEL);
    expect(PRESET_VISION_MODELS[0]).toBe(DEFAULT_MODEL);
  });

  it("у списках немає моделей, яких OpenRouter більше не обслуговує", () => {
    const retired = ["google/gemini-2.5-flash", "google/gemini-2.5-pro", "qwen/qwen3-235b-a22b"];
    for (const model of [...PRESET_LLM_MODELS, ...PRESET_VISION_MODELS, DEFAULT_MODEL]) {
      expect(retired).not.toContain(model);
    }
  });
});
