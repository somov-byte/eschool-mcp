import { createHash, randomUUID } from 'node:crypto';
import { plain, positive, Problem, requireThat } from './roles.js';
import { day, list } from './diary.js';

function message(t,identity) {
  const text = plain(t.msg);
  // Best effort only. Never try to extract credentials for an agent.
  const redacted = /парол|логин|код (доступа|подтверждения|входа)|password|passcode|one.time code|access_token|\/login\?/iu.test(text);
  return { messageId:t.msgId, author:plain(t.senderFio), date:t.sendDt ?? t.showDate,
    number:t.msgNum, replyTo:t.replayToId ?? null,
    mine:positive(Number(t.senderId)) ? Number(t.senderId)===identity.person : null,
    fileNames:redacted ? [] : (Array.isArray(t.attachInfo) ? t.attachInfo : []).map(f=>plain(f.fileName)).filter(Boolean),
    text:redacted ? '[Возможные данные входа скрыты]' : text.slice(0,6000), redacted,
    attachments:t.attachCount };
}

function header(t) {
  const group = Number(t.dlgType) === 2;
  const recipient = plain(group ? t.subject : t.senderFio);
  let audience;
  if (group) {
    if (Number(t.isAllowReplay) === 1) audience = 'Автор и администраторы диалога';
    if (Number(t.isAllowReplay) === 2) audience = 'Все участники диалога';
  } else if (Number(t.dlgType) === 1) audience = 'Личный диалог';
  return { threadId:Number(t.threadId), group, recipient, audience };
}
async function target(query, threadId) {
  const raw = await query('/chat/thread?threadId=' + threadId);
  const info = header(raw);
  requireThat(info.threadId === threadId && info.recipient && info.audience && !raw.senderInvalid
    && !raw.closeDate && !raw.isSystem && !raw.isNotify, 'TARGET','Нет подтверждённого адресата или права ответа.');
  return { ...info, senderId:raw.senderId };
}

export async function chat(tool, args, identity, query, session, confirm) {
  const { threadId, before, limit = 20 } = args;
  if (tool === 'inbox' || tool === 'search_messages') return scan(tool,args,identity,query);
  if (tool === 'find_contacts' || tool === 'create_dialog') return contacts(tool,args,identity,query,session,confirm);
  if (tool === 'threads' || tool === 'messages') {
    const dialogs = tool === 'threads';
    const params = new URLSearchParams(dialogs
      ? {row:1,rowsCount:limit,newOnly:false,starredOnly:false}
      : {threadId,rowStart:1,rowsCount:limit,getNew:false,isSearch:false});
    if (before) params.set(dialogs ? 'msgNum':'msgStart',before);
    // PUT retrieves a page, without calling the read-receipt method.
    const data = dialogs ? await query('/chat/threads?' + params)
      : await query('/chat/messages?' + params,'PUT',JSON.stringify({searchText:null,msgNums:null}));
    const rows = list(data).slice(0,limit);
    return { items: rows.map(t => dialogs
      ? { ...header(t), unread:t.newReplayCount,latest:t.msgNum,closed:Boolean(t.closeDate),last:t.showDate }
      : message(t,identity)),
      beforeForOlder:rows.at(-1)?.msgNum ?? null };
  }
  const role = identity.active;
  const sender = { name:identity.name, roleId:role.id, role:role.title, school:role.school };
  const previous = session.draft;
  session.draft = undefined;
  if (tool === 'prepare_message') {
    const {senderId,...recipient} = await target(query,threadId);
    const preview = { draftId:randomUUID(), sender, ...recipient, text:args.text,
      expires:new Date(Date.now() + 5 * 60_000).toISOString() };
    session.draft = { preview, senderId };
    return structuredClone(preview);
  }

  const p = previous?.preview;
  const valid = () => requireThat(p && p.draftId === args.draftId && Date.now() < Date.parse(p.expires)
    && JSON.stringify(p.sender) === JSON.stringify(sender), 'DRAFT','Согласуйте новый предпросмотр.');
  valid();
  requireThat(await confirm(p), 'CANCELLED','Отправка не подтверждена.');
  valid();
  await session.verifySender(identity);
  const now = await target(query,p.threadId);
  requireThat(now.senderId === previous.senderId && now.group === p.group &&
    now.recipient === p.recipient && now.audience === p.audience,
    'TARGET','Изменился адресат или видимость сообщения. Согласуйте заново.');
  valid();
  const form = new FormData();
  form.set('msgText',p.text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'));
  form.set('threadId',String(p.threadId));
  form.set('msgUID',String(Date.now()));
  const uncertain = new Problem('UNKNOWN','Доставка не подтверждена. Проверьте диалог. Не повторяйте отправку.');
  let receipt;
  try { receipt = await query('/chat/sendNew','POST',form); }
  catch { session.close(); throw uncertain; }
  if (receipt?.msgId < 0 || receipt?.prsCount < 0) throw new Problem('REJECTED','eSchool отклонил отправку.');
  if (!positive(receipt?.msgId) || (receipt.message?.threadId != null &&
    Number(receipt.message.threadId) !== p.threadId)) throw uncertain;
  return { messageId:receipt.msgId, threadId:p.threadId, sender };
}

const fold = s=>s.toLowerCase().replaceAll('ё','е');
export function classify(m, newer, thread) {
  const labels=[];
  if (m.redacted || m.mine!==false) return labels;
  const answered = newer.some(n=>n.mine && (n.replyTo===m.messageId || (!thread.group && !n.replyTo)));
  const request = /\?|прошу|просим|подскаж|ответьте|сообщите|подтвердите|скажите/iu.test(m.text);
  if (request && !answered && !thread.closed && thread.audience) labels.push(thread.group?'groupQuestion':'possibleReply');
  if (/заполн|зарегистр|подписать|подпиш|принес|оплат|сдать|сдайте|подтверд|пришлите|отправьте|выберите/iu.test(m.text))
    labels.push('action');
  if (/собран|отмен|перенос|перенес|изменени|экскурс|важно|срочно|срок|до \d/iu.test(m.text)) labels.push('announcement');
  return labels;
}

async function scan(tool,args,identity,query) {
  requireThat(!args.from || !args.to || args.from<=args.to,'DATE','Проверьте интервал.');
  const page=await chat('threads',{limit:args.dialogs,before:args.before},identity,query);
  const matches=[],coverage=[];
  let skipped=0, total=0;
  for (const t of page.items) {
    if (!positive(t.threadId) || coverage.some(c=>c.threadId===t.threadId)) continue;
    const {items,beforeForOlder}=await chat('messages',{threadId:t.threadId,limit:args.depth},identity,query);
    const rows=[...new Map(items.filter(m=>positive(m.messageId)).map(m=>[m.messageId,m])).values()];
    const ordered=rows.every(m=>positive(m.number));
    rows.sort((a,b)=>ordered?b.number-a.number:b.messageId-a.messageId);
    coverage.push({threadId:t.threadId,recipient:t.recipient,unread:t.unread,checked:rows.length,
      olderCursor:beforeForOlder,orderBy:ordered?'msgNum':'msgId'});
    for (const [index,m] of rows.entries()) {
      const date=day(m.date);
      if (m.redacted || (!date && (args.from || args.to)) || (m.mine===null && tool==='inbox')) {skipped++;continue;}
      if ((args.from && date<args.from) || (args.to && date>args.to)) continue;
      const labels=classify(m,rows.slice(0,index),t);
      if (tool==='inbox' && (!labels.length || (args.kind && !labels.includes(args.kind)))) continue;
      if (args.text && !fold(m.text).includes(fold(args.text))) continue;
      if (args.author && !fold(m.author).includes(fold(args.author))) continue;
      total++;
      if (matches.length<40) matches.push({threadId:t.threadId,recipient:t.recipient,messageId:m.messageId,
        author:m.author,date:m.date,labels,text:m.text.slice(0,450),truncated:m.text.length>450});
    }
  }
  return {coverage,beforeForOlder:page.beforeForOlder,skipped,total,matches,
    note:'Только просмотренные страницы. Метки предположительны. Ответ в личном диалоге мог касаться другого вопроса. Групповой вопрос не обязательно адресован вам. Действие могло быть выполнено вне чата.'};
}

async function contacts(tool,args,identity,query,session,confirm) {
  const read=async()=>list(await query('/usr/getUserListSearch')).flatMap(c=>{
    if (!positive(c.prsId) || c.prsId===identity.person || !plain(c.fio)) return [];
    const contactId=createHash('sha256').update(JSON.stringify([identity.active.id,c.prsId])).digest('hex').slice(0,24);
    return [{contactId,name:plain(c.fio),group:plain(c.groupName),person:c.prsId}];
  });
  if (tool==='find_contacts') {
    const selected=(await read()).filter(c=>fold(c.name+' '+c.group).includes(fold(args.name)));
    return {matches:selected.slice(0,10).map(({person,...view})=>view),more:selected.length>10};
  }
  session.draft=undefined;
  const getOne=async()=>{
    const matches=(await read()).filter(c=>c.contactId===args.contactId);
    requireThat(matches.length===1,'TARGET','Снова выберите доступный контакт.');
    return matches[0];
  };
  const contact=await getOne();
  const existing=async()=>{
    const ids=await query('/chat/privateThreads');
    requireThat(ids && typeof ids==='object' && !Array.isArray(ids));
    const id=ids[contact.person];
    requireThat(id==null || positive(Number(id)));
    return Number(id)||null;
  };
  let threadId=await existing();
  if (threadId) return {threadId,created:false};
  const sender={name:identity.name,role:identity.active.title,school:identity.active.school};
  requireThat(await confirm({sender,contact}), 'CANCELLED','Создание диалога отменено.');
  await session.verifySender(identity);
  requireThat(JSON.stringify(await getOne())===JSON.stringify(contact),'TARGET','Получатель изменился.');
  threadId=await existing();
  if (threadId) return {threadId,created:false};
  await session.verifySender(identity);
  try {
    threadId=Number(await query('/chat/saveThread','PUT',JSON.stringify({
      threadId:null,senderId:null,imageId:null,subject:null,isAllowReplay:2,isGroup:false,interlocutor:contact.person
    })));
    requireThat(positive(threadId) && await existing()===threadId);
  } catch {
    session.close();
    throw new Problem('UNKNOWN','Создание не подтверждено. Проверьте диалоги перед следующей попыткой.');
  }
  return {threadId,created:true};
}
