// Планировщик интервальных повторений в духе Anki (SM-2 с шагами обучения).
//
// Состояния карточки:
//   new        — добавлена, ещё ни разу не повторялась
//   learning   — проходит шаги обучения (минуты)
//   review     — выпускная карточка, интервалы в днях
//   relearning — забыта на повторении, проходит шаги переобучения

export const MINUTE = 60 * 1000;
export const DAY = 24 * 60 * 60 * 1000;

export const LEARNING_STEPS = [1 * MINUTE, 10 * MINUTE];
export const RELEARNING_STEPS = [10 * MINUTE];
export const GRADUATING_INTERVAL = 1; // дней после последнего шага обучения
export const EASY_INTERVAL = 4; // дней при «Легко» на обучении
export const START_EASE = 2.5;
export const MIN_EASE = 1.3;
export const HARD_MULTIPLIER = 1.2;
export const EASY_BONUS = 1.3;
export const LAPSE_MULTIPLIER = 0.5;
export const MAX_INTERVAL = 36500; // дней

export const RATINGS = ["again", "hard", "good", "easy"];

export function newSrs(now = Date.now()) {
  return {
    state: "new",
    stepIndex: 0,
    reps: 0,
    lapses: 0,
    ease: START_EASE,
    interval: 0,
    due: now,
  };
}

export function isDue(srs, now = Date.now()) {
  return srs.due <= now;
}

// Разброс ±5%, чтобы карточки, добавленные вместе, не приходили всегда пачкой.
function fuzzed(days, rand) {
  if (days < 3) return days;
  const factor = 0.95 + rand() * 0.1;
  return days * factor;
}

function graduate(s, intervalDays, now) {
  s.state = "review";
  s.stepIndex = 0;
  s.interval = intervalDays;
  s.due = now + intervalDays * DAY;
}

function scheduleReview(s, days, now, rand) {
  s.interval = Math.min(MAX_INTERVAL, Math.max(s.interval + 1, Math.round(fuzzed(days, rand))));
  s.due = now + s.interval * DAY;
}

// Чистая функция: возвращает новое srs-состояние, исходное не меняет.
export function gradeSrs(srs, rating, now = Date.now(), rand = Math.random) {
  if (!RATINGS.includes(rating)) {
    throw new Error(`Unknown rating: ${rating}`);
  }
  const s = { ...srs };
  // Защита от повреждённых данных (например, кривого импорта): NaN/Infinity
  // здесь превращаются в вечное due = NaN, поэтому чиним до расчётов.
  if (!Number.isFinite(s.ease)) s.ease = START_EASE;
  s.ease = Math.min(5, Math.max(MIN_EASE, s.ease));
  if (!Number.isFinite(s.interval) || s.interval < 0) s.interval = 0;
  s.interval = Math.min(MAX_INTERVAL, s.interval);
  s.reps = (Number.isInteger(s.reps) && s.reps >= 0 ? s.reps : 0) + 1;
  if (!Number.isInteger(s.lapses) || s.lapses < 0) s.lapses = 0;

  if (s.state === "new") {
    s.state = "learning";
    s.stepIndex = 0;
  }

  if (s.state === "learning" || s.state === "relearning") {
    const steps = s.state === "learning" ? LEARNING_STEPS : RELEARNING_STEPS;
    const stepIndex = Math.min(Math.max(Number.isInteger(s.stepIndex) ? s.stepIndex : 0, 0), steps.length - 1);

    if (rating === "again") {
      s.stepIndex = 0;
      s.due = now + steps[0];
    } else if (rating === "hard") {
      // Повторить текущий шаг, чуть длиннее.
      s.due = now + Math.round(steps[stepIndex] * 1.5);
    } else if (rating === "good") {
      const next = stepIndex + 1;
      if (next < steps.length) {
        s.stepIndex = next;
        s.due = now + steps[next];
      } else if (s.state === "learning") {
        graduate(s, GRADUATING_INTERVAL, now);
      } else {
        graduate(s, Math.max(1, s.interval), now);
      }
    } else if (rating === "easy") {
      if (s.state === "learning") {
        graduate(s, EASY_INTERVAL, now);
      } else {
        graduate(s, Math.max(1, s.interval), now);
      }
    }
    return s;
  }

  // state === "review"
  if (rating === "again") {
    s.lapses += 1;
    s.ease = Math.max(MIN_EASE, s.ease - 0.2);
    s.interval = Math.max(1, Math.round(s.interval * LAPSE_MULTIPLIER));
    s.state = "relearning";
    s.stepIndex = 0;
    s.due = now + RELEARNING_STEPS[0];
  } else if (rating === "hard") {
    s.ease = Math.max(MIN_EASE, s.ease - 0.15);
    scheduleReview(s, s.interval * HARD_MULTIPLIER, now, rand);
  } else if (rating === "good") {
    scheduleReview(s, s.interval * s.ease, now, rand);
  } else if (rating === "easy") {
    s.ease = s.ease + 0.15;
    scheduleReview(s, s.interval * s.ease * EASY_BONUS, now, rand);
  }
  return s;
}

// Прогноз «когда карточка придёт снова» для подписей на кнопках оценки.
export function previewIntervals(srs, now = Date.now()) {
  const neutral = () => 0.5;
  const out = {};
  for (const rating of RATINGS) {
    const next = gradeSrs(srs, rating, now, neutral);
    out[rating] = next.due - now;
  }
  return out;
}

export function formatInterval(ms) {
  if (ms < MINUTE) return "<1 мин";
  if (ms < 60 * MINUTE) return `${Math.round(ms / MINUTE)} мин`;
  if (ms < DAY) return `${Math.round(ms / (60 * MINUTE))} ч`;
  const days = Math.round(ms / DAY);
  if (days < 31) return `${days} д`;
  if (days < 365) return `${Math.round(days / 30.4)} мес`;
  const years = days / 365;
  return `${years >= 10 ? Math.round(years) : Math.round(years * 10) / 10} г`;
}

// Очередь на повторение: сначала карточки в обучении, затем выпускные,
// в конце — новые. Внутри групп — по сроку.
export function buildQueue(words, now = Date.now()) {
  const due = words.filter((w) => w.srs && isDue(w.srs, now));
  const learning = due.filter((w) => w.srs.state === "learning" || w.srs.state === "relearning");
  const review = due.filter((w) => w.srs.state === "review");
  const fresh = due.filter((w) => w.srs.state === "new");
  learning.sort((a, b) => a.srs.due - b.srs.due);
  review.sort((a, b) => a.srs.due - b.srs.due);
  fresh.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
  return [...learning, ...review, ...fresh];
}

export function countDue(words, now = Date.now()) {
  return words.reduce((n, w) => n + (w.srs && isDue(w.srs, now) ? 1 : 0), 0);
}
