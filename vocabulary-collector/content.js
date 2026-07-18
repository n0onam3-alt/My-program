// Content-скрипт: ловит выделение текста, показывает кнопку «В словарь»
// и тосты. Вся разметка — в shadow DOM (изоляция от стилей страницы),
// данные вставляются только через textContent.

(() => {
  if (window.__vcInjected) return;
  window.__vcInjected = true;

  const MAX_WORD_LENGTH = 200;
  const MAX_CONTEXT_LENGTH = 500;
  const MAX_BLOCK_SCAN = 20000; // не разбираем предложения в гигантских блоках

  let host = null;
  let shadow = null;
  let bubble = null;
  let toastEl = null;
  let toastTimer = 0;
  let pending = null; // { word, context } на момент показа кнопки

  // После обновления расширения этот экземпляр скрипта остаётся на странице
  // с мёртвым chrome.runtime. Обнаружив это, вычищаем свой UI и слушатели —
  // свежий скрипт background внедрит заново.
  const listeners = new AbortController();

  function isAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function selfDestruct() {
    listeners.abort();
    if (host) host.remove();
    window.__vcInjected = false;
  }

  // Хосты и стили, оставшиеся от предыдущего поколения скрипта.
  for (const stale of document.querySelectorAll("[data-vc-host], [data-vc-style]")) stale.remove();

  const IS_YOUTUBE = /(^|\.)youtube\.com$/.test(location.hostname);
  let ytMaybeResume = () => {};

  // Кэш настроек: живое чтение из chrome.storage с подпиской на изменения.
  const prefs = { ytPauseOnHover: true, miniCard: true };
  function applyPrefs(s) {
    if (!s) return;
    if (s.ytPauseOnHover !== undefined) prefs.ytPauseOnHover = Boolean(s.ytPauseOnHover);
    if (s.miniCard !== undefined) prefs.miniCard = Boolean(s.miniCard);
  }
  try {
    chrome.storage.local.get("vc_settings").then((d) => applyPrefs(d?.vc_settings));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.vc_settings?.newValue) applyPrefs(changes.vc_settings.newValue);
    });
  } catch {
    // расширение перезагружено — остаются значения по умолчанию
  }

  // Для YouTube ссылка-источник ведёт на текущий момент видео.
  function pageUrl() {
    if (IS_YOUTUBE) {
      try {
        const u = new URL(location.href);
        const video = document.querySelector("video");
        if (u.pathname === "/watch" && video && video.currentTime > 1) {
          u.searchParams.set("t", `${Math.floor(video.currentTime)}s`);
          return u.toString();
        }
      } catch {
        // некорректный URL — используем как есть
      }
    }
    return location.href;
  }

  function ensureUi() {
    if (host && host.isConnected) return;
    host = document.createElement("div");
    host.setAttribute("data-vc-host", "");
    host.style.all = "initial";
    host.style.position = "fixed";
    host.style.zIndex = "2147483647";
    host.style.top = "0";
    host.style.left = "0";
    shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      .vc-bubble {
        position: fixed;
        display: none;
        align-items: center;
        gap: 8px;
        padding: 10px 16px;
        background: #1f2a3a;
        color: #fff;
        border-radius: 10px;
        font: 600 15px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
        box-shadow: 0 5px 18px rgba(0, 0, 0, 0.4);
        cursor: pointer;
        user-select: none;
        border: none;
        white-space: nowrap;
      }
      .vc-bubble:hover { background: #2c3c54; }
      .vc-bubble .vc-plus {
        display: inline-block;
        width: 20px; height: 20px;
        border-radius: 50%;
        background: #3b7dd8;
        color: #fff;
        text-align: center;
        font: 700 15px/20px system-ui, sans-serif;
      }
      .vc-toast {
        position: fixed;
        left: 50%;
        bottom: 28px;
        transform: translateX(-50%) translateY(8px);
        max-width: 70vw;
        padding: 9px 14px;
        background: #1f2a3a;
        color: #fff;
        border-radius: 8px;
        font: 500 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
        opacity: 0;
        transition: opacity 0.18s ease, transform 0.18s ease;
        pointer-events: none;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .vc-toast.vc-show {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
      .vc-card {
        position: fixed;
        display: none;
        width: 300px;
        max-width: calc(100vw - 24px);
        padding: 12px 14px;
        background: #1f2a3a;
        color: #e8eef6;
        border-radius: 12px;
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
        font: 400 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
        text-align: left;
      }
      .vc-card-head { display: flex; align-items: baseline; gap: 8px; }
      .vc-card-word { font-weight: 700; font-size: 16px; overflow-wrap: anywhere; }
      .vc-card-phon { color: #9fb2cc; font-size: 12px; white-space: nowrap; }
      .vc-card-close {
        margin-left: auto;
        background: none; border: none;
        color: #9fb2cc; font: 700 13px/1 system-ui, sans-serif;
        cursor: pointer; padding: 2px 4px;
      }
      .vc-card-close:hover { color: #fff; }
      .vc-card-status { color: #9fb2cc; font-size: 11px; margin-top: 2px; }
      .vc-card-tr { color: #8ab4f8; font-weight: 600; font-size: 14px; margin-top: 6px; overflow-wrap: anywhere; }
      .vc-card-variants { margin-top: 4px; color: #c9d4e3; font-size: 12px; }
      .vc-card-def { margin-top: 6px; color: #9fb2cc; font-size: 12px; }
      .vc-card-def i { color: #8ab4f8; font-style: italic; }
    `;
    shadow.appendChild(style);

    bubble = document.createElement("button");
    bubble.className = "vc-bubble";
    bubble.type = "button";
    const plus = document.createElement("span");
    plus.className = "vc-plus";
    plus.textContent = "+";
    const label = document.createElement("span");
    label.textContent = "В словарь";
    bubble.append(plus, label);
    // mousedown гасим, чтобы клик по кнопке не сбрасывал выделение раньше времени.
    bubble.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    bubble.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      saveCurrent();
    });
    shadow.appendChild(bubble);

    toastEl = document.createElement("div");
    toastEl.className = "vc-toast";
    shadow.appendChild(toastEl);

    card = document.createElement("div");
    card.className = "vc-card";
    shadow.appendChild(card);

    (document.documentElement || document.body).appendChild(host);
  }

  // ---- Мини-карточка с переводом после сохранения ----

  let card = null;
  let cardEntryId = "";
  let cardTimer = 0;
  let cardAnchor = null; // rect выделения, возле которого показана карточка

  function hideCard() {
    if (card) card.style.display = "none";
    cardEntryId = "";
    clearTimeout(cardTimer);
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function fillCard(entry, statusText) {
    card.textContent = "";
    const head = el("div", "vc-card-head");
    head.append(el("span", "vc-card-word", entry.word));
    if (entry.phonetic) head.append(el("span", "vc-card-phon", `\\ ${entry.phonetic} \\`));
    const close = el("button", "vc-card-close", "✕");
    close.type = "button";
    close.addEventListener("click", hideCard);
    head.append(close);
    card.append(head);

    if (statusText) card.append(el("div", "vc-card-status", statusText));

    if (entry.translation) card.append(el("div", "vc-card-tr", entry.translation));

    const variants = (Array.isArray(entry.variants) ? entry.variants : []).slice(0, 2);
    for (const group of variants) {
      const terms = (group.terms || []).slice(0, 4).join(", ");
      if (!terms) continue;
      card.append(el("div", "vc-card-variants", group.pos ? `${group.pos}: ${terms}` : terms));
    }

    const def = (Array.isArray(entry.definitions) ? entry.definitions : [])[0];
    if (def && def.defs && def.defs[0]) {
      const line = el("div", "vc-card-def");
      if (def.pos) line.append(el("i", "", def.pos + " "));
      const text = def.defs[0];
      line.append(text.length > 180 ? text.slice(0, 180) + "…" : text);
      card.append(line);
    }
  }

  function positionCard(rect) {
    card.style.display = "block";
    card.style.visibility = "hidden";
    card.style.left = "0px";
    card.style.top = "0px";
    const cw = card.offsetWidth;
    const ch = card.offsetHeight;
    let left;
    let top;
    if (rect) {
      left = rect.left + rect.width / 2 - cw / 2;
      top = rect.bottom + 10;
      if (top + ch > window.innerHeight - 8) top = Math.max(8, rect.top - ch - 10);
    } else {
      left = window.innerWidth / 2 - cw / 2;
      top = window.innerHeight - ch - 28;
    }
    card.style.left = `${Math.max(8, Math.min(left, window.innerWidth - cw - 8))}px`;
    card.style.top = `${Math.max(8, Math.min(top, window.innerHeight - ch - 8))}px`;
    card.style.visibility = "visible";
  }

  // Карточка появляется сразу после сохранения: пока перевод в пути —
  // статус «перевожу…», затем обновляется сообщением enriched.
  function showResultCard(entry, status, rect) {
    ensureUi();
    cardEntryId = entry.id || "";
    cardAnchor = rect || null;
    const waiting = !entry.translation && status === "added";
    fillCard(entry, status === "duplicate" ? "уже в словаре" : waiting ? "сохранено · перевожу…" : "✓ сохранено");
    positionCard(cardAnchor);
    clearTimeout(cardTimer);
    if (waiting) {
      cardTimer = setTimeout(() => {
        if (cardEntryId === entry.id) {
          fillCard(entry, "сохранено · перевод недоступен");
          positionCard(cardAnchor);
        }
      }, 8000);
    }
  }

  function updateResultCard(entry) {
    if (!card || card.style.display === "none" || entry.id !== cardEntryId) return;
    clearTimeout(cardTimer);
    fillCard(entry, "✓ в словаре");
    positionCard(cardAnchor);
  }

  function hideBubble() {
    if (bubble) bubble.style.display = "none";
    pending = null;
  }

  function showToast(text) {
    ensureUi();
    toastEl.textContent = text;
    toastEl.classList.add("vc-show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("vc-show"), 2500);
  }

  function selectedText(sel) {
    return (sel ? sel.toString() : "").replace(/\s+/g, " ").trim();
  }

  function isSaveableSelection(text) {
    return text.length > 0 && text.length <= MAX_WORD_LENGTH && /\p{L}/u.test(text);
  }

  // Предложение вокруг выделения: текст ближайшего блочного предка,
  // разбитый по концам предложений; запасной вариант — окно ±150 символов.
  function extractContext(sel, word) {
    try {
      const range = sel.getRangeAt(0);
      let node = range.startContainer;
      let el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      if (!el) return "";
      const block =
        el.closest("p, li, blockquote, td, th, dd, dt, figcaption, caption, h1, h2, h3, h4, h5, h6, pre, summary") ||
        el;
      let raw = block.textContent || "";
      // На страницах вида text/plain весь файл — один блок; нормализация и
      // разбор предложений по мегабайтам текста подвесили бы вкладку.
      if (raw.length > MAX_BLOCK_SCAN) {
        const rawSel = sel.toString();
        const at = rawSel ? raw.indexOf(rawSel) : -1;
        raw = at === -1 ? raw.slice(0, 2000) : raw.slice(Math.max(0, at - 300), at + rawSel.length + 300);
      }
      const text = raw.replace(/\s+/g, " ").trim();
      if (!text) return "";
      const idx = text.indexOf(word);
      if (idx === -1) {
        return text.slice(0, MAX_CONTEXT_LENGTH);
      }
      const sentences = text.match(/[^.!?…]+[.!?…]+["»)\]]*\s*|[^.!?…]+$/g) || [text];
      let pos = 0;
      for (const sentence of sentences) {
        const start = pos;
        const end = pos + sentence.length;
        if (idx >= start && idx < end) {
          const s = sentence.trim();
          if (s.length <= MAX_CONTEXT_LENGTH) return s;
          break;
        }
        pos = end;
      }
      const from = Math.max(0, idx - 150);
      const to = Math.min(text.length, idx + word.length + 150);
      return `${from > 0 ? "…" : ""}${text.slice(from, to).trim()}${to < text.length ? "…" : ""}`;
    } catch {
      return "";
    }
  }

  // url и title отдаём отсюда: у service worker без permission "tabs"
  // нет доступа к tab.url / tab.title.
  function captureSelection() {
    const sel = window.getSelection();
    const word = selectedText(sel);
    if (!isSaveableSelection(word)) return null;
    return {
      word,
      context: extractContext(sel, word),
      url: pageUrl(),
      title: document.title,
    };
  }

  function positionBubble(rect) {
    ensureUi();
    bubble.style.display = "inline-flex";
    bubble.style.visibility = "hidden";
    bubble.style.left = "0px";
    bubble.style.top = "0px";
    const bw = bubble.offsetWidth;
    const bh = bubble.offsetHeight;
    let left = rect.left + rect.width / 2 - bw / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - bw - 8));
    let top = rect.top - bh - 8;
    if (top < 8) top = rect.bottom + 8;
    top = Math.max(8, Math.min(top, window.innerHeight - bh - 8));
    bubble.style.left = `${left}px`;
    bubble.style.top = `${top}px`;
    bubble.style.visibility = "visible";
  }

  let lastSelectionRect = null; // где было выделение — сюда встанет карточка

  function maybeShowBubble() {
    const sel = window.getSelection();
    const captured = captureSelection();
    if (!captured || !sel || sel.rangeCount === 0) {
      hideBubble();
      return;
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideBubble();
      return;
    }
    pending = captured;
    lastSelectionRect = { left: rect.left, top: rect.top, width: rect.width, bottom: rect.bottom };
    positionBubble(rect);
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          void chrome.runtime.lastError;
          resolve(response || null);
        });
      } catch {
        resolve(null); // расширение перезагружено, старый скрипт остался на странице
      }
    });
  }

  async function saveCurrent() {
    const data = pending || captureSelection();
    hideBubble();
    if (!data) return;
    if (!isAlive()) {
      showToast("Расширение обновилось — перезагрузите страницу");
      selfDestruct();
      return;
    }
    const response = await sendMessage({
      type: "vc-add",
      payload: {
        word: data.word,
        context: data.context,
        url: data.url || pageUrl(),
        title: document.title,
      },
    });
    if (!response || !response.ok) {
      showToast("Не удалось сохранить слово");
      return;
    }
    if (prefs.miniCard && response.entry) {
      showResultCard(response.entry, response.status, lastSelectionRect);
    } else {
      notify(response.status, { word: response.entry ? response.entry.word : data.word });
    }
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore
    }
    ytMaybeResume();
  }

  function notify(status, payload = {}) {
    if (status === "empty") {
      showToast("Сначала выделите слово или фразу");
      return;
    }
    if (status === "enriched") {
      // Перевод доехал: обновляем открытую карточку (в любом фрейме);
      // без карточки — тост в главном фрейме.
      if (payload.entry && payload.entry.id === cardEntryId) {
        updateResultCard(payload.entry);
      } else if (!prefs.miniCard && window === window.top && payload.entry?.translation) {
        showToast(`«${payload.entry.word}» — ${payload.entry.translation}`);
      }
      return;
    }
    // added / duplicate (контекстное меню и горячая клавиша)
    if (prefs.miniCard && payload.entry) {
      showResultCard(payload.entry, status, null);
    } else if (status === "duplicate") {
      showToast(`«${payload.word}» уже в словаре`);
    } else {
      showToast(`Сохранено: «${payload.word}»`);
    }
  }

  const opts = { signal: listeners.signal };

  // ---- YouTube: слова из субтитров ----
  // Субтитры делаем выделяемыми, а при наведении ставим видео на паузу
  // (настройка), чтобы успеть выделить слово до смены реплики.
  if (IS_YOUTUBE) {
    let pausedByUs = false;

    const style = document.createElement("style");
    style.setAttribute("data-vc-style", "");
    style.textContent = `
      .ytp-caption-segment, .caption-visual-line {
        user-select: text !important;
        -webkit-user-select: text !important;
        cursor: text;
      }
    `;
    (document.head || document.documentElement).appendChild(style);

    const CAPTION_AREA = ".ytp-caption-window-container, .caption-window";
    const findVideo = () => document.querySelector("video.html5-main-video, video");
    const inCaptions = (node) => node instanceof Element && node.closest(CAPTION_AREA);

    document.addEventListener(
      "mouseover",
      (e) => {
        if (!prefs.ytPauseOnHover || !inCaptions(e.target)) return;
        const video = findVideo();
        if (video && !video.paused) {
          video.pause();
          pausedByUs = true;
        }
      },
      opts
    );

    document.addEventListener(
      "mouseout",
      (e) => {
        if (!pausedByUs) return;
        if (!inCaptions(e.target) || inCaptions(e.relatedTarget)) return;
        // Пока идёт выделение слова — не запускаем видео.
        const sel = window.getSelection();
        if (sel && selectedText(sel)) return;
        findVideo()?.play();
        pausedByUs = false;
      },
      opts
    );

    // После сохранения слова возобновляем видео, если паузу ставили мы.
    ytMaybeResume = () => {
      if (!pausedByUs) return;
      findVideo()?.play();
      pausedByUs = false;
    };
  }

  document.addEventListener(
    "mouseup",
    (e) => {
      if (!isAlive()) {
        selfDestruct();
        return;
      }
      if (host && e.composedPath().includes(host)) return;
      // Даём выделению устояться после mouseup.
      setTimeout(maybeShowBubble, 10);
    },
    opts
  );

  document.addEventListener(
    "mousedown",
    (e) => {
      if (host && e.composedPath().includes(host)) return;
      hideBubble();
      hideCard();
    },
    opts
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        hideBubble();
        hideCard();
      }
    },
    opts
  );

  document.addEventListener(
    "scroll",
    () => {
      hideBubble();
    },
    { capture: true, passive: true, signal: listeners.signal }
  );

  document.addEventListener(
    "selectionchange",
    () => {
      if (bubble && bubble.style.display !== "none") {
        const sel = window.getSelection();
        if (!sel || selectedText(sel).length === 0) hideBubble();
      }
    },
    opts
  );

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "vc-get-selection") {
      // При all_frames сообщение получают все фреймы: отвечает только тот,
      // где есть выделение, иначе пустой ответ фрейма-соседа перебил бы нужный.
      const captured = captureSelection();
      if (!captured) return false;
      sendResponse(captured);
      return false;
    }
    if (message?.type === "vc-notify") {
      const status = message.payload?.status;
      notify(status, message.payload || {});
      if (status === "added" || status === "duplicate") ytMaybeResume();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
