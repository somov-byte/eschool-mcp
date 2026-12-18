import { diary, summarize, midnight, dayLength } from './diary.js';
import { requireThat } from './roles.js';

const round = n => Math.round(n * 100) / 100;
const sameScale = (a,b) => a?.simpleMean != null && b?.simpleMean != null &&
  JSON.stringify(a.scale) === JSON.stringify(b.scale) && a.scale.some(x => x != null);
function groups(rows,key) {
  const map = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!map.has(id)) map.set(id,[]);
    map.get(id).push(row);
  }
  return map;
}
function bySubject(rows) {
  return groups(rows, m => m.subject.trim().toLowerCase());
}
function summary(rows) {
  if (!rows?.length) return null;
  const ambiguous = new Set(rows.map(r=>r.unit)).size > 1;
  return ambiguous ? { ambiguous:true, count:rows.length } : summarize(rows);
}

export function compare(first, second) {
  const a = bySubject(first), b = bySubject(second);
  return [...new Set([...a.keys(),...b.keys()])].map(k => {
    const before = summary(a.get(k)), after = summary(b.get(k));
    const comparable = sameScale(before,after);
    return {subject:(a.get(k) ?? b.get(k))[0].subject, before, after,
      delta:comparable ? round(after.simpleMean-before.simpleMean) : null,
      weightedDelta:comparable && before.weightedMean != null && after.weightedMean != null
        ? round(after.weightedMean-before.weightedMean) : null,
      smallSample: Math.min(before?.numericCount ?? 0,after?.numericCount ?? 0)<3};
  });
}

function weekly(marks) {
  const monday = m => {
    const start = midnight(m.date) + 3 * 60 * 60_000;
    const shift = (new Date(start).getUTCDay()+6)%7;
    return new Date(start-shift*dayLength).toISOString().slice(0,10);
  };
  return [...groups(marks,monday)].sort(([a],[b])=>a.localeCompare(b))
    .map(([week,rows])=>({week,...summarize(rows)}));
}

export async function analytics(tool,args,identity,query) {
  const { period, from, to, marks } = await diary('raw',args,identity,query);
  if (tool === 'compare_periods') {
    const next = await diary('raw',{...args, periodId:args.secondPeriodId,
      from:args.secondFrom,to:args.secondTo},identity,query);
    requireThat(to < next.from,'DATE','Первый интервал должен закончиться до начала второго.');
    return { first:{period,from,to}, second:{period:next.period,from:next.from,to:next.to},
      subjects:compare(marks,next.marks),
      note:'Только текущие оценки. Разность средних второго и первого интервалов. null — разные или неизвестные шкалы, нет данных или совпали названия дисциплин.' };
  }
  if (tool === 'simulate_marks') {
    const exact = marks.filter(m=>m.subject.toLowerCase()===args.subject.toLowerCase());
    const base = summary(exact);
    requireThat(base?.simpleMean != null && base.scale.some(x=>x!=null),'SCALE','Нужен один точный предмет с известной общей шкалой.');
    const [scale,max] = base.scale;
    const additions = args.next.map(({value,weight})=>{
      requireThat(!max || value<=max,'SCALE','Оценка превышает максимум.');
      return {value:String(value),weight,scale,max};
    });
    return {period,subject:args.subject,before:base,after:summarize([...exact,...additions]),
      note:'Сценарий с указанными оценками и весами. Итог определяет учитель.'};
  }
  const subjects = [];
  for (const rows of groups(marks,m=>m.unit).values()) {
    const weeks = weekly(rows);
    const last = weeks.slice(-3);
    const recentDecline = last.length===3 && last.every((w,i)=>!i ||
      (midnight(w.week)-midnight(last[i-1].week)===7*dayLength &&
        sameScale(last[i-1],w) && last[i-1].simpleMean>w.simpleMean));
    const overall = summarize(rows);
    const mean = args.basis==='weighted' ? overall.weightedMean : overall.simpleMean;
    subjects.push({subject:rows[0].subject,overall,weeks,recentDecline,
      smallSample:last.some(w=>w.numericCount<2),
      belowThreshold:args.threshold!=null && mean!=null && overall.scale[1]===args.maximum
        ? mean<args.threshold : null,
      byWorkType:[...groups(rows,m=>m.type || 'Без типа')].map(([type,ms])=>({type,...summarize(ms)}))});
  }
  return {period,from,to,subjects,basis:args.basis,threshold:args.threshold,maximum:args.maximum,
    note:'Снижение за три последовательные недели с оценками. Крайние недели могут быть неполными. Порог задаётся пользователем для указанного максимума, это не прогноз четвертной.'};
}
