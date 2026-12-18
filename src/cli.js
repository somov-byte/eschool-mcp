#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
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
    vault.save(record);
    console.log('Сохранено в хранилище ОС. Перезапустите MCP. Проверьте роль через roles.');
  } finally { rl.close(); }
}

async function main() {
  requireThat(process.argv.length <= 3, 'ARGS','Не передавайте логин или пароль аргументами.');
  if (command === 'config') {
    console.log(JSON.stringify({mcpServers:{eschool:{command:process.execPath,args:[executable,'serve']}}},null,2));
  } else if (command === 'toml') {
    console.log('[mcp_servers.eschool]');
    console.log('command = ' + JSON.stringify(process.execPath));
    console.log('args = [' + JSON.stringify(executable) + ', "serve"]');
    console.log('tool_timeout_sec = 150');
    console.log('[mcp_servers.eschool.tools.send_message]');
    console.log('approval_mode = "prompt"');
  } else if (command === 'login') {
    await login();
  } else if (command === 'forget') {
    requireThat(process.stdin.isTTY && process.stdout.isTTY, 'TTY','Выполните forget в личном терминале.');
    const rl = createInterface({input:process.stdin,output:process.stdout});
    try {
      if (await rl.question('Удалить локальную запись? Введите ДА: ') === 'ДА') {
        (await openVault()).forget();
        console.log('Локальная запись удалена. Остановите запущенные экземпляры MCP.');
      }
    } finally { rl.close(); }
  } else if (command === 'serve') {
    const vault = await openVault();
    await createServer(vault).connect(new StdioServerTransport());
  } else {
    console.log('node src/cli.js login | config | toml | serve | forget');
  }
}
main().catch(error => {
  console.error(error instanceof Problem ? error.message : 'Не удалось завершить операцию. Данные входа скрыты.');
  process.exitCode = 1;
});
