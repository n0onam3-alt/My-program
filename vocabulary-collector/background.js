// Service worker: единственный писатель в хранилище, контекстное меню,
// горячая клавиша, бейдж с числом карточек к повторению.

import { gradeSrs, newSrs, countDue, RATINGS } from "./srs.js";
import {
  STORAGE_KEY,
  DEFAULT_SETTINGS,
  loadWords,
  saveWords,
  loadSettings,
  saveSettings,
  makeEntry,
  wordKey,
  isValidWord,
  normalizeWord,
} from "./storage.js";

import {
  SYNC_META_KEY,
  TOMBSTONES_KEY,
  getAuth,
  getFreshAuth,
  signIn,
  signUp,
  signOut,
  mergeWords,
  entryToRow,
  pullRows,
  pushRows,
  pushDeletions,
} from "./sync.js";

const MENU_ID = "vc-save-selection";
const BADGE_ALARM = "vc-badge-refresh";
const NEXT_DUE_ALARM = "vc-next-due";
const SYNC_ALARM = "vc-sync-soon";
const STATS_KEY = "vc_stats";

// Все мутации словаря сериализуются, чтобы read-modify-write не терял данные
// при одновременных сообщениях (например, бейдж + добавление слова).
let mutationQueue = Promise.resolve();
function serialized(fn) {
  const run = mutationQueue.then(fn, fn);
  mutationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function updateBadge() {
  const now = Date.now();
  const words = await loadWords();
  const due = countDue(words, now);
  await chrome.action.setBadgeText({ text: due > 0 ? String(Math.min(due, 999)) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#3b7dd8" });
  // Будильник на момент, когда следующая карточка станет доступна, — иначе
  // после минутных шагов обучения бейдж ждал бы 30-минутный опрос.
  const nextDue = Math.min(...words.filter((w) => w.srs && w.srs.due > now).map((w) => w.srs.due));
  if (Number.isFinite(nextDue)) {
    chrome.alarms.create(NEXT_DUE_ALARM, { when: Math.max(nextDue, now + 5000) });
  } else {
    chrome.alarms.clear(NEXT_DUE_ALARM);
  }
}

async function addWord(payload, sender) {
  const result = await serialized(async () => {
    const word = normalizeWord(payload.word);
    if (!isValidWord(word)) {
      return { ok: false, error: "invalid-word" };
    }
    const words = await loadWords();
    const key = wordKey(word);
    const existing = words.find((w) => wordKey(w.word) === key);
    if (existing) {
      return { ok: true, status: "duplicate", entry: existing };
    }
    const entry = makeEntry(payload);
    words.push(entry);
    await saveWords(words);
    await updateBadge();
    return { ok: true, status: "added", entry };
  });
  if (result.ok && result.status === "added") {
    // Перевод и определение — в фоне, не задерживая ответ странице.
    enrichEntry(result.entry.id, { notifyTabId: sender?.tab?.id });
    scheduleSync();
  }
  return result;
}

// ---- Автоперевод (Google Translate, без ключа) ----

const TRANSLATE_URL = "https://translate.googleapis.com/translate_a/single";

async function fetchTranslation(word, targetLang) {
  const params = new URLSearchParams({ client: "gtx", sl: "auto", tl: targetLang, hl: targetLang, q: word });
  params.append("dt", "t"); // основной перевод
  params.append("dt", "bd"); // словарные варианты по частям речи
  const res = await fetch(`${TRANSLATE_URL}?${params}`);
  if (!res.ok) throw new Error(`translate http ${res.status}`);
  const data = await res.json();
  const main = (data?.[0] || [])
    .map((part) => part?.[0] || "")
    .join("")
    .trim();
  const variants = Array.isArray(data?.[1])
    ? data[1].map((group) => ({
        pos: typeof group?.[0] === "string" ? group[0] : "",
        terms: Array.isArray(group?.[1]) ? group[1].filter((t) => typeof t === "string") : [],
      }))
    : [];
  return { main, variants, detected: typeof data?.[2] === "string" ? data[2] : "" };
}

function sanitizeVariants(variants) {
  return (Array.isArray(variants) ? variants : [])
    .slice(0, 6)
    .map((v) => ({
      pos: typeof v?.pos === "string" ? v.pos.slice(0, 40) : "",
      terms: (Array.isArray(v?.terms) ? v.terms : [])
        .filter((t) => typeof t === "string")
        .slice(0, 5)
        .map((t) => t.slice(0, 100)),
    }))
    .filter((v) => v.terms.length > 0);
}

// ---- Определения (Merriam-Webster Collegiate) ----

const DICT_URL = "https://dictionaryapi.com/api/v3/references/collegiate/json/";

async function fetchDefinitions(word, key) {
  const res = await fetch(`${DICT_URL}${encodeURIComponent(word)}?key=${encodeURIComponent(key)}`);
  if (!res.ok) throw new Error(`dict http ${res.status}`);
  const data = await res.json();
  // При опечатке API возвращает массив строк-подсказок вместо словарных статей.
  const entries = (Array.isArray(data) ? data : []).filter(
    (e) => e && typeof e === "object" && Array.isArray(e.shortdef) && e.shortdef.length > 0
  );
  // Сначала точные статьи ("test:1", "test:2"), иначе — что нашлось
  // (словоформа вроде "running" ведёт к статье "run").
  const lower = word.toLowerCase();
  const exact = entries.filter((e) => String(e.meta?.id || "").split(":")[0].toLowerCase() === lower);
  const picked = (exact.length ? exact : entries).slice(0, 3);
  const definitions = picked.map((e) => ({
    pos: typeof e.fl === "string" ? e.fl : "",
    defs: e.shortdef.filter((d) => typeof d === "string"),
  }));
  const phonetic = picked[0]?.hwi?.prs?.[0]?.mw;
  return { definitions, phonetic: typeof phonetic === "string" ? phonetic : "" };
}

function sanitizeDefinitions(definitions) {
  return (Array.isArray(definitions) ? definitions : [])
    .slice(0, 3)
    .map((d) => ({
      pos: typeof d?.pos === "string" ? d.pos.slice(0, 40) : "",
      defs: (Array.isArray(d?.defs) ? d.defs : [])
        .filter((x) => typeof x === "string")
        .slice(0, 3)
        .map((x) => x.slice(0, 300)),
    }))
    .filter((d) => d.defs.length > 0);
}

// Обогащение карточки: перевод (Google) и определение (Merriam-Webster)
// запрашиваются параллельно; отказ одного источника не мешает другому.
// force — по явной просьбе из popup, работает даже при выключенном
// автопереводе. Ручной перевод пользователя никогда не перезаписываем.
async function enrichEntry(id, { notifyTabId, force = false } = {}) {
  try {
    const settings = await loadSettings();
    if (!settings.autoTranslate && !force) return null;
    const words = await loadWords();
    const target = words.find((w) => w.id === id);
    if (!target) return null;
    const [tr, df] = await Promise.allSettled([
      fetchTranslation(target.word, settings.targetLang),
      settings.dictKey ? fetchDefinitions(target.word, settings.dictKey) : Promise.reject(new Error("no-key")),
    ]);
    const t = tr.status === "fulfilled" ? tr.value : null;
    const d = df.status === "fulfilled" ? df.value : null;
    if (!t && !d) return null;
    const updated = await serialized(async () => {
      const all = await loadWords();
      const entry = all.find((w) => w.id === id);
      if (!entry) return null;
      if (t) {
        if (!entry.translation && t.main && wordKey(t.main) !== wordKey(entry.word)) {
          entry.translation = t.main.slice(0, 200);
        }
        entry.variants = sanitizeVariants(t.variants);
        entry.sourceLang = t.detected.slice(0, 10);
      }
      if (d) {
        entry.definitions = sanitizeDefinitions(d.definitions);
        if (d.phonetic) entry.phonetic = d.phonetic.slice(0, 80);
      }
      entry.updatedAt = Date.now();
      await saveWords(all);
      return entry;
    });
    if (updated) scheduleSync();
    if (updated && notifyTabId !== undefined) {
      notifyTab(notifyTabId, "enriched", { entry: updated }, true);
    }
    return updated;
  } catch {
    return null; // нет сети или сервисы недоступны — карточка останется ручной
  }
}

function localDayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function gradeWord({ id, rating }) {
  const result = await serialized(async () => {
    if (!RATINGS.includes(rating)) return { ok: false, error: "invalid-rating" };
    const words = await loadWords();
    const entry = words.find((w) => w.id === id);
    if (!entry) return { ok: false, error: "not-found" };
    entry.srs = gradeSrs(entry.srs || newSrs(), rating);
    entry.updatedAt = Date.now();
    // Статистика для серии дней: сколько повторений в какой день.
    const statsData = await chrome.storage.local.get(STATS_KEY);
    const stats = statsData[STATS_KEY] || { days: {}, totalReviews: 0 };
    const day = localDayKey();
    stats.days[day] = (stats.days[day] || 0) + 1;
    stats.totalReviews = (stats.totalReviews || 0) + 1;
    const dayKeys = Object.keys(stats.days).sort();
    while (dayKeys.length > 400) delete stats.days[dayKeys.shift()];
    await chrome.storage.local.set({ [STATS_KEY]: stats });
    await saveWords(words);
    await updateBadge();
    return { ok: true, entry };
  });
  if (result.ok) scheduleSync();
  return result;
}

async function updateWord({ id, patch }) {
  const result = await serialized(async () => {
    const words = await loadWords();
    const entry = words.find((w) => w.id === id);
    if (!entry) return { ok: false, error: "not-found" };
    if (typeof patch?.translation === "string") {
      entry.translation = patch.translation.trim().slice(0, 200);
    }
    if (typeof patch?.word === "string" && isValidWord(patch.word)) {
      entry.word = normalizeWord(patch.word).slice(0, 200);
    }
    if (typeof patch?.context === "string") {
      entry.context = patch.context.replace(/\s+/g, " ").trim().slice(0, 500);
    }
    entry.updatedAt = Date.now();
    await saveWords(words);
    return { ok: true, entry };
  });
  if (result.ok) scheduleSync();
  return result;
}

async function deleteWord({ id }) {
  const result = await serialized(async () => {
    const words = await loadWords();
    const next = words.filter((w) => w.id !== id);
    if (next.length === words.length) return { ok: false, error: "not-found" };
    // Tombstone, чтобы синхронизация удалила запись и на других устройствах.
    const data = await chrome.storage.local.get(TOMBSTONES_KEY);
    const tombstones = Array.isArray(data[TOMBSTONES_KEY]) ? data[TOMBSTONES_KEY] : [];
    tombstones.push({ id, deletedAt: Date.now() });
    await chrome.storage.local.set({ [TOMBSTONES_KEY]: tombstones.slice(-500) });
    await saveWords(next);
    await updateBadge();
    return { ok: true };
  });
  if (result.ok) scheduleSync();
  return result;
}

async function importWords({ words: incoming }) {
  return serialized(async () => {
    if (!Array.isArray(incoming)) return { ok: false, error: "invalid-format" };
    const words = await loadWords();
    const keys = new Set(words.map((w) => wordKey(w.word)));
    let added = 0;
    let skipped = 0;
    for (const raw of incoming) {
      const word = normalizeWord(raw?.word);
      if (!isValidWord(word) || keys.has(wordKey(word))) {
        skipped += 1;
        continue;
      }
      const entry = makeEntry({
        word,
        translation: raw?.translation,
        context: raw?.context,
        url: typeof raw?.url === "string" ? raw.url : "",
        title: raw?.title,
      });
      if (typeof raw?.addedAt === "number") entry.addedAt = raw.addedAt;
      entry.variants = sanitizeVariants(raw?.variants);
      entry.definitions = sanitizeDefinitions(raw?.definitions);
      if (typeof raw?.phonetic === "string") entry.phonetic = raw.phonetic.slice(0, 80);
      if (typeof raw?.sourceLang === "string") entry.sourceLang = raw.sourceLang.slice(0, 10);
      // Прогресс повторений переносим, если он похож на наш формат.
      const srs = raw?.srs;
      if (
        srs &&
        ["new", "learning", "review", "relearning"].includes(srs.state) &&
        Number.isFinite(srs.due) &&
        Number.isFinite(srs.ease) &&
        Number.isFinite(srs.interval)
      ) {
        entry.srs = {
          state: srs.state,
          stepIndex: Number.isInteger(srs.stepIndex) && srs.stepIndex >= 0 ? Math.min(srs.stepIndex, 10) : 0,
          reps: Number.isInteger(srs.reps) && srs.reps >= 0 ? srs.reps : 0,
          lapses: Number.isInteger(srs.lapses) && srs.lapses >= 0 ? srs.lapses : 0,
          ease: Math.min(5, Math.max(1.3, srs.ease)),
          interval: Math.min(36500, Math.max(0, Math.round(srs.interval))),
          due: srs.due,
        };
      }
      entry.updatedAt = Date.now();
      words.push(entry);
      keys.add(wordKey(word));
      added += 1;
    }
    await saveWords(words);
    await updateBadge();
    scheduleSync();
    return { ok: true, added, skipped };
  });
}

// ---- Синхронизация с Supabase ----

// Дебаунс: каждое изменение переносит будильник ещё на ~40 секунд вперёд,
// чтобы серия оценок улетала одним запросом.
function scheduleSync() {
  getAuth().then((auth) => {
    if (auth) chrome.alarms.create(SYNC_ALARM, { delayInMinutes: 0.7 });
  });
}

async function setSyncMeta(meta) {
  await chrome.storage.local.set({ [SYNC_META_KEY]: meta });
}

async function performSync() {
  const auth = await getFreshAuth();
  if (!auth) return { ok: false, error: "not-signed-in" };
  try {
    const remoteRows = await pullRows(auth.access_token);
    // Слияние и запись локального состояния — под общим мьютексом,
    // чтобы не потерять параллельные правки.
    const plan = await serialized(async () => {
      const words = await loadWords();
      const data = await chrome.storage.local.get(TOMBSTONES_KEY);
      const tombstones = Array.isArray(data[TOMBSTONES_KEY]) ? data[TOMBSTONES_KEY] : [];
      const { merged, pushIds, pushDeletes } = mergeWords(words, remoteRows, tombstones);
      await saveWords(merged);
      await chrome.storage.local.set({ [TOMBSTONES_KEY]: [] });
      const rows = merged.filter((w) => pushIds.has(w.id)).map(entryToRow);
      return { rows, pushDeletes };
    });
    await pushRows(auth.access_token, plan.rows);
    await pushDeletions(auth.access_token, plan.pushDeletes);
    await updateBadge();
    const meta = { lastSyncAt: Date.now(), lastError: "" };
    await setSyncMeta(meta);
    return { ok: true, ...meta };
  } catch (e) {
    const error = String(e && e.message ? e.message : e);
    const prev = (await chrome.storage.local.get(SYNC_META_KEY))[SYNC_META_KEY] || {};
    await setSyncMeta({ ...prev, lastError: error });
    return { ok: false, error };
  }
}

async function getAll() {
  const words = await loadWords();
  return { ok: true, words };
}

const handlers = {
  "vc-add": addWord,
  "vc-grade": gradeWord,
  "vc-update": updateWord,
  "vc-delete": deleteWord,
  "vc-import": importWords,
  "vc-get-all": getAll,
  "vc-translate": async ({ id }) => {
    const entry = await enrichEntry(id, { force: true });
    return entry ? { ok: true, entry } : { ok: false, error: "translate-failed" };
  },
  "vc-get-settings": async () => ({ ok: true, settings: await loadSettings() }),
  "vc-set-settings": async ({ settings }) => {
    const clean = {
      targetLang:
        typeof settings?.targetLang === "string" && /^[a-zA-Z-]{2,7}$/.test(settings.targetLang)
          ? settings.targetLang
          : DEFAULT_SETTINGS.targetLang,
      autoTranslate: Boolean(settings?.autoTranslate ?? DEFAULT_SETTINGS.autoTranslate),
      dictKey:
        typeof settings?.dictKey === "string" ? settings.dictKey.trim().slice(0, 100) : DEFAULT_SETTINGS.dictKey,
      ytPauseOnHover: Boolean(settings?.ytPauseOnHover ?? DEFAULT_SETTINGS.ytPauseOnHover),
      miniCard: Boolean(settings?.miniCard ?? DEFAULT_SETTINGS.miniCard),
    };
    await saveSettings(clean);
    return { ok: true, settings: clean };
  },
  "vc-refresh-badge": async () => {
    await updateBadge();
    return { ok: true };
  },
  "vc-auth-status": async () => {
    const auth = await getAuth();
    const meta = (await chrome.storage.local.get(SYNC_META_KEY))[SYNC_META_KEY] || {};
    return {
      ok: true,
      signedIn: Boolean(auth),
      email: auth?.email || "",
      lastSyncAt: meta.lastSyncAt || 0,
      lastError: meta.lastError || "",
    };
  },
  "vc-sign-in": async ({ email, password }) => {
    const result = await signIn(String(email || "").trim(), String(password || ""));
    performSync();
    return { ok: true, ...result };
  },
  "vc-sign-up": async ({ email, password }) => {
    const result = await signUp(String(email || "").trim(), String(password || ""));
    if (result.status === "signed-in") performSync();
    return { ok: true, ...result };
  },
  "vc-sign-out": async () => {
    await signOut();
    return { ok: true };
  },
  "vc-sync-now": async () => performSync(),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) return false;
  handler(message.payload || {}, sender)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
  return true; // асинхронный ответ
});

// Сохранение из контекстного меню и по горячей клавише: спрашиваем у
// content-скрипта выделение с контекстом; если его нет на странице —
// довольствуемся info.selectionText.
async function requestSelectionFromTab(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: "vc-get-selection" });
  } catch {
    return null;
  }
}

// Тосты и карточки показываем только в главном фрейме, чтобы не дублировать
// их в каждом iframe; allFrames — для обновления открытой мини-карточки,
// которая может жить внутри фрейма (обработчик сам фильтрует по id записи).
async function notifyTab(tabId, status, extra = {}, allFrames = false) {
  const message = { type: "vc-notify", payload: { status, ...extra } };
  try {
    if (allFrames) await chrome.tabs.sendMessage(tabId, message);
    else await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch {
    // страница без content-скрипта (chrome://, магазин и т.п.) — молча пропускаем
  }
}

async function saveFromTab(tab, fallbackText, fallbackUrl) {
  if (!tab || tab.id === undefined || tab.id < 0) return;
  const fromPage = await requestSelectionFromTab(tab.id);
  const word = normalizeWord(fromPage?.word || fallbackText || "");
  if (!isValidWord(word)) {
    // Горячая клавиша без выделения не должна молчать.
    await notifyTab(tab.id, "empty");
    return;
  }
  // tab.url/tab.title доступны только с permission "tabs", поэтому источник
  // берём из ответа content-скрипта, а запасной url — из info.pageUrl.
  const result = await addWord(
    {
      word,
      context: fromPage?.context || "",
      url: fromPage?.url || fallbackUrl || tab.url || "",
      title: fromPage?.title || tab.title || "",
    },
    { tab: { id: tab.id } }
  );
  if (result.ok) {
    await notifyTab(tab.id, result.status, { word: result.entry?.word || word, entry: result.entry });
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  saveFromTab(tab, info.selectionText, info.pageUrl);
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "vc-save-selection") return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  await saveFromTab(tab, "");
});

// После установки или обновления расширения content-скрипты в уже открытых
// вкладках либо отсутствуют, либо осиротели (их chrome.runtime мёртв) —
// внедряем свежий скрипт, чтобы не требовать перезагрузки страниц.
async function reinjectContentScripts() {
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(
    tabs.map((tab) =>
      chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ["content.js"],
      })
    )
  );
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create(
    {
      id: MENU_ID,
      title: "Добавить «%s» в словарь",
      contexts: ["selection"],
    },
    () => void chrome.runtime.lastError
  );
  chrome.alarms.create(BADGE_ALARM, { periodInMinutes: 30 });
  updateBadge();
  reinjectContentScripts();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(BADGE_ALARM, { periodInMinutes: 30 });
  updateBadge();
  getAuth().then((auth) => auth && performSync());
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BADGE_ALARM || alarm.name === NEXT_DUE_ALARM) updateBadge();
  if (alarm.name === SYNC_ALARM) performSync();
  // Раз в полчаса подтягиваем и чужие изменения.
  if (alarm.name === BADGE_ALARM) getAuth().then((auth) => auth && performSync());
});

// Бейдж обновляется и при любом изменении словаря (например, из popup).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[STORAGE_KEY]) updateBadge();
});
