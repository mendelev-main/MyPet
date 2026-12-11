# Публикация My Pet

GitHub Actions запускает Harness при push. Успешная проверка push-коммита из `main` запускает выпуск на VPS, когда включена переменная `MYPET_DEPLOY_ENABLED=true`. Как и в M-POS Backend, workflow проверяет владельца, режим и SHA-256 установленного скрипта, передаёт точный SHA коммита по SSH, а затем проверяет публичный HTTPS. Сервис My Pet занимает отдельные ресурсы в `/opt/mypet` и слушает только `127.0.0.1:3011`.

## PostgreSQL на VPS

База `mypet` и роль `mypet_app` создаются отдельно в действующем экземпляре PostgreSQL 17. Скрипт [provision-vps-db.sh](../scripts/provision-vps-db.sh) проверяет отсутствие одноимённых объектов перед первым запуском, создаёт внутреннюю сеть `mypet-db` и добавляет PostgreSQL к ней с псевдонимом `mypet-postgres`. Порт базы наружу не публикуется. Исходящий HTTPS и локальный порт веб-контейнера используют отдельную сеть `mypet-egress`. Существующие базы и роли не меняются.

Прикладной пароль генерируется на VPS. Параметр `DATABASE_PRIVATE_DOCKER=true` разрешает прямое соединение только с `mypet_app@mypet-postgres/mypet` по внутренней сети. Для внешнего PostgreSQL приложение по-прежнему проверяет TLS и имя сервера.

## Однократная настройка VPS

1. Создайте `/opt/mypet` и checkout репозитория в `/opt/mypet/app`. Установите `scripts/deploy-vps.sh` в `/opt/mypet/scripts/deploy-vps.sh` с владельцем root и режимом `0755`. На сервере нужны Docker, Git, curl и flock.
2. Запустите скрипт подготовки базы с контейнером PostgreSQL и HTTPS-адресом приложения без пути. Он создаст `/opt/mypet/app.env` с владельцем root и режимом `0600`. Добавьте в этот файл `GOOGLE_CLIENT_ID` и `GOOGLE_CLIENT_SECRET`. Добавьте в Google Cloud точный URI `APP_ORIGIN/auth/google/callback`.
3. Направьте A-запись выбранного поддомена на VPS. Добавьте отдельный сайт в Caddy с директивой `reverse_proxy 127.0.0.1:3011`. Проверьте конфигурацию перед перезагрузкой Caddy.
4. Создайте отдельный SSH-ключ и пользователя развёртывания. Разрешите пользователю через sudo только root-owned скрипт My Pet. Скрипт принимает один полный SHA, сверяет его с `origin/main` и проверяет контейнер до переключения.
5. В GitHub Environment `production` сохраните секреты `VDS_HOST`, `VDS_PORT`, `VDS_USER`, `VDS_SSH_KEY`, `VDS_KNOWN_HOSTS`. Последний должен содержать проверенный публичный ключ SSH-сервера с портом. На уровне репозитория укажите `MYPET_APP_URL` и после готовности сервера выставьте `MYPET_DEPLOY_ENABLED=true`.
6. Первый выпуск можно запустить повтором успешного Harness для текущего коммита `main`. Проверьте успешный запуск **Deploy My Pet to VPS**, `/healthz` и вход через Google.

Для существующей базы примените [миграцию общего доступа](../db/migrations/001_shared_pets.sql) под владельцем базы до выпуска обновления. Проверка `/healthz` учитывает таблицы карточек, сессий, OAuth, аккаунтов и общего доступа. Деморежим доступен локально. После изменений скрипта развёртывания обновите его на VPS перед следующим выпуском.

## Проверки хранения

`npm run test:storage` проверяет SQLite. Для той же проверки PostgreSQL задайте `TEST_DATABASE_URL` временной локальной базы с применённой миграцией и прикладной ролью. GitHub Actions запускает оба сценария.

## Вход через Telegram

1. В [@BotFather](https://t.me/BotFather) откройте бота проекта, раздел **Login Widget**. В Allowed URLs добавьте URI `APP_ORIGIN/auth/telegram/callback`. Оставьте подпись RS256.
2. Через `sudoedit /opt/mypet/app.env` задайте `TELEGRAM_CLIENT_ID` и `TELEGRAM_CLIENT_SECRET` из Login Widget. Сохраните режим файла `0600`. Используйте секрет OpenID Connect из Login Widget, токен Bot API здесь не используется.
3. Перезапустите выпуск актуального коммита `main` в GitHub Actions или выполните штатный скрипт развёртывания My Pet с его полным SHA. Проверьте появление кнопки и успешный вход через Telegram.

Кнопка появляется при наличии обоих параметров. Вход запрашивает базовый профиль Telegram. Приложение хранит идентификатор с префиксом `telegram:`. Ранее созданная учётная запись Google сохраняется отдельно. [Документация Telegram Login](https://core.telegram.org/bots/telegram-login).

### Telegram Mini App

В настройках Mini App того же бота укажите URL сайта My Pet, например `https://mypet.185-66-71-96.sslip.io/`. Сервер берёт ID бота из `TELEGRAM_CLIENT_ID` и проверяет подпись запуска публичным ключом Telegram. Дополнительный секрет не требуется. Кнопка меню бота или Main Mini App передаёт подписанные данные запуска, которые позволяют создать аккаунт при первом открытии. Адрес `/mini-app` также включает разметку для WebView. Для профилей до V4, у которых ещё нет подтверждённого Telegram ID, выполните браузерный вход перед открытием Mini App. [Проверка данных запуска Telegram Mini Apps](https://core.telegram.org/bots/webapps#validating-data-for-third-party-use).
