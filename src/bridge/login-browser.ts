import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import type { LoginFlow } from './auth-flow.js';

const powershell=process.platform==='win32'
  ? join(process.env.SystemRoot??'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe')
  : '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
export const windowsBrowser=(process.platform==='win32'||/microsoft/i.test(release())) && existsSync(powershell);

// Require a canonical HTTPS URL from Pi. Device flows and custom gateways
// can use provider-specific hosts. Keep the stricter OpenAI callback checks.
export function isLoginTarget(provider:string,link:string){
  if(!URL.canParse(link))return false;
  const url=new URL(link);
  if(url.protocol!=='https:' || url.username || url.password || url.href!==link)return false;
  if(provider!=='openai-codex' && provider!=='openai')return url.hostname!=='auth.openai.com';
  if(url.origin!=='https://auth.openai.com' || url.hash)return false;
  if(provider==='openai-codex' && url.pathname==='/codex/device')return !url.search;
  const redirect=provider==='openai-codex'?'http://localhost:1455/auth/callback':'http://127.0.0.1:1455/auth/callback';
  return ((provider==='openai-codex' && url.pathname==='/oauth/authorize') ||
    (provider==='openai' && url.pathname==='/api/accounts/authorize')) &&
    url.searchParams.get('redirect_uri')===redirect &&
    url.searchParams.get('response_type')==='code' && !!url.searchParams.get('state');
}

// Let the Windows HTTPS handler open the exact address, as a terminal hyperlink
// would. Neither the command line nor the PowerShell source contains the URL.
const script=`
  $ErrorActionPreference = 'Stop'
  $target = [Console]::In.ReadToEnd()
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.UseShellExecute = $true
  $info.FileName = $target
  [void][System.Diagnostics.Process]::Start($info)
`;

export function openLoginBrowser(flow:LoginFlow,id:string){
  const link=flow.browserTarget(id);
  if(!windowsBrowser || !link || !isLoginTarget(flow.snapshot().provider,link))throw new Error('Invalid login target');
  return new Promise<boolean>(resolve=>{
    const child=spawn(powershell,['-NoProfile','-NonInteractive','-NoLogo','-Command',script],{
      cwd:process.platform==='win32'?undefined:'/mnt/c',stdio:['pipe','ignore','ignore'],windowsHide:true,timeout:6000,
    });
    child.once('error',()=>resolve(false));
    child.once('close',code=>resolve(code===0));
    child.stdin.on('error',()=>resolve(false));
    child.stdin.end(link,'ascii');
  });
}
