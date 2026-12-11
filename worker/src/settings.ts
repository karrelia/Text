/** Персональні налаштування користувача у Workers KV. */

import {
  type Env,
  type SttProvider,
  defaultProvider,
  defaultSttModel,
  isSttProvider,
} from "./env";
import { DEFAULT_STYLE, STYLES } from "./prompts";

export interface UserSettings {
  llmModel: string;
  visionModel: string;
  sttProvider: SttProvider;
  sttModel: string;
  style: string;
  glossary: string;
  extraPrompt: string;
  /** Розпізнавати прохання нагадати без команди /remind. */
  autoRemind: boolean;
  /** Місто для прогнозу погоди. */
  city: string;
}

/** Те, що реально лежить у KV: лише явно змінені користувачем поля. */
type StoredSettings = Partial<UserSettings>;

/** Типова модель OpenRouter для тексту й фото, якщо у wrangler.toml нічого не задано. */
export const DEFAULT_MODEL = "google/gemini-3.8-flash";

export function defaultsFor(env: Env): UserSettings {
  const provider = defaultProvider(env);
  return {
    llmModel: env.LLM_MODEL || DEFAULT_MODEL,
    visionModel: env.VISION_MODEL || DEFAULT_MODEL,
    sttProvider: provider,
    sttModel: defaultSttModel(env, provider),
    style: DEFAULT_STYLE,
    glossary: "",
    extraPrompt: "",
    autoRemind: true,
    city: env.CITY || "",
  };
}

function sanitize(stored: StoredSettings, defaults: UserSettings): UserSettings {
  const provider =
    stored.sttProvider && isSttProvider(stored.sttProvider)
      ? stored.sttProvider
      : defaults.sttProvider;
  const style = stored.style && stored.style in STYLES ? stored.style : defaults.style;

  return {
    llmModel: stored.llmModel || defaults.llmModel,
    visionModel: stored.visionModel || defaults.visionModel,
    sttProvider: provider,
    sttModel: stored.sttModel || defaults.sttModel,
    style,
    glossary: stored.glossary ?? defaults.glossary,
    extraPrompt: stored.extraPrompt ?? defaults.extraPrompt,
    // ?? а не ||: false — це осмислений вибір, а не «порожньо».
    autoRemind: stored.autoRemind ?? defaults.autoRemind,
    city: stored.city ?? defaults.city,
  };
}

const key = (userId: number) => `user:${userId}`;

export async function loadSettings(env: Env, userId: number): Promise<UserSettings> {
  const stored = await env.SETTINGS.get<StoredSettings>(key(userId), "json");
  return sanitize(stored ?? {}, defaultsFor(env));
}

/**
 * Записує лише передані поля. Те, чого користувач не чіпав, лишається
 * незаданим і надалі береться з wrangler.toml — так нову типову модель
 * достатньо змінити в конфізі.
 */
export async function updateSettings(
  env: Env,
  userId: number,
  patch: StoredSettings,
): Promise<void> {
  const stored = (await env.SETTINGS.get<StoredSettings>(key(userId), "json")) ?? {};
  await env.SETTINGS.put(key(userId), JSON.stringify({ ...stored, ...patch }));
}

/**
 * Прибирає збережену модель, якщо це саме та, що зникла з OpenRouter, —
 * далі людина користується типовою з wrangler.toml. Повертає true, коли
 * справді було що прибрати: тільки тоді є про що повідомляти.
 */
export async function forgetModel(
  env: Env,
  userId: number,
  field: "llmModel" | "visionModel",
  model: string,
): Promise<boolean> {
  const stored = await env.SETTINGS.get<StoredSettings>(key(userId), "json");
  if (!stored || stored[field] !== model) return false;
  const { [field]: _gone, ...rest } = stored;
  await env.SETTINGS.put(key(userId), JSON.stringify(rest));
  return true;
}

export async function resetSettings(env: Env, userId: number): Promise<void> {
  await env.SETTINGS.delete(key(userId));
}

/**
 * Останній прогін користувача: завдання, сказане й зчитане.
 *
 * Раніше це були три окремі ключі (`job:`, `last:`, `doc:`), і кожне
 * голосове чи фото писало у KV два-три рази лише заради них. Безкоштовно
 * записів лише 1 000 на добу, тож тепер усе лежить в одному записі
 * `state:<userId>` і пишеться одним put на прогін.
 *
 * Кожне поле має свою позначку часу і живе добу від власного запису, як і
 * раніше жили окремі ключі: фото не має продовжувати життя розшифровці
 * вчорашнього голосового.
 */
const LAST_TTL_SECONDS = 86_400;
const stateKey = (userId: number) => `state:${userId}`;

interface Stamped<T> {
  value: T;
  at: number;
}

interface LastState {
  job?: Stamped<LastJob>;
  /** Сказане в останньому голосовому — для `/remind` без тексту. */
  spoken?: Stamped<string>;
  /** Останній зчитаний чи заповнений документ — для таблиці й бланків. */
  document?: Stamped<string>;
}

/**
 * Останній прогін: що саме обробляли і чим. Потрібен, щоб перепрогнати той
 * самий запис іншою моделлю чи стилем — file_id у Telegram лишається
 * дійсним, тож аудіо й знімок можна завантажити повторно.
 */
export interface LastJob {
  kind: "voice" | "photo" | "text";
  /** Для «text» порожній: джерело лежить у `transcript`, файлу немає. */
  fileId: string;
  /** Решта сторінок альбому. Порожньо — знімок один. */
  fileIds?: string[];
  fileName?: string;
  mimeType?: string;
  caption?: string;
  /** Сирий результат розпізнавання — дозволяє не платити за STT удруге. */
  transcript?: string;
  /**
   * Вказівка на цей запис: «зроби списком», «пиши англійською». Живе разом
   * із записом і не чіпає налаштувань — наступне голосове почнеться з чистого
   * аркуша.
   */
  note?: string;
  /**
   * Ключ цього запису в історії. Повторний прогін замінює саме його, а не
   * додає ще один рядок.
   */
  historyKey?: string;
}

function fresh<T>(stamped: Stamped<T> | undefined, now: number): T | undefined {
  if (!stamped) return undefined;
  return now - stamped.at < LAST_TTL_SECONDS * 1000 ? stamped.value : undefined;
}

async function readState(env: Env, userId: number): Promise<LastState> {
  return (await env.SETTINGS.get<LastState>(stateKey(userId), "json")) ?? {};
}

/**
 * Оновлює останній прогін одним записом. Передані поля замінюються, решта
 * лишається як була (якщо ще не застаріла).
 */
export async function saveLastRun(
  env: Env,
  userId: number,
  run: { job?: LastJob; spoken?: string; document?: string },
  now: number = Date.now(),
): Promise<void> {
  const previous = await readState(env, userId);
  const alive = <T>(stamped: Stamped<T> | undefined) =>
    fresh(stamped, now) === undefined ? undefined : stamped;

  const spoken = run.spoken?.trim();
  const document = run.document?.trim();
  const next: LastState = {
    job: run.job ? { value: run.job, at: now } : alive(previous.job),
    spoken: spoken ? { value: spoken, at: now } : alive(previous.spoken),
    document: document ? { value: document, at: now } : alive(previous.document),
  };

  await env.SETTINGS.put(stateKey(userId), JSON.stringify(next), {
    expirationTtl: LAST_TTL_SECONDS,
  });
}

/**
 * Остання розшифровка користувача. Потрібна, щоб `/remind` без тексту
 * підхоплював щойно надиктоване — відповідати на повідомлення в Telegram
 * незручно, а це найчастіший сценарій.
 */
export async function saveLastTranscript(
  env: Env,
  userId: number,
  text: string,
): Promise<void> {
  if (!text.trim()) return;
  await saveLastRun(env, userId, { spoken: text });
}

export async function loadLastTranscript(env: Env, userId: number): Promise<string> {
  const spoken = fresh((await readState(env, userId)).spoken, Date.now());
  if (spoken) return spoken;
  // Ключ зі старої версії: доживе добу після оновлення й зникне сам.
  return (await env.SETTINGS.get(`last:${userId}`)) ?? "";
}

export async function saveLastJob(
  env: Env,
  userId: number,
  job: LastJob,
): Promise<void> {
  await saveLastRun(env, userId, { job });
}

export async function loadLastJob(env: Env, userId: number): Promise<LastJob | null> {
  const job =
    fresh((await readState(env, userId)).job, Date.now()) ??
    // Ключ зі старої версії: доживе добу після оновлення й зникне сам.
    (await env.SETTINGS.get<LastJob>(`job:${userId}`, "json"));
  if (!job) return null;

  // Текстовому прогону нема чого перезавантажувати — джерело зберігається
  // разом із ним. Аудіо й знімок без file_id перепрогнати неможливо.
  if (job.kind === "text") return job.transcript?.trim() ? job : null;
  if ((job.kind !== "voice" && job.kind !== "photo") || !job.fileId) return null;
  return job;
}

/**
 * Очікування власної вказівки: людина натиснула «Своя вказівка», і наступне
 * її повідомлення — це вказівка, а не нова нотатка чи прохання нагадати.
 *
 * Живе п'ять хвилин: забуте очікування з'їло б випадкове повідомлення, а
 * набрати одну фразу довше п'яти хвилин ніхто не буде.
 */
const ASK_TTL_SECONDS = 300;
const askKey = (userId: number) => `ask:${userId}`;

export async function askForNote(env: Env, userId: number): Promise<void> {
  await env.SETTINGS.put(askKey(userId), "1", { expirationTtl: ASK_TTL_SECONDS });
}

/** Повертає true один раз — далі очікування знято. */
export async function takeNoteRequest(env: Env, userId: number): Promise<boolean> {
  if (!(await env.SETTINGS.get(askKey(userId)))) return false;
  await env.SETTINGS.delete(askKey(userId));
  return true;
}

/**
 * Знімає очікування, якщо воно є. Викликається на кожному голосовому й
 * фото, тож спершу дешеве читання: видалення в KV рахується в той самий
 * добовий ліміт, що й запис, а очікування майже ніколи немає.
 */
export async function clearNoteRequest(env: Env, userId: number): Promise<void> {
  if (!(await env.SETTINGS.get(askKey(userId)))) return;
  await env.SETTINGS.delete(askKey(userId));
}

/** Останній зчитаний із фото документ — джерело для вивантаження в таблицю. */
export async function saveLastDocument(
  env: Env,
  userId: number,
  text: string,
): Promise<void> {
  if (!text.trim()) return;
  await saveLastRun(env, userId, { document: text });
}

export async function loadLastDocument(env: Env, userId: number): Promise<string> {
  const document = fresh((await readState(env, userId)).document, Date.now());
  if (document) return document;
  // Ключ зі старої версії: доживе добу після оновлення й зникне сам.
  return (await env.SETTINGS.get(`doc:${userId}`)) ?? "";
}

/**
 * Витрати за добу. Загальна сума є в OpenRouter, але «скільки з'їв оцей
 * запис» і «скільки набігло сьогодні» видно лише звідси — а саме ці два
 * числа й показують, чи варта обрана модель своїх грошей.
 *
 * Ключ — локальна дата користувача, щоб «сьогодні» збігалося з тим, що
 * людина вважає сьогоднішнім днем. Живе сорок днів.
 */
const SPEND_TTL_SECONDS = 3_456_000;
const spendKey = (userId: number, day: string) => `spend:${userId}:${day}`;

export async function addSpending(
  env: Env,
  userId: number,
  day: string,
  amount: number,
): Promise<number> {
  if (!(amount > 0)) return await spentToday(env, userId, day);
  const total = (await spentToday(env, userId, day)) + amount;
  await env.SETTINGS.put(spendKey(userId, day), total.toFixed(6), {
    expirationTtl: SPEND_TTL_SECONDS,
  });
  return total;
}

export async function spentToday(
  env: Env,
  userId: number,
  day: string,
): Promise<number> {
  const raw = await env.SETTINGS.get(spendKey(userId, day));
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Яке меню команд уже опубліковане в Telegram.
 *
 * Bot API зберігає перелік у себе, тож нові команди з'являються в списку
 * лише після setMyCommands — сам по собі deploy його не оновлює. Тримаємо
 * зліпок опублікованого, щоб смикати Telegram рівно тоді, коли перелік
 * справді змінився, а не на кожне повідомлення.
 */
const MENU_KEY = "meta:commands";

export async function menuPublished(env: Env, fingerprint: string): Promise<boolean> {
  return (await env.SETTINGS.get(MENU_KEY)) === fingerprint;
}

export async function rememberMenu(env: Env, fingerprint: string): Promise<void> {
  await env.SETTINGS.put(MENU_KEY, fingerprint);
}

/**
 * Захист від повторної обробки: Telegram перешле оновлення знову, якщо ми
 * не встигли відповісти вчасно, а відповідаємо ми лише після обробки.
 *
 * Перевірка — це читання, воно дешеве. А от позначку в KV пишемо лише для
 * повільних оновлень (`claimUpdate`): повтор приходить тільки тоді, коли
 * обробка тривала довше за терпіння Telegram, тобто для голосових, фото,
 * довгого тексту й кнопок, що переганяють запис. Коротка команда відповідає
 * за мить, і позначка для неї — витрачений запис із ліміту в 1 000 на добу.
 *
 * Перед KV стоїть пам'ять ізолята: повтор найчастіше потрапляє в той самий
 * екземпляр і відсікається без жодного звернення до сховища.
 */
const UPDATE_TTL_SECONDS = 600;
const MEMORY_LIMIT = 500;
const updateKey = (updateId: number) => `update:${updateId}`;

/**
 * Пам'ять прив'язана до сховища: у робочому Worker'і воно одне на ізолят,
 * а в тестах кожен тест має своє — і не бачить оновлень сусіда.
 */
const recentUpdates = new WeakMap<object, Map<number, number>>();

function memoryFor(env: Env): Map<number, number> {
  let memory = recentUpdates.get(env.SETTINGS);
  if (!memory) {
    memory = new Map();
    recentUpdates.set(env.SETTINGS, memory);
  }
  return memory;
}

function noteInMemory(env: Env, updateId: number, now: number): boolean {
  const memory = memoryFor(env);
  const seenAt = memory.get(updateId);
  if (seenAt !== undefined && now - seenAt < UPDATE_TTL_SECONDS * 1000) return true;

  memory.set(updateId, now);
  if (memory.size > MEMORY_LIMIT) {
    // Map пам'ятає порядок вставки — найстаріші йдуть першими.
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
  return false;
}

/** true, якщо це оновлення вже обробляли (або обробляють просто зараз). */
export async function seenUpdate(
  env: Env,
  updateId: number,
  now: number = Date.now(),
): Promise<boolean> {
  if (noteInMemory(env, updateId, now)) return true;
  return Boolean(await env.SETTINGS.get(updateKey(updateId)));
}

/** Позначка в KV для повільного оновлення: інший ізолят теж побачить повтор. */
export async function claimUpdate(env: Env, updateId: number): Promise<void> {
  await env.SETTINGS.put(updateKey(updateId), "1", { expirationTtl: UPDATE_TTL_SECONDS });
}
