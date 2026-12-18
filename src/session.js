import { historyStore } from './history.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { account, available, describe, Problem, requireThat } from './roles.js';

const BASE = 'https://app.eschool.center/ec-server';
const expired = Symbol('expired');
const loginFailures = new Map([
  ['1','Неверный логин или пароль. Обновите запись через login.'],
  ['2','Истёк срок действия пароля. Обновите его в eSchool.'],
  ['3','Требуется капча. Завершите проверку в eSchool.'],
  ['4','Аккаунт заблокирован. Обратитесь в eSchool.'],
  ['MFA_REQUIRED','Требуется второй фактор. Автовход остановлен.'],
]);

async function parse(response, file) {
  const chunks = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    size += chunk.length;
    requireThat(size <= (file ? 2 : 8) * 1024 * 1024, 'SIZE','Ответ слишком большой.');
    chunks.push(chunk);
  }
  if (file) {
    const bytes=Buffer.concat(chunks);
    const mimeType=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    const signatures={'application/pdf':'255044462d','image/png':'89504e470d0a1a0a','image/jpeg':'ffd8ff'};
    requireThat(bytes.length && (mimeType==='text/plain' || (Object.hasOwn(signatures,mimeType) &&
      bytes.subarray(0,8).toString('hex').startsWith(signatures[mimeType]))),
      'FILE','Допустимы PDF, текст, PNG и JPEG с подтверждённым типом.');
    return {mimeType,blob:bytes.toString('base64')};
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return null;
  try { return JSON.parse(text); } catch { return undefined; }
}

export class Session {
  #sid;
  #fetch;
  #vault;
  #generation;
  #expected;
  #identity;
  #device = randomUUID();
  #next = 0;
  #interval;
  #pause;
  draft;
  canSend = false;
  readOnly = false;
  history;
  operations(role) {
    return available(role).filter(tool => {
      if (tool === 'send_message' || tool === 'create_dialog') return this.canSend && !this.readOnly;
      if (tool === 'prepare_message') return !this.readOnly;
      if (tool === 'changes' || tool === 'change_log') return Boolean(this.history);
      return true;
    });
  }

  constructor(vault, { fetchImpl = fetch, interval = 210, readOnly = false, history } = {}) {
    this.#vault = vault;
    this.readOnly = readOnly;
    this.history = history;
    this.#fetch = fetchImpl;
    this.#interval = interval;
  }
  close() { this.#sid = undefined; this.#identity = undefined; this.draft = undefined; }
  get owner() { return this.#identity?.person; }

  async #request(path, method = 'GET', body) {
    const login = path === '/login';
    const file=path.startsWith('/files/');
    const headers = { Accept: file ? 'application/pdf,image/png,image/jpeg,text/plain' : 'application/json' };
    if (!login) {
      requireThat(this.#sid, 'SESSION','Сессия не установлена.');
      headers.Cookie = 'JSESSIONID=' + this.#sid;
    }
    if (typeof body === 'string') headers['Content-Type'] = 'application/json';
    if (this.#next > Date.now()) await wait(this.#next - Date.now());
    this.#next = Date.now() + this.#interval;
    try {
      const response = await this.#fetch(BASE + path, { method, body, headers,
        redirect: 'error', signal: AbortSignal.timeout(25000) });
      if (!login && response.status === 401) { await response.body?.cancel(); throw expired; }
      const data = await parse(response,file && response.ok);
      const cookie = response.headers.getSetCookie().map(s => /^JSESSIONID=([\w.~-]+)(?:;|$)/i.exec(s)?.[1]).find(Boolean);
      if (login) {
        const code = data?.challengeToken ? 'MFA_REQUIRED' : String(data?.code ?? data);
        if (!response.ok || (loginFailures.has(code) && (data?.code || data?.challengeToken || !cookie))) {
          throw new Problem('LOGIN', loginFailures.get(code) || 'Вход отклонён. Проверьте доступ в eSchool.');
        }
        requireThat(cookie, 'LOGIN','eSchool не выдал сессию.');
        this.#sid = cookie;
        return;
      }
      requireThat(response.ok && !data?.noAccess, 'ACCESS', 'Запрос отклонён eSchool. Проверьте роль и права.');
      if (path === '/state' && [false,0,'0'].includes(data?.authenticated)) throw expired;
      if (cookie) this.#sid = cookie;
      requireThat(data !== undefined || path.startsWith('/setUser/'));
      return data;
    } catch (error) {
      if (error === expired || error instanceof Problem) throw error;
      throw new Problem('NETWORK','Не удалось получить ответ eSchool. Проверьте подключение.');
    }
  }

  #settings() {
    const data = this.#vault.read();
    requireThat(data?.generation && data.username && data.password && (data.person || !data.selected), 'SETUP',
      'Выполните команду login в личном терминале. Не передавайте пароль агенту.');
    if (this.#generation && (this.#generation !== data.generation || this.#expected !== data.selected)) {
      this.close();
      throw new Problem('ACCOUNT','Аккаунт или выбор роли изменился в другом процессе. Перезапустите MCP.');
    }
    if (data.historyKey && !this.history) this.history = historyStore(data.historyKey);
    this.#generation = data.generation;
    this.#expected = data.selected;
    return data;
  }

  async #snapshot() {
    const next = account(await this.#request('/state'));
    const { person } = this.#settings();
    requireThat((!person || next.person === person) && (!this.#identity || next.person === this.#identity.person),
      'ACCOUNT','Сменился владелец. Выполните login заново.');
    if (this.#identity && next.active?.id !== this.#identity.active?.id) this.draft = undefined;
    this.#identity = next;
    return next;
  }

  async #change(role) {
    this.draft = undefined;
    try {
      await this.#request('/setUser/' + role.uid, 'PUT');
      const after = await this.#snapshot();
      requireThat(after.active?.id === role.id, 'ROLE','Смена роли не подтверждена eSchool.');
      return after;
    } catch (error) {
      this.close();
      if (error === expired) throw new Problem('ROLE','Сессия прервалась при смене роли. Проверьте roles.');
      throw error;
    }
  }

  async #start() {
    const data = this.#settings();
    const form = new URLSearchParams({
      username: data.username, password: createHash('sha256').update(data.password).digest('hex'),
      device: JSON.stringify({ cliType:'web', cliVer:'unknown', deviceId:this.#device,
        deviceName:'eSchool MCP', deviceModel:'PC', cliOs:process.platform, pushToken:'', cliOsVer:null }),
    });
    try {
      await this.#request('/login','POST',form);
      const identity = await this.#snapshot();
      const chosen = identity.roles.find(role => role.id === data.selected);
      if (chosen && chosen.id !== identity.active?.id) return await this.#change(chosen);
      return identity;
    } catch (error) {
      this.close();
      if (error === expired) throw new Problem('LOGIN','eSchool не подтвердил вход.');
      throw error;
    } finally { form.delete('username'); form.delete('password'); }
  }

  #description(identity) {
    return { name: identity.name, roles: identity.roles.map(r => ({...describe(r), operations:this.operations(r)})),
      readOnly:this.readOnly, formConfirmation:this.canSend, historyEnabled:Boolean(this.history),
      current: identity.active?.id ?? null,
      selected: identity.roles.find(r => r.id === this.#expected)?.id ?? null,
      needsSelection: !this.#expected || identity.active?.id !== this.#expected };
  }

  // An expired preflight may retry. Never replay a write after entering its handler.
  async run(tool, args, perform) {
    if (tool === 'resume_login') { this.#pause = undefined; this.close(); tool = 'roles'; }
    if (this.#pause) throw this.#pause;
    const reuse = Boolean(this.#sid);
    try {
      this.#settings();
      for (let attempt = 0; ; attempt++) {
        let started = false;
        try {
          const identity = this.#sid ? await this.#snapshot() : await this.#start();
          started = true;
          if (tool === 'roles') return this.#description(identity);
          if (tool === 'switch_role') {
            this.draft = undefined;
            const role = identity.roles.find(r => r.id === args.roleId);
            requireThat(role, 'ROLE','Выберите назначенную роль из roles.');
            const updated = role.id === identity.active?.id ? identity : await this.#change(role);
            this.#vault.select(this.#generation, role.id);
            this.#expected = role.id;
            return this.#description(updated);
          }
          const role = identity.active;
          if (!role || role.id !== this.#expected) {
            this.draft = undefined;
            throw new Problem('ROLE','Текущая роль не соответствует выбранной. Проверьте roles и выберите switch_role.');
          }
          requireThat(available(role).includes(tool), 'DENIED','Операция недоступна в выбранной роли.');
          if (['send_message','create_dialog','prepare_message'].includes(tool)) {
            requireThat(!this.readOnly, 'READ_ONLY', 'Запущен режим чтения.');
            if (tool !== 'prepare_message') requireThat(this.canSend, 'FORM','Клиент не поддерживает подтверждение.');
          }
          requireThat(this.operations(role).includes(tool), 'DISABLED','Функция отключена. Проверьте настройки и roles.');
          return await perform(identity, this.#request.bind(this));
        } catch (err) {
          if (err !== expired) throw err;
          this.close();
          if (started && ['send_message','create_dialog','switch_role'].includes(tool))
            throw new Problem('SESSION','Сессия прервалась. Проверьте диалог. Потребуется новый предпросмотр.');
          if (!reuse || attempt)
            throw new Problem('SESSION','Сессия истекла. Проверьте роли. Отправка автоматически не повторяется.');
        }
      }
    } catch (error) {
      if (['LOGIN','ACCOUNT','IDENTITY','SETUP','VAULT'].includes(error.code)) {
        this.close();
        this.#pause = error;
      }
      throw error;
    }
  }

  async verifySender(expected) {
    const fresh = await this.#snapshot();
    requireThat(fresh.active?.id === expected.active.id && fresh.name === expected.name &&
      fresh.active.title === expected.active.title && fresh.active.school === expected.active.school,
      'SENDER','Изменился отправитель. Запросите новый предпросмотр.');
  }
}
