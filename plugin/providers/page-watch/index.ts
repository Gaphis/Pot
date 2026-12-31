import { createHash } from 'node:crypto';
import type { ServicePlugin } from '../../../harness/service-plugin.js';

export default {
  id:'page-watch',
  capabilities:{page_watch:{default:true,run({title,content}) {
    const normalize=(s:string)=>s.normalize('NFC').trim().replace(/\s+/gu,' ');
    return createHash('sha256').update(JSON.stringify([normalize(title),normalize(content)])).digest('hex');
  }}},
} satisfies ServicePlugin;
