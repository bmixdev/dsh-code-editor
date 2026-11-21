# Механика Tab в Cursor и её перенос в `@local/dsh-ide`

Разбор собран статически по установленному Cursor 3.23.23. Ничего не запускалось
и не подключалось к аккаунту: все выводы — чтение кода бандла. Смещения ниже —
позиции символов в файле, а не байты; они верны для этой сборки и служат
навигацией, а не стабильным ABI.

- Цель: `C:\Users\<user>\AppData\Local\Programs\<editor-sample>\resources\app\out\vs\workbench\workbench.desktop.main.js` (39 262 104 символа).
- `out\main.js` (2 734 232 символа) не содержит `StreamCpp`/`CppConfig`: вся
  логика Tab живёт в рендерере, в основном бандле воркбенча.
- Вспомогательные выгрузки регионов: `C:\Temp\cursor-scan\dump.mjs` (санитайзер
  + смещения по строкам).

## 1. Протокол

Определения protobuf лежат около смещения 15 248 490–15 266 000.

`aiserver.v1.AiService/StreamCpp` — server streaming, рядом `CppConfig` (unary),
`CppAppend`, `CppEditHistoryStatus`, `RefreshTabContext`. Синхронизация файла
идёт отдельно: `aiserver.v1.FileSyncService/FSUploadFile`, `FSSyncFile`.
Отдельный сервис `CmdKService` — это inline-чат, не Tab.

`StreamCppRequest` (важнейшие поля): `current_file`, `diff_history`,
`model_name`, `linter_errors`, `context_items`, `parameter_hints`,
`lsp_suggested_items`, `lsp_contexts`, `filesync_updates`, `workspace_id`,
`control_token` (0 UNSPECIFIED, 1 QUIET, 2 LOUD, 3 OP), `client_time`,
`time_since_request_start`, `time_at_request_send`, `client_timezone_offset`,
`supports_cpt`, `supports_crlf_cpt`, `code_results`.

`StreamCppResponse`: `text`, `suggestion_start_line`,
`suggestion_confidence`, `done_stream`, отладочные поля (5–10),
`range_to_replace` (11), `cursor_prediction_target` (12), `done_edit` (13),
`model_info` (14) с `is_fused_cursor_prediction_model` и `is_multidiff_model`,
`begin_edit` (15), `should_remove_leading_eol` (16), `binding_id` (17).

Наблюдение: сервер отдаёт **диапазон для замены и текст**, а не только
продолжение строки. Это и есть источник «умного Tab»: модель может переписать
хвост строки или несколько строк ниже курсора, а клиент сравнивает и красит
изменённые слова.

## 2. Триггер и дебаунс

Сервис `pn("cppTypeService")` около смещения 38 400 000:

- `getStream({uri, editor, position, model, abortController, generationUUID,
  modelValue, modelVersion, context, source})` собирает запрос и передаёт
  `controlToken` из конфига;
- перед запросом `await this.debouncer.shouldDebounce(uuid)`; реализация
  `shouldDebounce` — смещение 15 844 038: история пар `{requestId, startTime}`,
  ожидание остатка `clientDebounceDuration`, затем проверка, что следующий
  запрос не пришёл слишком рано;
- обрыв потока вешает `signal.addEventListener("abort", () => cancelCpp(uuid))`,
  то есть каждый запрос отменяем на сервере;
- `CppConfigResponse` (смещение ~16 698 000) отдаёт `above_radius`,
  `below_radius`, `merge_behavior {type, limit, radius}`, `is_on`,
  `is_ghost_text`, `heuristics`, `exclude_recently_viewed_files_patterns`,
  `global_debounce_duration_millis`, `client_debounce_duration_millis`,
  `recently_rejected_edit_thresholds {soft, hard}`,
  `include_unchanged_lines`, `allows_tab_chunks`,
  `tab_context_refresh_debounce_ms`.

Вывод: задержка, радиус контекста и набор проверок — серверные настройки,
которые Cursor кеширует. В нашем плагине они стали локальными настройками
(`debounceMs`, `aboveLines`, `belowLines`, `heuristics*`).

## 3. Планирование правки на клиенте

`handleStreamOutput` (район 38 400 000+):

- диапазон ответа `range_to_replace` разворачивается в **целые строки**:
  `{startLineNumber, startColumn: 1, endLineNumberInclusive,
  endColumn: model.getLineMaxColumn(endLine)}`;
- текст собирается одним из трёх путей: `kNS` (fused cursor prediction),
  `SNS` (обычная однострочная сборка), `CNS` (multidiff: возвращает
  `{rewriteRange, text, bindingId}` и требует `should_remove_leading_eol`, иначе
  бросает `Multidiff edits always should have set shouldRemoveLeadingEol.`);
- нормализация переводов строк: если диапазон начинается в `1:1` и текст
  начинается с EOL — EOL срезается; если в буфере CRLF и текст кончается `\r` —
  `\r` снимается;
- `nextAction` (после принятия) ведёт либо в `fusedCursorPrediction`
  (кросс-файл), либо в `nextEdit`;
- перед показом: `lastStartedRequestId !== requestId` → в кеш, а не на экран;
  `getCurrentSuggestion() !== undefined` → не перебивать видимую подсказку;
  `modelVersion` изменился → в кеш; тот же `modelVersion` — показывать.

## 4. «Пустая» подсказка

`Ega(model, range, suggestion, eol)` (смещение 38 359 687) — детектор no-op:

1. приводит переводы строк предложения к EOL документа;
2. считает завершающие пустые строки у обеих сторон (`Tga`);
3. заменяет завершающие переводы строк в предложении на `eol.repeat(blanks+1)`;
4. отдельный случай для последней строки ячейки notebook;
5. если у предложения на одну завершающую пустую строку больше — последняя
   строка отбрасывается;
6. сравнивает строки **с конца**; `isNoOp`, если совпали все строки обеих сторон.

`createUnseenSuggestion` (38 363 971) вызывает `Ega` и при no-op вообще не
создаёт подсказку. Мы перенесли это в `isNoOp` (`tab.js`) и применяем дважды:
чтобы подавить бессмысленный ответ и чтобы понять, что план пуст.

## 5. Проверки «плохих случаев»

`pn("cppBadHeuristics")` (38 361 071), `isValidCppCase({model, modelOutputText,
startingRange, notebookInfo, eol})` возвращает `{valid, isInvalidBecauseNoOp,
modelOutputText}`:

| Проверка | Условие отказа |
| --- | --- |
| размер файла | `model.getValueLength() >= 1e6` — проверки **не** применяются, ответ принимается как есть |
| no-op | `Ega(...).isNoOp` → `isInvalidBecauseNoOp: true` (клиент может показать только предсказание курсора) |
| только пробелы | `!cppShowWhitespaceOnlyChanges` и все добавленные/удалённые куски после `trim()` пусты |
| `DUPLICATING_LINE_AFTER_SUGGESTION` | в ответе ≥2 строк, последняя непустая и равна строке сразу после диапазона, и это не `}`/`]` |
| `REVERTING_USER_CHANGE` | кандидат совпадает с недавним состоянием документа (`IsRevertingToRecentModel`) |
| `OUTPUT_EXTENDS_BEYOND_RANGE_AND_IS_REPEATED` | каждая строка ответа равна соответствующей строке исходника от начала диапазона |
| `SUGGESTING_RECENTLY_REJECTED_EDIT` | кандидат попадает в пороги `softRejectThreshold`/`hardRejectThreshold` |
| `LOTS_OF_ADDED_TEXT` | объявлен в enum `G_t`, но в этой ветке не проверяется — вероятно, обрабатывается на сервере |

Перечисление `G_t`: 0 UNSPECIFIED, 1 LOTS_OF_ADDED_TEXT, 2
DUPLICATING_LINE_AFTER_SUGGESTION, 3 DUPLICATING_MULTIPLE_LINES_AFTER_SUGGESTION,
4 REVERTING_USER_CHANGE, 5 OUTPUT_EXTENDS_BEYOND_RANGE_AND_IS_REPEATED,
6 SUGGESTING_RECENTLY_REJECTED_EDIT.

## 6. Показ и принятие

- `displayCppSuggestion` (38 378 700 / 38 406 474) не показывает подсказку, если
  уже видна другая; `saveCurrentTextIntoSuggestion` перечитывает текст диапазона
  перед применением — защита от дрейфа буфера.
- Контекстный ключ `shouldAcceptTabContextKey` берётся из фактической привязки
  `Tab` (`Yxe`), а не из предположения: если пользователь переназначил Tab,
  подсказка не перехватывает клавишу.
- `acceptSuggestion(onlyAcceptFirstWord, …)` возвращает
  `{type: pO.NotAccepted | AcceptedWord | AcceptedAll}`; `pO` = `AcceptedWord=0,
  NotAccepted=1, AcceptedAll=2`. Условия отказа: нет редактора/модели, фокус не в
  тексте (разрешены `searchView`/`problemsView`), нет курсора.
- `makeChangesOnAcceptCppSuggestion` считает `wordDiff` между исходным текстом и
  заменой, применяет правку и обновляет зелёные подсветки; при приёме слова
  (`makeEditsForNextWordAccept`) подсказка остаётся видимой, помечается
  `suggestionIsCurrentlyHidden: true, hasBeenSeen: true`.
- `cleanupAfterAcceptSuggestion`: отменяет все запросы того же `requestId`,
  сбрасывает счётчик «очищенных» подсказок, скрывает ghost, логирует событие и
  запускает следующее действие (`nextActionId`): `fusedCursorPrediction` или
  `nextEdit`.
- `revertSuggestion(editor, {removeGreens})` откатывает принятое.

## 7. Что перенесено, а что нет

Перенесено (Host, `tab.js` + `index.js`):

| Cursor | У нас |
| --- | --- |
| `Ega` (no-op) | `isNoOp` |
| `range_to_replace` + нормализация EOL | `planEdit`: эхо-срез, вставка, замена хвоста/строк |
| `isValidCppCase` | `evaluateSuggestion` (`empty`, `no-op`, `whitespace-only`, `duplicate-line`, `extends-range`, `too-many-lines`, `recently-rejected`, `reverting-change`) |
| `shouldDebounce` | `scheduleGhost` + `debounceMs` |
| `shouldAcceptTabContextKey` | `dshIdeGhostVisible` (наша подсказка не перехватывает Tab без неё) |
| `pO` (слово/целиком) | `acceptWord` (`Ctrl+→`), `acceptGhost` (`Tab`) |
| `recentlyRejected` пороги | `rejections` в памяти клиента + `recentRejectThreshold`/`recentRejectWindowMs` |
| `IsRevertingToRecentModel` | `revertions`: клиент шлёт удалённые фрагменты |
| `CppConfigResponse`-настройки | 20 ключей в `prefs.js` и два раздела настроек |

Не перенесено и почему:

- нет серверного `/StreamCpp`: один ответ модели, поэтому `range_to_replace`
  вычисляется локально из ответа, а не приходит с сервера;
- нет потоковой сборки посимвольно (`SNS`/`kNS`/`FWp`) — ответ приходит целиком,
  стабильность даёт проверка версии модели и текста диапазона;
- нет `diff_history`, `filesync_updates`, `lsp_*`, `parameter_hints` — плагин
  видит один буфер и не имеет LSP;
- нет `nextEdit`/`fusedCursorPrediction` — после приёма подсказка по умолчанию не
  запрашивается: одна подсказка, дальше решение пользователя (`refetchAfterAccept`
  выключен; включение возвращает запрос сразу после Tab);
- нет зелёных подсветок изменённых слов: удаляемый хвост красится одной
  декорацией (`showRemovedDecorations`), вставка — ghost-текстом;
- нет `CppAppend`, статистики принятия и телеметрии.

## 8. Границы и что осталось неизвестным

- `LOTS_OF_ADDED_TEXT` в клиентской ветке не проверяется: неизвестно, есть ли
  проверка на сервере — у нас она реализована как `maxAddedLines`.
- Порядок показа `begin_edit`/`done_edit` (мультидиапазонные правки) разобран
  только по полям протокола; поведение на нескольких диапазонах не проверялось.
- Диапазоны смещений — по конкретной сборке 3.23.23; после обновления Cursor
  их нужно искать заново (`dump.mjs` и `find.mjs` из `C:\Temp\cursor-scan`).
- Всё это статическое чтение: утверждения о поведении сервера Cursor —
  вывод из полей и вызовов, а не наблюдение.

## 9. Как это настраивается

Все ключи лежат в `~/.dsh/code-editor.json` и доступны на странице настроек
(`Ctrl+,`): «Подсказки ИИ» — задержка, окна контекста, длина ответа, размер
файла, пауза после Esc, замена хвоста, приём по слову, повторный запрос,
комментарии, подсветка, причины; «Проверки подсказок» — пробельные правки, рост
ответа, память отказов, дубль строки, повтор диапазона, отмена правки. Причины
отказа видны в панели «Траектория» (`explainSuppressed`).

## 10. Задержка: почему первая версия молчала 20 секунд

Первая версия всегда ждала полный ответ и просила у модели «наименьший
объявленный» уровень рассуждений. Для `opencode-go / deepseek-v4.1-flash` это
означало: модель тратит весь бюджет на `reasoning`, не отдаёт ни одного
`text-delta`, и через 20 секунд в «Траектории» появляется «Модель не вернула
продолжение».

Дальше выяснилось две вещи, которые изменили решение.

**Ошибка приходит не исключением.** DSH завершает неудачный стрим чанком
`{"type":"finish","reason":{"kind":"error","failure":{"message":…,"code":…}}}`.
Плагин читал только `type:"error"` и брошенные исключения, поэтому отказ
`UNSUPPORTED_REASONING_EFFORT` выглядел как «модель ничего не ответила», без
повтора и без причины в панели. Теперь `reason.failure` разбирается: сообщение
попадает в `streamError`, код — в `finishReason`, а уровень, который маршрут не
принимает, откатывается на следующий.

**`off` принимают не все маршруты.** DSH проверяет уровень по
`thinkingLevelMap` модели; у `opencode-go / deepseek-v4.1-flash` и `glm-5.3`
там `off: null`, поэтому запрос с `off` отклоняется до сети. Провод
`thinking: {type: disabled}` поддерживает, но выбрать его через DSH нельзя.

Поэтому решает не уровень, а модель. Замеры с настоящей системной инструкцией
плагина (Python-файл из скриншота, `max_tokens: 900`, поток):

| Модель | Первый текст | Итог | Ответ |
| --- | --- | --- | --- |
| `glm-5.3-flash` | **705 мс** | 802 мс | `open('data.json', 'r', encoding='utf-8')` |
| `deepseek-v4.1-flash` | 3182 мс (717 симв. рассуждений) | 3284 мс | тот же |
| `qwen3.8-flash` | 11 132 мс (4685 симв. рассуждений) | 11 282 мс | тот же, но с лишней строкой |

Отсюда настройка по умолчанию: уровень рассуждений — «как у провайдера»
(пусто), а модель подсказок — быстрая flash-модель (`glm-5.3-flash`). Уровень
`off` остался в списке для маршрутов, которые его объявляют.

Ранний показ: как только пришёл первый `text-delta`, плагин собирает ещё
`flushAfterMs` (по умолчанию 250 мс) и отдаёт то, что успело прийти. Cursor тоже
рисует начало ответа, пока сервер продолжает стримить. Ожидание ограничено
`deadlineMs` (по умолчанию 6 с вместо 20), а повторная попытка запасной моделью
осталась только у явного `Ctrl+Space`: автоматическая подсказка не должна ждать
два ответа подряд.

Модель, которую показывает «Траектория», — это модель, которая реально
ответила: пустая настройка «модель» означает «как в сессии», и строка теперь
подписана «из сессии» или «запасная», а в подсказке строки видно, откуда взята
модель и с каким уровнем рассуждений она отвечала.

## 11. Что показал первый реальный запуск в редакторе

Две ошибки нашлись не в бандле Cursor, а в собственном порте, и обе видны на
скриншотах пользователя.

**Правило «строка заканчивается двоеточием — это английская проза».** Оно
досталось от `cleanLines` для ответов вида «Here is the code:». В коде так же
заканчивается любой блок на Python (`with open(…) as f:`), поэтому модель
возвращала две строки, а до курсора доходила только вторая. Теперь прозой
считается либо известная английская фраза, либо строка из трёх и более простых
слов без пунктуации: `with open("data.json") as f:` и `else:` остаются кодом, а
`This reads the file:` — по-прежнему проза.

**Ответ на пустое присваивание.** Для `f = ` модель отвечает целым оператором с
телом, выровненным по файлу. Вставка после `=` давала `f = with open(…)`. Теперь
`planEdit` видит пустую правую часть, блок из нескольких строк с двоеточием в
первой строке и заменяет строку целиком, снимая общий отступ ответа и возвращая
отступ самой строки. Обычное выражение (`const total = ` + `sum(1, 2)`) остаётся
вставкой, а ответ, уже выровненный по пустой строке, не получает отступ дважды.

**Системная инструкция — настройка.** Текст, с которым редактор обращается к
модели, лежит в `systemPrompt` (`prefs.js`), редактируется в разделе «Подсказки
ИИ» как многострочное поле и поддерживает подстановки `{{answerLines}}`,
`{{language}}`, `{{file}}`. Пустое поле означает стандартную инструкцию; её текст
приходит из Host в ответе `prefs` (`promptDefault`) и показывается плейсхолдером
поля, так что «вернуть как было» — это очистить поле.

## 12. Правки по всему файлу (то, чего не было в первом порте)

Первый порт умел только продолжать текст у курсора. Пользователь описал разницу с
Cursor так: «я могу написать `main(f)`, механизм читает весь файл, анализирует и
предлагает фантомные правки в нужных местах» (m01452). В Cursor это отдельный
серверный режим (`StreamNextCursorPrediction`, `begin_edit`/`done_edit` в
`StreamCppResponse`, поля 12 и 13–15) с собственным моделью-предиктором; порт
повторяет результат, а не протокол.

**Один запрос — два ответа.** При `multiEdit` Host отправляет файл целиком с
маркером `⟦КУРСОР⟧` (вместо окон `aboveLines`/`belowLines`) и добавляет к
системной инструкции требование ответить в формате:

```
INSERT:
<продолжение у курсора, может быть пустым>
EDITS:
[{"find":"<дословный фрагмент>","replace":"<новый текст>","why":"<причина>"}]
```

`edits.js` разбирает этот ответ терпимо: нет секции `EDITS:` — весь текст считается
продолжением (поведение прежней версии), битый JSON — правок нет, а не исключение.

**Почему `find`, а не смещения.** Модель плохо считает байты и хорошо цитирует код.
Фрагмент либо встречается в буфере ровно один раз, либо не встречается; во втором
случае правка отбрасывается. Отбрасываются также пересекающиеся правки, правки без
изменений и правки, накрывающие курсор: продолжение у курсора уже владеет этим
местом. `why` показывается подсказкой при наведении на подсветку.

**Почему такие запросы не обрезаются по `flushAfterMs`.** Ранний флеш экономит
секунды на обычном продолжении, но структурированный ответ обрывается посередине
JSON — в замере (`C:\Temp\tab-bench\e2e-edits.mjs`) это дало `EDITS:` с половиной
массива и ноль правок при видимом продолжении. При включённом `multiEdit` поток
дочитывается до `finish`, а бюджет токенов получает фиксированную надбавку 160.

**Что показал живой замер** (`glm-5.3-flash`, файл `temp/test.py`, курсор после
`f = ` и после `main(f)`): ответ `def main()` → `def main(f)` пришёл как правка
`{start: 14, end: 25, oldText: "def main():", newText: "def main(f):"}` за 1,8–2,0 с,
плюс продолжение `open("data.json", "r", encoding="utf-8")` у курсора. Модель
сформулировала причину сама: «main вызывается с аргументом f, но не принимает
параметров».

**Что не перенесено.** У Cursor правки приходят отдельным потоком предсказания
следующего курсора, с `binding_id` и зелёной подсветкой по мере набора; здесь это
один ответ модели, подсветка рисуется сразу целиком, а `nextActionId`/фьюз
предсказаний отсутствуют. Отдельной модели-предиктора у порта нет — файл читает та
же модель, что и продолжение.



