import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../src/env";
import { PREFIX, formatPrice, modelsKeyboard } from "../src/keyboards";
import {
  byPrice,
  parsePrice,
  rankModels,
  resetCatalogCache,
  searchModels,
} from "../src/openrouter";

// Біля кожної моделі у переліках вибору — ціна з каталогу OpenRouter,
// а самі переліки йдуть від найдешевшої до найдорожчої.

const env = { OPENROUTER_API_KEY: "test" } as unknown as Env;

/** Каталог у тому вигляді, як його віддає /api/v1/models: ціна за токен. */
const CATALOG = [
  model("google/gemini-3.8-flash", "0.000000825", "0.000004125", ["text", "image"]),
  model("google/gemini-3.8-flash:batch", "0.000000375", "0.000001875", ["text", "image"]),
  model("anthropic/claude-haiku-5.5", "0.0000001", "0.0000005", ["text", "image"]),
  model("anthropic/claude-sonnet-5.5", "0.000002", "0.00001", ["text", "image"]),
  model("deepseek/deepseek-v4-flash", "0.00000009", "0.00000018", ["text"]),
  model("meta/muse-ember-1.1:free", "0", "0", ["text", "image"]),
  model("openrouter/auto", "-1", "-1", ["text", "image"]),
];

function model(id: string, prompt: string, completion: string, modalities: string[]) {
  return { id, name: id, architecture: { input_modalities: modalities }, pricing: { prompt, completion } };
}

function serveCatalog(data: unknown[] = CATALOG) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  resetCatalogCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parsePrice", () => {
  it("переводить ціну за токен у ціну за мільйон", () => {
    expect(parsePrice({ prompt: "0.000000825", completion: "0.000004125" })).toEqual({
      prompt: 0.825,
      completion: 4.125,
    });
  });

  it("безкоштовна модель має нульову ціну", () => {
    expect(parsePrice({ prompt: "0", completion: "0" })).toEqual({ prompt: 0, completion: 0 });
  });

  it("у маршрутизаторів і без даних ціни немає", () => {
    expect(parsePrice({ prompt: "-1", completion: "-1" })).toBeNull();
    expect(parsePrice(undefined)).toBeNull();
    expect(parsePrice({ prompt: "abc", completion: "1" })).toBeNull();
  });
});

describe("formatPrice", () => {
  it("показує вхід і вихід за мільйон токенів", () => {
    expect(formatPrice({ prompt: 0.825, completion: 4.125 })).toBe("$0.825 / $4.13");
    expect(formatPrice({ prompt: 0.1, completion: 0.5 })).toBe("$0.1 / $0.5");
    expect(formatPrice({ prompt: 2, completion: 10 })).toBe("$2 / $10");
    expect(formatPrice({ prompt: 30, completion: 180 })).toBe("$30 / $180");
  });

  it("безкоштовну називає безкоштовною", () => {
    expect(formatPrice({ prompt: 0, completion: 0 })).toBe("безкоштовно");
  });
});

describe("byPrice", () => {
  it("від найдешевшої, моделі без ціни в кінці, рівні лишаються на місці", () => {
    const sorted = byPrice([
      { id: "a", price: { prompt: 2, completion: 10 } },
      { id: "b", price: null },
      { id: "c", price: { prompt: 0.1, completion: 0.5 } },
      { id: "d", price: { prompt: 0.3, completion: 0.3 } },
      { id: "e" },
    ]);
    expect(sorted.map((item) => item.id)).toEqual(["c", "d", "a", "b", "e"]);
  });
});

describe("rankModels", () => {
  it("ставить ціни з каталогу і впорядковує від найдешевшої", async () => {
    serveCatalog();
    const ranked = await rankModels(env, [
      "anthropic/claude-sonnet-5.5",
      "google/gemini-3.8-flash",
      "anthropic/claude-haiku-5.5",
    ]);
    expect(ranked).toEqual([
      { id: "anthropic/claude-haiku-5.5", price: { prompt: 0.1, completion: 0.5 } },
      { id: "google/gemini-3.8-flash", price: { prompt: 0.825, completion: 4.125 } },
      { id: "anthropic/claude-sonnet-5.5", price: { prompt: 2, completion: 10 } },
    ]);
  });

  it("прибирає моделі, яких у каталозі вже немає", async () => {
    serveCatalog();
    const ranked = await rankModels(env, ["google/gemini-2.5-flash", "google/gemini-3.8-flash"]);
    expect(ranked.map((item) => item.id)).toEqual(["google/gemini-3.8-flash"]);
  });

  it("без каталогу лишає перелік як є, без цін", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    const ranked = await rankModels(env, ["b/two", "a/one"]);
    expect(ranked).toEqual([{ id: "b/two" }, { id: "a/one" }]);
  });

  it("каталог береться один раз і далі з пам'яті", async () => {
    const fetchMock = serveCatalog();
    await rankModels(env, ["google/gemini-3.8-flash"]);
    await rankModels(env, ["anthropic/claude-haiku-5.5"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("searchModels", () => {
  it("знайдене йде від найдешевшої, варіантів :batch немає", async () => {
    serveCatalog();
    const found = await searchModels(env, "a");
    const ids = found.map((item) => item.id);
    expect(ids).not.toContain("google/gemini-3.8-flash:batch");
    expect(ids).toEqual([
      "meta/muse-ember-1.1:free",
      "deepseek/deepseek-v4-flash",
      "anthropic/claude-haiku-5.5",
      "google/gemini-3.8-flash",
      "anthropic/claude-sonnet-5.5",
      "openrouter/auto",
    ]);
  });

  it("для фото лишає тільки моделі, що приймають зображення", async () => {
    serveCatalog();
    const found = await searchModels(env, "deepseek", { imageOnly: true });
    expect(found).toEqual([]);
  });
});

describe("modelsKeyboard з цінами", () => {
  it("пише ціну біля моделі, а в callback_data лише ідентифікатор", () => {
    const keyboard = modelsKeyboard(
      [
        { id: "anthropic/claude-haiku-5.5", price: { prompt: 0.1, completion: 0.5 } },
        { id: "google/gemini-3.8-flash", price: { prompt: 0.825, completion: 4.125 } },
        { id: "openrouter/auto", price: null },
      ],
      "google/gemini-3.8-flash",
    );
    const buttons = keyboard.inline_keyboard.flat();
    expect(buttons.map((button) => button.text)).toEqual([
      "anthropic/claude-haiku-5.5 · $0.1 / $0.5",
      "✅ google/gemini-3.8-flash · $0.825 / $4.13",
      "openrouter/auto",
    ]);
    expect(buttons[1]?.callback_data).toBe(`${PREFIX.model}google/gemini-3.8-flash`);
  });
});
