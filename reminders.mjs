import { randomBytes, createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
export function reminderMessage(kind, pet, course, slot, mark) {
  const drug = [course.name, course.dose].filter(Boolean).join(', ');
  if (kind === 'early') return `Скоро приём препарата · ${pet}\nНапоминаем, что приём назначен на ${slot}.\n${drug}`;
  if (kind === 'due') return `Напоминание о приёме · ${pet}\nПодошло время приёма на ${slot}.\n${drug}`;
  return `Приём отмечен · ${pet}\n${mark.actor} подтвердил(а) выполнение в ${mark.actualTime}.\nНазначение на ${slot} · ${drug}`;
}

export function startReminders({query, origin, complete, fail, background=true}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const username = process.env.TELEGRAM_BOT_USERNAME;
  const enabled = Boolean(token && /^[a-z0-9_]+$/i.test(username) && process.env.DATABASE_URL);
  const api = async (method, args) => {
    const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(args), signal:AbortSignal.timeout(8000)
    });
    const data = await response.json();
    if (!data.ok) throw Object.assign(new Error('Telegram Bot API'), { code:data.error_code, delay:data.parameters?.retry_after });
    return data.result;
  };

  async function settings(owner, action, input) {
    if (!enabled) throw fail(503,'Бот напоминаний пока не подключён.');
    if (action === 'link') {
      const ticket = randomBytes(24).toString('base64url');
      await query(`INSERT INTO mypet.bot_links(owner,ticket,expires) VALUES($1,$2,now()+interval '10 minutes')
        ON CONFLICT(owner) DO UPDATE SET ticket=excluded.ticket,expires=excluded.expires,candidate=NULL,candidate_name=NULL`,owner,digest(ticket));
      return {url:'https://t.me/'+username+'?start='+ticket};
    }
    if (action === 'confirm') {
      const rows = await query(`UPDATE mypet.bot_links SET chat=candidate,candidate=NULL,ticket=NULL,candidate_name=NULL
        WHERE owner=$1 AND candidate IS NOT NULL AND expires>now() RETURNING owner`,owner);
      if (!rows.length) throw fail(409,'Откройте свежую ссылку в Telegram.');
    }
    if (action === 'subscribe' || action === 'zone') {
      const [pet] = await query(`SELECT p.owner,z.zone FROM mypet.pets p LEFT JOIN mypet.bot_zones z ON z.pet=p.id
        WHERE p.id=$1 AND (p.owner=$2 OR EXISTS(SELECT 1 FROM mypet.pet_shares WHERE pet_id=p.id AND member=$2))`,input.pet,owner);
      if (!pet) throw fail(404,'Карточка недоступна.');
      if (input.on === true || action === 'zone') {
        if (action === 'zone' && pet.owner !== owner) throw fail(403,'Часовой пояс подтверждает владелец.');
        if (!pet.zone && pet.owner === owner) {
          const [zone] = await query('SELECT name FROM pg_timezone_names WHERE name=$1',input.zone);
          if (!zone) throw fail(400,'Проверьте часовой пояс.');
          await query('INSERT INTO mypet.bot_zones VALUES($1,$2) ON CONFLICT DO NOTHING',input.pet,zone.name);
        } else if (!pet.zone) throw fail(409,'Сначала владелец должен подтвердить часовой пояс в терапии.');
        if (action !== 'zone') {
        const [linked] = await query('SELECT chat FROM mypet.bot_links WHERE owner=$1 AND chat IS NOT NULL',owner);
        if (!linked) throw fail(409,'Подключите Telegram в профиле.');
        await query('INSERT INTO mypet.bot_subs VALUES($1,$2) ON CONFLICT DO NOTHING',input.pet,owner);
        }
      } else await query('DELETE FROM mypet.bot_subs WHERE pet=$1 AND owner=$2',input.pet,owner);
    }
    const [link] = await query('SELECT chat IS NOT NULL AS linked, CASE WHEN expires>now() THEN candidate_name END AS candidate FROM mypet.bot_links WHERE owner=$1',owner);
    const zones = await query(`SELECT z.pet,z.zone FROM mypet.bot_zones z JOIN mypet.pets p ON p.id=z.pet
      WHERE p.owner=$1 OR EXISTS(SELECT 1 FROM mypet.pet_shares a WHERE a.pet_id=p.id AND a.member=$1)`,owner);
    const subs = await query('SELECT pet FROM mypet.bot_subs WHERE owner=$1',owner);
    return {...link,zones:Object.fromEntries(zones.map(z=>[z.pet,z.zone])), subscriptions:subs.map(s=>s.pet)};
  }

  const context = `SELECT j.*,j.day::text AS date,r.chat,r.editable,r.zone,p.data->>'name' AS pet_name,
    p.data->'therapy'->j.course AS drug,p.data->'therapyMarks'->(j.course||'/'||j.day::text||'/'||j.slot) AS current_mark
    FROM mypet.bot_jobs j JOIN mypet.bot_recipients r USING(pet,owner) JOIN mypet.pets p ON p.id=j.pet`;
  async function deliver(id) {
    const [j] = await query(context+` WHERE j.id=$1 AND j.due<=now() AND now()<j.until_at AND
      ((j.kind='done' AND p.data->'therapyMarks'->(j.course||'/'||j.day::text||'/'||j.slot)=j.mark) OR
       (j.kind<>'done' AND p.data->'therapyMarks'->(j.course||'/'||j.day::text||'/'||j.slot)->>'actualTime' IS NULL
        AND EXISTS(SELECT 1 FROM mypet.bot_schedule s WHERE (s.pet,s.owner,s.course,s.day,s.slot,s.kind,s.due)=(j.pet,j.owner,j.course,j.day,j.slot,j.kind,j.due))))`,id);
    if (!j) return;
    const buttons = [[{text:'Открыть календарь',url:origin+'/?calendar='+j.date}]];
    if (j.editable && j.kind!=='done') buttons.unshift([{text:'Отметить выполненным',callback_data:'mark:'+id}]);
    try {
      const msg = await api('sendMessage',{chat_id:j.chat,text:reminderMessage(j.kind,j.pet_name,j.mark||j.drug,j.slot,j.mark),reply_markup:{inline_keyboard:buttons}});
      await query('UPDATE mypet.bot_jobs SET sent=true,message_id=$2 WHERE id=$1 AND due=$3',id,msg.message_id,j.due);
      if (j.kind==='done') {
        const previous=await query("SELECT message_id FROM mypet.bot_jobs WHERE owner=$1 AND pet=$2 AND course=$3 AND day=$4 AND slot=$5 AND kind<>'done' AND message_id IS NOT NULL",j.owner,j.pet,j.course,j.date,j.slot);
        for (const row of previous) await api('editMessageReplyMarkup',{chat_id:j.chat,message_id:Number(row.message_id),reply_markup:{inline_keyboard:buttons}}).catch(()=>{});
      }
    } catch (e) {
      if(e.code===403) await query('UPDATE mypet.bot_links SET chat=NULL WHERE chat=$1',j.chat);
      if(e.delay) await query("UPDATE mypet.bot_jobs SET retry=now()+$2*interval '1 second' WHERE id=$1",id,e.delay);
    }
  }
  async function deliveries() {
    await query(`INSERT INTO mypet.bot_jobs(pet,owner,course,day,slot,kind,due,until_at)
      SELECT * FROM mypet.bot_schedule ON CONFLICT DO NOTHING`);
    const rows = await query(`UPDATE mypet.bot_jobs SET retry=now()+interval '2 minutes' WHERE id IN
      (SELECT id FROM mypet.bot_jobs WHERE NOT sent AND due<=now() AND until_at>now() AND (retry IS NULL OR retry<=now())
       ORDER BY due LIMIT 5 FOR UPDATE SKIP LOCKED) RETURNING id`);
    for(const row of rows) await deliver(row.id);
    await query("DELETE FROM mypet.bot_jobs WHERE due<now()-interval '30 days' AND (sent OR until_at<now())");
  }
  let offset=0;
  async function updates() {
    for(const update of await api('getUpdates',{offset,allowed_updates:['message','callback_query']})) {
      const m=update.message, cb=update.callback_query;
      if(m?.chat.type==='private' && /^\/start [\w-]{32}$/.test(m.text||'')) {
        const rows=await query(`UPDATE mypet.bot_links SET candidate=$2,candidate_name=$3,ticket=NULL
          WHERE ticket=$1 AND expires>now() AND NOT EXISTS(SELECT 1 FROM mypet.bot_links other WHERE other.chat=$2 AND other.owner<>mypet.bot_links.owner)
          RETURNING owner`,digest(m.text.slice(7)),String(m.chat.id),m.from.first_name||'Telegram');
        await api('sendMessage',{chat_id:m.chat.id,text:rows.length?'Вернитесь в профиль My Pet и подтвердите подключение.':'Ссылка недоступна. Проверьте подключение в профиле My Pet.'});
      }
      if(cb && /^mark:\d+$/.test(cb.data||'')) {
        let text='Назначение недоступно.';
        const [j]=await query(context+` JOIN mypet.accounts a ON a.owner=j.owner WHERE j.id=$1 AND r.chat=$2 AND r.editable AND j.kind IN ('early','due')`,cb.data.slice(5),String(cb.from.id));
        if(j && j.current_mark?.actualTime) text='Уже отмечено в '+j.current_mark.actualTime;
        else if(j) {
          const [a]=await query('SELECT display_name FROM mypet.accounts WHERE owner=$1',j.owner);
          try {
            const mark=await complete({owner:j.owner,name:a.display_name},j.pet,j.course,{day:j.date,time:j.slot,actualTime:new Intl.DateTimeFormat('en-GB',{timeZone:j.zone,hour:'2-digit',minute:'2-digit'}).format(new Date())});
            text='Выполнено в '+mark.actualTime;
          } catch(e) { if(!e.status) throw e; }
        }
        await api('answerCallbackQuery',{callback_query_id:cb.id,text}).catch(()=>{});
      }
      offset=update.update_id+1;
    }
  }
  function loop(task,delay) {
    const run=async()=>{try{await task();}catch(e){console.error('Telegram reminders:',task.name,e.code||'unavailable');}finally{setTimeout(run,delay).unref();}};
    void run();
  }
  if(enabled && background){loop(updates,2500);loop(deliveries,5000);}
  return {enabled,settings,deliveries,updates};
}
