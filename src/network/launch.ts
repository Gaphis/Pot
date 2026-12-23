import { spawn } from 'node:child_process';
import { protocolEnv } from './qq.js';

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('Usage: node bin/network/launch.js <protocol executable> [args...]');
const child = spawn(command, args, { env: protocolEnv(process.env), stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => child.kill(signal));
child.once('error', () => { console.error('Protocol process failed to launch.'); process.exitCode = 1; });
child.once('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1); });
