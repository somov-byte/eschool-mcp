import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dayLength, diary, pickChild, periods } from './diary.js';
import { planner } from './planner.js';
import { chat } from './chat.js';
import { Problem, requireThat } from './roles.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const retention = 30*dayLength;
const defaultDir = join(homedir(),'.eschool-mcp');
const failure=()=>new Problem('HISTORY','История занята или недоступна. Закройте другие процессы, проверьте doctor и права на каталог.');
function locked(dir,fn) {
  const lock=join(dir,'history.lock');
  try {
    mkdirSync(dir,{recursive:true,mode:0o700});
    mkdirSync(lock,{mode:0o700});
    try { return fn(join(dir,'history.bin')); }
    finally { rmdirSync(lock); }
  } catch(err) { throw err instanceof Problem ? err : failure(); }
}
function remove(path) {
  try { unlinkSync(path); } catch(err) { if(err.code!=='ENOENT') throw err; }
}
export function clearHistory(dir=defaultDir) {
  locked(dir,path=>remove(path));
}
function read(path,key) {
  let data;
  try { data=readFileSync(path); } catch(err) {
    if (err.code==='ENOENT') return {};
    throw err;
  }
  const decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
  decipher.setAuthTag(data.subarray(12,28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8'));
}
function save(path,key,value) {
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  const bytes=Buffer.concat([cipher.update(JSON.stringify(value)),cipher.final()]);
  const temp=path+'.'+randomUUID();
  try {
    writeFileSync(temp,Buffer.concat([nonce,cipher.getAuthTag(),bytes]),{flag:'wx',mode:0o600});
    renameSync(temp,path);
  } finally { remove(temp); }
}

export function historyStore(secret,dir=defaultDir,clock=Date.now) {
  const key=Buffer.from(secret,'base64');
  return (scope,snapshot,started) => locked(dir,path=>{
    const now=clock(), cutoff=now-retention;
    const db=read(path,key);
    for (const [k,v] of Object.entries(db)) {
      if (v.updated<cutoff) delete db[k];
      else v.log=v.log.filter(item=>item.at>=cutoff);
    }
    const k=hash(scope);
    const previous=db[k];
    if (!snapshot) {
      save(path,key,db);
      return {lastCheck:previous?.updated ?? null,events:previous?.log ?? []};
    }
    requireThat(!previous || previous.updated<=started,'STALE','За время запроса уже появилась более свежая сводка.');
    const events=previous ? diff(previous.snapshot,snapshot) : [];
    const log=previous?.log ?? [];
    if (events.length) log.unshift({at:now,events:events.slice(0,150),total:events.length});
    db[k]={snapshot,updated:now,log:log.slice(0,30)};
    save(path,key,db);
    return {baseline:!previous,since:previous?.updated ?? null,checked:now,events:events.slice(0,150),total:events.length};
  });
}

export function snapshotOf(marks,report,threads) {
  const items={};
  for (const m of marks) {
    const k=hash(['mark',m.unit,m.date,m.lesson,m.part,m.type,m.id]);
    const row=items[k] ??= {kind:'mark',subject:m.subject,date:m.date,type:m.type,values:[]};
    row.values.push({value:m.value,max:m.max,scale:m.scale,weight:m.weight});
    row.values.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  for (const l of report.lessons) {
    const id=l.id ?? [l.date,l.lesson,l.subject];
    const slot=hash(['lesson',id]);
    requireThat(!items[slot],'HISTORY','Не удалось различить уроки с одним номером.');
    items[slot]={kind:'lesson',date:l.date,lesson:l.lesson,subject:l.subject,room:l.room,start:l.start,
      teachersHash:hash(l.teachers ?? []),testHash:hash(l.tests ?? [])};
    if (l.tasks.length || l.files.length) items[hash(['task',id])]={kind:'task',date:l.date,subject:l.subject,
      count:l.tasks.length,contentHash:hash([l.tasks,l.files])};
  }
  for (const t of threads ?? []) items[hash(['thread',t.threadId])]={
    kind:'thread',threadId:t.threadId,last:t.latest ?? t.last,unread:t.unread};
  return {from:report.from,to:report.to,withInbox:Boolean(threads),items};
}
function visible(item) {
  if (!item) return null;
  return Object.fromEntries(Object.entries(item).filter(([k])=>!k.endsWith('Hash')));
}
function diff(old,next) {
  const result=[];
  for (const key of new Set([...Object.keys(old.items),...Object.keys(next.items)])) {
    const a=old.items[key], b=next.items[key], row=a??b;
    if (row.kind==='thread' && (!old.withInbox || !next.withInbox || !b)) continue;
    if (['task','lesson'].includes(row.kind) && !(a && b)) {
      const other=a?next:old;
      if (row.date<other.from || row.date>other.to) continue;
    }
    if (JSON.stringify(a)!==JSON.stringify(b)) {
      result.push({change:!a?'appeared':!b?'missing':'changed',kind:row.kind,
        fields:a && b ? Object.keys(b).filter(k=>JSON.stringify(a[k])!==JSON.stringify(b[k])).map(k=>k.replace(/Hash$/,'')) : [],
        before:visible(a),after:visible(b)});
    }
  }
  return result;
}
export async function history(tool,args,identity,query,session) {
  const started=Date.now();
  const child=pickChild(identity,args);
  const scope=[identity.person,identity.active.id,child.person,child.userId,child.groupId,args.periodId];
  const {userId,groupId,periodId}=args;
  if (tool==='change_log') {
    requireThat((await periods(query,groupId)).some(p=>p.periodId===periodId),'PERIOD','Выберите актуальный период.');
    await session.verifySender(identity);
    const {lastCheck,events}=session.history(scope);
    return {lastCheck,events:events.slice(0,args.limit),available:events.length};
  }
  const period=await diary('raw',{userId,groupId,periodId},identity,query);
  const report=await planner('study_plan',args,identity,query);
  const threads=args.includeInbox ? (await chat('threads',{limit:30},identity,query)).items : null;
  await session.verifySender(identity);
  const result=session.history(scope,snapshotOf(period.marks,report,threads),started);
  return {...result,period:period.period,from:args.from,to:args.to,
    note:'Сравнение с предыдущим успешным changes. Отметки за весь период, уроки на пересечении дат, до 30 диалогов всей роли. Исчезновение из выборки не доказывает удаление.'};
}
