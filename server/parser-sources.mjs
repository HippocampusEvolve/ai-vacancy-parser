// antonov-ai.ru Parser sources: адаптеры публичных источников вакансий.
//
// Каждый адаптер экспортирует fetch(query, opts) → array нормализованных вакансий.
// Нормализованная форма (см. parser-store.upsertVacancy):
//   { source, sourceId, sourceUrl, title, employer, area,
//     salaryFrom, salaryTo, salaryCurrency, snippet, publishedAt }
//
// В v1 поддерживаются:
//   1. hh.ru — официальный JSON API api.hh.ru/vacancies (без auth, с User-Agent).
//   2. career.habr.com — публичная RSS-лента career.habr.com/vacancies/rss.
//
// Любой текстовый снимок (snippet) ограничен 500 символами и берётся только
// из публичных полей превью (title + кратких requirement/responsibility у hh,
// title + description у habr) — полный текст вакансии не сохраняется,
// чтобы не задевать копирайт.

const FETCH_TIMEOUT_MS = 15_000;
const SNIPPET_MAX = 500;
const PER_QUERY_LIMIT = 50;

function userAgent(env) {
  return env.PARSER_USER_AGENT
    || 'ai-vacancy-parser/1.0 (+https://antonov-ai.ru)';
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function clipSnippet(text) {
  const cleaned = String(text || '')
    .replace(/<highlighttext>/gi, '')
    .replace(/<\/highlighttext>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= SNIPPET_MAX) return cleaned;
  return cleaned.slice(0, SNIPPET_MAX - 1).trimEnd() + '…';
}

// ---------- hh.ru ----------

export async function fetchHhRu(query, env) {
  const url = new URL('https://api.hh.ru/vacancies');
  url.searchParams.set('text', query);
  url.searchParams.set('per_page', String(PER_QUERY_LIMIT));
  url.searchParams.set('order_by', 'publication_time');
  url.searchParams.set('search_field', 'name');
  url.searchParams.set('only_with_salary', 'false');

  const response = await fetchWithTimeout(
    url.toString(),
    {
      method: 'GET',
      headers: {
        'User-Agent': userAgent(env),
        Accept: 'application/json'
      }
    },
    FETCH_TIMEOUT_MS
  );

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const error = new Error(`hh.ru API HTTP ${response.status}: ${text.slice(0, 200)}`);
    error.code = 'hh_http_error';
    error.retryable = response.status >= 500 || response.status === 429;
    throw error;
  }

  const payload = await response.json();
  if (!Array.isArray(payload?.items)) return [];

  return payload.items.map((item) => {
    const reqText = item?.snippet?.requirement || '';
    const respText = item?.snippet?.responsibility || '';
    const snippet = clipSnippet([reqText, respText].filter(Boolean).join(' — '));
    const salary = item?.salary || null;
    return {
      source: 'hh',
      sourceId: String(item?.id || ''),
      sourceUrl: String(item?.alternate_url || ''),
      title: String(item?.name || '').trim(),
      employer: item?.employer?.name ? String(item.employer.name).trim() : null,
      area: item?.area?.name ? String(item.area.name).trim() : null,
      salaryFrom: Number.isFinite(salary?.from) ? Number(salary.from) : null,
      salaryTo: Number.isFinite(salary?.to) ? Number(salary.to) : null,
      salaryCurrency: salary?.currency ? String(salary.currency).toUpperCase() : null,
      snippet,
      publishedAt: parseDate(item?.published_at)
    };
  }).filter((v) => v.sourceId && v.sourceUrl && v.title);
}

// ---------- Habr Career ----------

export async function fetchHabrCareer(query, env) {
  const url = new URL('https://career.habr.com/vacancies/rss');
  url.searchParams.set('q', query);
  url.searchParams.set('type', 'all');

  const response = await fetchWithTimeout(
    url.toString(),
    {
      method: 'GET',
      headers: {
        'User-Agent': userAgent(env),
        Accept: 'application/rss+xml, application/xml, text/xml'
      }
    },
    FETCH_TIMEOUT_MS
  );

  if (!response.ok) {
    const error = new Error(`Habr RSS HTTP ${response.status}`);
    error.code = 'habr_http_error';
    error.retryable = response.status >= 500 || response.status === 429;
    throw error;
  }

  const text = await response.text();
  const items = parseRssItems(text);

  return items.map((item) => {
    const link = String(item.link || '').trim();
    const id = link.match(/\/vacancies\/(\d+)/)?.[1] || link;
    const description = clipSnippet(item.description || '');
    const employerMatch = (item.description || '').match(/<b>([^<]+)<\/b>/);
    const employer = employerMatch ? employerMatch[1].trim() : null;
    const salary = parseHabrSalary(item.description || '');
    return {
      source: 'habr',
      sourceId: String(id),
      sourceUrl: link,
      title: String(item.title || '').trim(),
      employer,
      area: parseHabrArea(item.description || ''),
      salaryFrom: salary.from,
      salaryTo: salary.to,
      salaryCurrency: salary.currency,
      snippet: description,
      publishedAt: parseDate(item.pubDate)
    };
  }).filter((v) => v.sourceId && v.sourceUrl && v.title);
}

// ---------- helpers ----------

function parseDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

// Минимальный парсер RSS 2.0 без зависимостей. Достаточен для habr-feed.
function parseRssItems(xml) {
  const items = [];
  const itemRegex = /<item\b[\s\S]*?<\/item>/gi;
  const matches = xml.match(itemRegex) || [];
  for (const block of matches) {
    items.push({
      title: extractTag(block, 'title'),
      link: extractTag(block, 'link'),
      description: extractTag(block, 'description'),
      pubDate: extractTag(block, 'pubDate'),
      guid: extractTag(block, 'guid')
    });
  }
  return items;
}

function extractTag(block, tag) {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = block.match(re);
  if (!m) return '';
  let raw = m[1];
  // Убираем CDATA-обёртку.
  raw = raw.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '');
  return raw.trim();
}

function parseHabrSalary(description) {
  // Habr пишет, например: «от 200 000 до 350 000 ₽» или «$3000–4500».
  // Делаем best-effort, при неуверенности — null.
  const text = description.replace(/\s+/g, ' ');
  const ruMatch = text.match(/(?:от\s*)?([\d\s]{3,12})\s*(?:до|—|–|-)\s*([\d\s]{3,12})\s*(₽|руб|RUB|USD|\$|EUR|€)/i);
  if (ruMatch) {
    return {
      from: parseNumber(ruMatch[1]),
      to: parseNumber(ruMatch[2]),
      currency: normalizeCurrency(ruMatch[3])
    };
  }
  const fromOnly = text.match(/от\s*([\d\s]{3,12})\s*(₽|руб|RUB|USD|\$|EUR|€)/i);
  if (fromOnly) {
    return {
      from: parseNumber(fromOnly[1]),
      to: null,
      currency: normalizeCurrency(fromOnly[2])
    };
  }
  const toOnly = text.match(/до\s*([\d\s]{3,12})\s*(₽|руб|RUB|USD|\$|EUR|€)/i);
  if (toOnly) {
    return {
      from: null,
      to: parseNumber(toOnly[1]),
      currency: normalizeCurrency(toOnly[2])
    };
  }
  return { from: null, to: null, currency: null };
}

function parseNumber(text) {
  const n = parseInt(String(text).replace(/[^\d]/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeCurrency(symbol) {
  const s = String(symbol || '').trim();
  if (!s) return null;
  if (/₽|руб|RUB/i.test(s)) return 'RUR';
  if (/\$|USD/i.test(s)) return 'USD';
  if (/€|EUR/i.test(s)) return 'EUR';
  return s.toUpperCase().slice(0, 4);
}

function parseHabrArea(description) {
  // В Habr-описании после <b>Employer</b>, ..., город может идти отдельным
  // полем. Парсить надёжно из RSS нельзя — возвращаем null. UI и LLM
  // увидят город из заголовка/snippet, если он там есть.
  return null;
}

// ---------- registry ----------

export const SOURCE_ADAPTERS = [
  { id: 'hh',   label: 'hh.ru',         fetch: fetchHhRu },
  { id: 'habr', label: 'Habr Career',   fetch: fetchHabrCareer }
];

export function listSourceIds() {
  return SOURCE_ADAPTERS.map((a) => a.id);
}
