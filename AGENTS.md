# AGENTS.md — agent-bridge (cursor-agent-mcp)

Карта проекта для ИИ-агентов и людей, которые его правят.
Человекочитаемое описание инструментов — в [README.md](README.md).

## Что это

MCP-сервер (`agent_*`-инструменты): **запустить другого агента на задачу и
получить его ответ**. Бэкенды — `pi` (локальная модель, дешёвый режим),
`claude` (Claude Code headless, режим качества), `cursor` (отключён).
Ключевая защита: дочерний агент получает `AGENT_BRIDGE_DEPTH=n+1`, и сервер,
запущенный внутри дочернего агента, отказывается запускать следующего —
агенты не могут звать друг друга по кругу.

## Подъём с нуля

Требования: Node.js ≥ 20 (проверено на 22), npm. Ни одной внешней службы не нужно.

```bash
cd <repo>
npm install
cp .env.example .env      # и заполнить под ЭТУ машину (см. ниже «Конфиги»)
npm run build             # esbuild → dist/server.js (MCP-энтри пересоберёт сам при рестарте)
```

Регистрация MCP-сервера у клиентов (команда реестра — из README, раздел «Подключено»):

- Claude Code: `claude mcp add --scope user agent-bridge -- node <repo>/scripts/mcp-entry.mjs`
  (`<repo>` — абсолютный путь к корню репо: Claude Code запускает MCP из папки
  текущего проекта, относительный путь там не найдётся)
- Pi: запись `cursor-agent` в `~/.pi/agent/mcp.json` (cwd — корень репо).

Проверка после установки:

```bash
node scripts/smoke-bridge.mjs            # без прогона агентов
node scripts/smoke-bridge.mjs --run-pi   # реальный прогон через pi-бэкенд
node scripts/smoke-bridge.mjs --run-claude
```

Или из агента: `agent_health()` → `ok: true` у включённых бэкендов;
`agent_backends()` — список и статусы.

## Конфиги: что где живёт

| Файл | В гите? | Назначение |
|---|---|---|
| `agents.config.json` | да | Бэкенды и их параметры. **Держим machine-neutral**: только имена бинарников на PATH, без абсолютных путей с юзернеймом |
| `.env` | **нет** (gitignored) | Машинные значения: пути, workspace, таймауты. Загружается при старте (`src/load-env.ts`), реальный env процесса приоритетнее |
| `.env.example` | да | Шаблон `.env` с пояснениями каждой переменной |
| `agents.local.json` (опц.) | **нет** | Альтернативный конфиг бэкендов через `AGENT_BRIDGE_CONFIG` — если бэкенду нужен абсолютный путь к бинарю именно на этой машине |

- **Work profiles:** локальная настройка пользователя, не в git: тексты моделей — в нетрекаемой `profiles/` (пример —
  `profiles.example/`), блок `profiles` — в нетрекаемом конфиге. Ключ `profiles` в конфиге бэкенда задаёт каталог, правила
  совпадения с моделью и `default`. Инструмент `agent_profile` отдаёт выбранный текст. При установленном
  `AGENT_BRIDGE_CONFIG` блок `profiles` должен быть в указанном файле (он заменяет `agents.config.json`).
  `agent_start` не возвращает поле `profile`; профиль доступен через `agent_profile` и `agent_health`.

Правило: **никаких личных путей (`C:/Users/<имя>/...`), токенов и кредов в
отслеживаемых файлах** — только плейсхолдеры и переменные окружения.
Ключ Cursor (`CURSOR_API_KEY`) — только в `.env` или в хранилище `agent login`.

Загрузка: `AGENT_BRIDGE_CONFIG` → путь к JSON-конфигу (дефолт —
`agents.config.json` рядом с package.json); конфиг перечитывается **на каждый
вызов**, поэтому правки подхватываются без рестарта MCP. `.env` — только на старте.

## Отладка

- **Лог последнего прогона:** `logs/latest-run.json` (gitignored). Там же история
  запусков; сырые события агента — в `logs/`.
- **Версия MCP:** единый источник — `src/version.ts` (`MCP_VERSION`). После правок
  `src/`: `npm run build` + перезапуск/reload MCP-клиента. `agent_health()`
  показывает `mcp_up_to_date` (сравнение версии запущенного процесса и диска) —
  если `false`, клиент всё ещё стучится в старый dist.
- **Таймауты, два уровня:** клиент MCP (у Pi по умолчанию 60 с на `tools/call`)
  и сервер (`CURSOR_AGENT_TIMEOUT_MS`, `readTimeoutMs`/`editTimeoutMs` в конфиге
  бэкенда). Клиентский обрыв `-32001: Request timed out` при живом сервере —
  почти всегда мал `requestTimeoutMs` в `mcp.json` клиента; см. README, раздел «Pi».
- **Зацикливание агентов:** если в логе видно, что агент внутри агента запустил
  ещё одного — проверь, что `AGENT_BRIDGE_DEPTH` действительно пробрасывается
  дочернему процессу (`src/backends/child.ts`) и что MCP самого агента
  стартует с этим env.
- **Застрявший прогон:** `STUCK-RUNBOOK.md` — пошаговый разбор.
- **Usage ledger:** finished runs are stored in `logs/usage/usage.sqlite` (old JSONL files are imported and renamed `.imported-<unix ms>`); `agent_usage` groups token use and speed by day, week, caller/Pi session, model or run, and `npm run dashboard` opens the local dashboard after `npm run build` (override the folder with `AGENT_BRIDGE_USAGE_DIR`).
- **Heartbeat:** мост сам (без модели; модель о нём не знает и не отвлекается) каждые `heartbeat.intervalMinutes`
  минут (по умолчанию 10, `agents.config.json`) пишет по активным прогонам отчёт: последние `toolsCount` вызовов
  инструментов (имя, аргументы, длительность) + последние `textChars` символов текста модели + summary
  (`All fine: the agent is working.` / `Attention: ...`). Файлы: `logs/runs/<run_id>.heartbeat.json` и строка на
  прогон в `logs/heartbeats.log`; последний — в `agent_status` (`heartbeat.last`). Тест без модели и без прогонов
  агентов: `npx tsx scripts/test-heartbeat.mts` (фейковый pi-агент `scripts/fixtures/fake-pi-agent.js`).
- **Ручной прогон бэкенда:** `scripts/smoke-bridge.mjs`, `scripts/smoke-runs.mjs`,
  `scripts/test-pi-model.mts` (выбор модели pi-бэкенда).

## Правила правок

1. Комментарии в коде — на английском (как в существующем коде); эта карта и
   README могут быть на русском.
2. Новый бэкенд = `src/backends/<id>.ts` (реализация `AgentBackend`) + строка в
   `src/backends/registry.ts` + запись в `agents.config.json`.
3. Один прогон на бэкенд за раз — не ослаблять без причины (`maxConcurrent` в
   конфиге — единственное исключение, осознанное; для модели — `maxConcurrent` её правила в `profiles.rules`).
4. После изменений `src/`: `npm run build`, затем reload MCP у клиентов
   (у Pi — перезапуск `pi` после правок `mcp.json`).
5. Не коммитировать: `.env`, `logs/`, `dist/`, `node_modules/`, любые
   `agents.local*.json` с абсолютными путями.
