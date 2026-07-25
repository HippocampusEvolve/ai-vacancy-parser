# Парсер ИИ-вакансий

Фоновый парсер публичных AI-вакансий: сбор из источников по расписанию → LLM-классификация (категория, сеньорити, зарплатная вилка) → фильтруемая лента и markdown-дайджест.

*A scheduled vacancy parser with LLM classification: public feeds in, a filterable job feed and a weekly markdown digest out.*

[![CI](https://github.com/HippocampusEvolve/ai-vacancy-parser/actions/workflows/ci.yml/badge.svg)](https://github.com/HippocampusEvolve/ai-vacancy-parser/actions/workflows/ci.yml)
[![Node >= 18](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](.nvmrc)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[Живое демо](https://antonov-ai.ru/agents/parser/)

![preview](docs/preview.png)

![demo](docs/demo.gif)

## Как это работает (простыми словами)

Представьте, что у вас в закладках открыто несколько досок с вакансиями, и каждое утро вы пробегаете их глазами в поисках чего-то про AI. Этот сервис делает то же самое без вас. Раз в несколько часов встроенный «будильник» (in-process runner) просыпается, обходит публичные ленты вакансий по списку запросов и складывает свежие находки в базу — один и тот же URL никогда не сохраняется дважды. Затем каждую новую вакансию читает LLM и расставляет ярлыки: «AI-инженер, middle, стек python+rag, зарплата выше среднего» — строго в JSON, чтобы по ярлыкам можно было фильтровать. Результат виден как живая лента с фильтрами и как markdown-дайджест, который можно скачать одним файлом. Дневной лимит LLM-вызовов (cost guard) не даёт классификатору «съесть» больше запланированного.

## Архитектура

```
              каждые N часов (setInterval в том же процессе)
                                 │
   parser-queries.json ──► parser-runner ──► parser-sources (hh.ru API / Habr RSS)
                                 │                  │
                                 │        нормализованные вакансии
                                 │                  ▼
                                 │        Postgres: parser_vacancies
                                 │        (дедуп по source_url)
                                 ▼
                    parser-classifier ──► OpenRouter (JSON-mode)
                    (до 25 шт/тик, бюджет 200/день)
                                 │
                                 ▼
       classification (категория / грейд / стек / salary band)
                                 │
          ┌──────────────────────┴──────────────────────┐
          ▼                                             ▼
GET /api/agents/parser/feed.json           GET /api/agents/parser/digest.md
   (лента с фильтрами, UI)                     (markdown-дайджест)
```

## Стек

- Node.js без фреймворков: `node:http`, ES-модули, ноль лишних зависимостей (единственная — `postgres`).
- OpenRouter API, `response_format: json_object`; используются free-модели, primary выбирается по внешнему рейтингу, при сбое — fallback-модель.
- PostgreSQL: три таблицы (`parser_vacancies`, `parser_runs`, `parser_budget`), схема создаётся идемпотентно при старте.
- Расписание — in-process `setInterval` в том же процессе, что HTTP-сервер: без cron/systemd-timer, единый деплой и логи.
- Аудит — JSONL-лог тиков и классификаций (без содержимого запросов и PII).
- Фронтенд — статический HTML/CSS/JS без сборки.

## Быстрый старт

```bash
cd server
npm install
cp ../.env.example .env    # вписать OPENROUTER_API_KEY и PARSER_DB_URL
npm start
```

Открыть `http://127.0.0.1:8787/agents/parser/`.

Без Postgres сервер тоже поднимется: статика и `/api/llm-pool/*` работают, а `/api/agents/parser/status` честно ответит, что хранилище не сконфигурировано.

## Переменные окружения

| Переменная | Обязательна | Описание |
|---|---|---|
| `OPENROUTER_API_KEY` | для классификации | Ключ OpenRouter. Без него вакансии собираются, но не классифицируются |
| `PARSER_DB_URL` | для ленты/runner | Строка подключения Postgres. Без неё runner не стартует |
| `LLM_POOL_HOST` / `LLM_POOL_PORT` | нет | Адрес и порт HTTP-сервера (по умолчанию `127.0.0.1:8787`) |
| `OPENROUTER_MODEL` | нет | Принудительная модель; пусто — топ внешнего рейтинга free-моделей |
| `LLM_POOL_DEFAULT_MODEL` | нет | Модель, если рейтинг недоступен |
| `OPENROUTER_FALLBACK_MODEL` | нет | Fallback-модель при ошибке провайдера |
| `PARSER_INTERVAL_MS` | нет | Интервал тика runner-а (по умолчанию 4 часа, минимум 5 минут) |
| `PARSER_DAILY_BUDGET` | нет | Дневной лимит LLM-вызовов (по умолчанию 200) |
| `PARSER_OPERATOR_TOKEN` | для операторского API | Токен для форс-тика `operator/refresh` |
| `PARSER_USER_AGENT` | нет | User-Agent запросов к источникам |
| `PARSER_QUERIES_PATH` | нет | Путь к файлу запросов (по умолчанию `server/parser-queries.json`) |
| `AUDIT_LOG_PATH` | нет | Путь JSONL-аудита (по умолчанию `server/audit.jsonl`) |
| `LLM_POOL_RANKING_URL` | нет | Источник рейтинга free-моделей |
| `LLM_POOL_RATE_LIMIT` / `LLM_POOL_RATE_WINDOW_MS` | нет | Rate limit публичных API (20 запросов / 5 минут на IP) |

## API

| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/llm-pool/health` | Health-check: ключ, активная модель, рейтинг |
| GET | `/api/llm-pool/quota` | Статус free-tier квоты OpenRouter (окно ошибок) |
| GET | `/api/agents/parser/status` | Счётчики базы, бюджет LLM, состояние runner-а, последние тики |
| GET | `/api/agents/parser/feed.json` | Лента вакансий; фильтры: `stack`, `seniority`, `source`, `category`, `minSalary`, `limit`, `includeIrrelevant=1` |
| GET | `/api/agents/parser/digest.md` | Markdown-дайджест за `days` дней (1–30, по умолчанию 7) |
| POST | `/api/agents/parser/operator/refresh` | Форс-тик runner-а. Требует `Authorization: Bearer <PARSER_OPERATOR_TOKEN>` |

`/api/agents/parser/feed` и `/api/agents/parser/digest` работают и без расширения.

## Ограничения демо

- Rate limit: 20 запросов / 5 минут на IP для `feed`.
- Требуется внешний Postgres — без него лента и runner недоступны (статус отдаёт «не сконфигурировано»).
- Классификация зависит от OpenRouter: дневной free-tier лимит провайдера + собственный cost guard 200 вызовов/UTC-сутки. Исчерпан — новые вакансии ждут следующих суток.
- **hh.ru — известное ограничение**: с 2026 года `api.hh.ru/vacancies` требует OAuth и без access_token возвращает HTTP 403. Адаптер hh.ru есть в коде, но в дефолтном `parser-queries.json` источник выключен — активен только RSS Habr Career. Чтобы включить hh.ru: зарегистрировать приложение на dev.hh.ru, добавить токен в адаптер и вернуть `"hh"` в массив `sources`.
- Полные тексты вакансий не сохраняются — только заголовок, работодатель, зарплата, ссылка и короткий сниппет из публичного превью.
- Классификация LLM-ом — best-effort: невалидный JSON ретраится до 3 раз, значения вне фиксированных списков нормализуются до дефолтов.

---

Часть портфолио [antonov-ai.ru](https://antonov-ai.ru) · MIT License
