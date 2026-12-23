import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { UsageMeter, type UsageReport } from '../harness/usage.js';

function main() {
  const args=process.argv.slice(2);
  if (args.length) throw new Error('Invalid arguments');
  const root=fileURLToPath(new URL('../../config/',import.meta.url));
  const file=root+'token-usage.local.json';
  if (!existsSync(file)) {
    console.error('还没有控制台用量记录。');
    return;
  }
  const {all,warning}=new UsageMeter(file).snapshot();
  if (warning) {
    console.error(warning);
    process.exitCode=1;
    return;
  }
  console.log('累计用量');
  function print(label:string,r:UsageReport) {
    const known=r.inputTokens-r.unclassified;
    console.log(label+'  '+r.calls+' 次  缓存读 '+r.cacheRead+' / '+known+'  '+
      (r.hitRate===null?'暂无可拆分输入':(100*r.hitRate).toFixed(2)+'%')+
      '  未拆分 '+r.unclassified+'  输出 '+r.output+'  总量 '+r.totalTokens+'  其中重试 '+r.retries+' 次');
  }
  print('兴趣门控',all.interest);
  print('主回复',all.main);
  print('门控和主回复',all.chat);
  print('绘图接单、队满说明与配文',all.drawingText);
  print('画像与记忆',all.memory);
  print('检索',all.rag);
  print('门控压缩',all.compact);
  print('主回复压缩',all.mainCompact);
  print('原图识别',all.vision);
  print('原图补查',all.detail);
  print('普通绘图',all.draw);
  print('所有角色',all);
}
try {main();} catch {console.error('请检查统计文件及参数。用法为 node bin/admin/cache-report.js');process.exitCode=1;}
