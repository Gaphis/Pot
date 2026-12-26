import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

type ControlMessage =
  | {type:'control-listening';port:number}
  | {type:'replace-control'}
  | {type:'control-stopped';ok:boolean};

const entry=fileURLToPath(new URL('./server.js',import.meta.url));
let args=process.argv.slice(2);
let child:ChildProcess|undefined;
let boundPort:number|undefined;
let replacing=false;
let stoppedCleanly=false;
let stopping=false;
let deadline:NodeJS.Timeout|undefined;

function fixedPort(values:string[],port:number) {
  const next=[...values];
  const equals=next.findIndex(value=>value.startsWith('--port='));
  if(equals>=0) next[equals]='--port='+port;
  else {
    const plain=next.indexOf('--port');
    if(plain>=0) next[plain+1]=String(port);
    else next.push('--port',String(port));
  }
  return next;
}

function requestStop(target:ChildProcess,drain:boolean) {
  clearTimeout(deadline);
  // Keep this protocol and budget independent of the replaceable Control's
  // IPC module. A graceful replacement reports control-stopped first.
  deadline=setTimeout(()=>target.kill('SIGKILL'),drain ? 36_000 : 14_000);
  try {
    if(target.connected) target.send({type:'shutdown-control',drain},error=>{
      if(error)target.kill('SIGKILL');
    });
    else target.kill('SIGTERM');
  } catch {target.kill('SIGKILL');}
}

function launch() {
  if(stopping || child) return;
  const current=child=fork(entry,args,{
    env:{...process.env,POT_CONTROL_HOST_PROTOCOL:'1'},execArgv:[],serialization:'advanced',windowsHide:true,
    stdio:['inherit','inherit','inherit','ipc'],
  });
  current.on('message',(message:ControlMessage)=>{
    if(child!==current || !message || typeof message!=='object') return;
    if(message.type==='control-listening' && Number.isInteger(message.port) && message.port>0) {
      boundPort=message.port;
      return;
    }
    if(message.type==='replace-control' && !stopping && !replacing && boundPort) {
      replacing=true;
      stoppedCleanly=false;
      requestStop(current,true);
      return;
    }
    if(message.type==='control-stopped')stoppedCleanly=message.ok;
  });
  current.once('close',(code,signal)=>{
    if(child!==current)return;
    clearTimeout(deadline);
    child=undefined;
    if(stopping){process.exitCode=code===0 && !signal ? 0 : 1;return;}
    if(replacing && stoppedCleanly && boundPort && code===0 && !signal){
      replacing=false;
      stoppedCleanly=false;
      args=fixedPort(args,boundPort);
      launch();
      return;
    }
    if(replacing){
      console.error('旧 Pot 管理程序未能完整关闭，已取消替换。');
      process.exitCode=1;
      return;
    }
    if(code===0 && !signal){process.exitCode=0;return;}
    console.error('Pot 管理程序已退出'+(signal?'（'+signal+'）':'（'+(code??1)+'）')+'。');
    process.exitCode=code && code>0 ? code : 1;
  });
  current.once('error',()=>{
    if(child===current)requestStop(current,false);
  });
}

function stop() {
  if(stopping){child?.kill('SIGKILL');return;}
  stopping=true;
  replacing=false;
  if(child)requestStop(child,false);
}

process.once('SIGINT',stop);
process.once('SIGTERM',stop);
launch();
