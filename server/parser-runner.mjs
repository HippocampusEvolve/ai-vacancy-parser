// antonov-ai.ru Parser runner: периодический сбор + классификация.
//
// Один тик (триггер: schedule | operator | startup):
//   1. Для каждой пары (query, source) — fetch адаптера, нормализованные
//      вакансии складываются в parser_vacancies через upsertVacancy
//      (дедупликация по source_url).
//   2. Берём до CLASSIFY_PER_TICK неклассифицированных строк, по очереди
//      зовём classifyVacancy в JSON-mode. Перед каждым вызовом проверяем
//      дневной бюджет (LLM_DAILY_BUDGET, по умолчанию 200).
//   3. Вся метрика тика пишется одной строкой в parser_runs + audit.jsonl.
//
// Расписание: setInterval(SCHEDULE_INTERVAL_MS) после старта сервера.
// Ручной триггер: handler /api/agents/parser/operator/refresh вызывает runOnce.

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appendAudit } from './audit.mjs';
import { classifyVacancy } from './parser-classifier.mjs';
import {
  ensureReady as ensureStoreReady,
  finishRun,
  getBudgetUsed,
  incrementBudget,
  isParserStoreConfigured,
  markClassified,
  markClassifyFailed,
  pickUnclassified,
  startRun,
  upsertVacancy
} from './parser-store.mjs';
import { SOURCE_ADAPTERS } from './parser-sources.mjs';

const SERVICE_DIR = dirname(fileURLToPath(import.meta.url));
// Список запросов лежит рядом с server.mjs (`server/parser-queries.json`);
// путь можно переопределить через env PARSER_QUERIES_PATH.
const QUERIES_CANDIDATES = [
  process.env.PARSER_QUERIES_PATH,
  resolve(SERVICE_DIR, 'parser-queries.json')
].filter(Boolean);

const DEFAULT_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 часа
const STARTUP_DELAY_MS = 30_000; // первый тик через 30 секунд после старта
const PER_QUERY_DELAY_MS = 600; // вежливый rate-limit между HTTP-запросами
const CLASSIFY_PER_TICK = 25; // максимум вакансий к классификации за тик
const CLASSIFY_DELAY_MS = 800; // пауза между LLM-вызовами
const DEFAULT_DAILY_BUDGET = 200;

let _state = {
  enabled: false,
  inflight: false,
  timer: null,
  startupTimer: null,
  ticks: 0,
  lastTickAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastSummary: null,
  totals: { fetched: 0, inserted: 0, classified: 0, llmCalls: 0, llmErrors: 0 },
  config: null,
  getActiveRoute: null
};

export function getRunnerState() {
  return {
    enabled: _state.enabled,
    intervalMs: getIntervalMs(),
    inflight: _state.inflight,
    ticks: _state.ticks,
    lastTickAt: _state.lastTickAt,
    lastSuccessAt: _state.lastSuccessAt,
    lastError: _state.lastError,
    lastSummary: _state.lastSummary,
    totals: { ..._state.totals }
  };
}

function getIntervalMs() {
  const env = Number(process.env.PARSER_INTERVAL_MS);
  if (Number.isFinite(env) && env >= 5 * 60 * 1000) return env;
  return DEFAULT_INTERVAL_MS;
}

function getDailyBudget() {
  const env = Number(process.env.PARSER_DAILY_BUDGET);
  if (Number.isFinite(env) && env > 0) return Math.floor(env);
  return DEFAULT_DAILY_BUDGET;
}

export async function loadQueries() {
  let lastError = null;
  for (const path of QUERIES_CANDIDATES) {
    try {
      const text = await readFile(path, 'utf8');
      const parsed = JSON.parse(text);
      const queries = Array.isArray(parsed.queries) ? parsed.queries.filter(Boolean) : [];
      const sources = Array.isArray(parsed.sources) && parsed.sources.length
        ? parsed.sources
        : SOURCE_ADAPTERS.map((a) => a.id);
      return {
        path,
        queries: queries.map((q) => String(q).trim()).filter(Boolean),
        sources: sources.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
      };
    } catch (error) {
      lastError = error;
    }
  }
  return { queries: [], sources: [], error: lastError?.message || 'no queries file found' };
}

export async function startRunner({ config, getActiveRoute }) {
  if (_state.enabled) return;
  if (!isParserStoreConfigured(process.env)) {
    console.warn('[parser-runner] PARSER_DB_URL not set — runner not started');
    return;
  }
  try {
    await ensureStoreReady(process.env);
  } catch (error) {
    console.error('[parser-runner] ensureReady failed:', error.message);
    return;
  }
  _state.config = config;
  _state.getActiveRoute = getActiveRoute;
  _state.enabled = true;

  const interval = getIntervalMs();
  _state.startupTimer = setTimeout(() => {
    runOnce('startup').catch((error) => {
      console.error('[parser-runner] startup tick error:', error.message);
    });
  }, STARTUP_DELAY_MS);
  _state.timer = setInterval(() => {
    runOnce('schedule').catch((error) => {
      console.error('[parser-runner] scheduled tick error:', error.message);
    });
  }, interval);
  console.log(`[parser-runner] started: interval=${Math.round(interval / 60000)}min budget=${getDailyBudget()}/day`);
}

export function stopRunner() {
  if (!_state.enabled) return;
  if (_state.timer) clearInterval(_state.timer);
  if (_state.startupTimer) clearTimeout(_state.startupTimer);
  _state.timer = null;
  _state.startupTimer = null;
  _state.enabled = false;
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function runOnce(trigger = 'manual') {
  if (_state.inflight) {
    return { skipped: true, reason: 'tick_in_progress' };
  }
  _state.inflight = true;
  _state.ticks += 1;
  _state.lastTickAt = new Date().toISOString();

  let runRecord = null;
  const summary = {
    trigger,
    fetchedTotal: 0,
    insertedTotal: 0,
    classifiedTotal: 0,
    llmCalls: 0,
    llmErrors: 0,
    errors: [],
    durationMs: 0,
    status: 'done'
  };
  const startedAt = Date.now();

  try {
    runRecord = await startRun(process.env, trigger);

    // ---- 1. fetch ----
    const { queries, sources, error: queriesError } = await loadQueries();
    if (queriesError) summary.errors.push({ phase: 'queries', message: queriesError });
    if (!queries.length) {
      summary.errors.push({ phase: 'queries', message: 'no queries configured' });
    }

    const enabledAdapters = SOURCE_ADAPTERS.filter((a) => sources.includes(a.id));
    if (!enabledAdapters.length) {
      summary.errors.push({ phase: 'sources', message: 'no enabled sources' });
    }

    for (const query of queries) {
      for (const adapter of enabledAdapters) {
        try {
          const items = await adapter.fetch(query, process.env);
          summary.fetchedTotal += items.length;
          for (const item of items) {
            try {
              const inserted = await upsertVacancy(process.env, item);
              if (inserted) summary.insertedTotal += 1;
            } catch (error) {
              summary.errors.push({
                phase: 'upsert',
                source: adapter.id,
                url: item.sourceUrl,
                message: error.message?.slice(0, 200)
              });
            }
          }
        } catch (error) {
          summary.errors.push({
            phase: 'fetch',
            source: adapter.id,
            query,
            message: (error.publicMessage || error.message || '').slice(0, 240)
          });
        }
        await delay(PER_QUERY_DELAY_MS);
      }
    }

    // ---- 2. classify ----
    const used = await getBudgetUsed(process.env);
    const budget = getDailyBudget();
    let remaining = Math.max(0, budget - used);
    const targetCount = Math.min(CLASSIFY_PER_TICK, remaining);

    if (targetCount > 0 && _state.config?.openRouterApiKey) {
      const pending = await pickUnclassified(process.env, targetCount, 3);
      const route = await _state.getActiveRoute().catch(() => ({
        primaryModel: null,
        fallbackModel: null
      }));

      for (const vacancy of pending) {
        if (remaining <= 0) break;
        const classifyStart = Date.now();
        try {
          const result = await classifyVacancy(_state.config, vacancy, {
            primaryModel: route.primaryModel,
            fallbackModel: route.fallbackModel
          });
          await markClassified(process.env, vacancy.id, result.classification);
          await incrementBudget(process.env, 1);
          summary.classifiedTotal += 1;
          summary.llmCalls += 1;
          remaining -= 1;
          await appendAudit({
            run_id: String(runRecord?.id || ''),
            case: 'parser',
            step: 'classify',
            status: 'ok',
            duration_ms: Date.now() - classifyStart,
            model: result.model,
            fallback: result.fallbackUsed,
            source: vacancy.source,
            category: result.classification.category,
            seniority: result.classification.seniority,
            is_relevant: result.classification.is_relevant
          });
        } catch (error) {
          summary.llmErrors += 1;
          summary.errors.push({
            phase: 'classify',
            id: vacancy.id,
            source: vacancy.source,
            message: (error.publicMessage || error.message || '').slice(0, 240),
            retryable: Boolean(error.retryable)
          });
          try {
            await markClassifyFailed(process.env, vacancy.id, error.message || 'classify error');
          } catch { /* swallow secondary error */ }
          await appendAudit({
            run_id: String(runRecord?.id || ''),
            case: 'parser',
            step: 'classify',
            status: 'error',
            duration_ms: Date.now() - classifyStart,
            source: vacancy.source,
            error_code: error.code || 'classify_error',
            error_message: (error.publicMessage || error.message || '').slice(0, 240)
          });
          if (!error.retryable) {
            // Если ошибка не retryable (напр., missing_api_key) — нет смысла продолжать.
            break;
          }
        }
        await delay(CLASSIFY_DELAY_MS);
      }
    }

    summary.durationMs = Date.now() - startedAt;
    summary.status = summary.errors.length && summary.fetchedTotal === 0 ? 'failed' : 'done';
    if (runRecord) await finishRun(process.env, runRecord.id, summary);

    _state.lastSuccessAt = new Date().toISOString();
    _state.lastError = null;
    _state.lastSummary = {
      trigger,
      fetched: summary.fetchedTotal,
      inserted: summary.insertedTotal,
      classified: summary.classifiedTotal,
      llmCalls: summary.llmCalls,
      llmErrors: summary.llmErrors,
      durationMs: summary.durationMs,
      finishedAt: new Date().toISOString()
    };
    _state.totals.fetched += summary.fetchedTotal;
    _state.totals.inserted += summary.insertedTotal;
    _state.totals.classified += summary.classifiedTotal;
    _state.totals.llmCalls += summary.llmCalls;
    _state.totals.llmErrors += summary.llmErrors;

    await appendAudit({
      run_id: String(runRecord?.id || ''),
      case: 'parser',
      step: 'tick',
      status: summary.status,
      duration_ms: summary.durationMs,
      trigger,
      fetched: summary.fetchedTotal,
      inserted: summary.insertedTotal,
      classified: summary.classifiedTotal,
      llm_calls: summary.llmCalls,
      llm_errors: summary.llmErrors
    });

    console.log(
      `[parser-runner] tick=${trigger} fetched=${summary.fetchedTotal} inserted=${summary.insertedTotal} ` +
      `classified=${summary.classifiedTotal} llm=${summary.llmCalls}/${summary.llmCalls + summary.llmErrors} ` +
      `duration_ms=${summary.durationMs}`
    );
    return { ok: true, summary: _state.lastSummary };
  } catch (error) {
    _state.lastError = (error.message || String(error)).slice(0, 240);
    summary.status = 'failed';
    summary.errors.push({ phase: 'runner', message: error.message?.slice(0, 240) });
    summary.durationMs = Date.now() - startedAt;
    if (runRecord) {
      try { await finishRun(process.env, runRecord.id, summary); } catch { /* noop */ }
    }
    await appendAudit({
      case: 'parser',
      step: 'tick',
      status: 'error',
      duration_ms: summary.durationMs,
      trigger,
      error_message: (error.message || '').slice(0, 240)
    });
    console.error('[parser-runner] tick error:', error.message);
    return { ok: false, error: _state.lastError };
  } finally {
    _state.inflight = false;
  }
}
