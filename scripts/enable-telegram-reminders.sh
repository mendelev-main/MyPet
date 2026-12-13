#!/usr/bin/env bash
# Run from a verified My Pet checkout on the VPS.
set -euo pipefail
umask 077
[[ $(id -u) == 0 ]]
repo=$(cd "$(dirname "$0")/.." && pwd)
release=$(git -c safe.directory="$repo" -C "$repo" rev-parse HEAD)
envfile=/opt/mypet/app.env
[[ $(stat -c '%u:%a' "$envfile") == '0:600' ]]
bash "$repo/scripts/migrate-vps-flyway.sh"
python3 - "$envfile" <<'PY'
import getpass,json,os,re,sys,tempfile,urllib.request
from pathlib import Path
path=Path(sys.argv[1])
lines=path.read_text().splitlines()
config=dict(line.split('=',1) for line in lines if '=' in line and not line.startswith('#'))
token=config.get('TELEGRAM_BOT_TOKEN') or getpass.getpass('Токен бота My Pet из BotFather (ввод скрыт): ')
if not re.fullmatch(r'[0-9]+:[A-Za-z0-9_-]+',token):
    sys.exit('Некорректный формат токена.')
def info(method):
    try:
        with urllib.request.urlopen('https://api.telegram.org/bot'+token+'/'+method,timeout=10) as response:
            return json.load(response)['result']
    except Exception:
        sys.exit('Telegram не подтвердил данные бота.')
bot=info('getMe')
if str(bot['id']) != config.get('TELEGRAM_CLIENT_ID'):
    sys.exit('Токен принадлежит другому боту. Нужен бот My Pet.')
if info('getWebhookInfo').get('url'):
    sys.exit('У бота есть активный webhook. Согласуйте подключение к существующему обработчику.')
with tempfile.NamedTemporaryFile('w',dir=path.parent,delete=False) as out:
    for line in lines:
        if line.partition('=')[0] not in ('TELEGRAM_BOT_TOKEN','TELEGRAM_BOT_USERNAME'):
            print(line,file=out)
    print('TELEGRAM_BOT_TOKEN='+token,'TELEGRAM_BOT_USERNAME='+bot['username'],sep='\n',file=out)
os.replace(out.name,path)
PY
bash /opt/mypet/scripts/deploy-vps.sh "$release"
