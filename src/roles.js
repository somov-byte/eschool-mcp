import { createHash } from 'node:crypto';

export class Problem extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export function requireThat(ok, code = 'FORMAT', message = 'Неожиданный ответ eSchool.') {
  if (!ok) throw new Problem(code, message);
}
export const positive = n => Number.isSafeInteger(n) && n > 0;
export const plain = value => typeof value !== 'string' ? '' : value
  .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')
  .replace(/&(?:amp|lt|gt|quot|nbsp|#34|#39|#43);/g, s =>
    ({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&nbsp;':' ','&#34;':'"','&#39;':"'",'&#43;':'+'})[s])
  .replace(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/gu, '').trim();

const parent = ['students','periods','marks','statistics','final_marks','schedule','homework',
  'compare_periods','trends','simulate_marks','study_plan','material','attendance','family_summary','briefing','digest','changes','change_log',
  'threads','messages','inbox','search_messages','find_contacts','create_dialog','prepare_message','send_message'];
const student = ['schedule','homework','study_plan','material','attendance'];
const teacher = ['my_lessons','teaching_week','lesson_review'];
const office = ['school_day','school_week','school_review'];
const policies = new Map([
  ['P', ['Родитель', parent]], ['S', ['Ученик', student]],
  ['T', ['Учитель', teacher]], ['TE', ['Педагог дополнительного образования', teacher]],
  ['CT',['Классный руководитель',['my_classes','class_week','class_review']]],
  ['D', ['Директор', office]], ['DE', ['Заместитель директора', office]],
  ['A', ['Администрация', office]],
  // Сотрудник школы: сайт даёт ему расписание всей организации и журналы уроков (проверено 2026-12-18).
  ['AC', ['Сотрудник', office]],
]);
export const controls = ['roles','switch_role','resume_login'];
export const available = role => [...controls, ...(policies.get(role?.code)?.[1] ?? [])];
export function describe(role) {
  return { roleId: role.id, code: role.code, role: role.title, school: role.school,
    operations: available(role) };
}

export function account(state) {
  const user = state?.user;
  const profile = state?.profile;
  const person = Number(user?.prsId ?? profile?.prsId ?? user?.currentPosition?.prsId);
  const name = [profile?.lastName, profile?.firstName, profile?.middleName].map(plain).filter(Boolean).join(' ')
    || plain(user?.fio);
  requireThat(positive(person) && name && Array.isArray(user.positions), 'IDENTITY',
    'eSchool не подтвердил владельца и список ролей.');
  const roles = [];
  for (const p of user.positions) {
    const uid = Number(p.userId);
    if (!positive(uid) || [false,0,'0','false'].includes(p.isActive) ||
        [p.isDeleted,p.isBlocked,p.isDisabled].some(v => [true,1,'1','true'].includes(v))) continue;
    const org = Number(p.orgId ?? 0);
    const code = String(p.posTypeCode ?? '');
    if (!Number.isSafeInteger(org) || !/^[A-Z_0-9]{1,24}$/.test(code)) continue;
    const id = createHash('sha256').update(JSON.stringify([person,uid,org,code])).digest('hex').slice(0,24);
    requireThat(!roles.some(r => r.uid === uid), 'ROLES', 'Неоднозначные роли в eSchool.');
    roles.push({ id, uid, code, org, school: plain(p.orgName ?? p.orgNameShort) || (org ? '№ ' + org : '—'),
      title: plain(p.posName) || policies.get(code)?.[0] || code });
  }
  const current = user.currentPosition;
  const active = roles.find(r => r.uid === Number(current?.userId ?? user.userId) &&
    r.code === current?.posTypeCode && (current.orgId == null || r.org === Number(current.orgId)));
  return { person, name, roles, active, groups:current?.myGroups ?? [], children: current?.myChildren ?? user.myChildren };
}
