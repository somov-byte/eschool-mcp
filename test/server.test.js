import test from 'node:test';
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

async function connect(t, db=fixture(), forms=true) {
  const vault = { read:() => ({...db.record}),select:(generation,id) => {
    assert.equal(generation,db.record.generation); db.record.selected=id;
  }};
  const server = createServer(vault,{interval:0,fetchImpl:db.request.bind(db)});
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
  return {db,call,choose};
}

test('stdio discovery from another cwd without credentials or network',async t=>{
  const c = new Client(info);
  await c.connect(new StdioClientTransport({command:process.execPath,
    args:[fileURLToPath(new URL('../src/cli.js',import.meta.url)),'serve'],cwd:fileURLToPath(new URL('.',import.meta.url))}));
  t.after(()=>c.close());
  const {tools}=await c.listTools();
  assert.equal(tools.length,15);
  assert.equal(tools.find(v=>v.name==='send_message').annotations.readOnlyHint,false);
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
