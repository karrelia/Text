import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../src/env";
import type { TgUpdate } from "../src/telegram";

// Коли OpenRouter прибирає модель, збережену в налаштуваннях, бот не має
// падати: запит іде на типову, зникла модель зникає з налаштувань, а людина
// отримує одне коротке пояснення.

const transcribe = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => "сказане слово"));
const tg = vi.hoisted(() => ({ sent: [] as { chatId: number; text: string }[] }));

vi.mock("../src/stt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/stt")>()),
  transcribe,
}));

vi.mock("../src/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/telegram")>();
  let messageId = 0;
  class FakeClient {
    async sendMessage(chatId: number, text: string) {
      tg.sent.push({ chatId, text });
      return { message_id: ++messageId, chat: { id: chatId } };
    }
    async editMessage(chatId: number, _id: number, text: string) {
      tg.sent.push({ chatId, text });
    }
    async answerCallback() {}
    async sendChatAction() {}
    async sendDocument() {}
    async setMyCommands() {}
    async downloadFile() {
      return { body: new Response("файл"), name: "voice.ogg" };
    }
  }
  return { ...actual, TelegramClient: FakeClient };
});

const { complete, isRetiredModelError, resetRetiredModels, takeModelSwaps } = await import(
  "../src/openrouter"
);
const { handleUpdate } = await import("../src/index");
const { COMMANDS } = await import("../src/handlers/commands");
const { DEFAULT_MODEL, forgetModel, loadSettings, updateSettings } = await import(
  "../src/settings"
);

const GONE = "google/gemini-2.5-flash";
const RETIRED_MESSAGE =
  `${GONE} is no longer available on OpenRouter: no provider serves this model anymore. ` +
  "See available models at https://openrouter.ai/models";

class MemoryKV {
  readonly data = new Map<string, string>();
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
  async get(key: string, type?: string) {
    const raw = this.data.get(key);
    if (raw === undefined) return null;
    return type === "json" ? JSON.parse(raw) : raw;
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async list() {
    return { keys: [], list_complete: true };
  }
}

/** Підставний OpenRouter: зниклі моделі відповідають 404, решта — текстом. */
function fakeOpenRouter(gone: string[]) {
  const models: string[] = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
    models.push(body.model);
    if (gone.includes(body.model)) {
      const message = `${body.model} is no longer available on OpenRouter: no provider serves this model anymore.`;
      return new Response(JSON.stringify({ error: { message } }), { status: 404 });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: `Відповідь від ${body.model}` } }] }),
      { status: 200 },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { models, fetchMock };
}

const USER = 42;
const OWNER = 7;
const CHAT = 100;
let kv: MemoryKV;
let env: Env;

beforeEach(async () => {
  resetRetiredModels();
  kv = new MemoryKV();
  env = {
    SETTINGS: kv,
    TELEGRAM_BOT_TOKEN: "123:SECRET",
    LLM_MODEL: "google/gemini-3.8-flash",
    VISION_MODEL: "google/gemini-3.8-flash",
    GROQ_API_KEY: "test",
    ALLOWED_USER_IDS: `${OWNER}, ${USER}`,
    TIMEZONE: "Europe/Kyiv",
  } as unknown as Env;
  await kv.put("meta:commands", JSON.stringify(COMMANDS));
  tg.sent.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const textMessages = [{ role: "user", content: "привіт" }];
const imageMessages = [
  {
    role: "user",
    content: [
      { type: "text", text: "Зчитай" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
    ],
  },
];

describe("розпізнавання помилки про зниклу модель", () => {
  it("ловить відповідь OpenRouter про зниклу модель і хибний id", () => {
    expect(isRetiredModelError(RETIRED_MESSAGE)).toBe(true);
    expect(isRetiredModelError("foo/bar is not a valid model ID")).toBe(true);
  });

  it("не плутає з іншими збоями", () => {
    expect(isRetiredModelError("Insufficient credits")).toBe(false);
    expect(isRetiredModelError("Rate limit exceeded")).toBe(false);
  });
});

describe("complete із зниклою моделлю", () => {
  it("повторює запит на типовій і запам'ятовує заміну", async () => {
    const { models } = fakeOpenRouter([GONE]);

    const text = await complete(env, GONE, textMessages, 0);

    expect(text).toBe("Відповідь від google/gemini-3.8-flash");
    expect(models).toEqual([GONE, "google/gemini-3.8-flash"]);
    expect(takeModelSwaps()).toEqual([
      { from: GONE, to: "google/gemini-3.8-flash", kind: "llm" },
    ]);
    expect(takeModelSwaps()).toEqual([]);
  });

  it("вдруге не стукає до зниклої моделі", async () => {
    const { models } = fakeOpenRouter([GONE]);
    await complete(env, GONE, textMessages, 0);
    models.length = 0;

    await complete(env, GONE, textMessages, 0);

    expect(models).toEqual(["google/gemini-3.8-flash"]);
  });

  it("для фото бере типову модель для фото", async () => {
    const { models } = fakeOpenRouter([GONE]);
    env = { ...env, VISION_MODEL: "anthropic/claude-haiku-5.5" } as Env;

    await complete(env, GONE, imageMessages, 0);

    expect(models.at(-1)).toBe("anthropic/claude-haiku-5.5");
    expect(takeModelSwaps()[0]?.kind).toBe("vision");
  });

  it("якщо зникла типова з конфігу, бере вбудовану в код", async () => {
    const { models } = fakeOpenRouter([GONE]);
    env = { ...env, LLM_MODEL: GONE } as Env;

    const text = await complete(env, GONE, textMessages, 0);

    expect(models).toEqual([GONE, DEFAULT_MODEL]);
    expect(text).toBe(`Відповідь від ${DEFAULT_MODEL}`);
  });

  it("інші помилки не підмінює", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { message: "Insufficient credits" } }), {
          status: 402,
        }),
      ),
    );

    await expect(complete(env, GONE, textMessages, 0)).rejects.toThrow("Insufficient credits");
    expect(takeModelSwaps()).toEqual([]);
  });
});

describe("forgetModel", () => {
  it("прибирає лише ту модель, що зникла, решту налаштувань не чіпає", async () => {
    await updateSettings(env, USER, { llmModel: GONE, style: "verbatim" });

    expect(await forgetModel(env, USER, "llmModel", GONE)).toBe(true);
    expect(await kv.get(`user:${USER}`, "json")).toEqual({ style: "verbatim" });
    expect((await loadSettings(env, USER)).llmModel).toBe("google/gemini-3.8-flash");
  });

  it("нічого не пише, якщо збережена інша модель", async () => {
    await updateSettings(env, USER, { llmModel: "openai/gpt-6-luna" });
    const put = vi.spyOn(kv, "put");

    expect(await forgetModel(env, USER, "llmModel", GONE)).toBe(false);
    expect(put).not.toHaveBeenCalled();
  });
});

describe("голосове із зниклою моделлю в налаштуваннях", () => {
  const voice = (updateId: number, from = USER): TgUpdate => ({
    update_id: updateId,
    message: {
      message_id: updateId,
      chat: { id: CHAT },
      from: { id: from },
      voice: { file_id: `AUDIO-${updateId}`, duration: 5, file_size: 1000 },
    },
  });

  it("обробляє запис, прибирає зниклу модель і коротко пояснює", async () => {
    fakeOpenRouter([GONE]);
    await updateSettings(env, USER, { llmModel: GONE });

    await handleUpdate(env, voice(1));

    const texts = tg.sent.map((message) => message.text);
    expect(texts).toContain("Відповідь від google/gemini-3.8-flash");
    expect(texts.some((text) => text.startsWith("⚠️ Не вдалося"))).toBe(false);
    const notice = texts.filter((text) => text.includes("більше недоступна"));
    expect(notice).toHaveLength(1);
    expect(notice[0]).toContain("/model");
    expect((await loadSettings(env, USER)).llmModel).toBe("google/gemini-3.8-flash");

    // Наступне голосове вже без пояснення: модель прибрано.
    tg.sent.length = 0;
    await handleUpdate(env, voice(2));
    expect(tg.sent.some((message) => message.text.includes("більше недоступна"))).toBe(false);
  });

  it("якщо зникла типова з wrangler.toml, пише власнику, а не людині", async () => {
    fakeOpenRouter([GONE]);
    env = { ...env, LLM_MODEL: GONE } as Env;

    await handleUpdate(env, voice(3));

    const toUser = tg.sent.filter((message) => message.chatId === CHAT);
    expect(toUser.some((message) => message.text.includes("більше недоступна"))).toBe(false);
    const toOwner = tg.sent.filter((message) => message.chatId === OWNER);
    expect(toOwner).toHaveLength(1);
    expect(toOwner[0]?.text).toContain("LLM_MODEL");
  });
});
