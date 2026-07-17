# Runbook: поиск и остановка зависшего cursor-agent MCP

Мета-логика для оператора и для агента OpenCode, когда `cursor_*` не отвечает или все новые вызовы падают с **`CURSOR_BUSY`**.

## Симптомы

| Симптом | Что это значит |
|---------|----------------|
| `CURSOR_BUSY: One sync cursor_* run is already in progress` | В памяти MCP-сервера (`dist/server.js`) флаг `syncRunInFlight === true` — предыдущий sync-вызов не завершился |
| `logs/running.json` существует и `elapsed_sec` растёт | Активный (или «залипший») `cursor_ask` / `cursor_review` / `cursor_debug` — heartbeat пишется каждые 15 с |
| OpenCode повторяет `cursor_ask` в цикле с `CURSOR_BUSY` | Первый вызов завис; последующие блокируются шлюзом в `src/agent-runner.ts` |
| `cursor_health` → `inFlight: true` | То же — sync-run считается в полёте |
| Долго нет ответа (15 с – 5 мин) | Нормальная латентность облачного agent CLI; таймаут по умолчанию **5 мин** (`CURSOR_AGENT_TIMEOUT_MS`, default `300_000`); при превышении процесс `agent` убивается (`taskkill /T /F` на Windows) |

## Архитектура процессов (Windows)

```
opencode.exe                          ← сессия OpenCode / opencode serve
  └── node.exe  scripts/mcp-entry.mjs ← stdio-обёртка MCP (opencode.jsonc → cursor-agent)
        └── node.exe  dist/server.js  ← MCP-сервер, держит syncRunInFlight
              └── (при cursor_*) powershell.exe → cursor-agent.ps1  ← прямой вызов (без agent.cmd/cmd.exe)
```

**Важно:** spawn идёт через **`node.exe` + `index.js` напрямую** (`src/agent-exec.ts`). Короткий prompt передаётся **аргументом**, stdin ребёнка = **`ignore`** — иначе agent читает MCP stdio OpenCode и зависает. Длинный prompt (>6000 символов) — stdin pipe только в node.exe.

При зависании часто «пропадает» видимый CLI-процесс, но **`dist/server.js` остаётся жив** и держит `CURSOR_BUSY`. Убивать нужно MCP-дерево, а не только искать CLI.

Пути по умолчанию:

- MCP root: `E:\Software\OpenServer\domains\cursor-agent-mcp`
- Agent CLI: `%LOCALAPPDATA%\cursor-agent\agent.cmd` (конфиг) → **runtime: `versions/<ver>/node.exe index.js`**
- OpenCode MCP config: `%USERPROFILE%\.config\opencode\opencode.jsonc` → блок `cursor-agent`
- OpenCode serve (если отдельно): порт **4096** (`opencode serve --port 4096`)

## Decision tree: диагностика

```
1. Есть CURSOR_BUSY или подозрение на зависание?
   │
   ├─ НЕТ → cursor_health() — если inFlight:false, проблема не в busy-gate
   │
   └─ ДА → 2

2. Прочитать logs/running.json
   │
   ├─ файла НЕТ → возможно stale CURSOR_BUSY в другом инстансе MCP;
   │              найти все node с cursor-agent-mcp (см. §Поиск)
   │
   └─ файл ЕСТЬ → записать workspace, elapsed_sec, at
                 │
                 ├─ elapsed_sec < timeout (обычно 1800) → можно подождать
                 │
                 └─ elapsed_sec большой ИЛИ агент в цикле CURSOR_BUSY → 3

3. Найти процессы cursor-agent-mcp (§Поиск)
   │
   ├─ dist/server.js жив, agent.cmd НЕ найден → залип execa/шлюз → §Остановка (MCP reload)
   │
   ├─ agent.cmd жив долго → §Остановка (сначала agent, потом MCP при необходимости)
   │
   └─ процессов нет, running.json остался → удалить stale running.json, MCP reload
```

## Поиск (PowerShell)

### Быстрая проверка «идёт ли run»

```powershell
Get-Content E:\Software\OpenServer\domains\cursor-agent-mcp\logs\running.json -ErrorAction SilentlyContinue
Get-Content E:\Software\OpenServer\domains\cursor-agent-mcp\logs\latest-run.json -ErrorAction SilentlyContinue
Get-Content E:\Software\OpenServer\domains\cursor-agent-mcp\logs\latest-prompt.txt -ErrorAction SilentlyContinue | Select-Object -First 5
```

### Все процессы MCP-сервера

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'cursor-agent-mcp|mcp-entry\.mjs' } |
  Select-Object ProcessId, ParentProcessId, Name,
    @{ N = 'Cmd'; E = { $_.CommandLine.Substring(0, [Math]::Min(200, $_.CommandLine.Length)) } } |
  Format-Table -AutoSize
```

Ожидаемая пара: `mcp-entry.mjs` (родитель) → `dist\server.js` (дочерний).

### Дочерний cursor agent CLI (если ещё жив)

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'agent\.cmd|--workspace|--output-format' } |
  Select-Object ProcessId, ParentProcessId, CommandLine |
  Format-List
```

### Дерево от dist/server.js

```powershell
$serverPid = (Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'cursor-agent-mcp\\dist\\server\.js' } |
  Select-Object -First 1 -ExpandProperty ProcessId)

if ($serverPid) {
  function Show-Tree($ppid, $depth = 0) {
    Get-CimInstance Win32_Process |
      Where-Object { $_.ParentProcessId -eq $ppid } |
      ForEach-Object {
        ('  ' * $depth) + "$($_.ProcessId) $($_.Name)"
        Show-Tree $_.ProcessId ($depth + 1)
      }
  }
  "Tree from server PID $serverPid"
  Show-Tree $serverPid
}
```

### OpenCode serve (контекст, обычно не трогать)

```powershell
netstat -ano | findstr ":4096"
Get-CimInstance Win32_Process -Filter "ProcessId=<PID_из_netstat>"
```

## Остановка

### Рекомендуемый путь (сброс busy без убийства всей OpenCode-сессии)

Убить **дерево cursor-agent MCP** — родитель `mcp-entry.mjs` заберёт с собой `dist/server.js`:

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'cursor-agent-mcp|mcp-entry\.mjs' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Start-Sleep -Seconds 1

# Убедиться, что процессов не осталось
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'cursor-agent-mcp|mcp-entry\.mjs' }
```

Удалить **устаревший** heartbeat (если `finally` в runner не успел):

```powershell
Remove-Item E:\Software\OpenServer\domains\cursor-agent-mcp\logs\running.json -ErrorAction SilentlyContinue
```

**После kill — обязательно перезагрузить MCP:**

- Cursor IDE: **MCP Reload** (перезапуск stdio-сервера OpenCode подхватит новый `mcp-entry`)
- или перезапуск `opencode serve` на порту 4096, если работаешь только через serve

Следующий `cursor_*` поднимет **новый** `dist/server.js` с `syncRunInFlight = false`.

### Если завис именно agent CLI (редко)

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'cursor-agent\\agent\.cmd' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

Если `CURSOR_BUSY` не снялся — всё равно выполнить **рекомендуемый путь** выше.

### Жёсткий перезапуск (если MCP reload не помог)

```powershell
# opencode serve на 4096 — убьёт все MCP, подключённые к serve
Stop-Process -Id <PID_opencode_serve> -Force
# затем снова: opencode serve --port 4096 --hostname 0.0.0.0
```

Использовать только если точечный kill cursor-agent-mcp не восстановил инструменты.

## Что НЕ убивать без необходимости

| Процесс | Почему |
|---------|--------|
| `opencode.exe` (интерактивная сессия) | Потеряешь чат/контекст MoE |
| `vp-local-project` / `node dist/server.js` в **vp-mcp** | Это другой MCP, не cursor-agent |
| Произвольные `Cursor.exe` | IDE; к busy-gate не относится |

## Восстановление и проверка

1. MCP Reload (или restart serve).
2. В OpenCode: `cursor_health()` — ожидается `inFlight: false`, `ok: true`.
3. Новый turn / новое сообщение (старый turn может «помнить» незавершённый tool call).
4. Повторить задачу одним `cursor_*` за turn (лимит: **1 sync cursor_* / turn**).

## Откуда берётся CURSOR_BUSY (код)

- Файл: `src/agent-runner.ts`
- Переменная: `syncRunInFlight` (in-memory, **не** переживает restart процесса)
- Шлюз: `withRunGate()` — второй sync-вызов в том же процессе → `CursorBusyError`
- Heartbeat: `logs/running.json` пока выполняется `execa(agentBin(), …)`
- Таймаут: `config.timeoutMs` → env `CURSOR_AGENT_TIMEOUT_MS` (default 5 min); `execAgent` + `finally` в `agent-runner` вызывают `killProcessTree`

Пока жив старый `dist/server.js`, флаг не сбросится — **restart MCP-процесса единственный способ** снять busy без ожидания таймаута.

## Типичный сценарий (чеклист)

- [ ] Увидел `CURSOR_BUSY` или зависший `cursor_ask`
- [ ] Прочитал `logs/running.json` + `latest-prompt.txt`
- [ ] Нашёл PID `mcp-entry.mjs` / `dist/server.js`
- [ ] `Stop-Process` на дерево cursor-agent-mcp
- [ ] Удалил stale `logs/running.json` при необходимости
- [ ] MCP Reload
- [ ] `cursor_health()` → `mcp_up_to_date: true`, `mcp_version === mcp_latest_version`
- [ ] Один новый `cursor_*` в новом turn

## Связанные файлы

- `src/agent-runner.ts` — busy-gate и spawn agent CLI
- `scripts/mcp-entry.mjs` — точка входа MCP для OpenCode
- `logs/latest-run.json` — последний результат / ошибка tool
- `logs/latest-prompt.txt` — последний отправленный prompt
- `README.md` — decision tree инструментов `cursor_*`
