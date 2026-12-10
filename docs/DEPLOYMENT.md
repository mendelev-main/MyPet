# Публикация My Pet

GitHub Actions запускает Harness при push. Успешная проверка push-коммита из `main` запускает выпуск на VPS, когда включена переменная `MYPET_DEPLOY_ENABLED=true`. Как и в M-POS Backend, workflow проверяет владельца, режим и SHA-256 установленного скрипта, передаёт точный SHA коммита по SSH, а затем проверяет публичный HTTPS. Сервис My Pet занимает отдельные ресурсы в `/opt/mypet` и слушает только `127.0.0.1:3011`.

## Supabase

Миграция [mypet_server_schema](../supabase/migrations/20261210115253_mypet_server_schema.sql) создаёт закрытую схему для карточек, фото, сессий и OAuth. На новом проекте примените миграцию через Supabase. В выделенном проекте **My Pet** она уже записана как `20261210115253`.

Настройте вход прикладной роли `mypet_app` с отдельным случайным паролем. Храните строку подключения в `/opt/mypet/app.env`. Для сети IPv4 используйте точный session pooler из окна Connect в Supabase и замените пользователя на `mypet_app.<project-ref>`. Сохраните публичный CA Supabase как `/opt/mypet/supabase-ca.crt` с владельцем root и режимом `0644`. Скрипт монтирует его только для чтения. Добавьте к `DATABASE_URL` параметр `sslrootcert=/etc/ssl/mypet-supabase-ca.crt`, чтобы проверять имя и подпись сертификата. Роль приложения имеет доступ только к объектам My Pet. Схема `mypet` не должна добавляться в список Exposed schemas.

## Однократная настройка VPS

1. Создайте `/opt/mypet` и checkout репозитория в `/opt/mypet/app`. Установите `scripts/deploy-vps.sh` в `/opt/mypet/scripts/deploy-vps.sh` с владельцем root и режимом `0755`. На сервере нужны Docker, Git, curl и flock.
2. Создайте `/opt/mypet/app.env` с владельцем root и режимом `0600`. Установите `APP_ORIGIN` равным HTTPS-адресу приложения без пути, добавьте `DATABASE_URL`, `GOOGLE_CLIENT_ID` и `GOOGLE_CLIENT_SECRET`. Добавьте в Google Cloud точный URI `APP_ORIGIN/auth/google/callback`.
3. Направьте A-запись выбранного поддомена на VPS. Добавьте отдельный сайт в Caddy с директивой `reverse_proxy 127.0.0.1:3011`. Проверьте конфигурацию перед перезагрузкой Caddy.
4. Создайте отдельный SSH-ключ и пользователя развёртывания. Разрешите пользователю через sudo только root-owned скрипт My Pet. Скрипт принимает один полный SHA, сверяет его с `origin/main` и проверяет контейнер до переключения.
5. В GitHub Environment `production` сохраните секреты `VDS_HOST`, `VDS_PORT`, `VDS_USER`, `VDS_SSH_KEY`, `VDS_KNOWN_HOSTS`. Последний должен содержать проверенный публичный ключ SSH-сервера с портом. На уровне репозитория укажите `MYPET_APP_URL` и после готовности сервера выставьте `MYPET_DEPLOY_ENABLED=true`.
6. Первый выпуск можно запустить повтором успешного Harness для текущего коммита `main`. Проверьте успешный запуск **Deploy My Pet to VPS**, `/healthz` и вход через Google.

Проверка `/healthz` возвращает 200 только при доступе к трём таблицам My Pet. Деморежим доступен локально. После изменений скрипта развёртывания обновите его на VPS перед следующим выпуском.

## Проверки хранения

`npm run test:storage` проверяет SQLite. Для той же проверки PostgreSQL задайте `TEST_DATABASE_URL` временной локальной базы с применённой миграцией и прикладной ролью. GitHub Actions запускает оба сценария.
