# Meeting Assistant — Independent Architecture Audit

Дата: 2026-11-29. Проверяемое состояние: рабочее дерево поверх `1763468c3df324428e077d3c244b72ece58befe5`.

## 1. Executive Summary

**Вердикт: ACCEPT WITH FIXES.** Рефакторинг создал работающие границы Modular Monolith, а не только новые названия каталогов. Deepgram HTTP transport вынесен из Core; OpenAI/z.ai transport и model policy отделены от summary orchestration; есть composition root, подменяемые providers, самостоятельный SDK, manager и пример frontend/backend plugin. Сложная предшествующая логика summary сохранилась.

Это хорошая основа для дальнейшего развития, но пока не законченная платформа интеграций. Главный разрыв с заявленной целью — Jira, Knowledge Base и Mattermost с собственными настройками и credentials нельзя реализовать только добавлением plugin directory и регистрацией: публичных механизмов конфигурации, безопасной аутентификации интеграций и нужных UI slots ещё нет. Документация честно обозначает большую часть этих ограничений.

Подтверждены два замечания P1: отсутствие полноценного пути конфигурации интеграционных плагинов и глобальный отказ запуска из-за одного повреждённого session snapshot. Второе унаследовано от исходной реализации. P0 не обнаружены. Подтверждены также пробелы freshness для plugin context, отмены выполняющихся plugin operations, выбора/конфигурации providers и архитектурного контроля импортов. Критическая уязвимость удалённого выполнения кода или потеря старых данных вследствие рефакторинга не установлены.

В этом аудите прошли typecheck, 218 application tests, 15 vendor checks и Compose validation. Проверены обе esbuild-сборки в памяти. Полный `npm run build`, browser suite, Docker build и production runtime не запускались; причины приведены ниже. Результаты предыдущей сессии из refactoring plan не считаются результатами этого аудита.

## 2. Область аудита и ограничения

Исследованы Git status/diff/index/log, tracked и новые исходники рефакторинга, дерево `src`, frontend host и reference plugin, SDK, providers, composition/HTTP, worker changes, инфраструктура хранения, тестовые entrypoints и assertions, Docker/Compose/deploy/CI, root и scoped AGENTS, README обоих языков, CONTRIBUTING и четыре архитектурных документа. Для неизменившихся переносов дополнительно сравнивались AST statements без импортов, комментариев и форматирования.

**База сравнения установлена:** `HEAD` от 2026-11-27, `Add pagination to the meeting list`. В нём ещё существуют `src/session`, `src/integrations`, `src/transcription`, `src/summary`, `src/zoom`. Новая модульная структура находится в unstaged modifications/untracked files. `git diff --cached` пуст. История также содержит предшествующую реализацию summaries и AI settings (`1c283ff`) и Zoom recovery (`1ee2f76`). Поэтому текущий HEAD — достоверный последний закоммиченный baseline; отсутствие промежуточных незакоммиченных изменений до другой сессии независимо доказать нельзя. Утверждение её плана о первоначально чистом worktree не заменяет Git evidence.

Untracked реализации включены в аудит: обычный `git diff` их не показывает. Зафиксированы `CONTRIBUTING.md`, `README.ru.md`, четыре документа, `public/core`, `scripts`, `src/core`, `infrastructure`, `plugin-sdk`, `plugin-manager`, `plugins`, `providers`, composition/context/routes и новые tests. Записи и секреты не читались. Никаких обращений к production API, контейнерам с пользовательскими данными, реальным встречам или внешним AI API не было. Тесты использовали anonymous fixtures и временные каталоги ОС.

Это review кода и ограниченная динамическая проверка, не penetration test, не подтверждение admission Zoom и не проверка реальных account permissions. Нет измерений нагрузки, аварийного отключения диска, Linux capture и многодневной эксплуатации. Нет утверждения об абсолютном отсутствии уязвимостей.

Трудоёмкость ниже дана в инженерных днях одного разработчика с тестами и review, без времени развёртывания внешних продуктов.

## 3. Фактическое дерево директорий

Сокращены только повторяющиеся расширения и исторические документы; перечислены все application source modules.

```text
src/
  core/
    AGENTS.md
    events/bus.ts
    meetings/{controller,types}.ts
    recording/{access,screenshots,writer}.ts
    scheduling/schedules.ts
    transcription/service.ts
    summary/{context,generate,instructions,model,prompt,service}.ts
  providers/
    AGENTS.md
    errors.ts
    stt/{types,registry}.ts
    stt/deepgram/{index,check}.ts
    llm/{types,registry,chat-provider,model-policy,check}.ts
    llm/{openai,zai}/index.ts
    meeting/zoom/{authentication,connection,login-browser,meeting-name,recovery,types}.ts
  plugin-sdk/
    AGENTS.md
    {index,context,events,hooks,lifecycle,manifest,ui}.ts
  plugin-manager/
    AGENTS.md
    {manager,registry,state-store,hook-runner}.ts
  plugins/
    AGENTS.md
    index.ts
    transcript-statistics/
      manifest.ts
      backend/index.ts
      frontend/index.js
      README.md
  infrastructure/
    security/{api-key,credential-store,redact}.ts
    settings/{ai,deepgram,zoom-settings}.ts
    storage/scoped-store.ts
  server/
    {app,main,composition,plugin-context}.ts
    routes/{context,plugins,provider-settings,recordings,schedules,settings,
            sessions,summary,transcription}.ts
  worker/
    AGENTS.md
    {audio,browser,connect,empty-meeting,lifecycle,main,profiles,
     share-capture,window}.ts
public/
  {app,ai-settings,meeting,meeting-summary,schedule-summary,zoom-settings}.js
  core/plugins.js
  index.html
  style.css
  plugins/                         # generated bundles, ignored by Git
scripts/{test,browser-tests,runtime-smoke}.cjs
tests/
  *.test.ts                        # прежние application suites
  architecture.test.ts
  providers/contracts.test.ts
  plugins/{api,manager,storage,summary-hooks}.test.ts
  support/{controller,providers}.ts
  browser-*.cjs
  fixtures/worker-connection.cjs
vendor/vexa/                       # upstream adapters, join, chunker
deploy/{entrypoint.sh,pulse.pa}
.github/workflows/ci.yml
browser-entry.ts
{Dockerfile,compose.yaml,tsconfig.json,package.json,package-lock.json}
{AGENTS.md,CONTRIBUTING.md,README.md,README.ru.md,LICENSE,THIRD_PARTY_NOTICES.md}
docs/{architecture,provider-development,plugin-development,refactoring-plan}.md
```

## 4. Фактическая архитектурная диаграмма Mermaid

Стрелки обозначают runtime calls/ownership, пунктир — сборку зависимостей. Они не означают, что Core импортирует concrete provider.

```mermaid
flowchart TD
  Main[server/main] -. constructs .-> Controller[Core Controller]
  Main -. constructs .-> Scheduler[Core Scheduler]
  Main -. invokes .-> Composition[server/composition]
  Composition -. injects .-> STT[Core Transcriptions]
  Composition -. injects .-> Summary[Core Summaries / generate]
  Composition -. constructs .-> Providers[STT / LLM registries and adapters]
  Composition -. constructs .-> Manager[Plugin Manager]
  Composition -. constructs .-> Infra[Settings / CredentialStore / ScopedStore]
  Browser[public scripts] --> HTTP[app shared security / routes]
  HTTP --> Controller
  HTTP --> Scheduler
  HTTP --> STT
  HTTP --> Summary
  HTTP --> Manager
  STT -->|STTProvider interface| Providers
  Summary -->|LLMProvider interface| Providers
  Controller -->|IPC| Worker[isolated recording worker]
  Worker --> Zoom[Zoom / Playwright / Vexa]
  Worker --> Media[FFmpeg / PulseAudio / capture.js]
  Worker --> Infra
  Controller --> Files[JSON and recording files]
  STT --> Files
  Summary --> Files
  Controller --> Bus[Core DomainEvents]
  STT --> Bus
  Summary --> Bus
  Bus --> Manager
  Summary -->|beforeSummaryGeneration| Manager
  Manager -->|Plugin SDK| Plugin[Transcript Statistics backend]
  Plugin --> Context[server/plugin-context safe snapshots]
  Context --> Controller
  Context --> STT
  Context --> Summary
  Context --> Infra
  Browser --> Host[public/core/plugins.js]
  Host -->|allowlisted lazy import| PluginUI[Statistics frontend]
  PluginUI --> HTTP
```

Provider layer ещё зависит от общего `AppError` в `core/meetings/types` и security/settings utilities. Это прагматичный обратный технический coupling, не полная независимость packages. Runtime closure `extensions` ссылается на manager, создаваемый позже; до первого hook он уже существует. Это не static import cycle.

## 5. Сравнение архитектуры до и после рефакторинга

| Область | До: HEAD | После: рабочее дерево | Оценка |
| --- | --- | --- | --- |
| STT | HTTP Deepgram внутри Transcriptions | отдельный DeepgramProvider + STTRegistry | Реальное разделение orchestration и transport |
| LLM | generate смешивал chunking и HTTP; model.ts смешивал policy и splitting | generate/splitText в Core, transport/policy в providers | Реальное улучшение |
| HTTP | большой app.ts создавал services и обслуживал routes | shared security, route groups, composition.ts | Разделение полезно; RouteContext остаётся широким |
| Meetings | Controller прямо зависел от Zoom settings | injected account adapter, MeetingReader для readers | Улучшение без полной абстракции meeting platform |
| Plugins | отсутствовали | SDK, explicit registry, lifecycle, storage, hooks/events, UI host | Новая работающая подсистема ограниченного назначения |
| Worker | отдельный процесс | тот же процесс и протокол, изменены imports | Нет выявленного изменения capture алгоритма |
| Storage | локальные JSON/media | те же форматы плюс plugin state/storage | Нет массовой миграции |
| Tests/CI | flat application runner, vendor, build | recursive runner, boundaries, plugin/provider tests, browser/smoke/Compose в CI | Улучшение с отмеченными пробелами |

AST-сравнение подтвердило сохранение bodies Scheduler, recording writer/screenshots и summary instructions после исключения imports/formatting. CredentialStore совпадает без импортов/пробелов; prompt также сохранён. `openReadyFile` заменил concrete Controller type на MeetingReader. AI settings сохранили старую схему и логику, вынеся check transport. Поэтому значительная часть diff — перемещение, но наиболее важные новые границы подкреплены интерфейсами и тестами.

**Направления зависимостей.** В текущем Core нет concrete Deepgram/OpenAI/z.ai, manager или plugin imports. SDK self-contained. Statistics импортирует собственный manifest и SDK. Worker не знает о plugins. Static cycle test проходит, включая `import type` и inline import types. Infrastructure использует AppError из Core; providers/meeting/zoom использует ZoomState из infrastructure. Это не строгая hexagonal architecture, но приемлемый небольшой modular monolith.

**DI и globals.** Composition находится в main/composition, а createApp сохраняет fallback assembly для тестов. Dependencies инъецируются конструкторами, без service locator в Core. Manager/registries/maps принадлежат экземплярам. Frontend использует window.PluginUI и общие browser helpers; Vexa host hooks — process-global, но worker изолирован по процессам. Нет нового глобального plugin singleton с бизнес-состоянием. SDK barrel из семи маленьких файлов пока не выглядит существенной избыточностью; добавлять пустые generic frameworks не требуется.

### STT

До и после сохранены Nova-3, smart_format, utterances, `diarize_model=latest`, полный text, timing validation, anonymous speakers, языки, streaming upload, Content-Length, запрет redirects, 660000 ms deadline, 64 MiB response ceiling и 2 GB input limit. Это upload завершённого файла, не live STT. Model ID теперь string, provider ID сохраняется явно. Input signal поддержан adapter, но Core не создаёт управляемый job AbortController и cancellation endpoint отсутствует.

Normalization и безопасные provider-specific errors действительно находятся в Deepgram adapter. Core владеет файловым stream и закрывает его в finally. Successful transcript сохраняется до event; active snapshot обновляется до dispatch. Failed replacement сохраняет previous transcript. Processing после рестарта становится interrupted, без повторного запроса.

STTRegistry принимает произвольный ID; пользовательского выбора provider пока нет. `capabilities` описательные, diarization capability Core не проверяет. Batch Whisper можно адаптировать без изменения алгоритма jobs, но потребуется настройка/выбор и для движка с иными codecs — provider-side transcoding. WhisperLiveKit в batch HTTP facade подойдёт этому контракту; его настоящая live-модель — нет.

### LLM

Проверено по старому generate/model и новым generate/model-policy/ChatProvider: сохранены model families, context/output windows, conservative unknown-model fallback, reasoning parameters, token usage, refusal/finish_reason/empty-response checks, response ceiling и timeout. OpenAI сохраняет max_completion_tokens; z.ai — max_tokens и thinking/reasoning_effort. Model policy действительно вне Core.

Core сохранил 8 MiB source limit, UTF-8 splitting без разрыва surrogate pair, полный source с дополнительными speaker turns, резерв output/reasoning, максимум 64 requests, последовательное extraction, recursive merge и non-reducing merge guard. Intermediate notes остаются в памяти, progress сохраняется; возобновления со стадии extraction не было и не появилось. Потеря процесса требует явного нового job, потенциально оплачиваемого заново. Previous successful summary сохраняется при provider/save failure.

LLMProvider подходит для Ollama без key; `apiKey` optional, availability принадлежит adapter. Но production settings/UI пока блокируют третий ID, а существующий ChatProvider типизирован только openai/zai. Новый adapter не обязан наследовать этот helper.

## 6. Подтверждённые проблемы P0 и P1

P0 не выявлены в исследованной области. Далее явно отделены ограничения новой архитектуры от унаследованного дефекта.

### AUD-01 — P1 High — нет рабочего публичного пути конфигурации интеграционного plugin

- **Место:** `src/plugin-sdk/context.ts:34`, `src/plugin-sdk/lifecycle.ts:4`, `src/server/routes/plugins.ts:38`, `src/plugin-sdk/ui.ts:3`.
- **Факт и доказательство:** settings доступны только через `get()`. SDK не предоставляет credential operation/secure external client. Functional routes только GET с обязательным meetingId. UIContribution содержит только meeting-tab. Manager сохраняет settings, но не имеет публичного setter/configuration endpoint. Возможность storage.write не решает приём пользовательской конфигурации через HTTP и не предназначена для secrets.
- **Сценарий:** внешний контрибьютор добавляет Jira с URL/project/token и собственной страницей настроек. В рамках SDK он не может принять/валидировать/save эти настройки или безопасно авторизовать Jira запрос. Потребуется изменение SDK, manager/server/context и UI host либо нарушение внутренних границ.
- **Последствия:** ключевой класс целевых расширений не локализуется в plugin module. Это подтверждённое ограничение расширяемости P1 относительно цели платформы, а не текущая утечка credentials и не регрессия Statistics. Документация признаёт отсутствие secure adapter и settings slots.
- **Решение:** на реальном Jira use case добавить минимальные validated configuration operations и узкий scoped credential/client adapter на стороне composition. Secret не должен возвращаться в snapshot/catalog. Добавить только нужный settings slot и protected write contract. Не открывать generic произвольный HTTP/filesystem API.
- **Трудоёмкость:** 4–7 дней для контрактов/host/security/tests, отдельно Jira integration.

### AUD-02 — P1 High — один повреждённый session snapshot блокирует запуск всего приложения

- **Место:** `src/core/meetings/controller.ts:117`; аналогичная fail-whole-startup загрузка `settings.json` на строке 111. Scheduler читает весь `schedules.json` без локальной recovery boundary.
- **Факт:** JSON.parse каждого session.json выполняется в constructor без per-session catch/schema isolation. Main создаёт Controller до HTTP server. Ошибка одного файла не становится отдельным unreadable meeting.
- **Доказательство:** audit fixture в временном каталоге с единственным `session.json = "{damaged"` вызывает `SyntaxError` из `new Controller(...)`; worker не запускался. Такое же незащищённое чтение есть в `HEAD:src/session/controller.ts`.
- **Сценарий:** ручное повреждение, неудачное восстановление backup или некорректный snapshot в одной recording folder; контейнер попадает в restart loop и остальные записи недоступны через приложение.
- **Последствия:** общий отказ доступности, без доказанной потери самих файлов. **Унаследованный дефект, не регрессия рефакторинга.**
- **Решение:** изолировать ошибки загрузки отдельных sessions с явной диагностикой и сохранением оригинальных bytes; не переписывать и не удалять повреждённые файлы. Для global settings/schedules определить отдельную recovery/error модель без скрытого сброса.
- **Трудоёмкость:** 2–4 дня.

## 7. Подтверждённые проблемы P2 и P3

### AUD-03 — P2 Medium — plugin context не участвует в summary freshness

- **Место:** `src/core/summary/service.ts:128`, `src/core/summary/service.ts:137`.
- **Факт:** stale вычисляется из transcriptFingerprint и prompt; current plugin activation/configuration/context revisions не сравниваются с saved additionalContext. Provenance есть, freshness отсутствует.
- **Доказательство:** временный fixture с fake LLM и hook создал summary на `Version A`; после изменения hook source на `Version B` getter вернул savedContext `Version A`, `stale:false`. Платные API не использовались.
- **Сценарий:** обновилась Jira issue/KB document либо отключён источник; UI продолжает считать старое summary актуальным.
- **Последствия:** вводящий в заблуждение freshness для enriched summaries. Для текущего Statistics не проявляется, поскольку он не добавляет контекст.
- **Решение:** сохранить source/config revisions или stable fingerprints и явно отличать transcript freshness от context freshness/unknown. Не делать сетевые Jira запросы на каждом GET summary; использовать известные revisions/refresh action. Не запускать regeneration автоматически.
- **Трудоёмкость:** 2–4 дня.

### AUD-04 — P2 Medium — disable не отменяет выполняющиеся event/hook/route operations

- **Место:** `src/plugin-manager/manager.ts:104`, `src/plugin-manager/manager.ts:123`, `src/plugin-manager/hook-runner.ts:3`.
- **Факт:** AbortController принадлежит bounded(), manager не хранит in-flight controllers и не abort-ит их при disable. Revision guard отбрасывает поздний hook/route result, но внешние side effects уже выполняющегося handler продолжатся до deadline/completion.
- **Доказательство:** audit event handler ожидал gate и сохранил signal. После await setEnabled(false) catalog показал disabled, но `signal.aborted === false`. После release handler завершился. Это происходит и для cooperative handler, ожидающего именно AbortSignal.
- **Сценарий:** отключение Mattermost в момент публикации либо Jira во время fetch. Деактивация не передаёт сигнал отмены конкретному текущему вызову.
- **Последствия:** после видимого Disable некоторое время возможны external operations. Документация допускает overlap, поэтому это ограничение lifecycle, не обход disabled-route gate.
- **Решение:** связать bounded operation с activation-scoped signal, abort при disable/close, оставить revision checks. Описать невозможность откатить уже отправленный запрос. Не обещать preemption CPU-bound JavaScript.
- **Трудоёмкость:** 1–2 дня.

### AUD-05 — P2 Medium — registries расширяемы, production provider settings/selection остаются закрытыми

- **Место:** `src/server/composition.ts:34`, `src/infrastructure/settings/ai.ts:4`, `src/infrastructure/settings/ai.ts:16`, `public/meeting.js:140`, `public/ai-settings.js:3`.
- **Факт:** STT ID жёстко deepgram; raw transcription options не выбирают provider/model. AI settings валидируют только openai/zai, конфигурация и UI строятся на двух fixed entries. `/api/providers` ещё не управляет settings UI. ChatProvider/modelPolicy также используют fixed provider union.
- **Сценарий:** зарегистрирован Whisper/Ollama, но пользователь не может выбрать и настроить его штатно. Ollama не проходит aiProvider validation.
- **Последствия:** adapter+registration недостаточно для полной функции. Core LLM algorithms менять не нужно; STT выбор на уровне каждого job потребует небольшой эволюции Core options/provenance.
- **Решение:** добавить минимальную settings mapping/selection модель на первом третьем provider, сохранив legacy defaults и URLs. Не переносить endpoint/model wire parameters в Core.
- **Трудоёмкость:** 2–4 дня на один класс providers и UI, без engine integration.

### AUD-06 — P2 Medium — architecture test не покрывает все способы зависимостей и frontend imports

- **Место:** `tests/architecture.test.ts:7`, `tests/architecture.test.ts:14`, `tests/architecture.test.ts:20`, `tests/architecture.test.ts:26`.
- **Факт:** анализирует только src/**/*.ts и relative import/export/dynamic-import/import-type. CommonJS require/import-equals и JS frontend не входят в graph; npm/absolute aliases тоже не проверяются. Проверка Core запрещает пути реализации providers, но не проверяет type-only характер разрешённых imports. Для infrastructure/worker нет полного набора симметричных layer rules.
- **Доказательство:** node visitor извлекает только перечисленные AST kinds, разрешение начинается с `spec?.startsWith('.')`; frontend/index.js не попадает в files().
- **Сценарий:** случайный require внутренних сервисов в plugin или frontend cross-plugin import проходит этот тест. Текущий Statistics таких нарушений не содержит.
- **Последствия:** название теста «all static import cycles» шире фактической гарантии. Это ограничение regression guard, не доказательство скрытого текущего cycle.
- **Решение:** проверять реально используемые import формы TS/JS, запрещать unsupported runtime require в plugin source, проверять type-only edges Core→provider types. Явно ограничить обещание test/doc.
- **Трудоёмкость:** 1–2 дня.

### AUD-07 — P2 Medium — recording directory boundary доверяет symlink родительскому каталогу

- **Место:** `src/core/meetings/controller.ts:114`, `src/core/meetings/controller.ts:118`, `src/core/recording/access.ts:13`.
- **Факт:** Controller следует recording-folder/session.json symlinks при загрузке. openReadyFile вычисляет realpath выбранной directory, но не проверяет её принадлежность canonical recordings root. O_NOFOLLOW защищает конечный media file, не родительскую directory. Summary/transcription paths также используют mapped directory.
- **Доказательство:** readFileSync на discovered path без lstat; containment сравнивает media с уже разрешённой directory, а не root. Такой подход существовал до рефакторинга.
- **Сценарий:** symlink в подключённом recordings volume указывает на другую folder с подходящим session.json; приложение обслужит её как запись и может записать туда derived JSON.
- **Последствия:** граница volume не абсолютна. Нужен предварительный доступ к файловой системе/volume; удалённый authenticated HTTP пользователь штатно такой symlink создать не может. Это **унаследованное hardening issue**, не новая remote traversal vulnerability. Полностью злонамеренный local administrator вне обещаемой модели защиты.
- **Решение:** при discovery/read отвергать symlink descendants и проверять canonical recording directory относительно canonical root, сохранив поддержку named и UUID-only folders. Добавить parent-symlink regression fixture.
- **Трудоёмкость:** 1–2 дня.

### AUD-08 — P2 Medium — SDK event недостаточен для однозначной привязки к версии результата

- **Место:** `src/plugin-sdk/events.ts:3`, `src/core/summary/service.ts:212`, `src/plugin-manager/manager.ts:118`.
- **Факт:** event несёт meetingId/time/type, но не job/result ID или fingerprint. Разные dispatch вызовы не сериализуются; ID order относится к обработчикам одного event, не к порядку всех events. Getter возвращает текущий результат, который может отличаться от вызвавшего event после replacement.
- **Сценарий:** медленный notification handler читает summary после нового Generate again; plugin получает несколько событий одной встречи без stable result key и может экспортировать текущую версию повторно.
- **Последствия:** для webhook dedup/order требуется собственная логика, а exactly-once/durable delivery невозможны по этому API. Сейчас Statistics не подписан на события. Отсутствие durable delivery само по себе не дефект — оно документировано.
- **Решение:** при первом exporter добавить immutable result identity/hash в event/snapshot и определить per-meeting ordering либо явно unordered semantics. Outbox нужен только при требовании гарантированной доставки, не как обязательная новая infrastructure.
- **Трудоёмкость:** 1–3 дня; durable outbox отдельно.

### AUD-09 — P3 Low — тест фиксированного mock не доказывает отсутствие дополнительных LLM requests для любого контекста

- **Место:** `tests/plugins/summary-hooks.test.ts:28`; соответствующее абсолютное утверждение в `docs/architecture.md`, Summary pipeline.
- **Факт:** fake provider всегда возвращает ровно 1630 символов независимо от supplementary context. Это хорошо проверяет budget/grouping regression, но реальные notes могут менять длину из-за контекста, влияя на количество recursive merges.
- **Сценарий:** модель возвращает более длинные extraction notes после добавления Jira context; исходное разбиение transcript прежнее, merge rounds могут увеличиться.
- **Последствия:** документация обещает более сильную гарантию стоимости, чем обеспечивает алгоритм. Автоматических retry нет, максимум 64 requests остаётся.
- **Решение:** описать точную гарантию: контекст не отнимает transcript budget и не меняет исходные source chunks/merge capacity. Добавить variable-output fixture, если требуется конкретная upper-bound гарантия стоимости. Не менять chunking ради формального доказательства без продуктовой потребности.
- **Трудоёмкость:** 0,5–1 день.

## 8. Аудит безопасности

| Поверхность | Фактическая защита | Остаточный риск / вывод |
| --- | --- | --- |
| Authentication | shared Basic Auth перед provider/plugin/data routes; /health public | Нового обхода не найдено; public health не содержит данных |
| Disabled plugins | manager проверяет active state; функциональный endpoint отвечает 409; late route result guard | UI hiding не является единственной защитой; running call AUD-04 |
| CSRF | Origin validation, JSON Content-Type и body limit перед mutations | Нет нового обхода; requests без Origin допустимы для API clients, как раньше |
| CSP / JS | script-src self, fixed loaders и asset allowlist | Нет URL из manifest для произвольного import; plugin JS — доверенный first-party code |
| XSS | Statistics/catalog/context notice используют textContent/DOM | Проверенные добавления не вставляют external strings в innerHTML |
| Credentials | AES-256-GCM, separate 32-byte master key, version/iv/tag checks, fail closed | Cipher/schema совместимы; старые файлы не сбрасываются |
| Errors/logging | safe ProviderError; HTTP 500 пишет имя ошибки; manager generic errors; typed plugin log | Новых raw API responses/keys в browser errors не найдено; arbitrary trusted plugin всё ещё способен console.log |
| Media/path | manifest IDs, filename basename, realpath, O_NOFOLLOW, finalized files | Parent directory caveat AUD-07; symlink races с hostile local writer не изолированы |
| Plugin storage | namespace, safe segments, descendant symlink rejection, 1 MiB JSON limit, random temp + rename | single writer / trusted root; не sandbox; общей disk quota нет |
| SSRF | текущие model/auth endpoints fixed; Zoom URL validation ограничивает host/path | Нового generic URL proxy нет. Будущие Jira/KB/webhook URLs потребуют own URL/redirect/egress policy |
| Prompt injection | context в JSON внутри user message с UNTRUSTED label; system grounding не меняется | Это снижение риска, не доказанная защита модели от instruction following |

**Capabilities — декларации, не permissions.** Plugin с `capabilities:[]` всё равно получит полный предусмотренный PluginContext. Context позволяет читать любую известную встречу по ID, а не только event meeting. Для reviewed built-ins это допустимо, если так и описывать trust model. Не рекламировать manifest capabilities как access-control mechanism.

**Реального sandbox нет.** Backend plugin исполняется в Node process и может импортировать fs/network/process, зависнуть в синхронном цикле или вызвать process.exit. Архитектурные инструкции и AST test — review guards, а Promise.race timeout не прерывает такой код. Frontend plugin получает same-origin JS полномочия, в том числе возможность запросить Core API. Это не критическая уязвимость при explicit trusted repository registration, но несовместимо с установкой непроверенных plugins.

Bounded hooks фильтруют source/content, до 64 items на plugin, до 8 links, 8 KiB fragment и 16 KiB aggregate; Core повторно ограничивает encoded context. Непредельный CPU/memory при создании огромного результата внутри trusted plugin этими лимитами не предотвращается. Добавлять process isolation следует только при смене trust model/реальной тяжёлой workload.

Prompt instructions пользователя остаются system-level, а внешние данные — source data. Ссылки не интерполируются как HTML. Никаких модельных tool calls с доступом к credentials plugin hook не создаёт. Для future integrations обязательно сохранять provenance и не превращать найденные документы в системные инструкции.

## 9. Аудит обратной совместимости

| Артефакт | Проверенный результат |
| --- | --- |
| session.json | старые поля, attempts, recording modes, schedule linkage сохранены; events не добавляют миграцию файлов |
| transcription.json | прежняя state envelope; model расширен до string, provider optional; новые результаты содержат provider |
| summary.json | прежние result/job/progress/instructions поля; additionalContext/contextWarnings additive |
| fingerprints | provider отсутствует либо deepgram — старый canonical hash; другой provider участвует в hash |
| schedules.json | schema и DST/launch claim/missed-run logic сохранены; AST bodies совпали |
| settings.json | recording preferences и defaults сохранены; повреждение блокирует старт, AUD-02 |
| credentials | тот же AES-GCM store и два пути; без destructive re-encryption migration |
| prompts | limits/defaults/custom/schedule resolution сохранены; текущая schedule prompt влияет на freshness |
| recording directories | named и UUID-only lookup сохранён; media/sidecar naming не изменено |
| HTTP API | старые route groups и response shapes/statuses сохранены по code/tests; новые /api/plugins и /api/providers additive |

Тест fingerprints вычисляет исторический canonical object, проверяет implicit/explicit Deepgram equality и отсутствие file rewrite. Тесты encrypted settings подтверждают coexistence keys, master-key loss/tampering fail closed. Предыдущие успешные transcript/summary сохраняются при replacement failure и доступны через plugin context.

Interrupted paid jobs не запускаются автоматически. Getters переводят persisted processing в interrupted; это точечная запись recovery marker при чтении, а не массовая миграция. Controller тоже сохраняет interrupted sessions после рестарта. Предшествующее поведение таких recovery writes сохранено. Schedule starting claim не повторяет неопределённый запуск автоматически.

Строгая совместимость текстов ошибок не полная: например отсутствие Deepgram key теперь сообщает о transcription provider, и restart error стал provider-neutral. HTTP statuses и JSON structure для этих случаев сохранены. Если есть внешние клиенты, парсящие английский error string, для них возможна несовместимость; это не объявленный machine contract.

Пользовательские legacy files не открывались. Поэтому вывод — совместимость алгоритмов и anonymous fixtures, не подтверждение целостности конкретной установки. Утверждения о backup/deployment/live inventories в refactoring plan независимо не проверялись.

## 10. Результаты мысленных экспериментов с будущими расширениями

Ниже перечислены существующие application/build files, которые потребуются менять в указанном варианте реализации. Новые tests/docs добавляются отдельно. Альтернативные transport/deployment варианты отмечены явно; универсального единственного набора файлов до выбора engine deployment нет.

### 10.1 Whisper Provider — локальная транскрипция готового аудио

**Новые файлы:** `src/providers/stt/whisper/index.ts`, при необходимости `types.ts`/`client.ts` внутри этой directory; `tests/providers/whisper.test.ts`; settings adapter `src/infrastructure/settings/stt.ts`, если нужна собственная конфигурация. Для standalone engine — отдельный optional service/Dockerfile в deploy, не второй обязательный сервис.

**Изменяемые существующие файлы для пользовательского выбора:**

1. `src/server/composition.ts` — registration, settings adapter и выбранный ID.
2. `src/server/routes/provider-settings.ts` — конфигурация STT; старый Deepgram URL сохранить.
3. `src/server/routes/context.ts` — передача нового settings service при текущей concrete форме context.
4. `public/index.html`, `public/meeting.js`, `public/app.js` — provider selection/configured status/settings controls; сейчас hardcoded Deepgram и languages.
5. `docs/provider-development.md`, README обоих языков — возможности и installation.
6. `compose.yaml` — только если выбран отдельный optional engine; `Dockerfile`/package files — только если engine/ffmpeg tooling действительно встраиваются в app image.

При выборе единственного STT через configuration, injected ID достаточно и **Core менять не обязательно**. При per-job provider/model selection меняются `src/providers/stt/types.ts`, `src/core/transcription/service.ts`, `src/server/routes/transcription.ts` и frontend payload: текущие Options не несут эти значения. Это небольшое изменение orchestration выбора, а не переписывание jobs. Для переключения models без смены provider сейчас потребуется расширить input/configuration.

Контракт годится для local HTTP server, принимающего stream готового файла. Language detection можно нормализовать в result; `auto` проходит generic language regex, но фиксированный UI пока его не предлагает. Diarization/timestamps должны отражать реальные engine capabilities. Core не должен симулировать diarization или хранить Whisper wire format.

**WhisperLiveKit:** batch facade возможен таким же adapter. Реальный live engine требует следующего сценария. Не считать название engine доказательством совместимости batch интерфейса.

### 10.2 Deepgram Streaming Provider — промежуточные и финальные результаты

**Новые файлы:** `src/providers/stt/streaming-types.ts`, `src/providers/stt/deepgram/streaming.ts`, Core live session orchestration module (например `src/core/transcription/live.ts`), tests provider/live orchestration, frontend live view module и при необходимости HTTP live-events route.

**Существующие изменения:** `src/worker/main.ts`, `src/worker/audio.ts` и/или `browser-entry.ts` — доступ к упорядоченному live audio; `src/core/meetings/controller.ts` и worker IPC contract — forwarding/backpressure/start/stop; `src/server/composition.ts`, `src/server/routes/transcription.ts` и `src/server/app.ts` — wiring/routes; `src/providers/stt/types.ts` либо отдельный новый контракт; `src/core/transcription/service.ts` — только согласование batch/live ownership/final persistence; `src/plugin-sdk/events.ts` — если plugins потребляют live events; `public/meeting.js`, `public/index.html` — interim/final UX. Existing worker tests должны расшириться. Потребность менять capture bundle определяется выбранной точкой audio tap, а не предположением, что готовый file stream уже live.

**Контракт и Core менять обязательно.** STTInput требует размер и завершённый файл, start допускает только completed meeting, result один Promise. Нет interim/final IDs, correction, reconnect semantics, streaming backpressure и live job lifecycle. Нельзя честно втиснуть это в transcribe с бесконечным Readable и произвольным size.

Это не провал batch abstraction: она честно batch-only. Архитектура допускает отдельную live ветку, но текущий рефакторинг её стоимость не устранил. Следует заранее определить billing/reconnect policy и не повторять paid stream автоматически при неопределённом результате.

### 10.3 Jira Plugin — context, settings, meeting tab, beforeSummaryGeneration

**Новые файлы:** `src/plugins/jira/{manifest.ts,backend/index.ts,backend/client.ts,frontend/index.js,README.md}`, plugin tests; scoped secure adapter в infrastructure/server после проектирования configuration API.

**Обычная регистрация/UI build:** `src/plugins/index.ts`, `public/core/plugins.js`, `package.json`, `src/server/app.ts` (asset allowlist).

**Дополнительные существующие изменения сейчас:** `src/plugin-sdk/context.ts` и `lifecycle.ts` для configuration/secure operations; `src/plugin-sdk/ui.ts` и browser host для settings slot, если требуется самостоятельная settings page; `src/plugin-manager/manager.ts` для validation/save/reconfigure; `src/server/plugin-context.ts`, `composition.ts`, `routes/plugins.ts` для адаптеров и protected writes. Новый secure credential adapter должен использовать прежний CredentialStore внутри composition/infrastructure, не импортироваться plugin. `src/plugin-manager/state-store.ts`/`src/infrastructure/storage/scoped-store.ts` менять не требуется, если configuration остаётся в существующей JSON settings envelope и её лимит достаточен.

После AUD-01 Jira backend сможет жить внутри plugin, использовать safe snapshots и returning attributed fragments. **Core business algorithms не нужно менять**, кроме общего решения AUD-03 для context freshness. SDK additive optional fields могут сохранить v1; изменение существующих semantics требует version policy и проверки всех built-ins. API v1 сейчас обеспечивает только tab/hook/read-only часть этого сценария.

### 10.4 Knowledge Base Plugin — поиск, enrichment и собственная страница

**Новые файлы:** `src/plugins/knowledge-base/{manifest.ts,backend/index.ts,backend/client.ts,frontend/index.js,README.md}`, retrieval/timeout/provenance tests, optional indexer service только при выборе реального engine.

**Регистрация:** те же четыре файла — `src/plugins/index.ts`, `public/core/plugins.js`, `package.json`, `src/server/app.ts`.

**Публичный API:** AUD-01 configuration/credential work и новый navigation/page contribution в `src/plugin-sdk/ui.ts`; его hosting в `public/core/plugins.js`, navigation/routing в `public/app.js`/`public/index.html`. Для query UI, не связанного с одной встречей, нужно расширить `src/plugin-sdk/lifecycle.ts`, `src/server/routes/plugins.ts`, `src/plugin-manager/manager.ts`: текущий GET всегда требует meetingId. Wiring в `server/plugin-context.ts`/`composition.ts`. Compose profile только при optional search service.

**Core:** bounded retrieval enrichment уже подходит; Core search/indexing размещать не надо. Но 3-second hook deadline, 8 KiB fragment/16 KiB aggregate и использование только spare context могут исключить большую часть найденного материала, особенно для длинного transcript. Нужны plugin-side cache/preparation и честный omitted/unknown UX. Для больших documents не увеличивать Core context бесконтрольно; сначала retrieval selectivity. Общая freshness AUD-03 нужна.

Самостоятельная knowledge workspace и persistent multi-meeting indexing существенно шире существующего meeting-tab API. Предлагаемый объём — реальные новые capabilities, не конфигурация уже готового API.

### 10.5 Mattermost / Webhooks Plugin — summary.generated и публикация

**Новые файлы:** `src/plugins/mattermost/{manifest.ts,backend/index.ts,backend/client.ts,README.md}`, delivery/dedup/failure tests; frontend module только при необходимости configuration UI.

**Существующие изменения:** `src/plugins/index.ts`; AUD-01 configuration/secure-client wiring в `plugin-sdk/context.ts`, `lifecycle.ts`, `plugin-manager/manager.ts`, `server/{plugin-context,composition}.ts`, `server/routes/plugins.ts`. При собственном frontend добавляются изменения `public/core/plugins.js`, `package.json`, `src/server/app.ts` и settings slot. Для stable dedup — `src/plugin-sdk/events.ts`, `context.ts`, `src/core/summary/service.ts`, `src/server/plugin-context.ts` (AUD-08).

**Core:** simple best-effort exporter может работать на существующем onEvent без изменения pipeline. Stable result identity — небольшое additive Core event изменение. Гарантированная доставка требует локального durable outbox/reconciliation, opt-in retries и idempotency; текущий event bus этого не обеспечивает. Для большинства первых integrations достаточно явно best-effort, с видимым delivery status в plugin storage. Ошибка отправки не должна проваливать уже сохранённый summary или повторять LLM request.

### 10.6 Ollama / OpenAI-compatible LLM

**Новые файлы:** `src/providers/llm/ollama/index.ts`, transport/policy tests; отдельный configuration adapter при необходимости. **Существующие:** `src/server/composition.ts`, `src/infrastructure/settings/ai.ts`, `src/providers/llm/check.ts`, `src/server/routes/provider-settings.ts`, `public/ai-settings.js`, `public/index.html`; документация; `compose.yaml` только для optional local engine profile. Новый generic settings service может потребовать `routes/context.ts`.

Provider contract и Core generate/service менять не требуется: key optional, describe задаёт limits, generate нормализует response/usage. Не стоит искусственно добавлять Ollama в union ChatProvider, если его model policy/auth/result semantics отличаются: новый adapter может реализовать LLMProvider прямо. Arbitrary base URL требует явной SSRF/redirect policy, а не проброса из browser напрямую.

### 10.7 OCR и Meeting Memory — граница применимости

SDK пока не выдаёт screenshots/media streams или их безопасные references, не перечисляет meetings, не предоставляет общий поиск и не содержит durable background job contract. OCR потребует scoped media read API и собственных jobs; Memory — explicit cross-meeting search/index/retention model. Их можно построить рядом с текущим Core, но обещать добавление только одной plugin directory сейчас нельзя. Эти APIs нужно выводить из конкретных требований, а не сразу строить универсальный agent runtime.

## 11. Качество тестирования

**Фактический запуск:** 218 tests, 218 pass, 0 fail/cancelled/skipped. Recursive `scripts/test.cjs` действительно включает nested plugin/provider suites. Vendor — отдельно 12 join + 3 admission checks. Typecheck не включает tests по tsconfig; их исполнение через tsx не заменяет полноценную typecheck tests, это допустимое, но явное ограничение.

AST-инвентаризация test(...) call sites в прежних tracked `.test.ts` дала 175 вызовов до и после, ни одно прежнее имя test не исчезло. Runtime число больше из-за parameterized loops. Это подтверждает сохранение call sites, а не автоматически всех assertions. Просмотр diff показал преимущественно import replacements и compatibility adapters `tests/support/*`, без массового удаления проверок. Полный старый baseline suite отдельно не запускался: checkout/создание отдельного baseline tree не выполнялись. Число 197 baseline runtime tests из refactoring plan независимо не воспроизводилось.

**Содержательные проверки:**

- API auth, Origin, JSON/body, disabled plugin 409, unknown meeting/endpoint, invalid IDs.
- Missing plugin state disabled, duplicate registration, restart activation, idempotent enable, failure sanitization, corrupt state preservation и symlink rejection.
- Hook timeout/omission warnings, deterministic plugin-ID order, late hook result discard, shutdown while activation pending.
- Fake STT/LLM через реальный Core, persisted result readability при dispatch.
- Реальные wire options через mock transports: Deepgram language/speakers, reasoning и token usage, cancellation safe errors.
- Legacy fingerprint и prior-result retention, summary chunking/context budgets, existing recording/scheduling/security regressions.

**Пробелы:** нет отмены handler по disable (AUD-04), freshness context revisions (AUD-03), corrupt session boot isolation (AUD-02), parent recording directory symlink fixture (AUD-07), cross-event concurrency/result identity (AUD-08). Нет полноценного configured third-provider HTTP/UI path — fake-provider tests обходят production settings, что важно отличать от end-to-end расширяемости. Не протестированы реальные ENOSPC/fsync/power-loss, ресурсные ограничения plugins и hung synchronous code.

Существующий `tests/plugins/summary-hooks.test.ts` проверяет provenance на уровне generateSummary, но не весь путь manager→Summaries→saved file→freshness. Fixed output test стоимости ограничен AUD-09. Проверка `doesNotMatch(catalog, /apiKey|master.key/)` полезна только для текущего fixture и не доказывает redaction произвольного будущего manifest; manifest должен оставаться nonsecret по review contract.

**Reference plugin:** backend самостоятельный и SDK-only, без Statistics-ветвей в Core. Missing transcript → available:false; отсутствие speakers/timing/language → null; word count whitespace-based и range не выдается за meeting duration. Backend endpoint gated manager. Frontend lazy, polls только mounted view, использует signal и dispose, убирает timer/listener. Нет искусственного summary context. Это полноценный пример read-only meeting tab, но не образец authenticated integration, lifecycle resources или durable exporter — этих обязанностей у него нет.

Browser test source проверяет реальный HTTP, lazy imports, toggle/reload/restart, fallback в Recording, прекращение polling и mobile widths. **В этом аудите browser test не исполнялся.** Aggregate runner включает 10 selected scenarios, а не каждый `browser-*.cjs`: capture/window/popups/scroll и некоторые другие standalone suites не входят. Это следует явно учитывать при фразе «полный browser suite».

## 12. Результаты выполненных команд

Все test entrypoints предварительно просмотрены: fixtures/mocks/temp paths, без paid requests/live joins. Имеющиеся зависимости использованы без установки.

| Команда / проверка | Фактический результат этого аудита |
| --- | --- |
| `git status --short` | Рефакторинг unstaged + untracked; исходные изменения пользователя оставлены |
| `git diff --stat`, focused `git diff`, `git diff --numstat -- tests` | Изучены; обычный stat показывает 70 tracked changed files и не учитывает новую структуру |
| `git diff --cached` | Пусто |
| `git log -12 --oneline`, `git log -1 --format=fuller`, `git show HEAD:<source>` | Установлен baseline, прочитаны старые implementations |
| `npm run typecheck` | exit 0 |
| `npm test` | exit 0; 218/218, duration около 7,36 s |
| `npm run test:vendor` | exit 0; 12 + 3 passed |
| `docker compose config --quiet` | exit 0, без запуска containers |
| `git diff --check` | exit 0 на момент проверки до создания отчёта |
| esbuild API `write:false`, browser-entry.ts IIFE | exit 0, 1 in-memory output, 8005 bytes |
| esbuild API `write:false`, Statistics frontend ESM | exit 0, 1 in-memory output, 2509 bytes |
| AST comparison старых/новых module bodies | Результаты описаны в §5; без записи файлов |
| AST inventory прежних test call sites | 175 до/после, missing names: [] |
| Temporary plugin lifecycle probe | После disable status=disabled, in-flight signal.aborted=false |
| Temporary corrupt session probe | Constructor бросает SyntaxError |
| Temporary summary context probe | saved Version A, current Version B, stale=false |

Пробы выполнялись inline через Node/tsx с fake provider и anonymous temp state. Они не добавляли test files в repository и не читали пользовательские данные. Создан только этот отчёт; исходный код и конфигурация не изменялись.

## 13. Невыполненные проверки

- **`npm run build`: не запускался.** Script пишет dist и public/plugins bundle. При ограничении «единственный новый файл — отчёт» выбран no-write вариант: `tsc --noEmit` и обе esbuild операции `write:false`. Это не полный build pass и не проверка compiled worker execution.
- **`npm run test:browser`: не запускался.** Он использует dist и generated plugin bundle; свежие артефакты не создавались, существующим generated outputs как доказательству текущего source не доверяем. Chromium не устанавливался.
- **`npm run test:smoke`: не запускался.** Требует свежий build и создаёт runtime processes/artifacts; main/worker compiled loading только статически проверены.
- **Docker build: не запускался.** Dockerfile использует base image, apt/npm downloads, изменяет image cache и требует сети. Production containers не запускались и не перезапускались.
- **`npm ci`, Playwright install:** не выполнялись согласно запрету установки зависимостей.
- **Real Zoom / paid Deepgram/OpenAI/z.ai / third-party integrations:** не выполнялись.
- **Production data compatibility/backup verification:** не выполнялись из-за запрета чтения пользовательских данных/секретов.
- **Durability under process kill/power loss, Linux audio/video/IPC integration, adversarial browser/network testing:** не воспроизводились.

## 14. Сильные стороны реализации

1. Сохранены сложные, дорогостоящие для восстановления алгоритмы summary, scheduling/DST и worker recovery. Refactoring не подменил pipeline упрощённым одним HTTP call.
2. Core работает с fake STT/LLM без concrete providers; public contracts действительно участвуют в production wiring.
3. Нет новых mandatory services, frameworks, packages или инфраструктурных зависимостей. Explicit registry удобен для review и AI agents.
4. SDK ограничен safe snapshots и scoped operations; plugin source не получает Controller/CredentialStore/worker controls. Это полезная engineering boundary при честной trust model.
5. Corrupt plugin state fail closed, не обнуляется; activation failure не блокирует Core. State writes versioned и atomic rename.
6. Optional async failures изолированы; completion events следуют после persistence и result сразу читаем. Никаких автоматических повторных paid jobs.
7. Provenance additionalContext сохраняется; external material отделён от system instructions; context bounds не вытесняют исходный transcript.
8. UI modules действительно lazy и allowlisted. Disable проверяется backend, не только CSS; mounted plugin получает cleanup/cancellation.
9. Документы в основном честно разграничивают implemented scope и roadmap. README не обещает marketplace/live STT/Jira как готовые функции. Vexa attribution и LICENSE сохранены.

## 15. Архитектурные компромиссы

**Modular Monolith:** границы на уровне source discipline и интерфейсов достаточны для текущего масштаба. Файловое хранение и синхронные операции просты, но ограничивают throughput и пригодны для single-process writer. Нет оснований немедленно добавлять database/message broker/DI framework.

**Plugins:** доверенные built-ins, explicit rebuild/review для нового кода. Enable/Disable уже установленного Statistics не требует рестарта контейнера; добавление нового plugin code требует build/deploy. Manifest enabledByDefault сейчас сознательно не используется для missing state; dependencies nonempty отвергаются; capabilities описательные. Можно упростить декларативный контракт позднее, но это не текущий функциональный дефект.

**Events:** best effort, non-durable, exception swallowing защищает сохранённую встречу, но уменьшает диагностику exporter failures. ID-order handlers внутри dispatch не равен глобальному event ordering. Нужен result identity для интеграций, а не обещание exactly-once.

**Hooks:** sequential, до 3 секунд на plugin; общее ожидание растёт с количеством plugins. Async exception не срывает paid pipeline, но synchronous hang блокирует event loop. Для reviewed lightweight plugins это приемлемо; тяжёлые OCR/indexing не должны работать синхронно в hook.

**Frontend extension points:** новая meeting tab требует четырёх explicit registration/build edits — разумная цена allowlist. Новый widget/action/settings page/app section сейчас требует эволюции SDK/host, а не только manifest entry. Это намеренно небольшой API, но он не покрывает долгосрочную цель без доработок.

**Contributor UX и AI agents:** root/scoped AGENTS полезно ограничивают локальный контекст; provider/plugin guides объясняют registration, ownership и trust model. Нет nested server/infrastructure instructions, однако root docs пока достаточно. `docs/refactoring-plan.md` — исторический implementation/deployment ledger с чужими проверками, не независимая acceptance evidence. `README.ru.md` допустим по явному исключению; общее требование English technical docs не препятствует явно заказанному русскому аудиту. Противоречия «работающая plugin integration platform» и «settings/credentials только future» следует снимать точным scope, а не универсализацией SDK заранее.

**Docker/Worker:** один app service, file bind mounts, старые project name/ports/worker and capture paths сохранены. Dockerfile копирует src/public/vendor, поэтому новые TS adapters и plugin frontend source попадают в build. Scripts не нужны runtime image build. Playwright base version совпадает dependency; Chromium/FFmpeg/PulseAudio/Xvfb stack и tini сохранены. CI улучшен, но fresh image build в workflow не добавлен. Optional Compose profiles естественно подходят будущим Whisper/search engines, обязательными их делать не нужно. Runtime capture health через /health не проверяется: health означает доступность HTTP, а не работоспособность Zoom/FFmpeg.

## 16. Приоритетный план исправлений

1. **Изолировать corrupt session startup (AUD-02).** Тест: одна broken meeting и одна valid, server остаётся доступен, bytes broken file сохранены. Не сбрасывать global damaged settings молча.
2. **На первом Jira prototype закрыть AUD-01.** Минимальные validated settings + scoped secure client/credential operation + settings UI. Сразу проверить disabled access, secret redaction и rollback activation failure. Не реализовывать остальные future slots заранее.
3. **Перед enriched summaries решить AUD-03.** Context revisions/fingerprints, provenance и ясный context freshness/unknown, без автоматической regeneration.
4. **Перед external exporters устранить AUD-04 и AUD-08.** Activation-scoped abort, stable result key, явные delivery semantics; отдельное решение о durable retries по продуктовому требованию.
5. **При Whisper/Ollama расширить settings/selection (AUD-05).** Проверить третий provider через реальный HTTP/UI flow, не только fake Core injection.
6. **Усилить guards/tests (AUD-06/AUD-07), уточнить стоимость context (AUD-09).** Затем выполнить свежие build/browser/runtime/image checks в разрешённой среде и проверить anonymous legacy fixture end-to-end.

Пункты 1–3 — условия уверенного движения к интеграциям. Для текущих read-only plugins и новых batch adapters полный пересмотр Core не нужен. Ни одно исправление в рамках этого аудита не выполнено.

## 17. Итоговая оценка

Шкала: 0 — непригодно, 5 — частично пригодно с существенными ограничениями, 10 — убедительно покрывает заявленный scope и его проверку. Это оценка исследованного кода, не production certification.

| Характеристика | Оценка / 10 | Обоснование |
| --- | --- | --- |
| Модульность | 8 | Реальное разделение transport/orchestration, самостоятельные plugins, explicit composition; общий AppError и широкие HTTP contexts остаются |
| Соблюдение архитектурных границ | 8 | Текущие imports и static cycles проходят; SDK/Statistics чистые; guards неполные, AUD-06 |
| Расширяемость providers | 7 | Batch STT и LLM подменяемы; production settings закрыты на текущие IDs; streaming требует отдельного контракта |
| Расширяемость plugins | 5 | Хороши read-only tabs/hooks/events; configuration/credentials/pages пока отсутствуют, AUD-01 |
| Простота разработки | 8 | Один repo/service, Node/vanilla JS, file storage, без DI framework; cross-cutting registration edits ограничены |
| Качество Plugin SDK | 6 | Маленький self-contained API и safe snapshots; отсутствуют нужные configuration/result identity/media contracts |
| Безопасность | 7 | Сохранены auth/CSP/encryption, gated endpoints, allowlists; trusted-code model, parent symlink caveat и отсутствие quotas |
| Обратная совместимость | 8 | Старые algorithms/schema/fingerprints сохранены и проверяются fixtures; production data и свежий runtime не проверялись |
| Качество тестирования | 7 | 218 passing meaningful tests, nested discovery, negative scenarios; lifecycle/freshness и E2E third-provider gaps |
| Готовность к open-source контрибуциям | 7 | Guides/AGENTS/reference хорошие; сложные integrations ещё требуют совместного проектирования contracts |
| Удобство разработки с AI coding agents | 8 | Ясные ownership/import rules и локальные инструкции; guards стоит усилить, settings changes всё ещё затрагивают несколько слоёв |

**ACCEPT WITH FIXES.** Переписывать архитектуру целиком оснований нет. До расширения интеграционной платформы необходимо закрыть обозначенные readiness gaps и проверить свежие build/runtime artifacts. Сам факт 218 passing tests не отменяет найденных ограничений.

**Можно ли уверенно строить Meeting Assistant несколько следующих лет, добавляя Whisper, live transcription, Jira, Knowledge Base, OCR и Meeting Memory?**

Да, как развиваемый Modular Monolith с постепенной эволюцией контрактов. Нет, если ожидать, что все эти функции уже укладываются в нынешний Plugin API v1 без изменений Core/SDK. Batch Whisper и новый LLM требуют главным образом adapters и settings/selection. Jira/KB/exporters требуют configuration, secure integration access, freshness и result identity. Live transcription требует отдельного live contract и изменений worker/Core lifecycle. OCR/Memory требуют scoped media/search/background-job возможностей. Эти изменения можно делать локально и последовательно; они не требуют сейчас микросервисов или универсального plugin framework.

Уверенность на несколько лет появится после устранения P1 и проверки первых реальных интеграционных сценариев с минимальными публичными контрактами. Аудит завершён без исправления реализации; дальнейшие изменения требуют отдельного задания.
