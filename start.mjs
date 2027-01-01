import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const [major, minor] = process.versions.node.split('.').map(Number);
const args = process.argv.slice(2);
const command = args[0];
const launcher = process.platform === 'win32' ? '.\\start.cmd' : './start.sh';

function run(argv, env, probe = false) {
  const result = spawnSync(process.execPath, argv, {
    stdio: probe ? ['ignore','pipe','inherit'] : 'inherit', encoding: 'utf8', env,
  });
  if (result.error) throw result.error;
  if (result.stdout) process.stdout.write(result.stdout);
  process.exitCode = result.status ?? 1;
  return result.status === 0 && !result.stdout;
}

async function start() {
  if (command === '-h' || command === '--help') {
    for (const example of ['[--port 8787] [--api-only]', 'restart [--port 8787]', 'auth login openai-codex',
      'auth check --provider openai-codex', 'pi   # 在 Pi 中用 /model 选择模型'])
      console.log(launcher + ' ' + example);
    if (process.platform === 'win32') console.log('PowerShell 也可使用 .\\start.ps1，参数相同。');
    return;
  }
  if (major < 22 || (major === 22 && minor < 19)) throw Error('Pot 需要 Node.js 22.19 或更新版本。');
  const cli = command === 'auth' || command === 'pi';
  const restart = command === 'restart';
  const hostArgs = ['--bridges','--onebot-send','--qq-images','--qq-search',...args];
  const clean = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(DEEPSEEK|OPENAI)_API_KEY$/i.test(key)));
  if (existsSync('src/build.mjs')) {
    // Check before replacing live files. Auth and restart must still work while online.
    if (!cli && !restart && !run(['src/admin/launch.ts',...hostArgs], clean, true)) return;
    if (!run(['src/build.mjs'], clean)) return;
  }
  if (cli) {
    if (!existsSync('bin/bridge/pi-cli.js')) throw Error('此安装不含 Pi CLI，请在完整源码目录运行该命令。');
    const { runPiCli } = await import('./bin/bridge/pi-cli.js');
    process.exitCode = runPiCli(command === 'pi' ? args.slice(1) : args);
    return;
  }
  // Keep Host in the foreground so shutdown signals reach the supervisor.
  if (restart) {
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENAI_API_KEY;
    process.argv = [process.execPath,resolve('bin/admin/restart.js'),'--allow-full',...args.slice(1)];
    await import('./bin/admin/restart.js');
  } else {
    process.argv = [process.execPath,resolve('bin/admin/host.js'),...hostArgs];
    await import('./bin/admin/host.js');
  }
}

start().catch(error => { console.error(error.message); process.exitCode = 1; });
