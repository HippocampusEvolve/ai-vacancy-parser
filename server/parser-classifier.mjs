// antonov-ai.ru Parser classifier: один OpenRouter-вызов в JSON-mode.
//
// Принимает нормализованную вакансию (title + employer + area + snippet)
// → возвращает { category, seniority, stack[], salary_band, is_relevant, language }.
// Используется runner-ом на шаге classify; невалидные значения нормализуются
// до дефолтов, чтобы UI/фид не падали из-за шумного ответа модели.

import { maybeRecordFromError } from './quota.mjs';

const LLM_TIMEOUT_MS = 30_000;

const ALLOWED_CATEGORIES = [
  'AI-инженер',
  'ML-инженер',
  'дата-инженер',
  'промпт-инженер',
  'фуллстек-разработчик',
  'бэкенд-разработчик',
  'фронтенд-разработчик',
  'devops',
  'продуктовый-менеджер',
  'другое'
];

const ALLOWED_SENIORITY = ['intern', 'junior', 'middle', 'senior', 'lead', 'unknown'];
const ALLOWED_SALARY_BAND = ['low', 'mid', 'high', 'top', 'unknown'];

const SYSTEM_PROMPT = [
  'Ты — классификатор вакансий для портфолио инженера по внедрению AI.',
  'Сайт antonov-ai.ru собирает публичные вакансии, которые посетителю-инженеру',
  'имеет смысл прочитать: AI/ML/LLM/RAG/agents/AI-integration/vibecoding и смежное.',
  'Твоя задача — отдать СТРОГО валидный JSON по схеме без markdown-обёртки.',
  '',
  'Схема ответа:',
  '{',
  '  "category": одна из ' + ALLOWED_CATEGORIES.map((c) => `"${c}"`).join(' | ') + ',',
  '  "seniority": "intern" | "junior" | "middle" | "senior" | "lead" | "unknown",',
  '  "stack": массив 0..8 коротких лейблов на латинице нижним регистром (python, llm, rag, langchain, openai, postgres, ...),',
  '  "salary_band": "low" | "mid" | "high" | "top" | "unknown",',
  '  "is_relevant": true | false,',
  '  "summary": одна строка 80–200 символов, по-русски, без оценок,',
  '  "language": "ru" | "en" | "other"',
  '}',
  '',
  'Правила:',
  '— is_relevant=true только если вакансия про AI/ML/LLM/RAG/agents/AI-product, иначе false;',
  '— stack — нормализованные лейблы: python, typescript, node, react, llm, rag, langchain, openai, anthropic, vector-db, postgres, kubernetes, docker и т.п.;',
  '— salary_band оценивается грубо для рынка РФ (RUB): low <120k, mid 120–250k, high 250–400k, top >400k. Если зарплата в USD/EUR — конвертируй ~83/90 руб. Если зарплата не указана — "unknown";',
  '— seniority — по заголовку и тексту (стажёр/junior/middle/senior/lead). Если непонятно — "unknown";',
  '— summary — суть вакансии и ключевые требования, не маркетинг;',
  '— ответ — один JSON-объект, без префиксов, без ```json.'
].join('\n');

function buildUserPrompt(vacancy) {
  const lines = [
    `Заголовок: ${vacancy.title || '—'}`,
    `Работодатель: ${vacancy.employer || '—'}`,
    `Город: ${vacancy.area || '—'}`,
    `Источник: ${vacancy.source}`
  ];
  if (Number.isFinite(vacancy.salaryFrom) || Number.isFinite(vacancy.salaryTo)) {
    const from = Number.isFinite(vacancy.salaryFrom) ? vacancy.salaryFrom : null;
    const to = Number.isFinite(vacancy.salaryTo) ? vacancy.salaryTo : null;
    lines.push(`Зарплата: ${[from, to].filter(Boolean).join('—') || '—'} ${vacancy.salaryCurrency || ''}`.trim());
  }
  if (vacancy.snippet) {
    lines.push('Описание (фрагмент):', '"""', vacancy.snippet, '"""');
  }
  lines.push('', 'Верни JSON по схеме.');
  return lines.join('\n');
}

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.publicMessage = message;
  err.retryable = status === 408 || status === 409 || status === 429 || status >= 500;
  return err;
}

function isRoutingAvailabilityError(message) {
  return /no endpoints? (available|found)|no allowed providers/i.test(String(message || ''));
}

async function callJsonMode(config, model, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(`${config.openRouterBaseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.openRouterApiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': config.openRouterSiteUrl,
        'X-OpenRouter-Title': config.openRouterSiteTitle
      },
      body: JSON.stringify({
        model,
        messages,
        response_format: { type: 'json_object' },
        temperature: 0.1,
        max_tokens: 500
      }),
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timer);
    const wrapped = httpError(504, 'Upstream request timed out or failed', 'upstream_timeout');
    wrapped.cause = error;
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch { /* noop */ }

  if (!response.ok) {
    const message = payload?.error?.message || `OpenRouter HTTP ${response.status}`;
    const error = httpError(response.status, message, 'openrouter_error');
    error.retryable = error.retryable || isRoutingAvailabilityError(message);
    throw error;
  }

  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    const error = httpError(502, 'OpenRouter returned empty content', 'empty_provider_response');
    error.retryable = true;
    throw error;
  }
  return { content, usage: payload?.usage || null };
}

function stripCodeFence(text) {
  let s = String(text || '').trim();
  const fenceMatch = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) s = fenceMatch[1].trim();
  return s;
}

function normalizeStack(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const tag = String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9.+\-]/g, '')
      .slice(0, 24);
    if (!tag || tag.length < 2) continue;
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 8) break;
  }
  return out;
}

function normalize(json) {
  if (!json || typeof json !== 'object') return null;
  const out = {};
  out.category = ALLOWED_CATEGORIES.includes(json.category) ? json.category : 'другое';
  out.seniority = ALLOWED_SENIORITY.includes(json.seniority) ? json.seniority : 'unknown';
  out.stack = normalizeStack(json.stack);
  out.salary_band = ALLOWED_SALARY_BAND.includes(json.salary_band) ? json.salary_band : 'unknown';
  out.is_relevant = Boolean(json.is_relevant);
  out.summary = String(json.summary || '').slice(0, 280) || null;
  const lang = String(json.language || '').toLowerCase();
  out.language = ['ru', 'en'].includes(lang) ? lang : 'other';
  return out;
}

export async function classifyVacancy(config, vacancy, { primaryModel, fallbackModel } = {}) {
  if (!config?.openRouterApiKey) {
    const err = httpError(503, 'OPENROUTER_API_KEY is not configured', 'missing_api_key');
    err.retryable = false;
    throw err;
  }

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserPrompt(vacancy) }
  ];

  const attempts = [];
  let lastError = null;
  let lastUsage = null;

  for (const model of [primaryModel, fallbackModel].filter(Boolean)) {
    if (attempts.find((a) => a.model === model && a.status === 'ok')) continue;
    try {
      const { content, usage } = await callJsonMode(config, model, messages);
      lastUsage = usage;
      const cleaned = stripCodeFence(content);
      const parsed = JSON.parse(cleaned);
      const normalized = normalize(parsed);
      if (!normalized) {
        attempts.push({ model, status: 'invalid_shape' });
        continue;
      }
      attempts.push({ model, status: 'ok' });
      return {
        classification: normalized,
        model,
        usage: lastUsage,
        attempts,
        fallbackUsed: model !== primaryModel
      };
    } catch (error) {
      lastError = error;
      // Парсер — фоновый источник quota-ошибок: они никогда не всплывают в HTTP,
      // поэтому в server.mjs:respondError их не поймать. Регистрируем здесь.
      maybeRecordFromError('parser_classify', error);
      attempts.push({
        model,
        status: 'error',
        code: error.code || 'provider_error',
        message: (error.publicMessage || error.message || '').slice(0, 240),
        retryable: Boolean(error.retryable)
      });
      if (!error.retryable) break;
    }
  }

  const err = lastError || httpError(502, 'classifier failed', 'classifier_failed');
  err.details = { attempts };
  throw err;
}

export const PARSER_CATEGORIES = ALLOWED_CATEGORIES;
export const PARSER_SENIORITY = ALLOWED_SENIORITY;
export const PARSER_SALARY_BANDS = ALLOWED_SALARY_BAND;
