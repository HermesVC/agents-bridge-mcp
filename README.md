# cursor-agent-mcp → agent-bridge (v2.4.0)

MCP-мост: **запустить другого агента на задачу и получить его ответ**. Бэкенды — в `agents.config.json`:

| Бэкенд | Что это | Статус |
|--------|---------|--------|
| `pi` | Pi + локальная модель (`llama-local`, 127.0.0.1:8095) — режим экономии | включён, по умолчанию |
| `claude` | Claude Code headless (`claude -p --output-format json`) — режим качества (например, для Pi) | включён |
| `cursor` | Cursor agent CLI (облако) | **выключен** (`enabled: false`); `cursor_*` отвечают «disabled» |

Предварительные требования (зависят от включённых бэкендов):
- `claude` — Claude Code CLI на PATH и залогиненный (`claude`)
- `pi` — `pi` на PATH + OpenAI-совместимый локальный сервер на `127.0.0.1:8095` (адрес настраивается через `serverUrl` в `agents.config.json`)
- Node.js ≥ 20

### Какую модель берёт бэкенд `pi`

При `"model": "auto"` (так в `agents.config.json`) мост перед каждым запуском:

1. спрашивает сервер `GET <serverUrl>/models` и берёт первый id;
2. ищет в `~/.pi/agent/models.json` провайдера с тем же `baseUrl`, у которого есть модель с этим id
   (при нескольких — тот, чьё имя кончается на `preferProviderSuffix`, по умолчанию `-sub`);
3. запускает Pi с `--model <провайдер>/<id>`.

Не нашлось — берётся `fallbackModel` из конфига, а без него **модель Pi по умолчанию**
(какая стоит у Pi; это может быть и облачная). Минимальная запись в `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:8095/v1",
      "api": "openai-completions",
      "apiKey": "none",
      "models": [
        { "id": "<id из ответа /models>", "reasoning": true, "contextWindow": 131072, "maxTokens": 32768 }
      ]
    }
  }
}
```

`baseUrl` должен совпадать с `serverUrl` бэкенда (`localhost` и `127.0.0.1` считаются одним адресом).
Без автоопределения: `"model": "local/<id>"` в конфиге бэкенда.
Проверка: `agent_health({ backend: "pi" })` показывает, какую модель он выбрал и почему.

### Work profiles

Для локальной модели мост отдаёт профиль работы (размер задачи, что не делегировать, обязательные строки в промпте и
что перепроверить). Вызовите `agent_profile({ backend? })` один раз за сессию до первого запуска и следуйте тексту.

Профили — ваша локальная настройка, не часть репозитория: у каждого свои модели. Папка `profiles/` и блок
`profiles` не трекаются. Начните с примера: скопируйте `profiles.example/default.md` в `profiles/default.md`,
напишите `profiles/<id>.md` для своих моделей и добавьте блок в свой нетрекаемый конфиг (`AGENT_BRIDGE_CONFIG`,
например `agents.local.json`, бэкенд `pi`):

```json
"profiles": {
  "dir": "profiles",
  "rules": [
    { "match": "my-big-model", "profile": "my-big-model", "maxConcurrent": 1 },
    { "match": "my-small-model", "profile": "my-small-model", "maxConcurrent": 2 }
  ],
  "default": "default"
}
```

Без блока `profiles` мост работает как раньше: `agent_profile` отвечает, что профилей нет.

`dir` — каталог профилей относительно корня репозитория или абсолютный путь. Правила — case-insensitive substring
совпадения с resolved model id; первое совпадение побеждает, без совпадения или модели используется `default`.
Чтобы добавить модель, создайте `profiles/<id>.md` и добавьте правило с её `match`; файл читается при каждом вызове.
Правило может задать `maxConcurrent` — сколько прогонов эта модель тянет параллельно (слоты её сервера); он важнее
`maxConcurrent` бэкенда. Мост запоминает модель, которую сервер отдал последней (`agent_health`, каждый прогон); пока
модель не известна (сразу после старта), действует `maxConcurrent` бэкенда — держите его осторожным (1).
При установленном `AGENT_BRIDGE_CONFIG` блок `profiles` должен быть в указанном файле — он заменяет `agents.config.json`.
`agent_start` не возвращает поле `profile`; профиль доступен через `agent_profile` и `agent_health`.

### Usage

Каждый завершённый прогон (`done`, `error`, `cancelled`, `timed_out`) добавляет одну запись в SQLite-базу
`logs/usage/usage.sqlite`: модель и профиль, caller/Pi session, статусы, токены, контекст, стоимость Claude и
замеры скорости Pi. Путь можно переопределить переменной `AGENT_BRIDGE_USAGE_DIR`. При первом открытии старые
`*.jsonl` файлы импортируются и переименовываются в `*.jsonl.imported-<unix ms>` (ничего не удаляется); если старый bridge снова создаёт `*.jsonl`, записи импортируются повторно с `INSERT OR IGNORE`.

`agent_usage({ group_by, from?, to?, backend?, caller_session?, limit? })` даёт отчёт по `day`, `week`,
`caller_session`, `bridge_session`, `pi_session`, `model` или `run`; диапазон дат включительно, по умолчанию последние
30 дней. Передайте `caller_session` в `agent_start`, `agent_ask` или `agent_review`, чтобы группировать прогоны по
вашему чату через перезапуски MCP.

Визуальный дашборд: сначала `npm run build`, затем `npm run dashboard` (без `dist/usage-lib.js` он выведет
`run npm run build first` и завершится с кодом 1). Он слушает только `127.0.0.1`, по умолчанию на `http://127.0.0.1:8097/`;
порт меняется переменной `AGENT_BRIDGE_DASHBOARD_PORT`. Страница и API читают ту же SQLite-базу, без внешних библиотек.

Подъём с нуля, переменные окружения и отладка — в [AGENTS.md](AGENTS.md).

Инструменты:
- `agent_ask({ prompt, backend?, workspace?, access?, model?, timeout_ms? })` — `access: "read"` (по умолчанию, без правок) или `"edit"`;
- `agent_review({ backend?, workspace?, base?, extra? })` — ревью диффа, только чтение;
- `agent_profile({ backend? })` — рабочий профиль загруженной модели (текст `profiles/<id>.md`);
- `agent_health({ backend? })` — у каждого бэкенда также `profile` и, при ошибке профиля, `profile_error`; результат
  `agent_ask` несёт те же поля; `agent_backends()`, `agent_guidelines()`.

Правила:
- Один прогон за раз на бэкенд.
- Дочерний агент получает `AGENT_BRIDGE_DEPTH=n+1`. Сервер, запущенный внутри агента, не запускает следующего, поэтому агенты не зовут друг друга по кругу.
- Ответ и лог — в `logs/latest-run.json`.

### Heartbeat — автоматический отчёт о ходе выполнения

Мост сам, **без обращения к модели** (модель о heartbeat'е не знает и им не отвлекается: процесс моста только
пассивно читает поток событий, который и так идёт от процесса агента), каждые `heartbeat.intervalMinutes` минут
(по умолчанию **10**, задаётся в `agents.config.json`) формирует по каждому активному фоновому прогону
(`agent_start`) краткий отчёт:

- **дисклеймер** (на английском): это автоматический статус от процесса моста, а не ответ агента, отвечать на него не нужно;
- последние `heartbeat.toolsCount` (по умолчанию **3**) вызовов инструментов: имя, аргументы, длительность
  (результат инструмента пока не включается);
- последние `heartbeat.textChars` (по умолчанию **200**) символов текста, сгенерированного моделью
  (мысли и ответ; инструменты — отдельно);
- `summary`: `All fine: the agent is working.` — либо `Attention: ...` (stalled / loop_suspect).

Отчёт кладётся в `logs/runs/<run_id>.heartbeat.json` и одной строкой в `logs/heartbeats.log`;
последний всегда доступен через `agent_status` (`heartbeat.last`). Агент-планировщик при `All fine`
просто сообщает пользователю одно предложение, что всё нормально и агент работает; при `Attention` —
разбирается (tail, `loop_suspect`, `stalled`). Пример отчёта:

```json
{
  "status": "ok",
  "summary": "All fine: the agent is working.",
  "disclaimer": "Automated heartbeat from the agent-bridge process (not from the model, no model call was made): ...",
  "last_tool_calls": [
    { "tool": "read", "args": "{\"path\":\"src/heartbeat.ts\"}", "duration_ms": 1200, "running": false }
  ],
  "model_text_tail": "...All three checks passed.",
  "stalled": false
}
```

Проверка без модели и без прогона агентов: `npx tsx scripts/test-heartbeat.mts` (фейковый pi-агент
`scripts/fixtures/fake-pi-agent.js`, включая сценарий зацикливания → `Attention`).

Подключено:
- Claude Code — `claude mcp add --scope user agent-bridge -- node <repo>/scripts/mcp-entry.mjs` (путь абсолютный: Claude Code запускает MCP из папки текущего проекта, не из репо);
- Pi — `~/.pi/agent/mcp.json`, запись `cursor-agent`.

В Claude Code вызов локального агента идёт только по прямой просьбе пользователя (скилл `~/.claude/skills/local-agent`).

Проверка: `node scripts/smoke-bridge.mjs [--run-pi] [--run-claude]`.

Добавить бэкенд: `src/backends/<id>.ts`, реализующий `AgentBackend`, затем строка в `src/backends/registry.ts` и запись в `agents.config.json`.

---

Ниже — прежнее описание `cursor_*` (Cursor отключён в конфиге).

## cursor_* (Cursor, отключён)

MCP-мост **OpenCode → Cursor agent CLI** (обратное направление к `delegate-mcp`).

## Кто кому

| Направление | MCP |
|-------------|-----|
| Cursor IDE → OpenCode | `delegate-mcp` |
| OpenCode → Cursor cloud | **`cursor-agent-mcp`** |
| VP контекст | `vp-local-project` |

**Ответ `cursor_*` только в OpenCode (JSON tool result), не в чат Cursor IDE.**

## Decision tree

| Задача | Tool | Параметры |
|--------|------|-----------|
| VP rules / contracts | `vp-local-project` | — |
| Git diff review | `cursor_review` | `workspace`, `extra?` |
| Debug симптом | `cursor_debug` | `symptom`, `module?` |
| План / merge / git strategy | `cursor_ask` | `mode=plan`, **без** `allow_edits` |
| Облако правит файлы | `cursor_ask` | `mode=default`, `allow_edits=true` |

**Не использовать:** `cursor_debug` для merge; `plan` + `allow_edits=true` (сервер игнорирует force).

## Tools

| Tool | Назначение |
|------|------------|
| `cursor_guidelines` | Playbook v1.1 — **если сомневаешься** |
| `cursor_health` | agent CLI + auth + busy + **MCP version** (`mcp_up_to_date`) |
| `cursor_ask` | One-shot (см. decision tree) |
| `cursor_review` | Code review diff |
| `cursor_debug` | Hypothesis table only |

**Лимит:** 1 sync `cursor_*` / turn. **Latency:** 15s–5min.

## Версионирование MCP

Единый источник: `src/version.ts` → `MCP_VERSION` (сейчас **2.4.0**).

После правок:

```powershell
npm run build
# затем MCP reload в OpenCode
```

Проверка через агента:

```
cursor_health()
```

| Поле | Значение |
|------|----------|
| `mcp_version` | версия **запущенного** процесса MCP |
| `mcp_latest_version` | последняя версия **на диске** (`src/version.ts`) |
| `mcp_up_to_date` | `true` если reload не нужен |
| `dist_mtime` | когда собран `dist/server.js` |
| `agent_cli_version` | версия Cursor agent CLI |

Если `mcp_up_to_date: false` → перезагрузи MCP (OpenCode restart / MCP Reload).

## Setup

```powershell
cd <repo>
npm install && npm run build
# agent login  OR  copy .env.example .env + CURSOR_API_KEY
```

OpenCode: `~/.config/opencode/opencode.jsonc` → `cursor-agent`. После правок: restart Desktop + **новая** сессия.

## Pi (pi-mcp-adapter)

Pi вызывает `cursor-agent` через `~/.pi/agent/mcp.json`. **Клиентский** таймаут MCP `tools/call` по умолчанию **60 с** (MCP SDK) — из‑за этого `cursor_debug` / `cursor_ask` обрываются с `-32001: Request timed out`, хотя сервер ждёт дольше.

Задайте `requestTimeoutMs` (мс) в `mcp.json` — **после патча pi-mcp-adapter** поле передаётся в `callTool`:

```json
{
  "settings": {
    "requestTimeoutMs": 300000
  },
  "mcpServers": {
    "cursor-agent": {
      "requestTimeoutMs": 300000,
      "cwd": "<repo>",
      "..."
    }
  }
}
```

| Уровень | Рекомендация |
|---------|----------------|
| `settings.requestTimeoutMs` | 300000 (5 мин) — дефолт для быстрых MCP |
| `cursor-agent.requestTimeoutMs` | 300000 (5 мин) — совпадает с `CURSOR_AGENT_TIMEOUT_MS` на сервере |

Перезапустите `pi` после правки `mcp.json`. Внутренний таймаут сервера (и **kill** процесса `agent` при превышении): `CURSOR_AGENT_TIMEOUT_MS=300000` в `cursor-agent-mcp/.env`.

## Примеры

```
cursor_guidelines()
cursor_health()
cursor_review({ workspace: "<your workspace>" })
cursor_debug({ symptom: "validate падает на stone после save", module: "validation" })
cursor_ask({ prompt: "План merge .gitignore Makefile composer.lock", mode: "plan" })
```

## Auth

`agent login` на этой машине **или** `CURSOR_API_KEY` в `.env`.

## Связанные файлы

- `vp/.opencode/AGENTS.md` — инструкции OpenCode
- `domains/.cursor/rules/opencode-mcp-routing.mdc` — routing rule
