// Service worker: единственный писатель в хранилище, контекстное меню,
// горячая клавиша, бейдж с числом карточек к повторению.

import { gradeSrs, newSrs, countDue, RATINGS } from "./srs.js";
import {
  STORAGE_KEY,
  loadWords,
  saveWords,
  makeEntry,
  wordKey,
  isValidWord,
  normalizeWord,
} from "./storage.js";

const MENU_ID = "vc-save-selection";
const BADGE_ALARM = "vc-badge-refresh";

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
  const words = await loadWords();
  const due = countDue(words);
  await chrome.action.setBadgeText({ text: due > 0 ? String(Math.min(due, 999)) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#3b7dd8" });
}

async function addWord(payload) {
  return serialized(async () => {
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
}

async function gradeWord({ id, rating }) {
  return serialized(async () => {
    if (!RATINGS.includes(rating)) return { ok: false, error: "invalid-rating" };
    const words = await loadWords();
    const entry = words.find((w) => w.id === id);
    if (!entry) return { ok: false, error: "not-found" };
    entry.srs = gradeSrs(entry.srs || newSrs(), rating);
    await saveWords(words);
    await updateBadge();
    return { ok: true, entry };
  });
}

async function updateWord({ id, patch }) {
  return serialized(async () => {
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
    await saveWords(words);
    return { ok: true, entry };
  });
}

async function deleteWord({ id }) {
  return serialized(async () => {
    const words = await loadWords();
    const next = words.filter((w) => w.id !== id);
    if (next.length === words.length) return { ok: false, error: "not-found" };
    await saveWords(next);
    await updateBadge();
    return { ok: true };
  });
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
      // Прогресс повторений переносим, если он похож на наш формат.
      const srs = raw?.srs;
      if (
        srs &&
        ["new", "learning", "review", "relearning"].includes(srs.state) &&
        typeof srs.due === "number" &&
        typeof srs.ease === "number" &&
        typeof srs.interval === "number"
      ) {
        entry.srs = {
          state: srs.state,
          stepIndex: Number.isInteger(srs.stepIndex) ? srs.stepIndex : 0,
          reps: Number.isInteger(srs.reps) ? srs.reps : 0,
          lapses: Number.isInteger(srs.lapses) ? srs.lapses : 0,
          ease: Math.max(1.3, srs.ease),
          interval: Math.max(0, srs.interval),
          due: srs.due,
        };
      }
      words.push(entry);
      keys.add(wordKey(word));
      added += 1;
    }
    await saveWords(words);
    await updateBadge();
    return { ok: true, added, skipped };
  });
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
  "vc-refresh-badge": async () => {
    await updateBadge();
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) return false;
  handler(message.payload || {})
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

async function saveFromTab(tab, fallbackText, fallbackUrl) {
  if (!tab || tab.id === undefined || tab.id < 0) return;
  const fromPage = await requestSelectionFromTab(tab.id);
  const word = normalizeWord(fromPage?.word || fallbackText || "");
  if (!isValidWord(word)) return;
  // tab.url/tab.title доступны только с permission "tabs", поэтому источник
  // берём из ответа content-скрипта, а запасной url — из info.pageUrl.
  const result = await addWord({
    word,
    context: fromPage?.context || "",
    url: fromPage?.url || fallbackUrl || tab.url || "",
    title: fromPage?.title || tab.title || "",
  });
  // Показываем тост на странице, если content-скрипт доступен.
  if (result.ok) {
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: "vc-notify",
        payload: { status: result.status, word: result.entry?.word || word },
      });
    } catch {
      // страница без content-скрипта (chrome://, магазин и т.п.) — молча пропускаем
    }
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
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(BADGE_ALARM, { periodInMinutes: 30 });
  updateBadge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BADGE_ALARM) updateBadge();
});

// Бейдж обновляется и при любом изменении словаря (например, из popup).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[STORAGE_KEY]) updateBadge();
});
