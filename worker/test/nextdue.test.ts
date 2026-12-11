import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../src/env";
import {
  NEXT_DUE_KEY,
  SAFETY_SCAN_MINUTES,
  deleteReminder,
  listReminders,
  parseNextDue,
  saveReminder,
  shouldScan,
} from "../src/reminders";

const tg = vi.hoisted(() => ({ sent: [] as string[], fail: false }));

vi.mock("../src/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/telegram")>();
  class FakeClient {
    async sendMessage(chatId: number, text: string) {
      if (tg.fail) throw new Error("мережа впала");
      tg.sent.push(text);
      return { message_id: 1, chat: { id: chatId } };
    }
  }
  return { ...actual, TelegramClient: FakeClient };
});

const { sendDueReminders } = await import("../src/index");

/** KV у пам'яті, що рахує запити: саме list вичерпував безкоштовний ліміт. */
class CountingKV {
  readonly data = new Map<string, string>();
  lists = 0;
  puts = 0;

  async put(key: string, value: string): Promise<void> {
    this.puts += 1;
    this.data.set(key, value);
  }

  async get(key: string, type?: string): Promise<unknown> {
    const raw = this.data.get(key);
    if (raw === undefined) return null;
    return type === "json" ? JSON.parse(raw) : raw;
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list(options: { prefix?: string; limit?: number } = {}) {
    this.lists += 1;
    const prefix = options.prefix ?? "";
    const keys = [...this.data.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort()
      .slice(0, options.limit ?? 1000)
      .map((name) => ({ name }));
    return { keys, list_complete: true };
  }
}

const at = (iso: string) => Date.parse(iso);
const MINUTE = 60_000;

let kv: CountingKV;
let env: Env;

/** Один запуск cron у заданий момент. */
async function tick(moment: number): Promise<number> {
  vi.setSystemTime(moment);
  return sendDueReminders(env);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  kv = new CountingKV();
  env = { SETTINGS: kv, TIMEZONE: "Europe/Kyiv" } as unknown as Env;
  tg.sent.length = 0;
  tg.fail = false;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("позначка найближчого нагадування", () => {
  it("розбирає те, що лежить у KV", () => {
    expect(parseNextDue(null)).toBeUndefined();
    expect(parseNextDue("none")).toBeNull();
    expect(parseNextDue("1700000000000")).toBe(1_700_000_000_000);
    expect(parseNextDue("сміття")).toBeUndefined();
  });

  it("перебирає, коли невідомо або коли час настав", () => {
    const now = at("2030-01-01T09:03:00Z");
    expect(shouldScan(undefined, now)).toBe(true);
    expect(shouldScan(now, now)).toBe(true);
    expect(shouldScan(now - MINUTE, now)).toBe(true);
    expect(shouldScan(now + MINUTE, now)).toBe(false);
    expect(shouldScan(null, now)).toBe(false);
  });

  it("раз на кілька хвилин перебирає попри позначку", () => {
    const safety = at("2030-01-01T09:00:00Z");
    expect(Math.floor(safety / MINUTE) % SAFETY_SCAN_MINUTES).toBe(0);
    expect(shouldScan(null, safety)).toBe(true);
    expect(shouldScan(safety + 3_600_000, safety)).toBe(true);
  });

  it("нове нагадування посуває позначку раніше, пізніше — ні", async () => {
    await kv.put(NEXT_DUE_KEY, "none");
    await saveReminder(env, 42, 100, "друге", at("2030-01-01T12:00:00Z"));
    expect(kv.data.get(NEXT_DUE_KEY)).toBe(String(at("2030-01-01T12:00:00Z")));

    await saveReminder(env, 42, 100, "перше", at("2030-01-01T10:00:00Z"));
    expect(kv.data.get(NEXT_DUE_KEY)).toBe(String(at("2030-01-01T10:00:00Z")));

    const puts = kv.puts;
    await saveReminder(env, 42, 100, "третє", at("2030-01-01T15:00:00Z"));
    // Сам запис нагадування — так, позначка — ні.
    expect(kv.puts).toBe(puts + 1);
    expect(kv.data.get(NEXT_DUE_KEY)).toBe(String(at("2030-01-01T10:00:00Z")));
  });

  it("без позначки нове нагадування її не вигадує", async () => {
    await saveReminder(env, 42, 100, "щось", at("2030-01-01T10:00:00Z"));
    expect(kv.data.has(NEXT_DUE_KEY)).toBe(false);
  });

  it("позначка не потрапляє у вибірку нагадувань", async () => {
    await kv.put(NEXT_DUE_KEY, "none");
    await saveReminder(env, 42, 100, "щось", at("2030-01-01T10:00:00Z"));
    expect(await listReminders(env, 42)).toHaveLength(1);
  });
});

describe("cron і запити list", () => {
  it("порожнє сховище: один перебір, далі тиша", async () => {
    await tick(at("2030-01-01T09:03:00Z"));
    expect(kv.lists).toBe(1);
    expect(kv.data.get(NEXT_DUE_KEY)).toBe("none");

    for (let minute = 4; minute <= 9; minute++) {
      await tick(at(`2030-01-01T09:0${minute}:00Z`));
    }
    expect(kv.lists).toBe(1);
  });

  it("нагадування приходить вчасно, а до того сховище не перебирається", async () => {
    await tick(at("2030-01-01T09:03:00Z"));
    await saveReminder(env, 42, 100, "подзвонити", at("2030-01-01T09:15:00Z"));
    const before = kv.lists;

    for (let moment = at("2030-01-01T09:04:00Z"); moment < at("2030-01-01T09:15:00Z"); moment += MINUTE) {
      expect(await tick(moment)).toBe(0);
    }
    // Лише страхувальний перебір о 09:10.
    expect(kv.lists).toBe(before + 1);
    expect(tg.sent).toHaveLength(0);

    expect(await tick(at("2030-01-01T09:15:00Z"))).toBe(1);
    expect(tg.sent[0]).toContain("подзвонити");
    expect(kv.data.get(NEXT_DUE_KEY)).toBe("none");
  });

  it("після спрацювання позначка показує на наступне", async () => {
    await kv.put(NEXT_DUE_KEY, "none");
    await saveReminder(env, 42, 100, "перше", at("2030-01-01T09:15:00Z"));
    await saveReminder(env, 77, 200, "друге", at("2030-01-01T11:00:00Z"));

    await tick(at("2030-01-01T09:15:00Z"));
    expect(tg.sent).toHaveLength(1);
    expect(kv.data.get(NEXT_DUE_KEY)).toBe(String(at("2030-01-01T11:00:00Z")));
  });

  it("повторюване: позначка переходить на наступне спрацювання", async () => {
    await kv.put(NEXT_DUE_KEY, "none");
    vi.setSystemTime(at("2030-01-01T09:00:00Z"));
    await saveReminder(env, 42, 100, "ліки", at("2030-01-01T09:15:00Z"), {
      every: 1,
      unit: "day",
    });

    await tick(at("2030-01-01T09:15:00Z"));
    expect(tg.sent).toHaveLength(1);
    expect(kv.data.get(NEXT_DUE_KEY)).toBe(String(at("2030-01-02T09:15:00Z")));
    expect(await listReminders(env, 42)).toHaveLength(1);
  });

  it("не вдалося надіслати — пробуємо на наступній хвилині", async () => {
    await kv.put(NEXT_DUE_KEY, "none");
    await saveReminder(env, 42, 100, "звіт", at("2030-01-01T09:15:00Z"));

    tg.fail = true;
    expect(await tick(at("2030-01-01T09:15:00Z"))).toBe(0);
    expect(kv.data.get(NEXT_DUE_KEY)).toBe(String(at("2030-01-01T09:15:00Z")));

    tg.fail = false;
    expect(await tick(at("2030-01-01T09:16:00Z"))).toBe(1);
    expect(tg.sent[0]).toContain("звіт");
  });

  it("видалене нагадування коштує щонайбільше один зайвий перебір", async () => {
    await kv.put(NEXT_DUE_KEY, "none");
    const key = await saveReminder(env, 42, 100, "зайве", at("2030-01-01T09:15:00Z"));
    await deleteReminder(env, key);

    await tick(at("2030-01-01T09:15:00Z"));
    expect(kv.lists).toBe(1);
    expect(kv.data.get(NEXT_DUE_KEY)).toBe("none");
    await tick(at("2030-01-01T09:16:00Z"));
    expect(kv.lists).toBe(1);
  });

  it("за добу з кількома нагадуваннями list далеко від ліміту 1 000", async () => {
    const start = at("2030-01-01T00:00:00Z");
    await kv.put(NEXT_DUE_KEY, "none");
    for (const hour of ["08:05", "12:37", "18:41", "21:59"]) {
      await saveReminder(env, 42, 100, `о ${hour}`, at(`2030-01-01T${hour}:00Z`));
    }
    const putsBefore = kv.puts;

    for (let minute = 0; minute < 1440; minute++) {
      await tick(start + minute * MINUTE);
    }

    expect(tg.sent).toHaveLength(4);
    // 144 страхувальних перебори плюс по одному на кожне нагадування.
    expect(kv.lists).toBeLessThanOrEqual(1440 / SAFETY_SCAN_MINUTES + 4);
    // Записів теж мало: позначка міняється лише після спрацювань.
    expect(kv.puts - putsBefore).toBeLessThan(20);
  });
});
