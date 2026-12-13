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

  const returnKey = code => 'telegram-return:' + digest(code);

  async function sendReturn(owner, chat) {
    const code = randomBytes(32).toString('base64url');
    await query('INSERT INTO mypet.oauth(state,verifier,expires) VALUES($1,$2,$3)',
      returnKey(code), 'return:' + owner + '/' + chat, Date.now() + 300_000);
    await api('sendMessage', {
      chat_id: chat, text: 'Telegram подключён. Можно вернуться в личный кабинет My Pet.',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: 'Вернуться в личный кабинет', url: origin + '/#telegramReturn=' + code }]] },
    });
  }

  async function redeemReturn(code, sessionOwner) {
    if (!enabled || typeof code !== 'string' || !/^[\w-]{43}$/.test(code)) return null;
    const [account] = await query(`DELETE FROM mypet.oauth o USING mypet.accounts a, mypet.bot_links l
      WHERE o.state=$1 AND o.expires>$2 AND a.owner=l.owner
      AND o.verifier='return:' || a.owner || '/' || l.chat
      AND ($3::text IS NULL OR a.owner=$3)
      RETURNING a.owner,a.display_name`, returnKey(code), Date.now(), sessionOwner ?? null);
    return account;
  }

  async function settings(owner, action, input) {
    if (!enabled) throw fail(503,'Бот напоминаний пока не подключён.');
    if (action === 'link') {
      const ticket = randomBytes(24).toString('base64url');
      await query(`INSERT INTO mypet.bot_links(owner,ticket,expires) VALUES($1,$2,now()+interval '10 minutes')
        ON CONFLICT(owner) DO UPDATE SET ticket=excluded.ticket,expires=excluded.expires,candidate=NULL,candidate_name=NULL`,owner,digest(ticket));
      return {url:'https://t.me/'+username+'?start='+ticket};
    }
    if (action === 'confirm') {
      const [link] = await query(`UPDATE mypet.bot_links SET chat=candidate,candidate=NULL,ticket=NULL,candidate_name=NULL
        WHERE owner=$1 AND candidate IS NOT NULL AND expires>now()
        AND NOT EXISTS(SELECT 1 FROM mypet.bot_links other WHERE other.chat=mypet.bot_links.candidate AND other.owner<>$1)
        RETURNING chat`, owner);
      if (!link) throw fail(409, 'Откройте свежую ссылку в Telegram.');
      try {
        await sendReturn(owner, link.chat);
      } catch {
        return { ...(await settings(owner)), returnFailed: true };
      }
    }
    if (action === 'subscribe') {
      const [pet] = await query(`SELECT p.id FROM mypet.pets p
        WHERE p.id=$1 AND (p.owner=$2 OR EXISTS(SELECT 1 FROM mypet.pet_shares WHERE pet_id=p.id AND member=$2))`, input.pet, owner);
      if (!pet) throw fail(404, 'Карточка недоступна.');
      if (input.on === true) {
        const [linked] = await query('SELECT chat FROM mypet.bot_links WHERE owner=$1 AND chat IS NOT NULL', owner);
        if (!linked) throw fail(409, 'Подключите Telegram в профиле.');
        await query(`WITH default_zone AS (
          INSERT INTO mypet.bot_zones(pet,zone) VALUES($1,'Europe/Moscow') ON CONFLICT DO NOTHING
        )
        INSERT INTO mypet.bot_subs(pet,owner) VALUES($1,$2) ON CONFLICT DO NOTHING`, pet.id, owner);
      } else {
        await query('DELETE FROM mypet.bot_subs WHERE pet=$1 AND owner=$2', pet.id, owner);
      }
    }
    const [link] = await query('SELECT chat IS NOT NULL AS linked, CASE WHEN expires>now() THEN candidate_name END AS candidate, (ticket IS NOT NULL AND expires>now()) AS pending FROM mypet.bot_links WHERE owner=$1',owner);
    const subs = await query('SELECT pet FROM mypet.bot_subs WHERE owner=$1',owner);
    return {...link,subscriptions:subs.map(s=>s.pet)};
  }

  const context = `SELECT j.*,j.day::text AS date,r.chat,r.editable,r.zone,p.data->>'name' AS pet_name,
    p.data->'therapy'->j.course AS drug,p.data->'therapyMarks'->(j.course||'/'||j.day::text||'/'||j.slot) AS current_mark
    FROM mypet.bot_jobs j JOIN mypet.bot_recipients r USING(pet,owner) JOIN mypet.pets p ON p.id=j.pet`;
  async function deliver({ id, lease }) {
    const [j] = await query(context+` WHERE j.id=$1 AND NOT j.sent AND j.retry=$2::timestamptz
      AND j.due<=now() AND now()<j.until_at AND
      ((j.kind='done' AND p.data->'therapyMarks'->(j.course||'/'||j.day::text||'/'||j.slot)=j.mark) OR
       (j.kind<>'done' AND p.data->'therapyMarks'->(j.course||'/'||j.day::text||'/'||j.slot)->>'actualTime' IS NULL
        AND EXISTS(SELECT 1 FROM mypet.bot_schedule s WHERE (s.pet,s.owner,s.course,s.day,s.slot,s.kind,s.due)=(j.pet,j.owner,j.course,j.day,j.slot,j.kind,j.due))))`, id, lease);
    if (!j) return;

    const buttons = [[{ text:'Открыть календарь', url:origin+'/?calendar='+j.date }]];
    if (j.editable && j.kind !== 'done') buttons.unshift([{ text:'Отметить выполненным', callback_data:'mark:'+id }]);
    // Close the job before sending. Telegram does not accept an idempotency key.
    const [reserved] = await query(`UPDATE mypet.bot_jobs SET sent=true
      WHERE id=$1 AND retry=$2::timestamptz AND NOT sent RETURNING id`, id, lease);
    if (!reserved) return;

    let message;
    try {
      message = await api('sendMessage', {
        chat_id:j.chat, text:reminderMessage(j.kind,j.pet_name,j.mark||j.drug,j.slot,j.mark),
        reply_markup:{ inline_keyboard:buttons },
      });
    } catch (error) {
      if (error.code === 403) {
        await query('UPDATE mypet.bot_links SET chat=NULL WHERE chat=$1', j.chat);
      } else if (error.code === 429) {
        // Telegram explicitly refused this send, so retrying is safe.
        await query(`UPDATE mypet.bot_jobs SET sent=false,retry=now()+$3*interval '1 second'
          WHERE id=$1 AND retry=$2::timestamptz`, id, lease, error.delay ?? 60);
      } else {
        console.error('Telegram send result unavailable', id, error.code || 'network');
      }
      return;
    }
    await query('UPDATE mypet.bot_jobs SET message_id=$3 WHERE id=$1 AND retry=$2::timestamptz', id, lease, message.message_id);
    if (j.kind === 'done') {
      const previous = await query(`SELECT message_id FROM mypet.bot_jobs
        WHERE owner=$1 AND pet=$2 AND course=$3 AND day=$4 AND slot=$5 AND kind<>'done' AND message_id IS NOT NULL`,
      j.owner,j.pet,j.course,j.date,j.slot);
      for (const row of previous) {
        await api('editMessageReplyMarkup',{ chat_id:j.chat,message_id:Number(row.message_id),reply_markup:{inline_keyboard:buttons} }).catch(()=>{});
      }
    }
  }

  let legacyJobsChecked = false;
  async function closeLegacyAttempts() {
    // The old worker sent these jobs but could not compare a JS Date to their full-precision due time.
    // The durable marker makes recovery safe across restarts without changing the queue schema.
    const closed = await query(`WITH repair AS (
      INSERT INTO mypet.oauth(state,verifier,expires)
      VALUES('maintenance:telegram-precision-v1','',9007199254740991) ON CONFLICT DO NOTHING RETURNING state
    )
    UPDATE mypet.bot_jobs SET sent=true
    WHERE EXISTS(SELECT 1 FROM repair) AND kind='done' AND NOT sent AND retry IS NOT NULL
      AND due<>date_trunc('milliseconds',due) RETURNING id`);
    if (closed.length) console.log('Closed legacy Telegram completion attempts:', closed.length);
    legacyJobsChecked = true;
  }

  async function deliveries() {
    if (!legacyJobsChecked) await closeLegacyAttempts();
    await query(`INSERT INTO mypet.bot_jobs(pet,owner,course,day,slot,kind,due,until_at)
      SELECT * FROM mypet.bot_schedule ON CONFLICT DO NOTHING`);
    const rows = await query(`UPDATE mypet.bot_jobs SET retry=now()+interval '2 minutes' WHERE id IN
      (SELECT id FROM mypet.bot_jobs WHERE NOT sent AND due<=now() AND until_at>now() AND (retry IS NULL OR retry<=now())
       ORDER BY due LIMIT 5 FOR UPDATE SKIP LOCKED) RETURNING id,retry::text AS lease`);
    for (const row of rows) await deliver(row);
    await query("DELETE FROM mypet.bot_jobs WHERE due<now()-interval '30 days' AND (sent OR until_at<now())");
  }
  let offset=0;
  async function updates() {
    for(const update of await api('getUpdates',{offset,allowed_updates:['message','callback_query']})) {
      const m=update.message, cb=update.callback_query;
      if(m?.chat.type==='private' && /^\/start [\w-]{32}$/.test(m.text||'')) {
        const chat = String(m.chat.id);
        const candidateName = m.from.username ? '@' + m.from.username : m.from.first_name || 'Telegram';
        const [link] = await query(`UPDATE mypet.bot_links l SET
          chat=CASE WHEN a.telegram_user_id=$2 THEN $2 ELSE l.chat END,
          candidate=CASE WHEN a.telegram_user_id IS NULL THEN $2 END,
          candidate_name=CASE WHEN a.telegram_user_id IS NULL THEN $3 END,
          ticket=NULL
          FROM mypet.accounts a WHERE a.owner=l.owner AND l.ticket=$1 AND l.expires>now()
          AND (a.telegram_user_id IS NULL OR a.telegram_user_id=$2)
          AND NOT EXISTS(SELECT 1 FROM mypet.bot_links other WHERE other.chat=$2 AND other.owner<>l.owner)
          RETURNING l.owner, a.telegram_user_id`, digest(m.text.slice(7)), chat, candidateName);
        if (link?.telegram_user_id) {
          await sendReturn(link.owner, chat);
        } else {
          await api('sendMessage', {
            chat_id: chat,
            text: link ? 'Вернитесь в профиль My Pet в исходном браузере и подтвердите подключение чата и вход.'
              : 'Ссылка недоступна. Начните подключение заново в профиле My Pet.',
          });
        }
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
  return {enabled,settings,deliveries,updates,redeemReturn};
}
