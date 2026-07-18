// Общие константы и функции работы со словарём.
// Все записи идут через background (единственный писатель), чтения — откуда угодно.

import { newSrs } from "./srs.js";

export const STORAGE_KEY = "vc_words";
export const MAX_WORD_LENGTH = 200;
export const MAX_CONTEXT_LENGTH = 500;

export function normalizeWord(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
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
    context: String(context || "").replace(/\s+/g, " ").trim().slice(0, MAX_CONTEXT_LENGTH),
    url: String(url || "").slice(0, 2000),
    title: String(title || "").trim().slice(0, 300),
    addedAt: now,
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
