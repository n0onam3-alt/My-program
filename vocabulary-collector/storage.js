// Общие константы и функции работы со словарём.
// Все записи идут через background (единственный писатель), чтения — откуда угодно.

import { newSrs } from "./srs.js";

export const STORAGE_KEY = "vc_words";
export const SETTINGS_KEY = "vc_settings";
export const MAX_WORD_LENGTH = 200;
export const MAX_CONTEXT_LENGTH = 500;

export const DEFAULT_SETTINGS = {
  targetLang: "ru", // язык, на который переводим
  autoTranslate: true, // запрашивать перевод при сохранении слова
};

export async function loadSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) };
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

// Невидимые символы (мягкий перенос, zero-width) ломают сравнение на
// дубликаты и подсветку в контексте — вычищаем их при нормализации.
const INVISIBLES = /[\u00AD\u200B-\u200D\u2060\uFEFF]/g;

export function stripInvisibles(raw) {
  return String(raw || "").normalize("NFC").replace(INVISIBLES, "");
}

export function normalizeWord(raw) {
  return stripInvisibles(raw).replace(/\s+/g, " ").trim();
}

export function wordKey(word) {
  return normalizeWord(word).toLowerCase();
}

export function isValidWord(word) {
  const w = normalizeWord(word);
  return w.length > 0 && w.length <= MAX_WORD_LENGTH && /\p{L}/u.test(w);
}

export function makeEntry({ word, translation = "", context = "", url = "", title = "" }, now = Date.now()) {
  return {
    id: crypto.randomUUID(),
    word: normalizeWord(word).slice(0, MAX_WORD_LENGTH),
    translation: String(translation || "").trim().slice(0, MAX_WORD_LENGTH),
    context: stripInvisibles(context).replace(/\s+/g, " ").trim().slice(0, MAX_CONTEXT_LENGTH),
    url: String(url || "").slice(0, 2000),
    title: stripInvisibles(title).replace(/\s+/g, " ").trim().slice(0, 300),
    addedAt: now,
    variants: [], // варианты перевода по частям речи: [{ pos, terms: [] }]
    sourceLang: "", // определённый переводчиком язык слова (для озвучки)
    srs: newSrs(now),
  };
}

export async function loadWords() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const words = data[STORAGE_KEY];
  return Array.isArray(words) ? words : [];
}

export async function saveWords(words) {
  await chrome.storage.local.set({ [STORAGE_KEY]: words });
}
