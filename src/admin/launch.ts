import { parseArgs } from 'node:util';
import { get } from 'node:http';

export const launcher = process.platform==='win32' ? '.\\start.cmd' : './start.sh';

export const { values } = parseArgs({ options: {
  port: { type: 'string', default: '8787' },
  'api-only': { type: 'boolean', default: false },
  profile: { type: 'string', default: 'deepseek' },
  'onebot-send': { type: 'boolean', default: false },
  'qq-images': { type: 'boolean', default: false },
  'qq-search': { type:'boolean', default:false },
  'qq-private-send': { type: 'boolean', default: false },
  'enable-deepseek': { type: 'boolean', default: false },
  'enable-openai': { type: 'boolean', default: false },
  pi: { type:'boolean', default:false },
  bridges: { type:'boolean', default:false },
  settings: { type: 'string' },
} });
// Older launchers used --pi to opt into managed models.
values.bridges ||= values.pi;
export const port = Number(values.port);
if (!Number.isInteger(port) || port<0 || port>65535) throw new Error('端口必须在 0 到 65535 之间。');

if (values['qq-private-send'] && values['onebot-send']) throw new Error('Choose a single send mode.');
if (values.bridges && (values['enable-deepseek'] || values['enable-openai'])) throw new Error('Choose --bridges or explicit providers.');
if (!values.bridges && !values['enable-deepseek'] && values['qq-search'])
  throw new Error('--qq-search requires --enable-deepseek or --bridges.');

// Also run directly from a source checkout before dependencies are installed.
// Probe only loopback and never forward proxy settings, credentials or redirects.
function probe() {
  return new Promise<'free'|'busy'|'pot'|'outdated'|'hosted'>(resolve=>{
    const req=get({
      hostname:'127.0.0.1',port,path:'/api/health',agent:false,
      headers:{'X-Pot':'admin'},signal:AbortSignal.timeout(1500),
    },res=>{
      res.on('error',()=>resolve('busy'));
      const control=res.headers['x-pot-control'];
      if (res.statusCode===401 && (control==='hosted' || control==='outdated' || control==='pot')) {
        resolve(control);
        res.destroy();
        return;
      }
      if (res.statusCode!==200) {
        resolve('busy');
        res.destroy();
        return;
      }
      let body='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{
        body+=chunk;
        if (body.length>8192) {
          resolve('busy');
          res.destroy();
        }
      });
      res.on('end',()=>{
        try {
          const {instanceId,runtime,modelReady,hosted}=JSON.parse(body);
          const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
          if (uuid.test(instanceId) && uuid.test(runtime?.controlId) &&
              typeof runtime.phase==='string' && typeof modelReady==='boolean') {
            resolve(hosted===true ? 'hosted' : runtime.requiresFullRestart ? 'outdated' : 'pot');
            return;
          }
        } catch { /* Another local service may answer with non-JSON. */ }
        resolve('busy');
      });
    });
    req.on('error',(error:NodeJS.ErrnoException)=>resolve(error.code==='ECONNREFUSED' ? 'free' : 'busy'));
  });
}

export async function checkConsole(bindFailed=false) {
  if (!port) return;
  const state=await probe();
  if (state==='free' && !bindFailed) return;
  const address='127.0.0.1:'+port;
  if (state==='pot' || state==='outdated' || state==='hosted') {
    console.log('Pot 管理台已在运行 · http://'+address+'/');
    const suffix=port===8787 ? '' : ' --port '+port;
    const cli=launcher+' restart';
    if (state==='hosted') {
      console.log('重启命令 '+cli+suffix);
      return;
    }
    if (state!=='outdated') console.log('仅重启机器人可用 '+cli+suffix);
    console.log('更新管理程序需先停止原服务，再完整启动 Pot。');
    return;
  }
  console.error(address+' 已被占用，未能确认是 Pot 管理台。请检查占用进程，或用 --port 指定其他空闲端口。');
  process.exitCode=1;
}

if (import.meta.main) await checkConsole();
