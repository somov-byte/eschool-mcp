import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';

const cwd=fileURLToPath(new URL('../',import.meta.url));
function git(args) {
  return execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],
    env:{...process.env,GIT_TERMINAL_PROMPT:'0'},timeout:60_000}).trim();
}
try {
  const [tag,expected]=process.argv.slice(2);
  if (!/^v\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(tag) || !/^[a-f0-9]{40}$/.test(expected))
    throw Error();
  const folder=resolve(cwd,'..','eschool-mcp-'+tag);
  const origin=git(['remote','get-url','origin']);
  if (!/^https:\/\/github\.com\/[A-Za-z0-9-]+\/eschool-mcp(?:\.git)?$/.test(origin) ||
      existsSync(folder) || git(['status','--porcelain'])) throw Error();
  const ref='refs/tags/'+tag;
  git(['fetch','--no-tags','origin',ref]);
  const hash=git(['rev-parse','FETCH_HEAD^{commit}']);
  if (hash!==expected) throw Error();
  git(['clone','--no-checkout','--no-tags','--depth','1','--branch',tag,origin,folder]);
  if (git(['-C',folder,'rev-parse','HEAD'])!==expected) throw Error();
  git(['-C',folder,'-c','advice.detachedHead=false','checkout','--detach',expected]);
  console.log(git(['diff','--stat','HEAD',expected]));
  console.log('Новая копия проверена по SHA. Проверьте изменения, установите зависимости и запустите тесты в новой папке.');
} catch {
  console.error('Обновление остановлено. Проверьте тег, полный SHA, адрес origin, чистоту репозитория и наличие свободного пути. Текущая версия сохранена.');
  process.exitCode=1;
}
