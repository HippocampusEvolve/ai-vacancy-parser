-- ai-vacancy-parser schema (vacancy parser + AI classification)
-- Применяется в БД из env PARSER_DB_URL.
-- Идемпотентно создаётся parser-store.mjs:ensureReady — этот файл оставлен как
-- референс/runbook источник истины.
--
-- Поток: source fetch → dedupe by source_url → store (classification=null)
--   → runner на следующем тике классифицирует pending-строки в JSON-mode.
-- В parser_vacancies живёт «текущее» состояние вакансии, в parser_runs —
-- лог тиков (что обновлялось, сколько добавлено, сколько классифицировано).

CREATE TABLE IF NOT EXISTS parser_vacancies (
  id              BIGSERIAL PRIMARY KEY,
  source          TEXT NOT NULL,
  source_id       TEXT NOT NULL,
  source_url      TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  employer        TEXT,
  area            TEXT,
  salary_from     INTEGER,
  salary_to       INTEGER,
  salary_currency TEXT,
  snippet         TEXT,
  published_at    TIMESTAMPTZ,
  fetched_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  classification  JSONB,
  classified_at   TIMESTAMPTZ,
  classify_attempts INTEGER NOT NULL DEFAULT 0,
  classify_error  TEXT,
  hidden          BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS parser_vacancies_source_idx
  ON parser_vacancies (source, fetched_at DESC);

CREATE INDEX IF NOT EXISTS parser_vacancies_published_idx
  ON parser_vacancies (published_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS parser_vacancies_classified_idx
  ON parser_vacancies (classified_at);

-- Лог тиков парсера. На каждом запуске (планировщиком или оператором)
-- runner пишет одну строку с агрегированными метриками.
CREATE TABLE IF NOT EXISTS parser_runs (
  id              BIGSERIAL PRIMARY KEY,
  trigger         TEXT NOT NULL,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at     TIMESTAMPTZ,
  duration_ms     INTEGER,
  fetched_total   INTEGER NOT NULL DEFAULT 0,
  inserted_total  INTEGER NOT NULL DEFAULT 0,
  classified_total INTEGER NOT NULL DEFAULT 0,
  llm_calls       INTEGER NOT NULL DEFAULT 0,
  llm_errors      INTEGER NOT NULL DEFAULT 0,
  errors          JSONB,
  status          TEXT NOT NULL DEFAULT 'running'
);

CREATE INDEX IF NOT EXISTS parser_runs_started_idx
  ON parser_runs (started_at DESC);

-- Дневной счётчик LLM-вызовов для cost guard. Окно — UTC-сутки.
CREATE TABLE IF NOT EXISTS parser_budget (
  day_utc         DATE PRIMARY KEY,
  llm_calls       INTEGER NOT NULL DEFAULT 0,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
