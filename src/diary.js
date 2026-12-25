import { plain, positive, requireThat } from './roles.js';

export const dayLength = 24 * 60 * 60_000;
export const midnight = date => Date.parse(date + 'T00:00:00+03:00');
export function day(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0,10);
  if (typeof value !== 'number' && !/^\d{13}$/.test(value)) return null;
  const timestamp = new Date(Number(value) + 3 * 60 * 60_000);
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString().slice(0,10) : null;
}
export function list(data) {
  const rows = data?.result ?? data;
  requireThat(!data?.noAccess && !rows?.noAccess && Array.isArray(rows));
  return rows;
}
export function children(identity) {
  return list(identity.children).flatMap(child =>
    (child.userData?.length ? child.userData : [child]).filter(y => y.orgIsReady !== false).map(y => ({
      userId: Number(y.userId ?? child.userId), groupId: Number(y.groupId ?? child.groupId),
      person: Number(child.prsId), name: plain(child.fio ?? child.firstName),
      className: plain(y.groupName), year: plain(y.yearName), current: y.yearState === 'CURR',
      school: plain(y.orgName),
    })).filter(x => positive(x.userId) && positive(x.groupId)));
}

export function pickChild(identity, args) {
  const matches = children(identity).filter(x => x.userId === args.userId && x.groupId === args.groupId);
  requireThat(matches.length === 1, 'CHILD','Выберите ребёнка и класс из students.');
  return matches[0];
}

export async function periods(query, group) {
  const response = await query('/dict/periods/0?groupId=' + group);
  return list(response?.items ?? response).map(p => ({
    periodId: Number(p.id), name: plain(p.name), from: day(p.date1), to: day(p.date2),
  })).filter(p => positive(p.periodId));
}

export function grades(units, lessons, args, details, collect = false) {
  const byId = new Map(units.map(u => [u.unitId, { subject: plain(u.unitName), marks: [] }]));
  const all = [];
  for (const lesson of lessons) {
    const date = day(lesson.startDt);
    requireThat(date);
    if (date < args.from || date > args.to) continue;
    const row = byId.get(lesson.unitId);
    requireThat(row?.subject, 'SUBJECT','Неизвестный предмет в дневнике.');
    if (args.subject && !row.subject.toLowerCase().includes(args.subject.toLowerCase())) continue;
    for (const part of lesson.part ?? []) for (const mark of part.mark ?? []) {
      if (mark.crUseId || mark.markValue == null || mark.markValue === '') continue;
      const item = { date, subject: row.subject, type: plain(part.lptName), entered: day(mark.markDt),
        value: plain(String(mark.markValue)), max: Number(part.maxpoint ?? part.maxPoint) || null,
        weight: Number(part.mrkWt) || null, scale: plain(part.markSysCode) || part.markSysId };
      if (collect) Object.assign(item,{ unit:lesson.unitId, lesson:lesson.lessonId ?? lesson.id,
        part:part.partId ?? part.id, id:mark.markId ?? mark.id });
      row.marks.push(item);
      all.push(item);
    }
  }
  if (collect) return all;
  if (details) {
    const offset = args.offset ?? 0;
    all.sort((a,b) => b.date.localeCompare(a.date));
    return { count: all.length, marks: all.slice(offset, offset + 100),
      nextOffset: offset + 100 < all.length ? offset + 100 : null };
  }
  const subjects = [];
  for (const { subject, marks } of byId.values()) {
    if (marks.length) subjects.push({subject,...summarize(marks)});
  }
  return { subjects, note: 'Только текущие отметки по датам уроков. Отдельные критерии исключены. Средние по разным шкалам не объединяются.' };
}

export function summarize(marks) {
    const counts = new Map();
    const scales = new Set();
    let n = 0, sum = 0, weighted = 0, weights = 0, missing = false;
    for (const m of marks) {
      const key = m.max ? m.value + '/' + m.max : m.value;
      counts.set(key, 1 + (counts.get(key) ?? 0));
      if (!/^\d+([.,]\d+)?$/.test(m.value)) continue;
      const value = Number(m.value.replace(',', '.'));
      scales.add(JSON.stringify([m.scale,m.max]));
      n++;
      sum += value;
      if (!(m.weight > 0)) missing = true;
      else { weights += m.weight; weighted += value * m.weight; }
    }
    const mean = (v, k) => k && scales.size === 1 ? Number((v/k).toFixed(2)) : null;
    return { numericCount: n, counts: Object.fromEntries(counts),
      scale: scales.size === 1 ? JSON.parse([...scales][0]) : null,
      simpleMean: mean(sum,n), weightedMean: missing ? null : mean(weighted,weights) };
}

export function windowFor(args) {
  const start = midnight(args.from);
  const end = midnight(args.to) + dayLength;
  requireThat(end > start && end - start <= dayLength * 7, 'DATE','Нужен диапазон от 1 до 7 дней.');
  return { start, end };
}

export function assignments(lesson) {
  return (lesson.part ?? []).filter(p => p.cat === 'DZ' && p.hasTask).map(p => {
    const unlock = p.viewLimitDt;
    if (unlock && !(new Date(unlock).getTime() <= Date.now())) return { locked: true };
    const variant = p.variant?.[0];
    return { task: plain(p.name), text: plain(variant?.text || variant?.preview).slice(0,4000),
      files: variant?.file?.length ?? 0, minutes: Number(p.timeToComplite) > 0 ? Number(p.timeToComplite) : null,
      ready: p.ready == null ? null : [1,true,'1'].includes(p.ready),
      submitted: p.pupilResultCnt == null ? null : Number(p.pupilResultCnt)>0 };
  });
}

// Итоговые оценки учителя за выбранные периоды. Пока период не закрыт, оценка может измениться.
async function finals(args, child, terms, query) {
  const chosen = [...new Set(args.periodIds)].map(id => terms.find(t => t.periodId === id));
  requireThat(chosen.every(Boolean), 'PERIOD','Выберите периоды из periods.');
  const text = v => v == null || v === '' ? null : plain(String(v)) || null;
  const subjects = new Map();
  for (const period of chosen) {
    const suffix = '?' + new URLSearchParams({userId:child.userId,eiId:period.periodId});
    for (const u of list(await query('/student/getDiaryUnits/' + suffix))) {
      const subject = plain(u.unitName);
      const average = u.overMark == null || u.overMark === '' ? NaN : Number(u.overMark);
      const entry = { periodId: period.periodId, final: text(u.totalMark), suggested: text(u.sugTotalMark),
        average: Number.isFinite(average) ? Math.round(average * 100) / 100 : null };
      if (!subject || (entry.final == null && entry.suggested == null && entry.average == null)) continue;
      const key = u.unitId ?? subject;
      if (!subjects.has(key)) subjects.set(key, { subject, periods: [] });
      subjects.get(key).periods.push(entry);
    }
  }
  return { periods: chosen, subjects: [...subjects.values()],
    note: 'final — оценка учителя, до конца периода она может измениться. suggested — подсказка eSchool по среднему. average — средний балл eSchool. Нечисловые итоги передаются как есть.' };
}

export async function diary(tool, args, identity, query) {
  if (tool === 'students') return children(identity).map(({person,...view}) => view);
  if (tool === 'schedule' || tool === 'homework') {
    const isSelf = identity.active.code === 'S';
    requireThat(!isSelf || (args.userId == null && args.groupId == null), 'SELF','Ученик видит только своё расписание. Не передавайте ID.');
    const person = isSelf ? identity.person : pickChild(identity,args).person;
    requireThat(positive(person), 'CHILD','В eSchool нет идентификатора ученика.');
    const {start, end} = windowFor(args);
    const data = await query('/student/getPrsDiary?' + new URLSearchParams({prsId:person,d1:start,d2:end}));
    requireThat(!data?.user || (Array.isArray(data.user) && data.user.length<=1 &&
      (!data.user[0]?.prsId || Number(data.user[0].prsId)===person)), 'CHILD','Не подтверждён ученик.');
    return list(data?.lesson).map(l => {
      const date = day(l.date);
      requireThat(date);
      const item = { date, lesson: l.numInDay, subject: plain(l.unit?.name || l.subject || l.clazz?.name) };
      if (tool === 'homework') item.assignments = assignments(l);
      return item;
    }).filter(x => x.date >= args.from && x.date <= args.to && (!x.assignments || x.assignments.length))
      .sort((a,b) => a.date.localeCompare(b.date) || a.lesson - b.lesson);
  }
  const child = pickChild(identity, args);
  const terms = await periods(query,child.groupId);
  if (tool === 'periods') return terms;
  if (tool === 'final_marks') return finals(args, child, terms, query);
  const period = terms.find(t => t.periodId === args.periodId);
  requireThat(period, 'PERIOD','Выберите период из periods.');
  const from = args.from ?? period.from, to = args.to ?? period.to;
  requireThat(from && to && from <= to && from >= period.from && to <= period.to, 'DATE','Даты должны входить в период.');
  const suffix = '?' + new URLSearchParams({userId:child.userId,eiId:period.periodId});
  const units = list(await query('/student/getDiaryUnits/' + suffix));
  const lessons = list(await query('/student/getDiaryPeriod_' + suffix));
  if (tool === 'raw') return { period,from,to, marks:grades(units,lessons,{...args,from,to},false,true) };
  return { period, from, to, ...grades(units,lessons,{...args,from,to},tool === 'marks') };
}

export async function staff(tool, args, identity, query) {
  const own = tool === 'my_lessons';
  const {start, end} = windowFor(own ? args : {from:args.date,to:args.date});
  const params = new URLSearchParams({begDate:start,endDate:end-1,type:own?'EMP':'ORG'});
  if (own) params.set('userId', identity.active.uid);
  const lessons = list(await query('/lesson/schedule?' + params));
  const numbered = new Map();
  const view = [];
  for (const l of lessons) {
    if (l.orgId != null && Number(l.orgId) !== identity.active.org) continue;
    const date = day(l.lessonDt);
    requireThat(date);
    if (midnight(date) < start || midnight(date) >= end) continue;
    if (own) {
      if (Number(l.teacherId)!==identity.active.uid && Number(l.factTeacherId)!==identity.active.uid) continue;
      view.push({date, lesson:l.lessonNum, subject:plain(l.unitName), className:plain(l.groupName),
        room:plain(l.classroomName)});
    } else {
      const key = Number.isInteger(l.lessonNum) ? l.lessonNum : 'other';
      numbered.set(key, (numbered.get(key) ?? 0) + 1);
    }
  }
  if (own) return view;
  return { date:args.date, scheduleEntriesByLessonNumber:Object.fromEntries(numbered) };
}
