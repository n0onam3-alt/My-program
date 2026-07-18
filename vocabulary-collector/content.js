// Content-скрипт: ловит выделение текста, показывает кнопку «В словарь»
// и тосты. Вся разметка — в shadow DOM (изоляция от стилей страницы),
// данные вставляются только через textContent.

(() => {
  if (window.__vcInjected) return;
  window.__vcInjected = true;

  const MAX_WORD_LENGTH = 200;
  const MAX_CONTEXT_LENGTH = 500;

  let host = null;
  let shadow = null;
  let bubble = null;
  let toastEl = null;
  let toastTimer = 0;
  let pending = null; // { word, context } на момент показа кнопки

  function ensureUi() {
    if (host && host.isConnected) return;
    host = document.createElement("div");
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
        gap: 6px;
        padding: 6px 10px;
        background: #1f2a3a;
        color: #fff;
        border-radius: 8px;
        font: 500 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
        cursor: pointer;
        user-select: none;
        border: none;
        white-space: nowrap;
      }
      .vc-bubble:hover { background: #2c3c54; }
      .vc-bubble .vc-plus {
        display: inline-block;
        width: 16px; height: 16px;
        border-radius: 50%;
        background: #3b7dd8;
        color: #fff;
        text-align: center;
        font: 700 12px/16px system-ui, sans-serif;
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

    (document.documentElement || document.body).appendChild(host);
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
      const text = (block.textContent || "").replace(/\s+/g, " ").trim();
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
      url: location.href,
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
    const response = await sendMessage({
      type: "vc-add",
      payload: {
        word: data.word,
        context: data.context,
        url: location.href,
        title: document.title,
      },
    });
    if (!response || !response.ok) {
      showToast("Не удалось сохранить слово");
      return;
    }
    notify(response.status, response.entry ? response.entry.word : data.word);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore
    }
  }

  function notify(status, word) {
    if (status === "duplicate") {
      showToast(`«${word}» уже в словаре`);
    } else {
      showToast(`Сохранено: «${word}»`);
    }
  }

  document.addEventListener("mouseup", (e) => {
    if (host && e.composedPath().includes(host)) return;
    // Даём выделению устояться после mouseup.
    setTimeout(maybeShowBubble, 10);
  });

  document.addEventListener("mousedown", (e) => {
    if (host && e.composedPath().includes(host)) return;
    hideBubble();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideBubble();
  });

  document.addEventListener(
    "scroll",
    () => {
      hideBubble();
    },
    { capture: true, passive: true }
  );

  document.addEventListener("selectionchange", () => {
    if (bubble && bubble.style.display !== "none") {
      const sel = window.getSelection();
      if (!sel || selectedText(sel).length === 0) hideBubble();
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "vc-get-selection") {
      sendResponse(captureSelection() || { word: "", context: "", url: location.href, title: document.title });
      return false;
    }
    if (message?.type === "vc-notify") {
      notify(message.payload?.status, message.payload?.word || "");
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
