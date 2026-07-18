// antonov-ai.ru Parser handlers: HTTP-обёртка над parser-store + parser-runner.
//
// Маршруты (подключаются в server.mjs):
//   GET  /api/agents/parser/status          — публичный (счётчики, бюджет, runner)
//   GET  /api/agents/parser/feed.json       — публичный (лента вакансий с фильтрами)
//   GET  /api/agents/parser/digest.md       — публичный (markdown-дайджест за неделю/N дней)
//   POST /api/agents/parser/operator/refresh — оператор (форс-тик, требует токен)

import {
  ensureReady as ensureStoreReady,
  getBudgetUsed,
  getCounts,
  isParserStoreConfigured,
  listCategoryCounts,
  listFeed,
  listForDigest,
  listRuns,
  listSourceCounts,
  listStackCounts
} from './parser-store.mjs';
import { getRunnerState, loadQueries, runOnce } from './parser-runner.mjs';
import { PARSER_CATEGORIES, PARSER_SALARY_BANDS, PARSER_SENIORITY } from './parser-classifier.mjs';
import { listSourceIds, SOURCE_ADAPTERS } from './parser-sources.mjs';

const PARSER_AGENT = {
  id: 'parser',
  name: 'antonov-ai Parser',
  nameRu: 'Парсер ИИ-вакансий',
  route: 'agent-parser-vacancies',
  provider: 'openrouter+public-feeds'
};

const DEFAULT_DAILY_BUDGET = 200;

export function getParserAgent() {
  return { ...PARSER_AGENT };
}

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.publicMessage = message;
  return err;
}

function respondJson(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(JSON.stringify(payload));
}

function respondMarkdown(response, status, text, filename) {
  response.writeHead(status, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Disposition': filename ? `inline; filename="${filename}"` : 'inline'
  });
  response.end(text);
}

function getDailyBudget() {
  const env = Number(process.env.PARSER_DAILY_BUDGET);
  if (Number.isFinite(env) && env > 0) return Math.floor(env);
  return DEFAULT_DAILY_BUDGET;
}

function checkOperatorToken(request) {
  const expected = (process.env.PARSER_OPERATOR_TOKEN || '').trim();
  if (!expected) {
    throw httpError(503, 'PARSER_OPERATOR_TOKEN is not configured', 'operator_not_configured');
  }
  const auth = request.headers['authorization'] || '';
  const tokenFromAuth = auth.startsWith('Bearer ')
    ? auth.slice(7).trim()
    : (request.headers['x-operator-token'] || '').toString().trim();
  if (!tokenFromAuth || tokenFromAuth !== expected) {
    throw httpError(401, 'Operator token required', 'operator_unauthorized');
  }
}

function publicVacancy(v) {
  return {
    source: v.source,
    sourceId: v.sourceId,
    sourceUrl: v.sourceUrl,
    title: v.title,
    employer: v.employer,
    area: v.area,
    salaryFrom: v.salaryFrom,
    salaryTo: v.salaryTo,
    salaryCurrency: v.salaryCurrency,
    snippet: v.snippet,
    publishedAt: v.publishedAt,
    fetchedAt: v.fetchedAt,
    classification: v.classification
      ? {
          category: v.classification.category,
          seniority: v.classification.seniority,
          stack: Array.isArray(v.classification.stack) ? v.classification.stack : [],
          salary_band: v.classification.salary_band,
          is_relevant: Boolean(v.classification.is_relevant),
          summary: v.classification.summary || null,
          language: v.classification.language || null
        }
      : null
  };
}

export function createParserHandlers(deps) {
  const { config, getActiveRoute, summarizeRanking, checkRateLimit } = deps;

  async function handleStatus(_request, response) {
    const route = await getActiveRoute().catch(() => ({
      primaryModel: null,
      fallbackModel: null,
      ranking: null
    }));
    let storeReady = false;
    let counts = null;
    let bySources = null;
    let stacks = null;
    let categories = null;
    let budgetUsed = 0;
    let recentRuns = [];
    if (isParserStoreConfigured(process.env)) {
      try {
        await ensureStoreReady(process.env);
        storeReady = true;
        [counts, bySources, stacks, categories, budgetUsed, recentRuns] = await Promise.all([
          getCounts(process.env),
          listSourceCounts(process.env),
          listStackCounts(process.env, 16),
          listCategoryCounts(process.env),
          getBudgetUsed(process.env),
          listRuns(process.env, 10)
        ]);
      } catch (error) {
        storeReady = false;
        console.error('[parser] status: ensureReady failed:', error.message);
      }
    }
    const queriesConfig = await loadQueries().catch(() => ({ queries: [], sources: [] }));
    const enabledSourceIds = Array.isArray(queriesConfig.sources) && queriesConfig.sources.length
      ? queriesConfig.sources
      : SOURCE_ADAPTERS.map((a) => a.id);
    const enabledSources = SOURCE_ADAPTERS
      .filter((a) => enabledSourceIds.includes(a.id))
      .map((a) => ({ id: a.id, label: a.label }));
    respondJson(response, 200, {
      agent: getParserAgent(),
      store: {
        configured: isParserStoreConfigured(process.env),
        ready: storeReady,
        counts,
        bySources,
        stacks,
        categories
      },
      budget: {
        dailyLimit: getDailyBudget(),
        usedToday: budgetUsed,
        remainingToday: Math.max(0, getDailyBudget() - budgetUsed)
      },
      runner: getRunnerState(),
      recentRuns,
      sources: enabledSources,
      allSources: SOURCE_ADAPTERS.map((a) => ({ id: a.id, label: a.label })),
      filters: {
        categories: PARSER_CATEGORIES,
        seniority: PARSER_SENIORITY,
        salaryBands: PARSER_SALARY_BANDS,
        sources: enabledSources.map((s) => s.id),
        allSources: listSourceIds()
      },
      ranking: summarizeRanking(route.ranking),
      route: {
        primaryModel: route.primaryModel,
        fallbackModel: route.fallbackModel,
        source: route.source || null
      }
    });
  }

  async function handleFeed(request, response, url) {
    if (!isParserStoreConfigured(process.env)) {
      throw httpError(503, 'PARSER storage is not configured on the server', 'parser_not_configured');
    }
    const ip = request.headers['x-forwarded-for']?.split(',')[0]?.trim() || request.socket.remoteAddress || 'unknown';
    checkRateLimit(ip);

    const stack = (url.searchParams.get('stack') || '').trim();
    const seniority = (url.searchParams.get('seniority') || '').trim();
    const source = (url.searchParams.get('source') || '').trim();
    const category = (url.searchParams.get('category') || '').trim();
    const limitRaw = Number(url.searchParams.get('limit'));
    const minSalaryRaw = Number(url.searchParams.get('minSalary'));
    const includeIrrelevant = url.searchParams.get('includeIrrelevant') === '1';

    const items = await listFeed(process.env, {
      stack,
      seniority,
      source,
      category,
      limit: Number.isFinite(limitRaw) ? limitRaw : 50,
      minSalary: Number.isFinite(minSalaryRaw) ? minSalaryRaw : null,
      onlyRelevant: !includeIrrelevant
    });

    respondJson(response, 200, {
      agent: getParserAgent(),
      filters: {
        stack: stack || null,
        seniority: seniority || null,
        source: source || null,
        category: category || null,
        minSalary: Number.isFinite(minSalaryRaw) ? minSalaryRaw : null,
        includeIrrelevant
      },
      total: items.length,
      items: items.map(publicVacancy)
    });
  }

  async function handleDigest(request, response, url) {
    if (!isParserStoreConfigured(process.env)) {
      throw httpError(503, 'PARSER storage is not configured on the server', 'parser_not_configured');
    }
    const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 30);
    const items = await listForDigest(process.env, days * 24 * 60 * 60 * 1000);

    const today = new Date();
    const yyyy = today.getUTCFullYear();
    const week = Math.ceil(((today.getTime() - Date.UTC(yyyy, 0, 1)) / 86400000 + 1) / 7);
    const filename = `parser-digest-${yyyy}-W${String(week).padStart(2, '0')}.md`;

    const md = buildDigestMarkdown(items, days);
    respondMarkdown(response, 200, md, filename);
  }

  async function handleOperatorRefresh(request, response) {
    checkOperatorToken(request);
    if (!isParserStoreConfigured(process.env)) {
      throw httpError(503, 'PARSER storage is not configured on the server', 'parser_not_configured');
    }
    // Не блокируем ответ полным циклом тика — он может занимать минуты.
    runOnce('operator').catch((error) => {
      console.error('[parser] operator runOnce error:', error.message);
    });
    respondJson(response, 202, {
      ok: true,
      accepted: true,
      message: 'Tick triggered. Watch /api/agents/parser/status for results.'
    });
  }

  return {
    handleStatus,
    handleFeed,
    handleDigest,
    handleOperatorRefresh
  };
}

function escapeMd(text) {
  return String(text || '').replace(/[\[\]`*_]/g, (m) => '\\' + m).replace(/\s+/g, ' ').trim();
}

function formatSalary(v) {
  if (!Number.isFinite(v.salaryFrom) && !Number.isFinite(v.salaryTo)) return '';
  const cur = v.salaryCurrency || '';
  const from = Number.isFinite(v.salaryFrom) ? v.salaryFrom.toLocaleString('ru-RU') : '';
  const to = Number.isFinite(v.salaryTo) ? v.salaryTo.toLocaleString('ru-RU') : '';
  if (from && to) return `${from}–${to} ${cur}`.trim();
  if (from) return `от ${from} ${cur}`.trim();
  if (to) return `до ${to} ${cur}`.trim();
  return '';
}

function buildDigestMarkdown(items, days) {
  const dateStr = new Date().toISOString().slice(0, 10);
  const lines = [];
  lines.push(`# AI-вакансии — дайджест за ${days} дней`);
  lines.push('');
  // Перечисляем фактически использованные источники (по строкам в выборке).
  const usedSources = Array.from(new Set(items.map((it) => it.source).filter(Boolean)));
  const sourceLabel = usedSources.length
    ? usedSources.map((s) => s === 'hh' ? 'hh.ru' : (s === 'habr' ? 'career.habr.com' : s)).join(', ')
    : 'публичные ленты';
  lines.push(`Сформировано: ${dateStr}. Источник — ${sourceLabel}.`);
  lines.push(`Классификация — free-LLM через OpenRouter в JSON-mode. Полные тексты вакансий`);
  lines.push(`не сохраняются: ниже только заголовок, работодатель, ссылка и AI-сводка.`);
  lines.push('');
  lines.push(`Всего отобрано релевантных: **${items.length}**.`);
  lines.push('');

  if (!items.length) {
    lines.push('_За указанный период подходящих вакансий не нашлось._');
    return lines.join('\n');
  }

  // Группируем по категории.
  const groups = new Map();
  for (const it of items) {
    const cat = it.classification?.category || 'другое';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(it);
  }

  for (const [category, group] of groups) {
    lines.push(`## ${escapeMd(category)} (${group.length})`);
    lines.push('');
    for (const v of group) {
      const senior = v.classification?.seniority && v.classification.seniority !== 'unknown'
        ? ` · ${v.classification.seniority}`
        : '';
      const salary = formatSalary(v);
      const meta = [v.employer, v.area].filter(Boolean).map(escapeMd).join(' · ');
      lines.push(`- [${escapeMd(v.title)}](${v.sourceUrl})${senior}`);
      const detailParts = [meta, salary, v.source].filter(Boolean);
      if (detailParts.length) lines.push(`  ${detailParts.join(' · ')}`);
      if (v.classification?.summary) {
        lines.push(`  ${escapeMd(v.classification.summary)}`);
      }
      const stack = (v.classification?.stack || []).slice(0, 6).map((s) => `\`${s}\``).join(' ');
      if (stack) lines.push(`  ${stack}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}
