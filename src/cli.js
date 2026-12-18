#!/usr/bin/env node
import { briefing } from './briefing.js';
import { clearHistory } from './history.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './mcp.js';
import { openVault } from './vault.js';
import { Session } from './session.js';
import { Problem, requireThat } from './roles.js';

const executable = fileURLToPath(import.meta.url);
const command = process.argv[2] ?? 'serve';

async function login() {
  requireThat(process.stdin.isTTY && process.stdout.isTTY,'TTY','Запустите login лично в интерактивном терминале.');
  const vault = await openVault();
  let muted = false;
  const output = new Writable({ write(chunk, _, done) {
    if (!muted) process.stdout.write(chunk);
    done();
  } });
  const rl = createInterface({input:process.stdin,output,terminal:true,historySize:0});
  const abort = new AbortController();
  rl.on('SIGINT', () => abort.abort());
  const ask = question => rl.question(question, { signal:abort.signal });
  try {
    if (vault.read() && (await ask('Заменить существующее подключение? Введите ДА: ')).trim() !== 'ДА') return;
    const username = (await ask('Логин eSchool: ')).trim();
    process.stdout.write('Пароль (ввод скрыт): ');
    muted = true;
    const password = await ask('');
    muted = false;
    console.log();
    requireThat(username && password, 'INPUT','Введите логин и пароль.');
    const record = {username,password,generation:randomUUID()};
    const session = new Session({read:() => record});
    const info = await session.run('roles',{});
    record.person = session.owner;
    session.close();
    requireThat(info.roles.length,'ROLE','Нет доступных профилей.');
    console.log('Вход выполнен. Выберите профиль для работы с агентом.');
    info.roles.forEach((r,i) => console.log(i+1, r.role, r.school, r.roleId.slice(-6)));
    const index = info.roles.length === 1 ? 0 : Number(await ask('Номер профиля: ')) - 1;
    const role = info.roles[index];
    requireThat(role,'ROLE','Профиль не выбран, запись не сохранена.');
    record.selected = role.roleId;
    clearHistory();
    vault.save(record);
    console.log('Сохранено в хранилище ОС. Перезапустите MCP. Проверьте роль через roles.');
  } finally { rl.close(); }
}

async function main() {
  requireThat(process.argv.length <= 3, 'ARGS','Не передавайте логин или пароль аргументами.');
  const readOnly=command.endsWith('-readonly');
  const mode=readOnly ? 'serve-readonly' : 'serve';
  if (['daily','weekly'].includes(command)) {
    const session=new Session(await openVault(),{readOnly:true});
    try {
      const result=await session.run('briefing',{},(identity,query)=>
        briefing('briefing',{mode:command},identity,query));
      console.log(JSON.stringify(result,null,2));
    } finally {session.close();}
  } else if (command === 'doctor') {
    const [major,minor]=process.versions.node.split('.').map(Number);
    const ok=major>22 || (major===22 && minor>=14);
    const report={node:process.versions.node, nodeSupported:ok, platform:process.platform,
      keyring:false, configured:false, roleSaved:false, history:false, network:'not checked'};
    try {
      const record=(await openVault()).read();
      report.keyring=true;
      report.configured=Boolean(record?.person && record.username && record.password);
      report.roleSaved=Boolean(record?.selected);
      report.history=Boolean(record?.historyKey);
    } catch { /* No native errors, paths or secrets in diagnostics. */ }
    console.log(JSON.stringify(report,null,2));
    if (!ok || !report.keyring) process.exitCode=1;
  } else if (['history-on','history-off','history-clear'].includes(command)) {
    requireThat(process.stdin.isTTY && process.stdout.isTTY,'TTY','Управляйте историей в личном терминале.');
    const vault=await openVault();
    const record=vault.read();
    requireThat(record?.person,'SETUP','Сначала выполните login.');
    const enable=command==='history-on';
    if (enable && record.historyKey) {console.log('История уже включена.');return;}
    const rl=createInterface({input:process.stdin,output:process.stdout});
    try {
      const question=enable?'Сохранять локально историю изменений до 30 дней между очистками?':
        command==='history-off'?'Отключить и удалить историю всех ролей?':'Очистить историю всех ролей?';
      if (await rl.question(question+' Введите ДА: ')!=='ДА') return;
      clearHistory();
      if (enable || (command==='history-clear' && record.historyKey))
        record.historyKey=randomBytes(32).toString('base64');
      else delete record.historyKey;
      vault.save({...record,generation:randomUUID()});
      console.log('Готово. Перезапустите MCP.');
    } finally {rl.close();}
  } else if (['config','config-readonly'].includes(command)) {
    console.log(JSON.stringify({mcpServers:{eschool:{command:process.execPath,args:[executable,mode]}}},null,2));
  } else if (['toml','toml-readonly'].includes(command)) {
    console.log('[mcp_servers.eschool]');
    console.log('command = ' + JSON.stringify(process.execPath));
    console.log('args = [' + JSON.stringify(executable) + ', "' + mode + '"]');
    console.log('tool_timeout_sec = 150');
    if (!readOnly) for (const tool of ['send_message','create_dialog']) {
      console.log('[mcp_servers.eschool.tools.'+tool+']');
      console.log('approval_mode = "prompt"');
    }
  } else if (command === 'login') {
    await login();
  } else if (command === 'forget') {
    requireThat(process.stdin.isTTY && process.stdout.isTTY, 'TTY','Выполните forget в личном терминале.');
    const rl = createInterface({input:process.stdin,output:process.stdout});
    try {
      if (await rl.question('Удалить локальную запись? Введите ДА: ') === 'ДА') {
        (await openVault()).forget();
        clearHistory();
        console.log('Локальная запись удалена. Остановите запущенные экземпляры MCP.');
      }
    } finally { rl.close(); }
  } else if (['serve','serve-readonly'].includes(command)) {
    const vault = await openVault();
    await createServer(vault,{readOnly}).connect(new StdioServerTransport());
  } else {
    console.log('node src/cli.js login | doctor | daily | weekly | config[-readonly] | toml[-readonly] | serve[-readonly] | history-on | history-off | history-clear | forget');
  }
}
main().catch(error => {
  console.error(error instanceof Problem ? error.message : 'Не удалось завершить операцию. Данные входа скрыты.');
  process.exitCode = 1;
});
