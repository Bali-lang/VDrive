# Проверка первоисточников для 0.2.4

Проверено 24 ноября 2026 года. Модельные тесты не подтверждают доставку
физического события с автомобиля владельца.

## Руль в актуальном RideTube

GitHub HEAD на момент проверки:
`eb0973bd8f6a3b90b52af4710b093e6afb1ca384`, RideTube 0.6.4.

- [Обработчик в main.js](https://github.com/JustAnotherPU/ridetube/blob/eb0973bd8f6a3b90b52af4710b093e6afb1ca384/apps/jap_ridetube/main.js#L528):
  приложение подписывается на instance `1` интерфейса
  `de.bmw.infotainment.controlelements.SteeringWheelPushButton`,
  поле `statusSearchSwitch1`. Значение находится в
  `operationPushButtonAudioAutomaticTuningSteeringWheel`.
- `1` и `SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS` означают предыдущий;
  `2` и `SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS` — следующий.
  `3` и `SIGNAL_UNBEFUELLT` игнорируются.
- Короткое нажатие применяется при отпускании либо смене направления.
  Значение, не обозначающее направление, завершает нажатие. Повтор того же
  направления ничего не делает. Удержание в RideTube переключает обработчик
  на перемотку; это отдельная часть его интерфейса.
- [Манифест](https://github.com/JustAnotherPU/ridetube/blob/eb0973bd8f6a3b90b52af4710b093e6afb1ca384/apps/jap_ridetube/app.json)
  запрашивает `statusSearchSwitch1: rs`, интерфейс опциональный.
- Этот блок обработчика совпадает с ранее изученным коммитом `d59e4c3`.
  RideTube использует прямое чтение руля; его комментарий сообщает, что на
  машине автора штатный плеер не получает перенаправленные нажатия.
  Это наблюдение автора, а не доказательство для любой прошивки.

В Я.Музыке сохраняются дополнительные проверки поколения воспроизведения и
владения аудиосоединением. Они не дают отложенному нажатию переключить трек
после смены источника. Неизвестный формат `statusRotarySteps` правого колёсика
нельзя считать проверенным управлением next/previous только по имени поля.

## Повторное открытие файла

[Audio.replay в актуальном ytd.js](https://github.com/JustAnotherPU/ridetube/blob/eb0973bd8f6a3b90b52af4710b093e6afb1ca384/native/jap-ridetube-d/ytd.js)
вызывает `playFile` на существующем соединении без предварительного ожидания
`PLAYER_STATE_STOP`. В 0.2.3 Я.Музыки ожидание STOP могло прервать перемотку
ещё до передачи нового фрагмента BMW. В 0.2.4 подтверждается именно открытие
фрагмента и продвижение его часов; одного положительного ACK недостаточно.

## Где находится настоящий SDK

[idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps)
описывает извлечение BMW `oap-sdk` из установленного пакета `x_call`.
Публичный [oap-sdk/index.js в bmw-test-apps](https://github.com/aurelmarius/bmw-test-apps/blob/main/oap-sdk/index.js)
при проверке содержал только `module.exports = {};`, то есть заглушку сборки.

[MediaProbe](https://github.com/aurelmarius/bmw-test-apps/tree/main/native/aurelm-mediaprobe)
перечисляет `statusSearchSwitch1`, `statusRotarySteps`, `statusRotaryPress`.
Наличие названия поля или его номера не задаёт формат значений на конкретной
MGU. Для оставшейся аппаратной проверки нужен каталог и события этой MGU.
