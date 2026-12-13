# Миграции PostgreSQL

Для следующих изменений структуры базы My Pet используем Flyway. Текущие SQL-файлы подготовки базы и общего доступа описывают уже установленную схему PostgreSQL.

Перед первой миграцией проверьте снимок установленной схемы и наличие изменений общего доступа из `db/migrations/001_shared_pets.sql`, сделайте резервную копию и воспроизведите установку на тестовой базе. Зафиксируйте эту версию схемы как `1`. Для новой базы подготовьте проверенный файл `B1__initial_mypet_schema.sql`. Для существующей базы My Pet после сверки схемы выполните явный `flyway baseline` с `baselineVersion=1` и выключенным `baselineOnMigrate`. Таблица истории должна находиться в схеме `mypet` отдельной базы My Pet.

Последующие SQL-файлы размещайте в `db/flyway` с именами `V2__description.sql`, `V3__description.sql` и далее. Перед выпуском прогоняйте `validate` и `migrate` на тестовой базе и проверяйте повторный запуск. Flyway подключается отдельной ролью с правами на миграции в схеме `mypet`, приложение продолжает использовать свою роль. Перед первым релизом с новой схемой настройте и проверьте шаг миграции в выпуске. Версию Flyway закрепите в этом шаге.

[Flyway baseline](https://documentation.red-gate.com/flyway/reference/commands/baseline) · [Baseline migrations](https://documentation.red-gate.com/flyway/reference/tutorials/tutorial-baseline-migrations) · [Flyway validate](https://documentation.red-gate.com/flyway/reference/commands/validate)

## Первый выпуск с правами полного доступа

Файл `db/flyway/V2__pet_share_full_access.sql` добавляет флаг прав. Ранее выданные доступы получают значение 0. Для существующей установки на VPS из проверенной версии репозитория запустите `sudo bash scripts/migrate-vps-flyway.sh` до публикации версии приложения. Скрипт сохраняет закрытую резервную копию только базы `mypet`, фиксирует Flyway baseline 1 при первой установке, затем выполняет `migrate` и `validate` в отдельной Docker-сети My Pet. Harness проверяет ту же миграцию на тестовой PostgreSQL.

## Flyway V3 и поиск аккаунтов

`V3__account_search.sql` добавляет публичный для поиска идентификатор, отображаемое имя, ключ поиска имени и Telegram username. Имена существующих аккаунтов берутся из последних доступных сессий; следующий вход обновляет профиль. Существующие связи общего доступа сохраняются. Примените V3 штатным скриптом `scripts/migrate-vps-flyway.sh` до публикации версии приложения.

## Flyway V4 и Telegram Mini App

`V4__telegram_mini_app_identity.sql` добавляет уникальный Telegram ID для входа из Mini App. Существующий профиль получает ID при следующем успешном входе Telegram через браузер. Примените V4 штатным скриптом перед публикацией.

V5 создаёт привязки чатов, подписки, часовые пояса, очередь и триггер подтверждений в той же транзакции, что отметка. Для активации используйте scripts/enable-telegram-reminders.sh.
