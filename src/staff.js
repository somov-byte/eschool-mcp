import {createHash} from 'node:crypto';
import { plain, positive, requireThat } from './roles.js';
import { day, list, midnight, windowFor } from './diary.js';

const yes=v=>[true,1,'1'].includes(v);
// В журнале урока у вида работы нет cat, тип виден только по названию.
const isTask=p=>(p.cat==null || p.cat==='DZ') && yes(p.hasTask);
const isControl=p=>p.cat==='KR' || (p.cat==null && /^контрольная/i.test(plain(p.lptName)));

function classes(identity) {
  return list(identity.groups).filter(g=>positive(g.groupId) && (g.orgId==null || g.orgId===identity.active.org))
    .map(g=>({groupId:g.groupId,name:plain(g.groupName)}));
}
function lessonKey(role,l) {
  return createHash('sha256').update(JSON.stringify([role.id,l.lessonDt,l.lessonId,l.groupId,l.unitId])).digest('hex').slice(0,24);
}

async function schedule(args,identity,query) {
  const role=identity.active;
  const own=['T','TE'].includes(role.code), mentor=role.code==='CT';
  if (mentor) requireThat(classes(identity).some(g=>g.groupId===args.groupId),'CLASS','Выберите закреплённый класс из my_classes.');
  const {start,end}=windowFor(args);
  const params=new URLSearchParams({begDate:start,endDate:end-1,type:own?'EMP':mentor?'GRP':'ORG'});
  if (own) params.set('userId',role.uid);
  if (mentor) params.set('groupId',args.groupId);
  return list(await query('/lesson/schedule?'+params)).filter(l=>{
    if (l.orgId!=null && l.orgId!==role.org) return false;
    if (own && l.teacherId!==role.uid && l.factTeacherId!==role.uid) return false;
    if (mentor && l.groupId!==args.groupId) return false;
    const date=day(l.lessonDt);
    return date && midnight(date)>=start && midnight(date)<end;
  }).sort((a,b)=>a.lessonDt-b.lessonDt || a.lessonNum-b.lessonNum);
}

function week(rows,role,office) {
  const days=Object.entries(Object.groupBy(rows,l=>day(l.lessonDt))).map(([date,lessons])=>{
    const slots=new Map(), workload=new Map();
    let substitutions=0,missingTeacher=0,missingRoom=0;
    for (const l of lessons) {
      // В расписании организации (type=ORG) учитель приходит только в tchArray, замена — флагом isSubst.
      const teacher=l.factTeacherId || l.teacherId || l.tchArray?.[0]?.tId;
      if ((l.factTeacherId && l.teacherId && l.factTeacherId!==l.teacherId) || yes(l.isSubst)) substitutions++;
      if (teacher) workload.set(teacher,(workload.get(teacher)??0)+1);
      else missingTeacher++;
      if (!l.classroomName) missingRoom++;
      if (!positive(l.lessonNum)) continue;
      for (const [kind,value] of [['teacher',teacher],['room',l.classroomName]]) {
        if (!value) continue;
        const key=JSON.stringify([kind,l.lessonNum,value]);
        if (!slots.has(key)) slots.set(key,{kind,lesson:l.lessonNum,count:0});
        slots.get(key).count++;
      }
    }
    return {date,entries:lessons.length,substitutions,missingTeacher,missingRoom,
      maxEntriesPerTeacher:workload.size?Math.max(...workload.values()):null,
      potentialConflicts:[...slots.values()].filter(s=>s.count>1)};
  });
  const entries=office ? undefined : rows.map(l=>({date:day(l.lessonDt),lesson:l.lessonNum,
    className:plain(l.groupName),subject:plain(l.unitName),room:plain(l.classroomName),lessonKey:lessonKey(role,l)}));
  return {days,entries,note:'Совпадения номеров уроков требуют проверки подгрупп, смен и совместных занятий. Запись расписания не подтверждает проведение урока.'};
}

async function review(rows,role,args,query) {
  const own=['T','TE'].includes(role.code), mentor=role.code==='CT';
  const seen=new Set();
  const valid=rows.filter(l=>{
    if (![l.groupId,l.unitId,l.lessonId].every(positive) || seen.has(l.lessonId)) return false;
    if (own && (lessonKey(role,l)!==args.lessonKey || (l.factTeacherId||l.teacherId)!==role.uid)) return false;
    if (!mentor && !own && (!positive(role.org) || l.orgId!==role.org)) return false;
    seen.add(l.lessonId);
    return true;
  });
  if (own) requireThat(valid.length===1,'LESSON','Выберите собственный урок из teaching_week.');
  const offset=args.offset??0, sample=valid.slice(offset,offset+8);
  requireThat(sample.length,'LESSON','Нет подтверждённых занятий для проверки.');
  const dict=list(await query('/journal/attends/dict'));
  const pupils=new Set(), types=new Map(), distribution=new Map();
  let withoutValue=0,absent=0,unresolved=0,withMarks=0,withTasks=0,recorded=0,controls=0;
  for (const l of sample) {
    const params=new URLSearchParams({groupId:l.groupId,unitId:l.unitId,lesId:l.lessonId,oneLesson:true});
    const data=await query('/journal/getFullJur/?'+params);
    const j=data?.journal;
    requireThat(j && j.groupId===l.groupId && (j.unitId==null || j.unitId===l.unitId),
      'SCOPE','Границы журнала не подтверждены.');
    const lesson=list(j.lesson).find(v=>v.id===l.lessonId);
    requireThat(lesson && (!own || !lesson.factTeacherId || lesson.factTeacherId===role.uid),'SCOPE','Урок не подтверждён.');
    const parts=list(lesson.part);
    if (parts.some(isTask)) withTasks++;
    if (parts.some(isControl)) controls++;
    let marked=false;
    for (const u of list(j.user)) {
      // В реальном журнале ученик приходит с полем id, в синтетических данных — userId.
      const pupil=u.userId ?? u.id;
      if (!positive(pupil)) continue;
      pupils.add(pupil);
      for (const a of u.attend ?? []) {
        if (a.lessonId!==l.lessonId) continue;
        const type=dict.find(t=>t.id===a.typeId);
        if (type?.isAbsence==null) unresolved++;
        else if ([true,1,'1'].includes(type.isAbsence)) absent++;
      }
      for (const m of u.mark ?? []) {
        if (m.crUseId || (m.lessonId!=null && m.lessonId!==l.lessonId)) continue;
        const part=parts.find(p=>positive(p.id) && p.id===m.partId);
        if (!part) continue;
        recorded++;marked=true;
        const type=plain(part.lptName)||'Без типа';
        types.set(type,(types.get(type)??0)+1);
        const label=m.value??m.markValue;
        if (label==null) withoutValue++;
        if (label!=null && /^\d+([.,]\d+)?$/.test(String(label))) {
          const key=JSON.stringify([part.markSysId??null,part.maxpoint??part.maxPoint??null,String(label)]);
          distribution.set(key,(distribution.get(key)??0)+1);
        }
      }
    }
    if (marked) withMarks++;
  }
  const stats=pupils.size<10 ? null : {absenceRecords:absent,unresolved,marks:recorded,byType:Object.fromEntries(types),
    numericDistribution:[...distribution].map(([key,count])=>({scaleMaxValue:JSON.parse(key),count})),
    // Журнал отдаёт отметку кодом markValId без балла. Такие отметки не входят в распределение.
    marksWithoutValue:withoutValue};
  return {checked:sample.length,eligible:valid.length,withMarks,withTasks,controls,
    nextOffset:offset+sample.length<valid.length?offset+sample.length:null,stats,
    note:'Только выбранные занятия. При менее чем десяти учетных записях подробности скрыты. Распределение включает только явно числовые значения. Отсутствие отметок не доказывает, что журнал не заполнен.'};
}

export async function staffReports(tool,args,identity,query) {
  if (tool==='my_classes') return classes(identity);
  const rows=await schedule(args,identity,query);
  if (tool.endsWith('_review')) return review(rows,identity.active,args,query);
  return week(rows,identity.active,tool==='school_week');
}
