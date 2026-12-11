/**
 * Сповіщення власника про збої.
 *
 * Без них про падіння Worker'а можна було дізнатися лише з листа
 * Cloudflare або коли бот раптом замовк. Тепер короткий звіт приходить
 * у Telegram тому, хто бота розгорнув.
 *
 * Кому: `ALERT_CHAT_ID`, якщо задано, інакше перший ID з `ALLOWED_USER_IDS`.
 *
 * Головне — не засипати сповіщеннями: якщо щось зламалося всерйоз, cron
 * падатиме щохвилини. Тому однаковий за видом збій надсилаємо не частіше
 * ніж раз на `ALERT_WINDOW_SECONDS`. Перший бар'єр — пам'ять ізолята, він
 * нічого не коштує. Другий — позначка в KV, яку пишемо лише тоді, коли
 * сповіщення справді пішло, тож навіть за безперервного збою це кілька
 * записів на годину, а не на кожне повідомлення. Якщо збій саме в KV
 * (скажімо, вичерпано добовий ліміт), позначку записати не вийде — тоді
 * тримає лише пам'ять, і сповіщення про це все одно дійде.
 */

import { type Env, allowedUserIds } from "./env";
import { TelegramClient } from "./telegram";

export const ALERT_WINDOW_SECONDS = 1800;
const DETAIL_LIMIT = 500;

export type AlertKind = "update" | "cron" | "reminder" | "birthday" | "pipeline" | "model";

const TITLES: Record<AlertKind, string> = {
  update: "Збій обробки повідомлення",
  cron: "Збій планувальника (cron)",
  reminder: "Не вдалося надіслати нагадування",
  birthday: "Не вдалося надіслати привітання",
  pipeline: "Помилка обробки запису в іншого користувача",
  model: "Типова модель у wrangler.toml більше недоступна на OpenRouter",
};

interface Throttle {
  sentAt: number;
  /** Скільки подібних збоїв промовчали після останнього сповіщення. */
  skipped: number;
}

/** Як і для дублікатів оновлень: у тестах кожне сховище має свою пам'ять. */
const memory = new WeakMap<object, Map<AlertKind, Throttle>>();

function throttleFor(env: Env): Map<AlertKind, Throttle> {
  let map = memory.get(env.SETTINGS);
  if (!map) {
    map = new Map();
    memory.set(env.SETTINGS, map);
  }
  return map;
}

export function ownerChatId(env: Env): number | null {
  const explicit = Number.parseInt(env.ALERT_CHAT_ID ?? "", 10);
  if (Number.isFinite(explicit)) return explicit;
  const [first] = allowedUserIds(env);
  return first ?? null;
}

/** Текст помилки без токена бота і не довший за кілька рядків. */
export function describeFailure(env: Env, error: unknown): string {
  let text =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "невідома помилка");
  if (env.TELEGRAM_BOT_TOKEN) text = text.split(env.TELEGRAM_BOT_TOKEN).join("***");
  return text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}…` : text;
}

export function alertText(kind: AlertKind, detail: string, skipped: number): string {
  const lines = [`⚠️ voice2text-ua: ${TITLES[kind]}`, detail];
  if (skipped > 0) lines.push(`(і ще ${skipped} подібних після попереднього сповіщення)`);
  return lines.join("\n");
}

/**
 * Надсилає сповіщення, якщо такого виду ще не надсилали в цьому вікні.
 * Ніколи не кидає: сповіщення про збій не має ставати новим збоєм.
 * Повертає true, якщо сповіщення пішло.
 */
export async function alertOwner(
  env: Env,
  kind: AlertKind,
  error: unknown,
  now: number = Date.now(),
): Promise<boolean> {
  try {
    const chatId = ownerChatId(env);
    if (chatId === null || !env.TELEGRAM_BOT_TOKEN) return false;

    const throttles = throttleFor(env);
    const known = throttles.get(kind);
    if (known && now - known.sentAt < ALERT_WINDOW_SECONDS * 1000) {
      known.skipped += 1;
      return false;
    }

    // Інший ізолят міг уже сповістити — це видно з позначки в KV.
    const marker = `alert:${kind}`;
    try {
      if (await env.SETTINGS.get(marker)) {
        throttles.set(kind, { sentAt: now, skipped: (known?.skipped ?? 0) + 1 });
        return false;
      }
    } catch {
      // KV недоступне — покладаємось на пам'ять.
    }

    const skipped = known?.skipped ?? 0;
    throttles.set(kind, { sentAt: now, skipped: 0 });

    await new TelegramClient(env.TELEGRAM_BOT_TOKEN).sendMessage(
      chatId,
      alertText(kind, describeFailure(env, error), skipped),
    );

    try {
      await env.SETTINGS.put(marker, String(now), { expirationTtl: ALERT_WINDOW_SECONDS });
    } catch {
      // Не вдалося записати — тримає пам'ять.
    }
    return true;
  } catch (failure) {
    console.error("Не вдалося надіслати сповіщення про збій", failure);
    return false;
  }
}
