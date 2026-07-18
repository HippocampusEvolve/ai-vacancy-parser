// antonov-ai.ru Parser store: доступ к parser_vacancies / parser_runs / parser_budget.
//
// Хранилище — Postgres (env PARSER_DB_URL). Изначально план фиксировал SQLite,
// но `postgres` 3.4.5 уже в зависимостях; вводить native-модуль ради трёх
// таблиц — лишний риск деплоя. Семантика та же: дедупликация по source_url,
// очередь pending-строк для классификатора, лог тиков, дневной cost guard.

import postgres from 'postgres';

let _sql = null;
let _ready = null;

function pickDatabaseUrl(env) {
  return env.PARSER_DB_URL || null;
}

export function isParserStoreConfigured(env) {
  return Boolean(pickDatabaseUrl(env));
}

function getSql(env) {
  if (_sql) return _sql;
  const url = pickDatabaseUrl(env);
  if (!url) {
    throw new Error('PARSER_DB_URL is not configured');
  }
  _sql = postgres(url, {
    max: 3,
    idle_timeout: 30,
    connect_timeout: 10,
    onnotice: () => {},
    transform: { undefined: null }
  });
  return _sql;
}

export async function ensureReady(env) {
  if (_ready) return _ready;
  _ready = (async () => {
    const sql = getSql(env);
    await sql`
      CREATE TABLE IF NOT EXISTS parser_vacancies (
        id                BIGSERIAL PRIMARY KEY,
        source            TEXT NOT NULL,
        source_id         TEXT NOT NULL,
        source_url        TEXT NOT NULL UNIQUE,
        title             TEXT NOT NULL,
        employer          TEXT,
        area              TEXT,
        salary_from       INTEGER,
        salary_to         INTEGER,
        salary_currency   TEXT,
        snippet           TEXT,
        published_at      TIMESTAMPTZ,
        fetched_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        classification    JSONB,
        classified_at     TIMESTAMPTZ,
        classify_attempts INTEGER NOT NULL DEFAULT 0,
        classify_error    TEXT,
        hidden            BOOLEAN NOT NULL DEFAULT FALSE
      )
    `;
    await sql`CREATE INDEX IF NOT EXISTS parser_vacancies_source_idx ON parser_vacancies (source, fetched_at DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS parser_vacancies_published_idx ON parser_vacancies (published_at DESC NULLS LAST)`;
    await sql`CREATE INDEX IF NOT EXISTS parser_vacancies_classified_idx ON parser_vacancies (classified_at)`;

    await sql`
      CREATE TABLE IF NOT EXISTS parser_runs (
        id               BIGSERIAL PRIMARY KEY,
        trigger          TEXT NOT NULL,
        started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at      TIMESTAMPTZ,
        duration_ms      INTEGER,
        fetched_total    INTEGER NOT NULL DEFAULT 0,
        inserted_total   INTEGER NOT NULL DEFAULT 0,
        classified_total INTEGER NOT NULL DEFAULT 0,
        llm_calls        INTEGER NOT NULL DEFAULT 0,
        llm_errors       INTEGER NOT NULL DEFAULT 0,
        errors           JSONB,
        status           TEXT NOT NULL DEFAULT 'running'
      )
    `;
    await sql`CREATE INDEX IF NOT EXISTS parser_runs_started_idx ON parser_runs (started_at DESC)`;

    await sql`
      CREATE TABLE IF NOT EXISTS parser_budget (
        day_utc     DATE PRIMARY KEY,
        llm_calls   INTEGER NOT NULL DEFAULT 0,
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;
  })().catch((error) => {
    _ready = null;
    throw error;
  });
  return _ready;
}

// ---------- vacancies ----------

// Возвращает true если строка вставлена, false если такой URL уже был.
export async function upsertVacancy(env, v) {
  await ensureReady(env);
  const sql = getSql(env);
  const rows = await sql`
    INSERT INTO parser_vacancies
      (source, source_id, source_url, title, employer, area,
       salary_from, salary_to, salary_currency, snippet, published_at)
    VALUES
      (${v.source}, ${v.sourceId}, ${v.sourceUrl}, ${v.title},
       ${v.employer || null}, ${v.area || null},
       ${Number.isFinite(v.salaryFrom) ? v.salaryFrom : null},
       ${Number.isFinite(v.salaryTo) ? v.salaryTo : null},
       ${v.salaryCurrency || null}, ${v.snippet || null},
       ${v.publishedAt || null})
    ON CONFLICT (source_url) DO NOTHING
    RETURNING id
  `;
  return rows.length > 0;
}

// Берёт до limit неклассифицированных вакансий (с учётом max attempts).
export async function pickUnclassified(env, limit, maxAttempts = 3) {
  await ensureReady(env);
  const sql = getSql(env);
  const rows = await sql`
    SELECT id, source, source_id, source_url, title, employer, area,
           salary_from, salary_to, salary_currency, snippet, published_at,
           classify_attempts
    FROM parser_vacancies
    WHERE classification IS NULL
      AND classify_attempts < ${maxAttempts}
      AND hidden = FALSE
    ORDER BY published_at DESC NULLS LAST, fetched_at DESC
    LIMIT ${limit}
  `;
  return rows.map(rowToVacancy);
}

export async function markClassified(env, id, classification) {
  await ensureReady(env);
  const sql = getSql(env);
  await sql`
    UPDATE parser_vacancies
    SET classification = ${sql.json(classification)},
        classified_at = NOW(),
        classify_error = NULL,
        classify_attempts = classify_attempts + 1
    WHERE id = ${id}
  `;
}

export async function markClassifyFailed(env, id, errorMessage) {
  await ensureReady(env);
  const sql = getSql(env);
  await sql`
    UPDATE parser_vacancies
    SET classify_error = ${String(errorMessage || '').slice(0, 500)},
        classify_attempts = classify_attempts + 1
    WHERE id = ${id}
  `;
}

export async function listFeed(env, opts = {}) {
  await ensureReady(env);
  const sql = getSql(env);
  const limit = Math.min(Math.max(opts.limit || 50, 1), 200);
  const stack = (opts.stack || '').toLowerCase().trim();
  const seniority = (opts.seniority || '').toLowerCase().trim();
  const source = (opts.source || '').toLowerCase().trim();
  const category = (opts.category || '').toLowerCase().trim();
  const minSalary = Number.isFinite(opts.minSalary) ? opts.minSalary : null;
  const onlyRelevant = opts.onlyRelevant !== false;

  // Postgres-fragment style filtering. Строим WHERE через sql tag.
  const rows = await sql`
    SELECT id, source, source_id, source_url, title, employer, area,
           salary_from, salary_to, salary_currency, snippet, published_at,
           fetched_at, classification, classified_at
    FROM parser_vacancies
    WHERE hidden = FALSE
      AND classification IS NOT NULL
      ${onlyRelevant ? sql`AND COALESCE((classification->>'is_relevant')::boolean, FALSE) = TRUE` : sql``}
      ${stack ? sql`AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(COALESCE(classification->'stack','[]'::jsonb)) AS s
            WHERE LOWER(s) = ${stack}
          )` : sql``}
      ${seniority ? sql`AND LOWER(COALESCE(classification->>'seniority','')) = ${seniority}` : sql``}
      ${category ? sql`AND LOWER(COALESCE(classification->>'category','')) = ${category}` : sql``}
      ${source ? sql`AND LOWER(source) = ${source}` : sql``}
      ${minSalary !== null ? sql`AND COALESCE(salary_to, salary_from, 0) >= ${minSalary}` : sql``}
    ORDER BY published_at DESC NULLS LAST, fetched_at DESC
    LIMIT ${limit}
  `;
  return rows.map(rowToVacancy);
}

export async function listForDigest(env, sinceMs) {
  await ensureReady(env);
  const sql = getSql(env);
  const since = new Date(Date.now() - sinceMs);
  const rows = await sql`
    SELECT source, source_url, title, employer, area,
           salary_from, salary_to, salary_currency, published_at, classification
    FROM parser_vacancies
    WHERE classification IS NOT NULL
      AND COALESCE((classification->>'is_relevant')::boolean, FALSE) = TRUE
      AND COALESCE(published_at, fetched_at) >= ${since}
      AND hidden = FALSE
    ORDER BY COALESCE(published_at, fetched_at) DESC
    LIMIT 200
  `;
  return rows.map(rowToVacancy);
}

export async function getCounts(env) {
  await ensureReady(env);
  const sql = getSql(env);
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const week = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const rows = await sql`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE classification IS NOT NULL)::int AS classified,
      COUNT(*) FILTER (WHERE classification IS NULL AND classify_attempts < 3)::int AS pending,
      COUNT(*) FILTER (WHERE classification IS NULL AND classify_attempts >= 3)::int AS failed,
      COUNT(*) FILTER (WHERE classification IS NOT NULL
        AND COALESCE((classification->>'is_relevant')::boolean, FALSE) = TRUE)::int AS relevant,
      COUNT(*) FILTER (WHERE fetched_at >= ${day})::int AS fetched_24h,
      COUNT(*) FILTER (WHERE fetched_at >= ${week})::int AS fetched_7d,
      MAX(fetched_at) AS last_fetched_at,
      MAX(classified_at) AS last_classified_at
    FROM parser_vacancies
    WHERE hidden = FALSE
  `;
  const r = rows[0] || {};
  return {
    total: Number(r.total) || 0,
    classified: Number(r.classified) || 0,
    pending: Number(r.pending) || 0,
    failed: Number(r.failed) || 0,
    relevant: Number(r.relevant) || 0,
    fetched24h: Number(r.fetched_24h) || 0,
    fetched7d: Number(r.fetched_7d) || 0,
    lastFetchedAt: r.last_fetched_at?.toISOString?.() || null,
    lastClassifiedAt: r.last_classified_at?.toISOString?.() || null
  };
}

export async function listSourceCounts(env) {
  await ensureReady(env);
  const sql = getSql(env);
  const rows = await sql`
    SELECT source, COUNT(*)::int AS total,
           MAX(fetched_at) AS last_fetched_at
    FROM parser_vacancies
    WHERE hidden = FALSE
    GROUP BY source
    ORDER BY total DESC
  `;
  return rows.map((r) => ({
    source: r.source,
    total: Number(r.total) || 0,
    lastFetchedAt: r.last_fetched_at?.toISOString?.() || null
  }));
}

export async function listStackCounts(env, limit = 20) {
  await ensureReady(env);
  const sql = getSql(env);
  const rows = await sql`
    SELECT LOWER(s.stack) AS stack, COUNT(*)::int AS total
    FROM parser_vacancies v,
         jsonb_array_elements_text(COALESCE(v.classification->'stack','[]'::jsonb)) AS s(stack)
    WHERE v.classification IS NOT NULL
      AND v.hidden = FALSE
      AND COALESCE((v.classification->>'is_relevant')::boolean, FALSE) = TRUE
    GROUP BY LOWER(s.stack)
    ORDER BY total DESC
    LIMIT ${limit}
  `;
  return rows.map((r) => ({ stack: r.stack, total: Number(r.total) || 0 }));
}

export async function listCategoryCounts(env) {
  await ensureReady(env);
  const sql = getSql(env);
  const rows = await sql`
    SELECT COALESCE(classification->>'category', 'другое') AS category,
           COUNT(*)::int AS total
    FROM parser_vacancies
    WHERE classification IS NOT NULL
      AND hidden = FALSE
      AND COALESCE((classification->>'is_relevant')::boolean, FALSE) = TRUE
    GROUP BY classification->>'category'
    ORDER BY total DESC
  `;
  return rows.map((r) => ({ category: r.category, total: Number(r.total) || 0 }));
}

// ---------- runs ----------

export async function startRun(env, trigger) {
  await ensureReady(env);
  const sql = getSql(env);
  const rows = await sql`
    INSERT INTO parser_runs (trigger, status)
    VALUES (${trigger}, 'running')
    RETURNING id, started_at
  `;
  return {
    id: Number(rows[0].id),
    startedAt: rows[0].started_at?.toISOString?.() || new Date().toISOString()
  };
}

export async function finishRun(env, runId, summary) {
  await ensureReady(env);
  const sql = getSql(env);
  const errorsValue = Array.isArray(summary.errors) && summary.errors.length
    ? sql.json(summary.errors)
    : null;
  await sql`
    UPDATE parser_runs
    SET finished_at = NOW(),
        duration_ms = ${Number.isFinite(summary.durationMs) ? Math.round(summary.durationMs) : null},
        fetched_total = ${Number(summary.fetchedTotal) || 0},
        inserted_total = ${Number(summary.insertedTotal) || 0},
        classified_total = ${Number(summary.classifiedTotal) || 0},
        llm_calls = ${Number(summary.llmCalls) || 0},
        llm_errors = ${Number(summary.llmErrors) || 0},
        errors = ${errorsValue},
        status = ${summary.status || 'done'}
    WHERE id = ${runId}
  `;
}

export async function listRuns(env, limit = 20) {
  await ensureReady(env);
  const sql = getSql(env);
  const rows = await sql`
    SELECT id, trigger, started_at, finished_at, duration_ms,
           fetched_total, inserted_total, classified_total,
           llm_calls, llm_errors, errors, status
    FROM parser_runs
    ORDER BY started_at DESC
    LIMIT ${limit}
  `;
  return rows.map((r) => ({
    id: Number(r.id),
    trigger: r.trigger,
    startedAt: r.started_at?.toISOString?.() || null,
    finishedAt: r.finished_at?.toISOString?.() || null,
    durationMs: Number.isFinite(r.duration_ms) ? Number(r.duration_ms) : null,
    fetchedTotal: Number(r.fetched_total) || 0,
    insertedTotal: Number(r.inserted_total) || 0,
    classifiedTotal: Number(r.classified_total) || 0,
    llmCalls: Number(r.llm_calls) || 0,
    llmErrors: Number(r.llm_errors) || 0,
    errors: r.errors || null,
    status: r.status
  }));
}

// ---------- budget ----------

function utcDayKey(d = new Date()) {
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export async function getBudgetUsed(env) {
  await ensureReady(env);
  const sql = getSql(env);
  const today = utcDayKey();
  const rows = await sql`
    SELECT llm_calls FROM parser_budget WHERE day_utc = ${today}
  `;
  return Number(rows[0]?.llm_calls) || 0;
}

export async function incrementBudget(env, n = 1) {
  await ensureReady(env);
  const sql = getSql(env);
  const today = utcDayKey();
  const rows = await sql`
    INSERT INTO parser_budget (day_utc, llm_calls)
    VALUES (${today}, ${n})
    ON CONFLICT (day_utc) DO UPDATE
      SET llm_calls = parser_budget.llm_calls + ${n},
          updated_at = NOW()
    RETURNING llm_calls
  `;
  return Number(rows[0].llm_calls) || 0;
}

// ---------- helpers ----------

function rowToVacancy(r) {
  return {
    id: Number(r.id),
    source: r.source,
    sourceId: r.source_id,
    sourceUrl: r.source_url,
    title: r.title,
    employer: r.employer,
    area: r.area,
    salaryFrom: Number.isFinite(r.salary_from) ? Number(r.salary_from) : null,
    salaryTo: Number.isFinite(r.salary_to) ? Number(r.salary_to) : null,
    salaryCurrency: r.salary_currency || null,
    snippet: r.snippet || null,
    publishedAt: r.published_at?.toISOString?.() || null,
    fetchedAt: r.fetched_at?.toISOString?.() || null,
    classification: r.classification || null,
    classifiedAt: r.classified_at?.toISOString?.() || null,
    classifyAttempts: Number(r.classify_attempts) || 0
  };
}
