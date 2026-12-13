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
  for(const [member,chat] of [[owner,1234],[viewer,5678]]){
    await query("INSERT INTO mypet.accounts(owner,directory_id) VALUES($1,$2)",member,randomUUID());
    const link=await bot.settings(member,'link');
    events.push({update_id:chat,message:{text:'/start '+new URL(link.url).searchParams.get('start'),chat:{type:'private',id:chat},from:{first_name:'Тест'}}});
    await bot.updates();
    assert.equal((await bot.settings(member,'confirm')).linked,true);
  }
  await query('INSERT INTO mypet.pets(id,owner,data) VALUES($1,$2,$3)',pet,owner,JSON.stringify({name:'Пипи',therapy:{[course]:{name:'Препарат',dose:'1',startOn:'2020-01-01',times:[time,early]}}}));
  await query("INSERT INTO mypet.pet_shares(id,pet_id,member,shared_email) VALUES($1,$2,$3,'')",randomUUID(),pet,viewer);
  for (const member of [viewer, owner]) await bot.settings(member,'subscribe',{pet,on:true});
  assert.equal((await query('SELECT zone FROM mypet.bot_zones WHERE pet=$1', pet))[0].zone, 'Europe/Moscow');
  const sent=()=>calls.filter(c=>c.method==='sendMessage' && c.reply_markup);
  await bot.deliveries();
  assert.equal(sent().length,4);
  assert.equal(sent().filter(c=>c.text.startsWith('Скоро')).length,2);
  assert.equal(sent().filter(c=>c.reply_markup.inline_keyboard.length===2).length,2);
  const mark={therapyId:course,day,time,actualTime:time,actor:'Анна',name:'Препарат',dose:'1'};
  await query("UPDATE mypet.pets SET data=data||jsonb_build_object('therapyMarks',$2::jsonb) WHERE id=$1",pet,JSON.stringify({[[course,day,time].join('/')]:mark}));
  await bot.deliveries(); await bot.deliveries();
  assert.equal(sent().filter(c=>c.text.includes('Анна')).length,2);
  await query('DELETE FROM mypet.pet_shares WHERE pet_id=$1',pet);
  assert.equal((await bot.settings(viewer)).subscriptions.length,0);
  console.log('Telegram reminders: linking, subscriptions, early, due, confirmation, permissions and deduplication passed.');
} finally {await query('ROLLBACK');await client.end();}
