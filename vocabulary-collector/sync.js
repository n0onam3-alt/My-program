// Синхронизация словаря с Supabase через REST (PostgREST + GoTrue),
// без SDK. Стратегия local-first, как в MinMax Tracker: слияние по
// updated_at, мягкое удаление через deleted_at, tombstone-список для
// локальных удалений. Оркестрация (мьютекс) — в background.js.

export const SUPA_URL = "https://qadbervhggpkrxxmiewt.supabase.co";
// Публикуемый ключ: рассчитан на клиент, данные защищает RLS.
export const SUPA_KEY = "sb_publishable_SaDn62cPtlMeeufjZb8-yA_D2g9xwz0";

export const AUTH_KEY = "vc_auth";
export const SYNC_META_KEY = "vc_sync_meta"; // { lastSyncAt, lastError }
export const TOMBSTONES_KEY = "vc_tombstones"; // [{ id, deletedAt }]

const TABLE_URL = `${SUPA_URL}/rest/v1/vocab_words`;

// ---- Сессия ----

export async function getAuth() {
  const data = await chrome.storage.local.get(AUTH_KEY);
  return data[AUTH_KEY] || null;
}

async function setAuth(auth) {
  if (auth) await chrome.storage.local.set({ [AUTH_KEY]: auth });
  else await chrome.storage.local.remove(AUTH_KEY);
}

async function authRequest(path, body) {
  const res = await fetch(`${SUPA_URL}/auth/v1/${path}`, {
    method: "POST",
    headers: { apikey: SUPA_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.msg || data.error_description || data.message || `auth ${res.status}`);
  }
  return data;
}

function sessionFromResponse(data) {
  if (!data || !data.access_token) return null;
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || "",
    expires_at: Date.now() + (Number(data.expires_in) > 0 ? (Number(data.expires_in) - 60) * 1000 : 50 * 60 * 1000),
    email: data.user?.email || "",
    user_id: data.user?.id || "",
  };
}

export async function signUp(email, password) {
  const data = await authRequest("signup", { email, password });
  const session = sessionFromResponse(data);
  if (session) {
    await setAuth(session);
    return { status: "signed-in", email: session.email };
  }
  // Проект требует подтверждения почты — сессии в ответе нет.
  return { status: "confirm-email" };
}

export async function signIn(email, password) {
  const data = await authRequest("token?grant_type=password", { email, password });
  const session = sessionFromResponse(data);
  if (!session) throw new Error("Не удалось войти");
  await setAuth(session);
  return { status: "signed-in", email: session.email };
}

export async function signOut() {
  await setAuth(null);
  await chrome.storage.local.remove(SYNC_META_KEY);
}

export async function getFreshAuth() {
  const auth = await getAuth();
  if (!auth) return null;
  if (Date.now() < auth.expires_at) return auth;
  try {
    const data = await authRequest("token?grant_type=refresh_token", { refresh_token: auth.refresh_token });
    const session = sessionFromResponse(data);
    if (session) {
      await setAuth(session);
      return session;
    }
  } catch {
    // рефреш не удался: вернём просроченную сессию, 401 обработает вызывающий
  }
  return auth;
}

// ---- Преобразование записей ----

export function entryToRow(e) {
  return {
    id: e.id,
    word: e.word,
    translation: e.translation || "",
    context: e.context || "",
    url: e.url || "",
    title: e.title || "",
    phonetic: e.phonetic || "",
    source_lang: e.sourceLang || "",
    variants: Array.isArray(e.variants) ? e.variants : [],
    definitions: Array.isArray(e.definitions) ? e.definitions : [],
    srs: e.srs || {},
    added_at: e.addedAt || 0,
    updated_at: e.updatedAt || e.addedAt || 0,
    deleted_at: null,
  };
}

export function rowToEntry(r) {
  if (!r || typeof r.id !== "string" || typeof r.word !== "string" || !r.word) return null;
  if (!r.srs || typeof r.srs !== "object" || typeof r.srs.due !== "number") return null;
  return {
    id: r.id,
    word: r.word,
    translation: typeof r.translation === "string" ? r.translation : "",
    context: typeof r.context === "string" ? r.context : "",
    url: typeof r.url === "string" ? r.url : "",
    title: typeof r.title === "string" ? r.title : "",
    phonetic: typeof r.phonetic === "string" ? r.phonetic : "",
    sourceLang: typeof r.source_lang === "string" ? r.source_lang : "",
    variants: Array.isArray(r.variants) ? r.variants : [],
    definitions: Array.isArray(r.definitions) ? r.definitions : [],
    srs: r.srs,
    addedAt: Number(r.added_at) || 0,
    updatedAt: Number(r.updated_at) || 0,
  };
}

// ---- Слияние (чистая функция, покрыта тестами) ----

function keyOf(word) {
  return String(word || "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

// Возвращает { merged, pushIds, pushDeletes, droppedTombstones }:
//   merged — новое локальное состояние;
//   pushIds — id локальных записей, которые нужно отправить наверх;
//   pushDeletes — [{ id, deletedAt }] для upsert с deleted_at;
//   все переданные tombstones считаются обработанными.
export function mergeWords(local, remoteRows, tombstones) {
  const tomb = new Map((tombstones || []).map((t) => [t.id, Number(t.deletedAt) || 0]));
  const byId = new Map();
  for (const e of local) byId.set(e.id, e);
  const pushIds = new Set();
  const pushDeletes = [];

  const rows = Array.isArray(remoteRows) ? remoteRows : [];
  for (const row of rows) {
    if (!row || typeof row.id !== "string") continue;
    const remoteUpdated = Number(row.updated_at) || 0;

    if (row.deleted_at) {
      const localEntry = byId.get(row.id);
      const deletedAt = Number(row.deleted_at) || 0;
      if (localEntry && (localEntry.updatedAt || localEntry.addedAt || 0) > deletedAt) {
        pushIds.add(row.id); // локальная правка новее удаления — восстанавливаем
      } else if (localEntry) {
        byId.delete(row.id);
      }
      tomb.delete(row.id);
      continue;
    }

    const tombAt = tomb.get(row.id);
    if (tombAt !== undefined) {
      if (tombAt >= remoteUpdated) {
        pushDeletes.push({ id: row.id, deletedAt: tombAt });
        byId.delete(row.id);
      } else {
        const entry = rowToEntry(row); // удалённая версия новее удаления
        if (entry) byId.set(row.id, entry);
      }
      tomb.delete(row.id);
      continue;
    }

    const localEntry = byId.get(row.id);
    if (!localEntry) {
      const entry = rowToEntry(row);
      if (entry) byId.set(row.id, entry);
    } else {
      const localUpdated = localEntry.updatedAt || localEntry.addedAt || 0;
      if (remoteUpdated > localUpdated) {
        const entry = rowToEntry(row);
        if (entry) byId.set(row.id, entry);
      } else if (localUpdated > remoteUpdated) {
        pushIds.add(row.id);
      }
    }
  }

  const remoteIds = new Set(rows.map((r) => r?.id));
  for (const id of byId.keys()) {
    if (!remoteIds.has(id)) pushIds.add(id);
  }

  // Дубликаты одного слова с разных устройств: оставляем карточку с большим
  // прогрессом (reps), при равенстве — более раннюю; вторую удаляем везде.
  const byWord = new Map();
  for (const e of byId.values()) {
    const k = keyOf(e.word);
    const kept = byWord.get(k);
    if (!kept) {
      byWord.set(k, e);
      continue;
    }
    const better =
      (e.srs?.reps || 0) > (kept.srs?.reps || 0) ||
      ((e.srs?.reps || 0) === (kept.srs?.reps || 0) && (e.addedAt || 0) < (kept.addedAt || 0))
        ? e
        : kept;
    const worse = better === e ? kept : e;
    byWord.set(k, better);
    byId.delete(worse.id);
    pushIds.delete(worse.id);
    if (remoteIds.has(worse.id)) pushDeletes.push({ id: worse.id, deletedAt: Date.now() });
  }

  return { merged: [...byId.values()], pushIds, pushDeletes };
}

// ---- Обмен с сервером ----

function restHeaders(token) {
  return {
    apikey: SUPA_KEY,
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

export async function pullRows(token) {
  const res = await fetch(`${TABLE_URL}?select=*`, { headers: restHeaders(token) });
  if (res.status === 401) throw new Error("session-expired");
  if (!res.ok) throw new Error(`pull http ${res.status}`);
  return res.json();
}

export async function pushRows(token, rows) {
  if (!rows.length) return;
  const res = await fetch(`${TABLE_URL}?on_conflict=id`, {
    method: "POST",
    headers: { ...restHeaders(token), Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(rows),
  });
  if (res.status === 401) throw new Error("session-expired");
  if (!res.ok) throw new Error(`push http ${res.status}`);
}

// Мягкое удаление — PATCH по id: upsert здесь не годится, потому что
// вставочная ветка ON CONFLICT требует все NOT NULL колонки (word и т.д.).
// Удалений за один проход обычно единицы, поэтому по запросу на строку.
export async function pushDeletions(token, deletes) {
  for (const d of deletes) {
    const res = await fetch(`${TABLE_URL}?id=eq.${encodeURIComponent(d.id)}`, {
      method: "PATCH",
      headers: { ...restHeaders(token), Prefer: "return=minimal" },
      body: JSON.stringify({ deleted_at: d.deletedAt, updated_at: d.deletedAt }),
    });
    if (res.status === 401) throw new Error("session-expired");
    if (!res.ok) throw new Error(`delete http ${res.status}`);
  }
}
