import test from 'node:test';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {historyStore,clearHistory,snapshotOf} from '../src/history.js';
import {compare} from '../src/analysis.js';
import {openVault} from '../src/vault.js';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/mcp.js';
import { grades } from '../src/diary.js';

const parent = { userId:11,orgId:21,orgName:'Школа А',posTypeCode:'P' };
const other = { ...parent, userId:12,orgId:22,orgName:'Школа Б' };
const teacher = { ...parent, userId:13,posTypeCode:'T' };
const director = { ...parent, userId:14,posTypeCode:'D' };
const pupil = { ...parent, userId:15,posTypeCode:'S' };
const student = {userId:31,groupId:41};
const term = {...student,periodId:51};
const dates = {from:'2026-01-12',to:'2026-01-18'};
const proposal = {threadId:61,text:'Текст <тест> & ещё'};
const info = {name:'fixture',version:'1'};

function fixture() {
  return {
    person:1, role:parent, positions:[parent,other,teacher,director,pupil],
    record:{username:'fixture',password:'dummy-value',person:1,generation:'first'},
    calls:[], logins:0, deliveries:0, mode:1,
    state() {
      return { authenticated:true, profile:{firstName:'Тест',lastName:'Пример'},user:{
        prsId:this.person, userId:this.role.userId, positions:this.positions,
        currentPosition:{...this.role, myChildren:[{fio:'Пример',prsId:91,userData:[{...student,yearState:'CURR'}]}]},
      }};
    },
    async request(url,options) {
      const parsed = new URL(url);
      const path = parsed.pathname.slice('/ec-server'.length);
      this.calls.push({path,query:parsed.searchParams,method:options.method});
      if (parsed.origin !== 'https://app.eschool.center' || options.redirect !== 'error') throw Error();
      if (path === '/login') {
        this.logins++;
        if (options.headers.Cookie) throw Error();
        if (this.reject) return Response.json(this.reject,{status:400});
        this.role = parent;
        return new Response('',{headers:{'Set-Cookie':'JSESSIONID=fixture'+this.logins+'; HttpOnly'}});
      }
      if (this.failure === path || this.failure === 'all') {
        if (!this.repeat) this.failure = null;
        return this.anonymous ? Response.json({authenticated:false}) : new Response('',{status:this.status ?? 401});
      }
      if (options.headers.Cookie !== 'JSESSIONID=fixture'+this.logins) throw Error();
      if (path.startsWith('/setUser/')) {
        this.role = this.positions.find(p => p.userId === Number(path.split('/').at(-1)));
        if (this.ignoreSwitch) this.role = parent;
        if (this.replaceOwner) this.person++;
        return Response.json(this.state());
      }
      if (path === '/chat/sendNew') {
        this.deliveries++;
        this.body = Object.fromEntries(options.body);
        if (this.drop) throw Error('dummy-value');
        return Response.json({msgId:71});
      }
      if (this.mock?.[path]) {
        const response=this.mock[path](parsed,options);
        return response instanceof Response ? response : Response.json(response);
      }
      return Response.json({
        '/state':this.state(),
        '/chat/thread':{threadId:61,dlgType:2,subject:'Обсуждение',isAllowReplay:this.mode,senderId:62},
        '/chat/threads':[{threadId:61,dlgType:1,senderFio:'Контакт',msgNum:72,msgPreview:'hidden'}],
        '/chat/messages':[{msgId:71,msg:'Задача',senderFio:'Автор',msgNum:72,privateInfo:'hidden'},
          {msgId:70,msg:'Ваш пароль: hidden',msgNum:71}],
        '/dict/periods/0':{items:[{id:51,name:'Период',date1:dates.from,date2:dates.to}]},
        '/student/getDiaryUnits/':{result:[{unitId:81,unitName:'Музыка',totalMark:'hidden'}]},
        '/student/getDiaryPeriod_':[{unitId:81,startDt:dates.from,part:[{mrkWt:2,mark:[{markValue:'4'}]},
          {mrkWt:1,mark:[{markValue:'1'},{markValue:'2',crUseId:9},{markValue:'!'}]}]}],
        '/student/getPrsDiary':{lesson:[{date:dates.from,unit:{name:'Музыка'},part:[
          {cat:'DZ',hasTask:true,variant:[{text:'Гаммы'}]},
          {cat:'DZ',hasTask:true,viewLimitDt:'2100-01-01',variant:[{text:'hidden'}]},
          {cat:'TEST',hasTask:true,variant:[{text:'hidden'}]}]}]},
        '/lesson/schedule':[{lessonDt:dates.from,lessonNum:1,unitName:'Музыка',groupName:'Группа',teacherId:13},
          {lessonDt:dates.from,lessonNum:1,unitName:'Другой',teacherId:17}],
      }[path]);
    },
  };
}

async function connect(t, db=fixture(), forms=true, options={}) {
  const vault = { read:() => ({...db.record}),select:(generation,id) => {
    assert.equal(generation,db.record.generation); db.record.selected=id;
  }};
  const server = createServer(vault,{...options,interval:0,fetchImpl:db.request.bind(db)});
  const client = new Client(info,{capabilities:forms ? {elicitation:{form:{}}} : {}});
  if (forms) client.setRequestHandler(ElicitRequestSchema, async r => {
    db.preview = r.params.message;
    db.onConfirm?.();
    return {action:'accept',content:{send:db.consent === true}};
  });
  const [a,b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(()=>client.close());
  const call = async (name,args={}) => {
    const result = await client.callTool({name,arguments:args});
    const text = result.content[0].text;
    assert.doesNotMatch(text,/dummy-value|JSESSIONID|hidden/);
    return JSON.parse(text);
  };
  const choose = async index => {
    const roleId = (await call('roles')).roles[index].roleId;
    const selected = await call('switch_role',{roleId});
    assert.equal(selected.current,roleId);
    return selected;
  };
  return {db,call,choose,client};
}

test('stdio discovery from another cwd without credentials or network',async t=>{
  const c = new Client(info);
  await c.connect(new StdioClientTransport({command:process.execPath,
    args:[fileURLToPath(new URL('../src/cli.js',import.meta.url)),'serve'],cwd:fileURLToPath(new URL('.',import.meta.url))}));
  t.after(()=>c.close());
  const {tools}=await c.listTools();
  assert.ok(tools.some(v=>v.name==='compare_periods'));
  assert.ok(!tools.some(v=>['send_message','create_dialog'].includes(v.name)));
  assert.ok((await c.callTool({name:'roles',arguments:{url:'invalid'}})).isError);
});

test('only assigned profiles, explicit selection, persistent across restart and 401',async t=>{
  const {db,call,choose}=await connect(t);
  db.positions.push({...teacher,userId:90,isDeleted:true});
  assert.equal((await call('roles')).roles.length,5);
  assert.equal((await call('students')).code,'ROLE');
  assert.equal((await call('switch_role',{roleId:'0'.repeat(24)})).code,'ROLE');
  assert.equal(db.calls.filter(r=>r.method==='PUT').length,0);
  const selected=await choose(1);
  assert.equal(selected.selected,db.record.selected);
  const restarted=await connect(t,db);
  assert.equal((await restarted.call('roles')).current,selected.selected);
  db.failure='/dict/periods/0';
  assert.equal((await restarted.call('periods',student))[0].periodId,51);
  assert.equal(db.role.userId,12);
  assert.equal(db.logins,3);
  assert.equal(db.calls.filter(r=>r.path==='/setUser/12').length,3);
});

test('revoked or unconfirmed role never grants access',async t=>{
  const {db,call,choose}=await connect(t);
  const chosen=await choose(1);
  db.positions.splice(1,1);
  db.failure='/state';
  assert.equal((await call('students')).code,'ROLE');
  assert.equal((await call('roles')).selected,null);
  db.positions.push(other);
  db.ignoreSwitch=true;
  assert.equal((await call('switch_role',{roleId:chosen.current})).code,'ROLE');
});

test('different person cannot take over session',async t=>{
  const {db,call,choose}=await connect(t);
  await choose(0);
  db.replaceOwner=true;
  const {roles}=await call('roles');
  assert.equal((await call('switch_role',{roleId:roles[1].roleId})).code,'ACCOUNT');
  assert.equal((await call('threads')).code,'ACCOUNT');
});

test('children, period boundaries, marks and statistics',async t=>{
  const {call,choose}=await connect(t);
  await choose(0);
  assert.equal((await call('students'))[0].userId,31);
  assert.equal((await call('periods',{...student,userId:32})).code,'CHILD');
  assert.equal((await call('marks',{...term,periodId:52})).code,'PERIOD');
  assert.equal((await call('marks',{...term,from:'2025-01-01'})).code,'DATE');
  const report=await call('statistics',term);
  assert.equal(report.subjects[0].simpleMean,2.5);
  assert.equal(report.subjects[0].weightedMean,3);
  assert.equal((await call('marks',term)).marks.length,3);
});

test('final marks across periods: teacher mark, suggestion and average, per subject',async t=>{
  const {db,call,choose}=await connect(t);
  db.mock={
    '/dict/periods/0':()=>({items:[{id:51,name:'1 четверть',date1:'2026-09-01',date2:'2026-10-27'},
      {id:52,name:'2 четверть',date1:'2026-11-05',date2:'2026-12-26'}]}),
    '/student/getDiaryUnits/':url=>({result:url.searchParams.get('eiId')==='51'
      ? [{unitId:81,unitName:'Музыка',totalMark:4,sugTotalMark:'4',overMark:4.2},{unitId:82,unitName:'Беседы'}]
      : [{unitId:81,unitName:'Музыка',totalMark:'5',sugTotalMark:'4',overMark:'4.456'},{unitId:83,unitName:'Труд',totalMark:'зч'}]}),
  };
  await choose(0);
  const report=await call('final_marks',{...student,periodIds:[51,52]});
  assert.deepEqual(report.periods.map(p=>p.name),['1 четверть','2 четверть']);
  assert.deepEqual(report.subjects.find(s=>s.subject==='Музыка').periods,
    [{periodId:51,final:'4',suggested:'4',average:4.2},{periodId:52,final:'5',suggested:'4',average:4.46}]);
  assert.equal(report.subjects.find(s=>s.subject==='Труд').periods[0].final,'зч');
  assert.ok(!report.subjects.some(s=>s.subject==='Беседы'));
  assert.equal((await call('final_marks',{...student,periodIds:[51,53]})).code,'PERIOD');
  assert.equal((await call('final_marks',{...student,periodIds:[]})).code,'ARGS');
});

test('mixed scales not averaged, zero and nonnumeric included in counts',()=>{
  const result=grades([{unitId:1,unitName:'Тест'}],[{unitId:1,startDt:dates.from,part:[
    {maxpoint:10,mark:[{markValue:0}]},{maxpoint:5,mark:[{markValue:4}]}]}],dates,false);
  assert.equal(result.subjects[0].simpleMean,null);
  assert.equal(result.subjects[0].counts['0/10'],1);
});

test('parent and student schedule scope; timed tasks withheld',async t=>{
  const {db,call,choose}=await connect(t);
  await choose(0);
  assert.equal((await call('homework',{...dates,...student}))[0].assignments[0].text,'Гаммы');
  assert.equal(db.calls.at(-1).query.get('prsId'),'91');
  await choose(4);
  assert.equal((await call('schedule',{...dates,...student})).code,'SELF');
  assert.equal((await call('schedule',dates))[0].subject,'Музыка');
  assert.equal(db.calls.at(-1).query.get('prsId'),'1');
  assert.equal((await call('messages',{threadId:61})).code,'DENIED');
});

test('separate staff operations, no arbitrary selector or school-wide details',async t=>{
  const {db,call,choose}=await connect(t);
  await choose(2);
  assert.equal((await call('students')).code,'DENIED');
  assert.equal((await call('my_lessons',{...dates,userId:99})).code,'ARGS');
  assert.equal((await call('my_lessons',dates)).length,1);
  assert.equal(db.calls.at(-1).query.get('userId'),'13');
  await choose(3);
  assert.equal((await call('my_lessons',dates)).code,'DENIED');
  assert.deepEqual(await call('school_day',{date:dates.from}),{date:dates.from,scheduleEntriesByLessonNumber:{1:2}});
});

test('auth failures stop attempts; 403 not retried',async t=>{
  const {db,call}=await connect(t);
  db.reject={code:'MFA_REQUIRED'};
  assert.equal((await call('roles')).code,'LOGIN');
  assert.equal((await call('roles')).code,'LOGIN');
  assert.equal(db.logins,1);
  db.reject=null;
  assert.ok((await call('resume_login')).roles.length);
  db.failure='/state';db.status=403;
  assert.equal((await call('roles')).code,'ACCESS');
  assert.equal(db.logins,2);
});

test('anonymous state triggers only one retry, queue serializes parallel reads',async t=>{
  const {db,call,choose}=await connect(t);
  await choose(0);
  db.failure='/state';db.anonymous=true;
  await Promise.all([call('students'),call('threads')]);
  assert.equal(db.logins,2);
  db.failure='/state';db.repeat=true;
  assert.equal((await call('roles')).code,'LOGIN');
  assert.equal(db.logins,3);
});

test('draft is bound to sender and invalidated even when switching back',async t=>{
  const {call,choose,db}=await connect(t);
  await choose(0);
  const {draftId,sender}=await call('prepare_message',proposal);
  assert.equal(sender.name,'Пример Тест');
  assert.equal(sender.school,'Школа А');
  await choose(1); await choose(0);
  assert.equal((await call('send_message',{draftId})).code,'DRAFT');
  assert.equal(db.deliveries,0);
});

test('keyring initialization is lazy, retries on recovery and suppresses native errors',async ()=>{
  let attempts=0;
  const vault=await openVault(()=>{
    if (++attempts===1) throw Error('hidden');
    return {getPassword:()=>null};
  });
  assert.equal(attempts,0);
  assert.throws(()=>vault.read(),err=>err.code==='VAULT' && !err.message.includes('hidden'));
  assert.equal(vault.read(),null);
  assert.equal(vault.read(),null);
  assert.equal(attempts,2);
});

test('materials require an exact fresh diary match and validated file format',async t=>{
  const {db,client,call,choose}=await connect(t);
  let lock=false, pdf=true;
  db.mock={
    '/student/getPrsDiary':()=>({lesson:[{date:dates.from,id:1,subject:'А',part:[
      {cat:'DZ',hasTask:true,viewLimitDt:lock?'2100-01-01':null,variant:[{id:2,file:[{id:3,fileName:'test.pdf'}]}]}]}]}),
    '/files/HOMEWORK_VARIANT/2/3':()=>new Response(pdf?'%PDF-test':'html',{headers:{'content-type':'application/pdf'}})
  };
  await choose(0);
  const args={...student,...dates};
  const {fileKey}=(await call('study_plan',args)).lessons[0].files[0];
  const result=await client.callTool({name:'material',arguments:{...args,fileKey}});
  assert.equal(result.content[0].resource.mimeType,'application/pdf');
  pdf=false;
  assert.equal((await call('material',{...args,fileKey})).code,'FILE');
  lock=true;
  assert.equal((await call('material',{...args,fileKey})).code,'FILE');
  await choose(1);
  lock=false;
  assert.equal((await call('material',{...args,fileKey})).code,'FILE');
});

test('scheduled briefing covers past and upcoming windows with chat opt-in only',async t=>{
  const {call,choose,db}=await connect(t);
  await choose(0);
  const weekly=await call('briefing',{mode:'weekly'});
  assert.equal(weekly.report.to,weekly.today);
  assert.ok(weekly.upcoming.from>weekly.today);
  assert.equal(db.calls.some(c=>c.path.startsWith('/chat')),false);
  assert.equal((await call('briefing',{mode:'daily',includeInbox:true})).inbox.coverage.length,1);
});

function tempFolder(t) {
  const dir=mkdtempSync(join(tmpdir(),'eschool-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('opt-in encrypted history, corrected grades, separated roles and interrupted reads',async t=>{
  const dir=tempFolder(t), secret=randomBytes(32).toString('base64');
  const history=historyStore(secret,dir);
  const {db,choose,call}=await connect(t,fixture(),true,{history});
  await choose(0);
  const args={...term,...dates};
  assert.equal((await call('changes',args)).baseline,true);
  assert.equal((await call('changes',args)).total,0);
  assert.equal(readFileSync(join(dir,'history.bin')).includes('Музыка'),false);
  db.mock={'/student/getDiaryPeriod_':()=>[{unitId:81,startDt:dates.from,part:[{mrkWt:2,mark:[{markValue:'5'}]}]}]};
  db.failure='/student/getPrsDiary'; db.status=403;
  assert.equal((await call('changes',args)).code,'ACCESS');
  assert.equal((await call('change_log',term)).available,0);
  assert.equal((await call('changes',args)).events[0].kind,'mark');
  await choose(1);
  assert.equal((await call('changes',args)).baseline,true);
  assert.equal((await call('change_log',term)).available,0);
  await choose(0);
  assert.equal((await call('change_log',term)).available,1);
  writeFileSync(join(dir,'history.bin'),'broken');
  assert.equal((await call('changes',args)).code,'HISTORY');
  clearHistory(dir);
  assert.equal((await call('changes',args)).baseline,true);
});
test('history respects rolling ranges, hashes tasks, rejects stale updates and expires',t=>{
  const dir=tempFolder(t);
  let now=1;
  const store=historyStore(randomBytes(32).toString('base64'),dir,()=>now);
  const snap=(text,when)=>snapshotOf([],{...dates,from:when,lessons:[
    {id:1,date:when,subject:'А',tasks:[text],files:[]},
    {id:2,date:dates.to,subject:'Б',tasks:[text],files:[]}
  ]},[]);
  const first=snap('one',dates.from);
  assert.ok(!JSON.stringify(first).includes('one'));
  store(['a'],first,now);
  now++;
  assert.throws(()=>store(['a'],first,0),e=>e.code==='STALE');
  const next=snap('two','2026-01-13');
  next.items=Object.fromEntries(Object.entries(next.items).filter(([,v])=>v.date===dates.to));
  assert.equal(store(['a'],next,now).total,1);
  assert.equal(store(['b']).lastCheck,null);
  now+=31*24*60*60_000;
  assert.equal(store(['a']).lastCheck,null);
});

test('staff reports restrict classes, teacher lessons and school journals, suppress small groups',async t=>{
  const {db,choose,call}=await connect(t);
  const lesson={lessonId:10,groupId:20,unitId:30,orgId:21,lessonNum:1,lessonDt:dates.from,teacherId:13,classroomName:'А'};
  const old=db.state.bind(db);
  db.state=()=>{const state=old();state.user.currentPosition.myGroups=[{groupId:20,groupName:'Класс'}];return state;};
  db.positions.push({...parent,userId:16,posTypeCode:'CT'});
  let size=2;
  db.mock={
    '/lesson/schedule':()=>[lesson,{...lesson,lessonId:11,teacherId:17,groupId:22}],
    '/journal/attends/dict':()=>[{id:2,isAbsence:true}],
    '/journal/getFullJur/':url=>({journal:{groupId:Number(url.searchParams.get('groupId')),unitId:30,
      lesson:[{id:Number(url.searchParams.get('lesId')),part:[{id:7,cat:'KR'}]}],
      user:Array.from({length:size},(_,i)=>({userId:i+1,fio:'hidden',mark:[{partId:7,value:5}],attend:[{lessonId:10,typeId:2}]}))}})
  };
  await choose(2);
  const week=await call('teaching_week',dates);
  assert.equal(week.entries.length,1);
  const review=await call('lesson_review',{...dates,lessonKey:week.entries[0].lessonKey});
  assert.equal(review.stats,null);
  assert.equal(review.controls,1);
  assert.equal((await call('lesson_review',{...dates,lessonKey:'a'.repeat(24)})).code,'LESSON');
  await choose(5);
  assert.equal((await call('my_classes'))[0].groupId,20);
  assert.equal((await call('class_review',{...dates,groupId:22})).code,'CLASS');
  assert.equal((await call('class_week',{...dates,groupId:20})).entries.length,1);
  assert.equal((await call('school_review',dates)).code,'DENIED');
  size=10;
  await choose(3);
  assert.equal((await call('school_week',dates)).days[0].potentialConflicts.length,1);
  assert.equal((await call('school_review',dates)).stats.absenceRecords,10);
  db.mock['/journal/getFullJur/']=()=>({journal:{groupId:99}});
  assert.equal((await call('school_review',dates)).code,'SCOPE');
});

test('preflight expiry can recover before a role change, never replay an attempted switch',async t=>{
  const {db,call,choose}=await connect(t);
  const {roles}=await choose(0);
  db.failure='/state';
  assert.equal((await call('switch_role',{roleId:roles[1].roleId})).current,roles[1].roleId);
  assert.equal(db.logins,2);
  db.failure='/setUser/11';
  const changes=()=>db.calls.filter(c=>c.path==='/setUser/11').length;
  assert.equal((await call('switch_role',{roleId:roles[0].roleId})).code,'ROLE');
  assert.equal(changes(),1);
  assert.equal((await call('roles')).current,roles[1].roleId);
  assert.equal(changes(),1);
});

test('capabilities agree with discovery, enforce read-only even with form support',async t=>{
  for(const [forms,readOnly] of [[false,false],[true,false],[true,true]]) {
    const {client,choose,call,db}=await connect(t,fixture(),forms,{readOnly});
    const profile=await choose(0);
    const names=(await client.listTools()).tools.map(tool=>tool.name);
    for (const name of ['send_message','create_dialog']) {
      assert.equal(names.includes(name),forms && !readOnly);
      assert.equal(profile.roles[0].operations.includes(name),forms && !readOnly);
    }
    if (readOnly) {
      assert.equal((await call('prepare_message',proposal)).code,'READ_ONLY');
      assert.equal((await call('create_dialog',{contactId:'a'.repeat(24)})).code,'READ_ONLY');
    }
    assert.ok(!profile.roles[0].operations.includes('changes'));
    assert.equal((await call('changes',{...term,...dates})).code,'DISABLED');
    assert.equal(db.deliveries,0);
  }
});

function gradeFixture(){
  const db=fixture();
  db.mock={
    '/dict/periods/0':()=>({items:[{id:51,name:'А',date1:dates.from,date2:'2026-02-01'},
      {id:52,name:'Б',date1:'2026-02-02',date2:'2026-02-08'}]}),
    '/student/getDiaryPeriod_':url=>url.searchParams.get('eiId')==='51'?
      [5,4,3].map((v,i)=>({unitId:81,startDt:['2026-01-12','2026-01-19','2026-01-26'][i],
        part:[{lptName:'Тест',maxpoint:5,mrkWt:1,mark:[{markValue:v},{markValue:1,crUseId:3}]}]})):
      [{unitId:81,startDt:'2026-02-02',part:[{maxpoint:5,mrkWt:2,mark:[{markValue:5}]}]}]
  };
  return db;
}

test('compare, trends, scenarios use real period boundaries, no criteria or finals',async t=>{
  const {call,choose}=await connect(t,gradeFixture());
  await choose(0);
  const result=await call('compare_periods',{...term,secondPeriodId:52});
  assert.equal(result.subjects[0].delta,1);
  assert.equal(result.subjects[0].weightedDelta,1);
  assert.equal(result.subjects[0].smallSample,true);
  assert.equal((await call('compare_periods',{...term,secondPeriodId:51})).code,'DATE');
  const trend=await call('trends',{...term,threshold:4.5,maximum:5});
  assert.equal(trend.subjects[0].belowThreshold,true);
  assert.equal(trend.subjects[0].recentDecline,true);
  assert.equal(trend.subjects[0].byWorkType[0].numericCount,3);
  const scenario={...term,subject:'Музыка',next:[{value:5,weight:2}]};
  assert.equal((await call('simulate_marks',scenario)).after.weightedMean,4.4);
  assert.equal((await call('simulate_marks',{...scenario,next:[{value:6}]})).code,'SCALE');
  assert.equal((await call('simulate_marks',{...scenario,subject:'Му'})).code,'SCALE');
  const mark={subject:'А',unit:1,value:'4',max:5};
  assert.equal(compare([mark],[{...mark,max:10}])[0].delta,null);
  assert.equal(compare([mark],[mark,{...mark,unit:2}])[0].delta,null);
  assert.equal(compare([mark],[])[0].delta,null);
});

test('family and student plans, attendance dictionary, locked files and time range',async t=>{
  const {db,call,choose}=await connect(t);
  db.mock={
    '/student/getPrsDiary':()=>({user:[{attend:[{lessonID:1,typeID:10},{lessonID:1,typeID:11}],
      mark:[{lessonID:1,value:'5'}]}],lesson:[{date:dates.from,id:1,subject:'А',part:[
        {cat:'DZ',ready:false,timeToComplite:20,hasTask:true,variant:[{file:[{fileName:'test.pdf'}]}]},
        {cat:'KR',name:'Тест'}, {cat:'KR',viewLimitDt:'2100-01-01',name:'hidden',variant:[{file:[{fileName:'hidden'}]}]}]}]}),
    '/journal/attends/dict':()=>[{id:10,typeCatCode:'PRES',isAbsence:true,name:'Отсутствие'},{id:11,typeCatCode:'COMM'}]
  };
  await choose(0);
  const digest=await call('digest',{...dates,...term});
  assert.equal(digest.lessons[0].files[0].name,'test.pdf');
  assert.equal(digest.days[0].minutesKnown,20);
  assert.equal(digest.days[0].notMarkedDone,1);
  assert.equal(digest.days[0].tests,1);
  assert.equal(digest.periodStatistics.subjects.length,1);
  assert.equal((await call('family_summary',dates)).family[0].assessments.length,1);
  assert.equal((await call('attendance',{...dates,...student,to:'2026-02-28'})).code,'DATE');
  await choose(4);
  assert.equal((await call('study_plan',{...dates,...student})).code,'SELF');
  assert.equal((await call('attendance',dates)).records[0].absence,true);
  db.mock['/student/getPrsDiary']=()=>({lesson:[],user:[{prsId:99}]});
  assert.equal((await call('study_plan',dates)).code,'CHILD');
});

test('bounded inbox separates personal, group, action, announcement and skips secrets',async t=>{
  const {db,call,choose}=await connect(t);
  db.mock={
    '/chat/threads':()=>[{threadId:61,dlgType:1,senderFio:'Контакт'},{threadId:62,dlgType:2,subject:'Группа',isAllowReplay:2}],
    '/chat/messages':()=>[
      {msgId:1,senderId:2,msgNum:1,msg:'Сможете?',sendDt:dates.from},
      {msgId:2,senderId:1,msgNum:2,msg:'Да',replayToId:1,sendDt:dates.from},
      {msgId:3,senderId:2,msgNum:3,msg:'Собрание. Подтвердите участие?',sendDt:dates.to},
      {msgId:4,senderId:2,msgNum:4,msg:'Пароль hidden',sendDt:dates.to}]
  };
  await choose(0);
  const result=await call('inbox',dates);
  assert.equal(result.total,2);
  assert.deepEqual(result.matches[0].labels,['possibleReply','action','announcement']);
  assert.equal(result.matches[1].labels[0],'groupQuestion');
  assert.equal((await call('search_messages',{text:'собран',dialogs:1})).total,1);
  assert.equal((await call('search_messages',{text:'пароль'})).total,0);
  assert.equal((await call('search_messages')).code,'ARGS');
  assert.equal((await call('inbox',{dialogs:99})).code,'ARGS');
});

test('create a private dialog only with human approval and current contact, no automatic message',async t=>{
  const {db,call,choose}=await connect(t);
  let created=0;
  db.mock={'/usr/getUserListSearch':()=>[{prsId:8,fio:'Контакт'}],
    '/chat/privateThreads':()=>created?{8:61}:{},
    '/chat/saveThread':(_,o)=>{created++; assert.equal(JSON.parse(o.body).interlocutor,8);return 61;}};
  await choose(0);
  const {contactId}=(await call('find_contacts',{name:'конт'})).matches[0];
  assert.equal((await call('create_dialog',{contactId})).code,'CANCELLED');
  assert.equal(created,0);
  db.consent=true;
  assert.equal((await call('create_dialog',{contactId})).created,true);
  assert.equal((await call('create_dialog',{contactId})).created,false);
  assert.equal(created,1);
  assert.equal(db.deliveries,0);
  await choose(1);
  assert.equal((await call('create_dialog',{contactId})).code,'TARGET');
});

test('single-use human consent, fresh recipient and visibility, confirmed receipt',async t=>{
  const {call,choose,db}=await connect(t);
  await choose(0);
  const send=async()=>call('send_message',{draftId:(await call('prepare_message',proposal)).draftId});
  assert.equal((await send()).code,'CANCELLED');
  assert.match(db.preview,/Пример Тест.*Родитель.*Школа А/);
  assert.ok(db.preview.includes(proposal.text));
  db.consent=true;
  db.onConfirm=()=>{db.mode=2};
  assert.equal((await send()).code,'TARGET');
  db.onConfirm=null;
  const {draftId}=await call('prepare_message',proposal);
  assert.equal((await call('send_message',{draftId})).messageId,71);
  assert.equal(db.body.msgText,'Текст &lt;тест&gt; &amp; ещё');
  assert.equal((await call('send_message',{draftId})).code,'DRAFT');
  assert.equal(db.deliveries,1);
});

test('no human form, no delivery',async t=>{
  const {call,choose,db}=await connect(t,fixture(),false);
  await choose(0);
  const {draftId}=await call('prepare_message',proposal);
  assert.equal((await call('send_message',{draftId})).code,'FORM');
  assert.equal(db.deliveries,0);
});

test('delivery failure never replays and clears the draft',async t=>{
  const {call,choose,db}=await connect(t);
  await choose(0);
  assert.equal((await call('threads')).items.length,1);
  const page=await call('messages',{threadId:61});
  assert.equal(page.items[0].text,'Задача');
  assert.equal(page.items[1].redacted,true);
  db.consent=true; db.drop=true;
  const {draftId}=await call('prepare_message',proposal);
  assert.equal((await call('send_message',{draftId})).code,'UNKNOWN');
  assert.equal(db.deliveries,1);
});

test('school employee (AC) gets office reports; teacher and substitution from tchArray and isSubst',async t=>{
  const {db,call,choose}=await connect(t);
  db.positions.push({...parent,userId:96,posTypeCode:'AC',posName:'Сотрудник'});
  // Форма строки как в ответе type=ORG: учитель в tchArray, без teacherId и factTeacherId.
  const row={unitId:30,orgId:21,lessonNum:1,lessonDt:dates.from,isSubst:false,classroomName:'А'};
  db.mock={'/lesson/schedule':()=>[
    {...row,lessonId:10,groupId:20,tchArray:[{tId:13}]},
    {...row,lessonId:11,groupId:22,tchArray:[{tId:13}],isSubst:1},
    {...row,lessonId:12,groupId:23,lessonNum:2,tchArray:[{tId:17}]},
  ],
  '/journal/attends/dict':()=>[{id:2,isAbsence:1}],
  // Форма журнала урока: ученик с id, отметка кодом markValId, у вида работы нет cat.
  '/journal/getFullJur/':url=>{
    const lesId=Number(url.searchParams.get('lesId'));
    return {journal:{groupId:Number(url.searchParams.get('groupId')),unitId:30,
      lesson:[{id:lesId,part:lesId===10?[{id:7,typeId:5,lptName:'Контрольная работа',hasTask:1}]:[]}],
      user:Array.from({length:10},(_,i)=>({id:i+1,lastName:'hidden',
        mark:lesId===10?[{id:100+i,markValId:3,partId:7}]:[],attend:[{lessonId:lesId,typeId:2}]}))}};
  }};
  const selection=await choose(5);
  assert.equal(selection.roles[5].role,'Сотрудник');
  assert.deepEqual(selection.roles[5].operations,
    ['roles','switch_role','resume_login','school_day','school_week','school_review']);
  const day=(await call('school_week',dates)).days[0];
  assert.equal(day.entries,3);
  assert.equal(day.missingTeacher,0);
  assert.equal(day.substitutions,1);
  assert.equal(day.maxEntriesPerTeacher,2);
  assert.equal(day.potentialConflicts.length,2);
  const review=await call('school_review',dates);
  assert.equal(review.checked,3);
  assert.equal(review.withMarks,1);
  assert.equal(review.controls,1);
  assert.equal(review.withTasks,1);
  assert.equal(review.stats.absenceRecords,30);
  assert.equal(review.stats.marks,10);
  assert.equal(review.stats.marksWithoutValue,10);
  assert.deepEqual(review.stats.numericDistribution,[]);
  assert.equal((await call('students')).code,'DENIED');
  assert.equal((await call('my_lessons',dates)).code,'DENIED');
});

test('unknown positions receive only role controls',async t=>{
  const {call,choose,db}=await connect(t);
  db.positions.push({...parent,userId:95,posTypeCode:'OTHER'});
  const selection=await choose(5);
  assert.deepEqual(selection.roles[5].operations,['roles','switch_role','resume_login']);
  assert.equal((await call('students')).code,'DENIED');
  assert.equal((await call('school_day',{date:dates.from})).code,'DENIED');
});

test('login required, stale account settings stopped before network calls',async t=>{
  const {call,db}=await connect(t);
  db.record=null;
  assert.equal((await call('roles')).code,'SETUP');
  assert.equal(db.calls.length,0);
  db.record={username:'fixture',password:'dummy-value',person:1,generation:'first'};
  assert.ok((await call('resume_login')).roles.length);
  const requests=db.calls.length;
  db.record.generation='updated';
  assert.equal((await call('roles')).code,'ACCOUNT');
  assert.equal(db.calls.length,requests);
});

test('anonymous state during message approval never sends',async t=>{
  const {call,choose,db}=await connect(t);
  await choose(0);
  db.consent=true;
  db.onConfirm=()=>{db.failure='/state';db.anonymous=true};
  const {draftId}=await call('prepare_message',proposal);
  assert.equal((await call('send_message',{draftId})).code,'SESSION');
  assert.equal(db.deliveries,0);
  assert.equal(db.logins,1);
});

test('role change outside MCP invalidates draft',async t=>{
  const {call,choose,db}=await connect(t);
  await choose(0);
  db.consent=true;
  const {draftId}=await call('prepare_message',proposal);
  db.role=other;
  assert.equal((await call('send_message',{draftId})).code,'ROLE');
  db.role=parent;
  assert.equal((await call('send_message',{draftId})).code,'DRAFT');
  assert.equal(db.deliveries,0);
});
