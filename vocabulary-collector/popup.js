// Логика popup: вкладка повторения (как в Anki) и вкладка словаря.

import { buildQueue, countDue, previewIntervals, formatInterval, isDue } from "./srs.js";

const $ = (id) => document.getElementById(id);

const els = {
  stats: $("stats"),
  tabs: document.querySelectorAll(".tab"),
  panes: { review: $("pane-review"), list: $("pane-list") },
  reviewEmpty: $("review-empty"),
  reviewNone: $("review-none"),
  reviewNextDue: $("review-next-due"),
  card: $("review-card"),
  cardState: $("card-state"),
  cardLeft: $("card-left"),
  cardWord: $("card-word"),
  cardBack: $("card-back"),
  cardTranslation: $("card-translation"),
  cardContext: $("card-context"),
  cardSource: $("card-source"),
  btnShow: $("btn-show"),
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

// ---- Повторение ----

function renderReview() {
  renderStats();
  const now = Date.now();
  const queue = buildQueue(words, now);

  els.card.classList.add("hidden");
  els.reviewEmpty.classList.add("hidden");
  els.reviewNone.classList.add("hidden");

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
    current = null;
    return;
  }

  current = queue[0];
  answerShown = false;

  els.cardState.textContent = STATE_LABELS[current.srs.state] || "";
  els.cardLeft.textContent = `осталось: ${queue.length}`;
  els.cardWord.textContent = current.word;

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

function showAnswer() {
  if (!current || answerShown) return;
  answerShown = true;

  els.cardTranslation.value = current.translation || "";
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
  }
}

async function grade(rating) {
  if (!current || !answerShown) return;
  await saveTranslationDraft();
  await send("vc-grade", { id: current.id, rating });
  await reload();
  renderReview();
  renderList();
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
      await send("vc-delete", { id: entry.id });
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
function exportTsv() {
  const clean = (s) => String(s || "").replace(/[\t\r\n]+/g, " ").trim();
  const lines = words.map((w) => {
    const back = [clean(w.translation), clean(w.context)].filter(Boolean).join("<br>");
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
  if (name === "list") els.search.focus();
}

els.tabs.forEach((tab) => tab.addEventListener("click", () => switchTab(tab.dataset.tab)));

els.btnShow.addEventListener("click", showAnswer);
els.cardTranslation.addEventListener("change", saveTranslationDraft);

els.gradeButtons.querySelectorAll(".grade").forEach((btn) => {
  btn.addEventListener("click", () => grade(btn.dataset.rating));
});

document.addEventListener("keydown", (e) => {
  const activePane = els.panes.review.classList.contains("active");
  if (!activePane || !current) return;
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

(async function init() {
  await reload();
  renderReview();
  renderList();
})();
