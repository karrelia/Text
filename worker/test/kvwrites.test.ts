import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../src/env";
import type { TgUpdate } from "../src/telegram";

// Безкоштовний план Cloudflare дає 1 000 записів у KV на добу. Ці тести
// стежать, щоб звичайне повідомлення не з'їдало ліміт непомітно.

const transcribe = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => "сказане слово"));
const processTranscript = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => "Готовий текст."));

const tg = vi.hoisted(() => ({ sent: [] as { chatId: number; text: string }[], fail: false }));

vi.mock("../src/stt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/stt")>()),
  transcribe,
}));

vi.mock("../src/openrouter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/openrouter")>()),
  processTranscript,
}));

vi.mock("../src/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/telegram")>();
  let messageId = 0;
  class FakeClient {
    async sendMessage(chatId: number, text: string) {
      if (tg.fail) throw new Error("мережа впала");
      tg.sent.push({ chatId, text });
      return { message_id: ++messageId, chat: { id: chatId } };
    }
    async editMessage() {}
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

const { handleUpdate, runScheduled } = await import("../src/index");
const { COMMANDS } = await import("../src/handlers/commands");
const { loadLastJob, loadLastTranscript, loadLastDocument, saveLastDocument } = await import(
  "../src/settings"
);
const { recent } = await import("../src/history");
const { ALERT_WINDOW_SECONDS, alertOwner, alertText } = await import("../src/alerts");

/** KV у пам'яті, що рахує записи й видалення — обидва йдуть у ліміт. */
class CountingKV {
  readonly data = new Map<string, string>();
  puts: string[] = [];
  deletes: string[] = [];
  failPuts = false;

  async put(key: string, value: string): Promise<void> {
    if (this.failPuts) throw new Error("KV put() limit exceeded for the day.");
    this.puts.push(key);
    this.data.set(key, value);
  }

  async get(key: string, type?: string): Promise<unknown> {
    const raw = this.data.get(key);
    if (raw === undefined) return null;
    return type === "json" ? JSON.parse(raw) : raw;
  }

  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    this.data.delete(key);
  }

  async list(options: { prefix?: string; limit?: number } = {}) {
    const prefix = options.prefix ?? "";
    const keys = [...this.data.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort()
      .slice(0, options.limit ?? 1000)
      .map((name) => ({ name }));
    return { keys, list_complete: true };
  }

  reset(): void {
    this.puts = [];
    this.deletes = [];
  }
}

const USER = 42;
const OTHER = 77;
const CHAT = 100;

let kv: CountingKV;
let env: Env;

beforeEach(async () => {
  kv = new CountingKV();
  env = {
    SETTINGS: kv,
    TELEGRAM_BOT_TOKEN: "123:SECRET",
    LLM_MODEL: "google/gemini-2.5-flash",
    GROQ_API_KEY: "test",
    ALLOWED_USER_IDS: `${USER}, ${OTHER}`,
    TIMEZONE: "Europe/Kyiv",
  } as unknown as Env;
  // Меню вже опубліковане — інакше перше повідомлення один раз запише його.
  await kv.put("meta:commands", JSON.stringify(COMMANDS));
  kv.reset();
  tg.sent.length = 0;
  tg.fail = false;
  transcribe.mockClear();
  processTranscript.mockClear();
});

const voice = (updateId: number, from = USER): TgUpdate => ({
  update_id: updateId,
  message: {
    message_id: updateId,
    chat: { id: CHAT },
    from: { id: from },
    voice: { file_id: `AUDIO-${updateId}`, duration: 12, file_size: 1000 },
  },
});

const text = (body: string, updateId: number): TgUpdate => ({
  update_id: updateId,
  message: { message_id: updateId, chat: { id: CHAT }, from: { id: USER }, text: body },
});

describe("записи в KV на повідомлення", () => {
  it("голосове — три записи: позначка від повторів, історія, останній прогін", async () => {
    await handleUpdate(env, voice(1));

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(kv.puts.map((key) => key.split(":")[0]).sort()).toEqual(["hist", "state", "update"]);
    expect(kv.deletes).toEqual([]);
  });

  it("коротка команда нічого не пише", async () => {
    await handleUpdate(env, text("/settings", 2));

    expect(kv.puts).toEqual([]);
    expect(kv.deletes).toEqual([]);
  });

  it("повтор того самого голосового не обробляється вдруге", async () => {
    await handleUpdate(env, voice(3));
    await handleUpdate(env, voice(3));

    expect(transcribe).toHaveBeenCalledTimes(1);
  });

  it("повтор помітний і з позначки в KV — коли пам'ять інша", async () => {
    await handleUpdate(env, voice(4));
    // Новий ізолят: те саме сховище, але порожня пам'ять. Імітуємо його
    // іншим об'єктом-обгорткою над тими самими даними.
    const other = Object.create(kv) as CountingKV;
    await handleUpdate({ ...env, SETTINGS: other } as unknown as Env, voice(4));

    expect(transcribe).toHaveBeenCalledTimes(1);
  });
});

describe("останній прогін в одному записі", () => {
  it("голосове зберігає і завдання, і сказане", async () => {
    await handleUpdate(env, voice(10));

    expect((await loadLastJob(env, USER))?.fileId).toBe("AUDIO-10");
    expect(await loadLastTranscript(env, USER)).toBe("Готовий текст.");
  });

  it("зчитаний документ не затирає сказане", async () => {
    await handleUpdate(env, voice(11));
    await saveLastDocument(env, USER, "акт обстеження");

    expect(await loadLastTranscript(env, USER)).toBe("Готовий текст.");
    expect(await loadLastDocument(env, USER)).toBe("акт обстеження");
  });

  it("ключі зі старої версії ще читаються", async () => {
    await kv.put(`last:${USER}`, "давнє сказане");
    await kv.put(`doc:${USER}`, "давній документ");
    await kv.put(`job:${USER}`, JSON.stringify({ kind: "voice", fileId: "OLD" }));

    expect(await loadLastTranscript(env, USER)).toBe("давнє сказане");
    expect(await loadLastDocument(env, USER)).toBe("давній документ");
    expect((await loadLastJob(env, USER))?.fileId).toBe("OLD");
  });

  it("сказане старше доби вже не підхоплюється", async () => {
    const day = 86_400_000;
    await kv.put(
      `state:${USER}`,
      JSON.stringify({ spoken: { value: "позавчорашнє", at: Date.now() - 2 * day } }),
    );

    expect(await loadLastTranscript(env, USER)).toBe("");
  });

  it("повторний прогін замінює запис в історії, а не додає новий", async () => {
    await handleUpdate(env, voice(12));
    const job = await loadLastJob(env, USER);
    const { rerun } = await import("../src/pipeline");
    const { TelegramClient } = await import("../src/telegram");

    processTranscript.mockResolvedValueOnce("Те саме, але списком.");
    await rerun(env, new TelegramClient("t"), CHAT, USER, job!, { note: "списком" });

    expect(await recent(env, USER)).toHaveLength(1);
  });
});

describe("сповіщення про збої", () => {
  it("приходять власнику без токена в тексті", async () => {
    const sent = await alertOwner(env, "cron", new Error("bot123:SECRET впав"));

    expect(sent).toBe(true);
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]?.chatId).toBe(USER);
    expect(tg.sent[0]?.text).toContain("cron");
    expect(tg.sent[0]?.text).not.toContain("SECRET");
  });

  it("однаковий збій не повторюється частіше за вікно", async () => {
    const now = Date.now();
    await alertOwner(env, "cron", new Error("раз"), now);
    await alertOwner(env, "cron", new Error("два"), now + 60_000);
    await alertOwner(env, "cron", new Error("три"), now + 120_000);

    expect(tg.sent).toHaveLength(1);
    // Позначка пишеться лише тоді, коли сповіщення справді пішло.
    expect(kv.puts.filter((key) => key.startsWith("alert:"))).toHaveLength(1);
  });

  it("після вікна приходить знову й каже, скільки промовчали", async () => {
    const now = Date.now();
    await alertOwner(env, "cron", new Error("раз"), now);
    await alertOwner(env, "cron", new Error("два"), now + 60_000);
    // Позначка в KV живе стільки ж, скільки вікно, — прибираємо її вручну.
    await kv.delete("alert:cron");
    await alertOwner(env, "cron", new Error("три"), now + ALERT_WINDOW_SECONDS * 1000 + 1);

    expect(tg.sent).toHaveLength(2);
    expect(tg.sent[1]?.text).toContain("ще 1 подібних");
  });

  it("різні види збоїв не глушать один одного", async () => {
    await alertOwner(env, "cron", new Error("раз"));
    await alertOwner(env, "reminder", new Error("два"));

    expect(tg.sent).toHaveLength(2);
  });

  it("інший ізолят бачить позначку й мовчить", async () => {
    await alertOwner(env, "cron", new Error("раз"));
    const other = Object.create(kv) as CountingKV;
    await alertOwner({ ...env, SETTINGS: other } as unknown as Env, "cron", new Error("два"));

    expect(tg.sent).toHaveLength(1);
  });

  it("доходить і тоді, коли KV вичерпало ліміт", async () => {
    kv.failPuts = true;
    const sent = await alertOwner(env, "update", new Error("KV put() limit exceeded"));

    expect(sent).toBe(true);
    expect(tg.sent[0]?.text).toContain("limit exceeded");
  });

  it("не кидає, коли Telegram недоступний", async () => {
    tg.fail = true;
    await expect(alertOwner(env, "cron", new Error("раз"))).resolves.toBe(false);
  });

  it("ALERT_CHAT_ID має перевагу над списком дозволених", async () => {
    await alertOwner({ ...env, ALERT_CHAT_ID: "555" } as Env, "cron", new Error("раз"));

    expect(tg.sent[0]?.chatId).toBe(555);
  });

  it("збій cron не зупиняє решту й надсилає сповіщення", async () => {
    // Список нагадувань ламається — це має дійти до власника.
    kv.list = async () => {
      throw new Error("list впав");
    };
    await kv.put("next:rem", "0");

    await expect(runScheduled(env)).resolves.toBeUndefined();
    expect(tg.sent.some((m) => m.text.includes("list впав"))).toBe(true);
  });

  it("помилку в іншого користувача власник теж бачить", async () => {
    transcribe.mockRejectedValueOnce(new Error("Groq 401"));
    await handleUpdate(env, voice(20, OTHER));

    const toOwner = tg.sent.filter((m) => m.chatId === USER);
    expect(toOwner).toHaveLength(1);
    expect(toOwner[0]?.text).toContain("Groq 401");
  });

  it("свою помилку власник бачить у чаті, без окремого сповіщення", async () => {
    transcribe.mockRejectedValueOnce(new Error("Groq 401"));
    await handleUpdate(env, voice(21));

    expect(tg.sent.filter((m) => m.text.startsWith("⚠️"))).toHaveLength(0);
  });

  it("текст сповіщення короткий і зрозумілий", () => {
    expect(alertText("reminder", "Error: x", 0)).toBe(
      "⚠️ voice2text-ua: Не вдалося надіслати нагадування\nError: x",
    );
  });
});
