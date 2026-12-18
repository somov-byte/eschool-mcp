import { createHash } from 'node:crypto';
import { plain, positive, requireThat } from './roles.js';
import { assignments, children, day, dayLength, diary, list, midnight, pickChild, windowFor } from './diary.js';

const isLocked = p => p.viewLimitDt && !(new Date(p.viewLimitDt).getTime()<=Date.now());
function notes(lesson,scope,paths) {
  const tests = [], files = [];
  const add=(f,type,parent,task)=>{
    const name=plain(f.fileName);
    if (!name) return;
    const id=f.fileId ?? f.id;
    let fileKey;
    if (positive(id) && positive(parent) && !f.useDs) {
      const path='/files/'+type+'/'+parent+'/'+id;
      fileKey=createHash('sha256').update(JSON.stringify([scope,path,name])).digest('hex').slice(0,24);
      paths.set(fileKey,path);
    }
    files.push({name,task,fileKey});
  };
  for (const f of lesson.files?.attach ?? []) add(f,'LES_ATTACH',lesson.id,'');
  for (const p of lesson.part ?? []) {
    if (isLocked(p)) continue;
    if (p.cat==='KR' || /контрольн|проверочн|зач[её]т|тестирован/iu.test(plain(p.lptName)))
      tests.push({type:plain(p.lptName)||'Контрольная',title:plain(p.name)});
    for (const v of p.variant ?? []) {
      for (const f of v.file ?? []) {
        add(f,'HOMEWORK_VARIANT',v.id,plain(p.name));
      }
    }
  }
  return {tests,files};
}

async function plan(args,identity,query) {
  const self = identity.active.code === 'S';
  requireThat(!self || (args.userId==null && args.groupId==null),'SELF','Только собственный дневник.');
  const person = self ? identity.person : pickChild(identity,args).person;
  requireThat(positive(person),'CHILD','Нет идентификатора ученика.');
  const {start,end} = windowFor(args);
  const data = await query('/student/getPrsDiary?'+new URLSearchParams({prsId:person,d1:start,d2:end}));
  const users = data?.user ?? [];
  requireThat(Array.isArray(users) && users.length<=1 && (!users[0]?.prsId || Number(users[0].prsId)===person),
    'CHILD','eSchool не подтвердил ученика.');
  const user = users[0];
  const paths=new Map();
  const lessons = list(data?.lesson).map(l => {
    const date = day(l.date);
    requireThat(date);
    if (date<args.from || date>args.to) return null;
    return {date,lesson:l.numInDay,id:l.id,subject:plain(l.unit?.name || l.subject || l.clazz?.name),
      room:plain(l.classroomName),start:typeof l.date==='number' ? l.date : null,
      teachers:(l.tchrs?.tch ?? []).map(t=>[t.lastName,t.firstName,t.middleName].map(plain).filter(Boolean).join(' ')),
      tasks:assignments(l), ...notes(l,[person,identity.active.id],paths),
      marks: (user?.mark ?? []).filter(m=>l.id!=null && m.lessonID===l.id && !m.crUseId && m.value!=null)
        .map(m=>({value:plain(String(m.value)),scale:plain(m.sysName)})) };
  }).filter(Boolean)
    .sort((a,b)=>a.date.localeCompare(b.date)||a.lesson-b.lesson);
  if (args.fileKey) {
    const path=paths.get(args.fileKey);
    requireThat(path,'FILE','Выберите доступный файл из свежего study_plan.');
    const data=await query(path);
    return {uri:'eschool://material/'+args.fileKey,...data};
  }
  const days = [];
  for (const [date,items] of Object.entries(Object.groupBy(lessons,l=>l.date))) {
    const tasks = items.flatMap(l=>l.tasks);
    const known = tasks.filter(t=>t.minutes!=null);
    days.push({date,lessons:items.length,tests:items.flatMap(l=>l.tests).length,
      homework:tasks.length,minutesKnown:known.reduce((n,t)=>n+t.minutes,0),
      unknownDuration:tasks.length-known.length,
      notMarkedDone:tasks.filter(t=>t.ready===false && !t.submitted).length,
      unknownProgress:tasks.filter(t=>t.ready==null && !t.submitted).length});
  }
  const attendance = [];
  let unresolved = 0;
  if (user?.attend?.length) {
    const dict = list(await query('/journal/attends/dict'));
    for (const item of user.attend) {
      const type = dict.find(t=>Number(t.id)===Number(item.typeID));
      const lesson = lessons.find(l=>l.id!=null && l.id===item.lessonID);
      if (!lesson || !type?.typeCatCode) {unresolved++; continue;}
      if (type.typeCatCode!=='PRES') continue;
      attendance.push({date:lesson.date,lesson:lesson.lesson,subject:lesson.subject,
        type:plain(type.name),absence:type.isAbsence==null ? null : [true,1,'1'].includes(type.isAbsence),code:plain(String(type.code ?? ''))});
    }
  }
  return {from:args.from,to:args.to,days,lessons,attendance,unresolved,
    attendanceProvided:Array.isArray(user?.attend),marksProvided:Array.isArray(user?.mark),
    note:'Пустая посещаемость не подтверждает присутствие. Неотмеченное задание может быть выполнено. Минуты указаны только при наличии оценки нагрузки. Файлы перечислены по названиям.'};
}

export async function planner(tool,args,identity,query) {
  if (tool==='family_summary') {
    const current = children(identity).filter(x=>x.current);
    const selected = current.slice(0,8);
    const family = [];
    for (const child of selected) {
      const report = await plan({...args,...child},identity,query);
      family.push({name:child.name,className:child.className,school:child.school,
        days:report.days,attendance:report.attendance,attendanceProvided:report.attendanceProvided,
        marksProvided:report.marksProvided,
        homework:report.lessons.filter(l=>l.tasks.length).map(({date,subject,tasks})=>({date,subject,
          tasks:tasks.map(({task,ready,submitted,minutes,locked})=>({task,ready,submitted,minutes,locked}))})),
        assessments:report.lessons.filter(l=>l.marks.length || l.tests.length)
          .map(({date,subject,marks,tests})=>({date,subject,marks,tests}))});
    }
    return {from:args.from,to:args.to,family,remainingProfiles:current.length-selected.length,
      note:'Только текущие классы из students. Отсутствие записи не доказывает присутствие.'};
  }
  if (tool==='attendance') {
    const start=midnight(args.from), end=midnight(args.to);
    requireThat(end>=start && end-start<31*dayLength,'DATE','Допустимо от 1 до 31 дня.');
    const records=[],incomplete=[];
    for (let d=start;d<=end;d+=7*dayLength) {
      const part=await plan({...args,from:day(d),to:day(Math.min(end,d+6*dayLength))},identity,query);
      records.push(...part.attendance);
      if (!part.attendanceProvided || part.unresolved) incomplete.push(part.from);
    }
    return {records,incomplete, note:'События по справочнику школы. Отсутствие записи не подтверждает присутствие.'};
  }
  const report = await plan(args,identity,query);
  if (tool==='digest' && args.periodId) {
    const stats = await diary('statistics',{userId:args.userId,groupId:args.groupId,periodId:args.periodId},identity,query);
    report.periodStatistics = stats;
  }
  return report;
}
