import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

class ControlChanged extends Error {}

// The control client never reads a PID file, login data or provider credentials.
async function call(port:number,restart:boolean,allowFull=false) {
  return new Promise<{id:string;ready:boolean;running:boolean;full?:boolean}>((resolve,reject)=>{
    const req=request({
      hostname:'127.0.0.1',port,agent:false,signal:AbortSignal.timeout(restart && allowFull ? 12_000 : 3000),
      method:restart?'POST':'GET',path:restart?'/api/restart':'/api/health',
      headers:{'X-Pot':'admin',Origin:'http://127.0.0.1:'+port,'Content-Type':'application/json',
        ...(allowFull&&{'X-Pot-Full-Restart':'cli'})},
    },res=>{
      let data='';
      res.setEncoding('utf8');
      res.on('error',reject);
      res.on('data',chunk=>{
        data+=chunk;
        if(data.length>4096)res.destroy(new Error('Invalid response'));
      });
      res.on('end',()=>{
        try {
          const result=JSON.parse(data);
          if(res.statusCode===409 && ['CONTROL_RESTART_REQUIRED','CONTROL_HOST_REQUIRED','CONTROL_BUILD_INVALID'].includes(result.code) || result.runtime?.requiresFullRestart)
            throw new ControlChanged(result.error ?? '管理程序或通信协议已变化。请在前台完整重启 Pot。');
          if(res.statusCode!==(restart?202:200) || typeof result.instanceId!=='string' ||
            (restart && result.restarting!==true))throw new Error('Unexpected response');
          resolve({id:result.instanceId,ready:result.modelReady===true,
            running:!result.runtime || result.runtime.phase==='ready',full:result.full===true});
        } catch(err){reject(err);}
      });
    });
    req.on('error',reject);
    req.end(restart?'{}':undefined);
  });
}

async function restart() {
  const {values}=parseArgs({options:{port:{type:'string',default:'8787'},'allow-full':{type:'boolean',default:false}}});
  const port=Number(values.port);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('端口必须在 1 到 65535 之间。');
  const unavailable=(err:unknown)=>{if(err instanceof ControlChanged)throw err;return undefined;};
  const previous=await call(port,true,values['allow-full']).catch(unavailable);
  if(!previous)throw new Error('未能确认 Pot 接受重启请求，请检查端口和服务版本。');
  const deadline=Date.now()+65000;
  while(Date.now()<deadline){
    await delay(250);
    const current=await call(port,false).catch(unavailable);
    if(current?.running && current.id!==previous.id){
      console.log((previous.full?'Pot 已完整重启':'Pot 机器人已重启')+' · http://127.0.0.1:'+port+'/ · '+
        (current.ready?'模型已配置':'模型未配置'));
      return;
    }
  }
  throw new Error('重启请求已接受，65 秒内未确认新实例就绪。请检查启动终端。');
}

restart().catch(err=>{console.error(err.message);process.exitCode=1;});
