// Логика popup: вкладка повторения (как в Anki) и вкладка словаря.

import { buildQueue, countDue, previewIntervals, formatInterval, isDue } from "./srs.js";

const $ = (id) => document.getElementById(id);

// Полноэкранный режим: тот же popup.html, открытый как вкладка (?page=1).
const PAGE_MODE = new URLSearchParams(location.search).has("page");
if (PAGE_MODE) document.body.classList.add("page-mode");

const els = {
  stats: $("stats"),
  tabs: document.querySelectorAll(".tab"),
  panes: { review: $("pane-review"), list: $("pane-list"), settings: $("pane-settings") },
  reviewEmpty: $("review-empty"),
  reviewNone: $("review-none"),
  reviewNextDue: $("review-next-due"),
  reviewStreak: $("review-streak"),
  card: $("review-card"),
  cardState: $("card-state"),
  cardLeft: $("card-left"),
  cardWord: $("card-word"),
  cardBack: $("card-back"),
  cardPhonetic: $("card-phonetic"),
  cardTranslation: $("card-translation"),
  cardVariants: $("card-variants"),
  cardDefinitions: $("card-definitions"),
  cardContext: $("card-context"),
  cardSource: $("card-source"),
  btnShow: $("btn-show"),
  btnSpeak: $("btn-speak"),
  btnTranslate: $("btn-translate"),
  setLang: $("set-lang"),
  setAuto: $("set-auto"),
  setDictKey: $("set-dict-key"),
  setYtPause: $("set-yt-pause"),
  setMiniCard: $("set-mini-card"),
  btnExpand: $("btn-expand"),
  syncLoggedOut: $("sync-logged-out"),
  syncLoggedIn: $("sync-logged-in"),
  syncEmail: $("sync-email"),
  syncPassword: $("sync-password"),
  syncAccount: $("sync-account"),
  syncLast: $("sync-last"),
  btnSignIn: $("btn-sign-in"),
  btnSignUp: $("btn-sign-up"),
  btnSignOut: $("btn-sign-out"),
  btnSyncNow: $("btn-sync-now"),
  statsBlock: $("stats-block"),
  gradeButtons: $("grade-buttons"),
  search: $("search"),
  wordList: $("word-list"),
  listEmpty: $("list-empty"),
  btnExportJson: $("btn-export-json"),
  btnExportTsv: $("btn-export-tsv"),
  btnImport: $("btn-import"),
  importFile: $("import-file"),
};

let words = [];
let current = null; // карточка на экране
let answerShown = false;
let grading = false; // защита от двойного клика/автоповтора клавиши
let reviewTimer = 0; // перерисовка, когда дозреет следующая карточка

function send(type, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, payload }, (response) => {
      void chrome.runtime.lastError;
      resolve(response || { ok: false, error: "no-response" });
    });
  });
}

async function reload() {
  const response = await send("vc-get-all");
  words = response.ok && Array.isArray(response.words) ? response.words : [];
}

const STATE_LABELS = {
  new: "новое",
  learning: "учится",
  review: "повторение",
  relearning: "снова учится",
};

function renderStats() {
  const due = countDue(words);
  els.stats.textContent = "";
  const b = document.createElement("b");
  b.textContent = String(due);
  els.stats.append("К повторению: ", b, ` · Всего: ${words.length}`);
}

let errorTimer = 0;
function showError(text) {
  const banner = $("error-banner");
  banner.textContent = text;
  banner.classList.remove("hidden");
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => banner.classList.add("hidden"), 4000);
}

// ---- Повторение ----

function renderReview() {
  renderStats();
  const now = Date.now();
  const queue = buildQueue(words, now);

  els.card.classList.add("hidden");
  els.reviewEmpty.classList.add("hidden");
  els.reviewNone.classList.add("hidden");
  clearTimeout(reviewTimer);

  if (words.length === 0) {
    els.reviewNone.classList.remove("hidden");
    current = null;
    return;
  }
  if (queue.length === 0) {
    els.reviewEmpty.classList.remove("hidden");
    const nextDue = Math.min(...words.map((w) => w.srs.due));
    els.reviewNextDue.textContent =
      nextDue === Infinity ? "" : `Следующая карточка через ${formatInterval(Math.max(0, nextDue - now))}`;
    renderStreak();
    current = null;
    // Шаги обучения — минутные: перерисуемся, когда карточка снова дозреет,
    // чтобы открытый popup не показывал устаревшее «на сегодня всё».
    if (Number.isFinite(nextDue)) {
      reviewTimer = setTimeout(() => {
        renderReview();
        renderList();
      }, Math.min(Math.max(nextDue - now, 1000), 2147000000));
    }
    return;
  }

  current = queue[0];
  answerShown = false;

  els.cardState.textContent = STATE_LABELS[current.srs.state] || "";
  els.cardLeft.textContent = `осталось: ${queue.length}`;
  els.cardWord.textContent = current.word;
  renderPhonetic(current);

  els.cardBack.classList.add("hidden");
  els.gradeButtons.classList.add("hidden");
  els.btnShow.classList.remove("hidden");
  els.card.classList.remove("hidden");
}

function renderContextHighlighted(context, word) {
  els.cardContext.textContent = "";
  if (!context) {
    els.cardContext.classList.add("hidden");
    return;
  }
  els.cardContext.classList.remove("hidden");
  const lower = context.toLowerCase();
  const needle = word.toLowerCase();
  // Для некоторых символов toLowerCase меняет длину строки (İ → i̇) —
  // тогда индексы разъедутся, показываем контекст без подсветки.
  if (lower.length !== context.length || needle.length !== word.length) {
    els.cardContext.append(context);
    return;
  }
  let pos = 0;
  if (needle) {
    let idx = lower.indexOf(needle, pos);
    while (idx !== -1) {
      els.cardContext.append(context.slice(pos, idx));
      const mark = document.createElement("mark");
      mark.textContent = context.slice(idx, idx + word.length);
      els.cardContext.append(mark);
      pos = idx + word.length;
      idx = lower.indexOf(needle, pos);
    }
  }
  els.cardContext.append(context.slice(pos));
}

function safeHttpUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : "";
}

// ---- Серия дней и статистика ----

function dayKey(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function loadStats() {
  const data = await chrome.storage.local.get("vc_stats");
  return data.vc_stats || { days: {}, totalReviews: 0 };
}

function computeStreak(days) {
  const cursor = new Date();
  let streak = 0;
  // Серия не рвётся, если сегодня ещё не повторяли — считаем со вчера.
  if (!days[dayKey(cursor)]) cursor.setDate(cursor.getDate() - 1);
  while (days[dayKey(cursor)]) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

async function renderStreak() {
  const stats = await loadStats();
  const streak = computeStreak(stats.days || {});
  const today = (stats.days || {})[dayKey(new Date())] || 0;
  const parts = [];
  if (streak > 0) parts.push(`🔥 Серия: ${streak} дн.`);
  if (today > 0) parts.push(`сегодня: ${today} повторений`);
  els.reviewStreak.textContent = parts.join(" · ");
}

async function renderStatsBlock() {
  const stats = await loadStats();
  const learned = words.filter((w) => w.srs?.state === "review" && (w.srs.interval || 0) >= 21).length;
  const streak = computeStreak(stats.days || {});
  els.statsBlock.textContent = "";
  const lines = [
    `Всего слов: ${words.length}`,
    `Выучено (интервал от 3 недель): ${learned}`,
    `Повторений за всё время: ${stats.totalReviews || 0}`,
    `Серия дней: ${streak}`,
  ];
  for (const line of lines) {
    const div = document.createElement("div");
    div.textContent = line;
    els.statsBlock.append(div);
  }
}

function renderPhonetic(entry) {
  const phonetic = entry.phonetic || "";
  els.cardPhonetic.textContent = phonetic ? `\\ ${phonetic} \\` : "";
  els.cardPhonetic.classList.toggle("hidden", !phonetic);
}

// Толкования Merriam-Webster по частям речи.
function renderDefinitions(entry) {
  els.cardDefinitions.textContent = "";
  const groups = Array.isArray(entry.definitions) ? entry.definitions : [];
  if (!groups.length) {
    els.cardDefinitions.classList.add("hidden");
    return;
  }
  els.cardDefinitions.classList.remove("hidden");
  for (const group of groups) {
    if (group.pos) {
      const pos = document.createElement("span");
      pos.className = "def-pos";
      pos.textContent = group.pos;
      els.cardDefinitions.append(pos);
    }
    const list = document.createElement("ol");
    for (const def of group.defs || []) {
      const li = document.createElement("li");
      li.textContent = def;
      list.append(li);
    }
    els.cardDefinitions.append(list);
  }
}

// Варианты перевода по частям речи; клик по варианту делает его переводом.
function renderVariants(entry) {
  els.cardVariants.textContent = "";
  const groups = Array.isArray(entry.variants) ? entry.variants : [];
  if (!groups.length) {
    els.cardVariants.classList.add("hidden");
    return;
  }
  els.cardVariants.classList.remove("hidden");
  for (const group of groups) {
    const row = document.createElement("div");
    if (group.pos) {
      const pos = document.createElement("span");
      pos.className = "variant-pos";
      pos.textContent = group.pos + ":";
      row.append(pos);
    }
    for (const term of group.terms || []) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.textContent = term;
      chip.title = "Использовать как перевод";
      chip.addEventListener("click", () => {
        els.cardTranslation.value = term;
        saveTranslationDraft();
      });
      row.append(chip);
    }
    els.cardVariants.append(row);
  }
}

function showAnswer() {
  if (!current || answerShown || grading) return;
  answerShown = true;

  els.cardTranslation.value = current.translation || "";
  renderVariants(current);
  renderDefinitions(current);
  renderContextHighlighted(current.context, current.word);

  const url = safeHttpUrl(current.url);
  if (url) {
    els.cardSource.href = url;
    let label = current.title;
    if (!label) {
      try {
        label = new URL(url).hostname;
      } catch {
        label = url;
      }
    }
    els.cardSource.textContent = `↗ ${label}`;
    els.cardSource.classList.remove("hidden");
  } else {
    els.cardSource.classList.add("hidden");
  }

  const previews = previewIntervals(current.srs);
  $("iv-again").textContent = formatInterval(previews.again);
  $("iv-hard").textContent = formatInterval(previews.hard);
  $("iv-good").textContent = formatInterval(previews.good);
  $("iv-easy").textContent = formatInterval(previews.easy);

  els.btnShow.classList.add("hidden");
  els.cardBack.classList.remove("hidden");
  els.gradeButtons.classList.remove("hidden");
}

async function saveTranslationDraft() {
  if (!current) return;
  const value = els.cardTranslation.value.trim();
  if (value === (current.translation || "")) return;
  const response = await send("vc-update", { id: current.id, patch: { translation: value } });
  if (response.ok) {
    current.translation = response.entry.translation;
    const local = words.find((w) => w.id === current.id);
    if (local) local.translation = response.entry.translation;
  } else {
    showError("Не удалось сохранить перевод");
  }
}

async function grade(rating) {
  if (!current || !answerShown || grading) return;
  // Сбрасываем синхронно: повторный клик или автоповтор клавиши до
  // перерисовки не должен оценить ту же карточку второй раз.
  grading = true;
  answerShown = false;
  try {
    await saveTranslationDraft();
    const response = await send("vc-grade", { id: current.id, rating });
    if (!response.ok) showError("Не удалось сохранить оценку");
    await reload();
  } finally {
    grading = false;
  }
  renderReview();
  renderList();
  renderStatsBlock();
}

// ---- Словарь ----

function dueLabel(srs, now) {
  if (isDue(srs, now)) return { text: "сейчас", dueNow: true };
  return { text: `через ${formatInterval(srs.due - now)}`, dueNow: false };
}

function renderList() {
  renderStats();
  const now = Date.now();
  const query = els.search.value.trim().toLowerCase();
  const items = words
    .filter(
      (w) =>
        !query ||
        w.word.toLowerCase().includes(query) ||
        (w.translation || "").toLowerCase().includes(query) ||
        (w.context || "").toLowerCase().includes(query)
    )
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));

  els.wordList.textContent = "";
  els.listEmpty.classList.toggle("hidden", items.length > 0);

  for (const entry of items) {
    const li = document.createElement("li");
    li.className = "word-item";

    const row = document.createElement("div");
    row.className = "word-row";

    const wordEl = document.createElement("span");
    wordEl.className = "word-text";
    wordEl.textContent = entry.word;

    const due = dueLabel(entry.srs, now);
    const dueEl = document.createElement("span");
    dueEl.className = "word-due" + (due.dueNow ? " due-now" : "");
    dueEl.textContent = due.text;

    const delBtn = document.createElement("button");
    delBtn.className = "word-delete";
    delBtn.type = "button";
    delBtn.textContent = "✕";
    delBtn.title = "Удалить";
    delBtn.addEventListener("click", async () => {
      if (!delBtn.classList.contains("confirm")) {
        delBtn.classList.add("confirm");
        delBtn.textContent = "точно?";
        setTimeout(() => {
          delBtn.classList.remove("confirm");
          delBtn.textContent = "✕";
        }, 2500);
        return;
      }
      const response = await send("vc-delete", { id: entry.id });
      if (!response.ok) showError("Не удалось удалить слово");
      await reload();
      renderList();
      renderReview();
    });

    row.append(wordEl, dueEl, delBtn);

    const translationInput = document.createElement("input");
    translationInput.className = "word-translation";
    translationInput.type = "text";
    translationInput.placeholder = "перевод…";
    translationInput.value = entry.translation || "";
    translationInput.addEventListener("change", async () => {
      const response = await send("vc-update", {
        id: entry.id,
        patch: { translation: translationInput.value.trim() },
      });
      if (response.ok) {
        entry.translation = response.entry.translation;
        translationInput.value = response.entry.translation;
      } else {
        showError("Не удалось сохранить перевод");
      }
    });

    li.append(row, translationInput);

    if (entry.context) {
      const contextEl = document.createElement("div");
      contextEl.className = "word-context";
      contextEl.textContent = entry.context;
      contextEl.title = entry.context;
      li.append(contextEl);
    }

    els.wordList.append(li);
  }
}

// ---- Экспорт / импорт ----

function download(filename, mime, text) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function exportJson() {
  download(`vocabulary-${today()}.json`, "application/json", JSON.stringify(words, null, 2));
}

// TSV для импорта в Anki: колонка 1 — слово, колонка 2 — перевод и контекст.
// Anki трактует поля как HTML, поэтому текст со страницы экранируем —
// «сырые» <, & и кавычки иначе ломают карточки при импорте.
function exportTsv() {
  const clean = (s) =>
    String(s || "")
      .replace(/[\t\r\n]+/g, " ")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .trim();
  const lines = words.map((w) => {
    const defs = (Array.isArray(w.definitions) ? w.definitions : [])
      .map((d) => [d.pos, (d.defs || []).join("; ")].filter(Boolean).join(": "))
      .join(" • ");
    const back = [clean(w.translation), clean(defs), clean(w.context)].filter(Boolean).join("<br>");
    return `${clean(w.word)}\t${back}`;
  });
  download(`vocabulary-anki-${today()}.txt`, "text/tab-separated-values", lines.join("\n") + "\n");
}

async function importJson(file) {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error("not-array");
    const response = await send("vc-import", { words: parsed });
    if (!response.ok) throw new Error(response.error || "import-failed");
    await reload();
    renderList();
    renderReview();
    alert(`Импортировано: ${response.added}, пропущено: ${response.skipped}`);
  } catch {
    alert("Не удалось импортировать файл. Нужен JSON-экспорт этого расширения.");
  }
}

// ---- Инициализация ----

function switchTab(name) {
  els.tabs.forEach((tab) => tab.classList.toggle("active", tab.dataset.tab === name));
  Object.entries(els.panes).forEach(([key, pane]) => pane.classList.toggle("active", key === name));
  // Пересчитываем сроки при возврате на вкладку; открытую карточку не трогаем.
  if (name === "list") {
    renderList();
    els.search.focus();
  } else if (!answerShown) {
    renderReview();
  }
}

els.tabs.forEach((tab) => tab.addEventListener("click", () => switchTab(tab.dataset.tab)));

els.btnShow.addEventListener("click", showAnswer);
els.cardTranslation.addEventListener("change", saveTranslationDraft);

els.btnSpeak.addEventListener("click", () => {
  if (!current) return;
  const utterance = new SpeechSynthesisUtterance(current.word);
  if (current.sourceLang) utterance.lang = current.sourceLang;
  speechSynthesis.cancel();
  speechSynthesis.speak(utterance);
});

els.btnTranslate.addEventListener("click", async () => {
  if (!current || !answerShown) return;
  els.btnTranslate.disabled = true;
  const response = await send("vc-translate", { id: current.id });
  els.btnTranslate.disabled = false;
  if (!response.ok) {
    showError("Перевод недоступен — проверьте интернет");
    return;
  }
  const idx = words.findIndex((w) => w.id === response.entry.id);
  if (idx !== -1) words[idx] = response.entry;
  if (current.id === response.entry.id) {
    current = response.entry;
    if (!els.cardTranslation.value) els.cardTranslation.value = current.translation || "";
    renderVariants(current);
    renderDefinitions(current);
    renderPhonetic(current);
  }
});

els.gradeButtons.querySelectorAll(".grade").forEach((btn) => {
  btn.addEventListener("click", () => grade(btn.dataset.rating));
});

document.addEventListener("keydown", (e) => {
  const activePane = els.panes.review.classList.contains("active");
  if (!activePane || !current || e.repeat) return;
  // Не перехватываем Enter/Space у кнопок и полей ввода (вкладки, поиск и т.п.).
  const t = e.target;
  if (t instanceof Element && t !== els.cardTranslation && t.closest("button, input, a, select, textarea")) return;
  if (e.target === els.cardTranslation && e.key !== "Enter") return;
  if (e.key === " " || e.key === "Enter") {
    if (!answerShown) {
      e.preventDefault();
      showAnswer();
      els.cardTranslation.focus();
    } else if (e.target === els.cardTranslation && e.key === "Enter") {
      els.cardTranslation.blur();
    }
    return;
  }
  const byKey = { 1: "again", 2: "hard", 3: "good", 4: "easy" };
  if (answerShown && byKey[e.key] && e.target !== els.cardTranslation) {
    e.preventDefault();
    grade(byKey[e.key]);
  }
});

els.search.addEventListener("input", renderList);
els.btnExportJson.addEventListener("click", exportJson);
els.btnExportTsv.addEventListener("click", exportTsv);
els.btnImport.addEventListener("click", () => els.importFile.click());
els.importFile.addEventListener("change", () => {
  const file = els.importFile.files && els.importFile.files[0];
  if (file) importJson(file);
  els.importFile.value = "";
});

// Живое обновление: слово, сохранённое со страницы при открытом popup,
// появляется сразу; открытую карточку при этом не сбрасываем.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local" || !changes.vc_words || grading) return;
  await reload();
  renderList();
  if (!answerShown) {
    renderReview();
    return;
  }
  renderStats();
  // Автоперевод мог прийти, пока открыт ответ, — подтягиваем его в карточку.
  const fresh = current && words.find((w) => w.id === current.id);
  if (fresh) {
    current = fresh;
    if (!els.cardTranslation.value && fresh.translation) {
      els.cardTranslation.value = fresh.translation;
    }
    renderVariants(fresh);
    renderDefinitions(fresh);
    renderPhonetic(fresh);
  }
});

// ---- Настройки ----

// Код языка -> подпись; Google Translate принимает и другие коды (100+ языков).
const LANGS = [
  ["ru", "Русский"], ["en", "English"], ["uk", "Українська"], ["be", "Беларуская"],
  ["kk", "Қазақша"], ["uz", "Oʻzbekcha"], ["az", "Azərbaycanca"], ["ka", "ქართული"],
  ["hy", "Հայերեն"], ["de", "Deutsch"], ["fr", "Français"], ["es", "Español"],
  ["it", "Italiano"], ["pt", "Português"], ["pl", "Polski"], ["cs", "Čeština"],
  ["sk", "Slovenčina"], ["nl", "Nederlands"], ["sv", "Svenska"], ["no", "Norsk"],
  ["da", "Dansk"], ["fi", "Suomi"], ["et", "Eesti"], ["lv", "Latviešu"],
  ["lt", "Lietuvių"], ["ro", "Română"], ["hu", "Magyar"], ["el", "Ελληνικά"],
  ["bg", "Български"], ["sr", "Српски"], ["tr", "Türkçe"], ["ar", "العربية"],
  ["he", "עברית"], ["fa", "فارسی"], ["hi", "हिन्दी"], ["zh-CN", "中文"],
  ["ja", "日本語"], ["ko", "한국어"], ["vi", "Tiếng Việt"], ["th", "ไทย"],
  ["id", "Bahasa Indonesia"],
];

async function initSettings() {
  for (const [code, label] of LANGS) {
    const option = document.createElement("option");
    option.value = code;
    option.textContent = label;
    els.setLang.append(option);
  }
  const response = await send("vc-get-settings");
  const settings = response.ok ? response.settings : { targetLang: "ru", autoTranslate: true, dictKey: "" };
  if (![...els.setLang.options].some((o) => o.value === settings.targetLang)) {
    const option = document.createElement("option");
    option.value = settings.targetLang;
    option.textContent = settings.targetLang;
    els.setLang.append(option);
  }
  els.setLang.value = settings.targetLang;
  els.setAuto.checked = Boolean(settings.autoTranslate);
  els.setDictKey.value = settings.dictKey || "";
  els.setYtPause.checked = settings.ytPauseOnHover !== false;
  els.setMiniCard.checked = settings.miniCard !== false;

  const save = async () => {
    const saved = await send("vc-set-settings", {
      settings: {
        targetLang: els.setLang.value,
        autoTranslate: els.setAuto.checked,
        dictKey: els.setDictKey.value.trim(),
        ytPauseOnHover: els.setYtPause.checked,
        miniCard: els.setMiniCard.checked,
      },
    });
    if (!saved.ok) showError("Не удалось сохранить настройки");
  };
  els.setLang.addEventListener("change", save);
  els.setAuto.addEventListener("change", save);
  els.setDictKey.addEventListener("change", save);
  els.setYtPause.addEventListener("change", save);
  els.setMiniCard.addEventListener("change", save);
}

els.btnExpand.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("popup.html?page=1") });
  window.close();
});

// ---- Синхронизация ----

function formatAgo(ts) {
  if (!ts) return "ещё не синхронизировалось";
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return "только что";
  if (mins < 60) return `${mins} мин назад`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} ч назад`;
  return `${Math.round(hours / 24)} дн назад`;
}

async function renderSyncStatus() {
  const status = await send("vc-auth-status");
  if (!status.ok) return;
  els.syncLoggedOut.classList.toggle("hidden", status.signedIn);
  els.syncLoggedIn.classList.toggle("hidden", !status.signedIn);
  if (status.signedIn) {
    els.syncAccount.textContent = `Аккаунт: ${status.email}`;
    els.syncLast.textContent = status.lastError
      ? `Ошибка: ${status.lastError}`
      : `Синхронизация: ${formatAgo(status.lastSyncAt)}`;
  }
}

async function withBusy(button, fn) {
  button.disabled = true;
  try {
    await fn();
  } finally {
    button.disabled = false;
  }
}

els.btnSignIn.addEventListener("click", () =>
  withBusy(els.btnSignIn, async () => {
    const response = await send("vc-sign-in", {
      email: els.syncEmail.value,
      password: els.syncPassword.value,
    });
    if (!response.ok) {
      showError(response.error || "Не удалось войти");
      return;
    }
    els.syncPassword.value = "";
    await renderSyncStatus();
  })
);

els.btnSignUp.addEventListener("click", () =>
  withBusy(els.btnSignUp, async () => {
    const response = await send("vc-sign-up", {
      email: els.syncEmail.value,
      password: els.syncPassword.value,
    });
    if (!response.ok) {
      showError(response.error || "Не удалось зарегистрироваться");
      return;
    }
    if (response.status === "confirm-email") {
      showError("Подтвердите почту по ссылке из письма, затем нажмите «Войти»");
      return;
    }
    els.syncPassword.value = "";
    await renderSyncStatus();
  })
);

els.btnSignOut.addEventListener("click", async () => {
  await send("vc-sign-out");
  await renderSyncStatus();
});

els.btnSyncNow.addEventListener("click", () =>
  withBusy(els.btnSyncNow, async () => {
    const response = await send("vc-sync-now");
    if (!response.ok) showError(`Синхронизация не удалась: ${response.error || ""}`);
    await renderSyncStatus();
    await reload();
    renderList();
    if (!answerShown) renderReview();
  })
);

(async function init() {
  send("vc-refresh-badge"); // бейдж мог устареть с закрытым popup
  await reload();
  renderReview();
  renderList();
  renderStatsBlock();
  initSettings();
  renderSyncStatus();
})();
