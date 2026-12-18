import { randomUUID } from 'node:crypto';
import { plain, positive, Problem, requireThat } from './roles.js';
import { list } from './diary.js';

function message(t) {
  const text = plain(t.msg);
  // Best effort only. Never try to extract credentials for an agent.
  const redacted = /парол|логин|код (доступа|подтверждения|входа)|password|passcode|one.time code|access_token|\/login\?/iu.test(text);
  return { messageId:t.msgId, author:plain(t.senderFio), date:t.sendDt ?? t.showDate,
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
      ? { ...header(t), unread:t.newReplayCount,closed:Boolean(t.closeDate),last:t.showDate }
      : message(t)),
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
