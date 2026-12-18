import { Problem, requireThat } from './roles.js';

// No fallback to plaintext files or environment variables.
export async function openVault() {
  try {
    const { Entry } = await import('@napi-rs/keyring');
    const entry = new Entry('eschool-mcp', 'local-v1', { linux: { store: 'secret-service' } });
    return {
      read() {
        try {
          const raw = entry.getPassword();
          return raw ? JSON.parse(raw) : null;
        } catch { throw unavailable(); }
      },
      save(data) {
        try { entry.setPassword(JSON.stringify(data)); } catch { throw unavailable(); }
      },
      select(generation, selected) {
        const data = this.read();
        requireThat(data && generation === data.generation, 'ACCOUNT', 'Настройки изменились. Перезапустите MCP.');
        this.save({ ...data, selected });
      },
      forget() {
        try { entry.deleteCredential(); } catch { throw unavailable(); }
      },
    };
  } catch { throw unavailable(); }
}
function unavailable() {
  return new Problem('VAULT','Нет доступа к системному хранилищу. Проверьте вход в ОС и доступность связки ключей.');
}
