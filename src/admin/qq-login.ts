// Machine-local QQ login. Only credentials accepted by the gateway are committed.
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { credentialsSchema, type Credentials } from '../plugin/qq/gateway.js';

const record = z.strictObject({
  version: z.literal(1),
  scheme: z.enum(['dpapi', 'local-key']),
  sealed: z.base64().min(40).max(16384),
  autoConnect: z.boolean(),
});
const useWindows = process.platform === 'win32' || /microsoft/i.test(release());

function windowsProtect(bytes: Buffer, operation: 'Protect' | 'Unprotect') {
  const exe = process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    : '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  // A fixed script and anonymous pipes keep the credential out of argv, logs and temporary files.
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $inBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $purpose = [Text.Encoding]::UTF8.GetBytes('Pot/QQ/v1')
    $result = [Security.Cryptography.ProtectedData]::${operation}($inBytes, $purpose, $scope)
    [Console]::Out.Write([Convert]::ToBase64String($result))
  `;
  const proc = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', script], {
    input: bytes.toString('base64'), windowsHide: true, timeout: 5000, maxBuffer: 32768,
  });
  if (proc.status !== 0 || !proc.stdout?.length) throw new Error('Windows DPAPI unavailable');
  return Buffer.from(proc.stdout.toString('ascii').trim(), 'base64');
}

// Native Unix installations keep the encryption key outside the project and its archives.
// A DPAPI error under WSL must never cause a silent switch to another backend.
function unixKey(create: boolean) {
  const dir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'pot');
  const file = join(dir, 'qq.key');
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const check = (path: string, directory: boolean) => {
    const st = lstatSync(path);
    if (!(directory ? st.isDirectory() : st.isFile()) || st.uid !== process.getuid?.() || (st.mode & 0o077)) {
      throw new Error('QQ key storage must be private to the owner');
    }
  };
  check(dir, true);
  if (create && !existsSync(file)) writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
  check(file, false);
  return readFileSync(file);
}

function sealLocal(bytes: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', unixKey(true), iv);
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function openLocal(bytes: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', unixKey(false), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
}

// Local-only sealed values. A failed machine protector must never result
// in plaintext storage.
export function sealForMachine(bytes:Buffer) {
  const blob = useWindows ? windowsProtect(bytes, 'Protect') : sealLocal(bytes);
  return {scheme:useWindows ? 'dpapi' : 'local-key',sealed:blob.toString('base64')};
}

export function openForMachine(data: {scheme:string; sealed:string}) {
  if (data.scheme !== (useWindows ? 'dpapi' : 'local-key')) throw new Error('Unexpected machine protector');
  const blob = Buffer.from(data.sealed, 'base64');
  return useWindows ? windowsProtect(blob, 'Unprotect') : openLocal(blob);
}

export class QQLoginStore {
  private readonly file: string;
  constructor(dir: string) {
    this.file = join(dir, 'qq-login.local.json');
  }

  get exists() { return existsSync(this.file); }

  private envelope() {
    return record.parse(JSON.parse(readFileSync(this.file, 'utf8')));
  }

  private write(data: z.infer<typeof record>) {
    const tmp = this.file + '.tmp';
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(tmp, this.file);
  }

  save(login: Credentials) {
    const bytes = Buffer.from(JSON.stringify(credentialsSchema.parse(login)));
    this.write(record.parse({ version: 1, ...sealForMachine(bytes), autoConnect: true }));
  }

  load() {
    const { scheme, sealed, autoConnect } = this.envelope();
    const blob = Buffer.from(sealed, 'base64');
    const plain = scheme === 'dpapi' ? windowsProtect(blob, 'Unprotect') : openLocal(blob);
    return { login: credentialsSchema.parse(JSON.parse(plain.toString('utf8'))), autoConnect };
  }

  setAutoConnect(enabled: boolean) {
    const data = this.envelope();
    if (data.autoConnect !== enabled) this.write({ ...data, autoConnect: enabled });
  }

  forget() {
    rmSync(this.file + '.tmp', { force: true });
    rmSync(this.file, { force: true });
  }
}
