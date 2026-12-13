import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Client} from 'pg';
import {startReminders} from '../reminders.mjs';
const url=process.env.TEST_DATABASE_URL;
if (!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname)) throw Error('Use a local PostgreSQL test database');
const client=new Client({connectionString:url});
await client.connect();
const query=async(sql,...args)=>(await client.query(sql,args)).rows;
const calls=[];
const events=[];
process.env.DATABASE_URL=url;
process.env.TELEGRAM_BOT_TOKEN='fixture';
process.env.TELEGRAM_BOT_USERNAME='fixture_bot';
globalThis.fetch=async(url,options)=>{
  const method=url.split('/').pop(), args=JSON.parse(options.body);
  calls.push({method,...args});
  return Response.json({ok:true,result:method==='getUpdates'?events.splice(0):{message_id:calls.length}});
};
const bot=startReminders({query,origin:'https://example.test',fail:(status,msg)=>Object.assign(Error(msg),{status}),background:false});
try{
  await query('BEGIN');
  const pet=randomUUID(),course=randomUUID(),owner=randomUUID(),viewer=randomUUID();
  const [{day,time,early}]=await query("SELECT to_char(now() AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD') AS day,to_char(now() AT TIME ZONE 'Europe/Moscow','HH24:MI') AS time,to_char((now()+interval '15 min') AT TIME ZONE 'Europe/Moscow','HH24:MI') AS early");
  for (const [member, chat] of [[owner, 1234], [viewer, 5678]]) {
    const verifiedTelegram = member === owner;
    await query("INSERT INTO mypet.accounts(owner,directory_id,display_name,telegram_user_id) VALUES($1,$2,'Тест',$3)",
      member, randomUUID(), verifiedTelegram ? String(chat) : null);
    const link = await bot.settings(member, 'link');
    const ticket = new URL(link.url).searchParams.get('start');
    function startInChat(id) {
      events.push({ update_id: id, message: { text: '/start '+ticket, chat: { type: 'private', id }, from: { first_name: 'Тест' } } });
      return bot.updates();
    }
    const returnLinks = () => calls.filter(c => c.method === 'sendMessage' && c.reply_markup);
    const before = returnLinks().length;
    if (verifiedTelegram) {
      await startInChat(chat + 10);
      assert.equal(returnLinks().length, before);
      assert.equal((await bot.settings(member)).pending, true);
    }
    await startInChat(chat);
    if (!verifiedTelegram) {
      assert.equal(returnLinks().length, before);
      const pending = await bot.settings(member);
      assert.equal(pending.linked, false);
      assert.equal(pending.candidate, 'Тест');
      assert.equal((await bot.settings(member, 'confirm')).linked, true);
    }
    const message = returnLinks().at(-1);
    assert.equal(message.chat_id, String(chat));
    const button = message.reply_markup.inline_keyboard[0][0];
    assert.equal(button.text, 'Вернуться в личный кабинет');
    const code = new URLSearchParams(new URL(button.url).hash.slice(1)).get('telegramReturn');
    assert.equal(await bot.redeemReturn(code, 'another-account'), undefined);
    assert.equal((await bot.redeemReturn(code)).owner, member);
    assert.equal(await bot.redeemReturn(code), undefined);
  }
  calls.length = 0;
  await query('INSERT INTO mypet.pets(id,owner,data) VALUES($1,$2,$3)',pet,owner,JSON.stringify({name:'Пипи',therapy:{[course]:{name:'Препарат',dose:'1',startOn:'2020-01-01',times:[time,early]}}}));
  await query("INSERT INTO mypet.pet_shares(id,pet_id,member,shared_email) VALUES($1,$2,$3,'')",randomUUID(),pet,viewer);
  for (const member of [viewer, owner]) await bot.settings(member,'subscribe',{pet,on:true});
  assert.equal((await query('SELECT zone FROM mypet.bot_zones WHERE pet=$1', pet))[0].zone, 'Europe/Moscow');
  const [{ yesterday }] = await query("SELECT to_char((now() AT TIME ZONE 'Europe/Moscow')::date-1,'YYYY-MM-DD') AS yesterday");
  const markFor = slot => ({therapyId:course,day:yesterday,time:slot,actualTime:time,actor:'Анна',name:'Препарат',dose:'1'});
  const writeMarks = async slots => {
    const marks = Object.fromEntries(slots.map(slot => [[course,yesterday,slot].join('/'),markFor(slot)]));
    await query("UPDATE mypet.pets SET data=data||jsonb_build_object('therapyMarks',$2::jsonb) WHERE id=$1", pet, JSON.stringify(marks));
  };
  await writeMarks(['00:00']);
  await query(`UPDATE mypet.bot_jobs SET due=date_trunc('milliseconds',now())-interval '1 second'+interval '456 microseconds',
    retry=now()-interval '1 second' WHERE pet=$1 AND kind='done'`, pet);

  const sent=()=>calls.filter(c=>c.method==='sendMessage' && c.reply_markup);
  await bot.deliveries();
  assert.equal(sent().length,4);
  assert.equal(sent().filter(c=>c.text.startsWith('Скоро')).length,2);
  assert.equal(sent().filter(c=>c.reply_markup.inline_keyboard.length===2).length,2);
  await writeMarks(['00:00','01:00','02:00','03:00','04:00','05:00','06:00']);
  await query(`UPDATE mypet.bot_jobs SET due=date_trunc('milliseconds',now())-interval '1 second'+interval '456 microseconds'
    WHERE pet=$1 AND kind='done' AND NOT sent`, pet);
  for (let pass=0; pass<4; pass++) await bot.deliveries();
  await query("UPDATE mypet.bot_jobs SET retry=now()-interval '1 second' WHERE pet=$1", pet);
  await bot.deliveries();
  const confirmations = sent().filter(c => c.text.includes('Анна'));
  assert.equal(confirmations.length, 12);
  for (const chat of ['1234', '5678']) {
    assert.equal(confirmations.filter(c => c.chat_id === chat).length, 6);
  }
  assert.equal((await query("SELECT count(*)::int AS count FROM mypet.bot_jobs WHERE pet=$1 AND kind='done' AND message_id IS NOT NULL", pet))[0].count, 12);
  await query('DELETE FROM mypet.pet_shares WHERE pet_id=$1',pet);
  assert.equal((await bot.settings(viewer)).subscriptions.length,0);
  console.log('Telegram reminders: linking, subscriptions, early, due, confirmation, permissions and deduplication passed.');
} finally {await query('ROLLBACK');await client.end();}
