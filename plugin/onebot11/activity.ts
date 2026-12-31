import { z } from 'zod';
import { activitySpec, type ActivityDecoder } from '../../shared/group-activity.js';

const count=z.int().min(0).max(1000000);
const payload=z.object({
  title:z.string(),closed:z.boolean().optional(),count:count.optional(),
  options:z.array(z.union([z.string(),z.object({text:z.string(),votes:count.optional()})])).max(12).optional(),
});

// Optional OneBot extensions. Do not infer a ballot from a caption, a
// forwarded message, a generic JSON card, or an unrecognized application.
export const decodeActivity:ActivityDecoder=(type,data)=>{
  if (!['poll','vote','signup','solitaire'].includes(type)) return;
  const value=payload.safeParse(data).data;
  if (!value) return;
  const {title,closed,options}=value;
  if (type==='poll' || type==='vote') {
    const spec=activitySpec.safeParse({kind:'poll',title,options:options?.map(o=>typeof o==='string'?o:o.text)}).data;
    if (!spec) return;
    const counts=options?.flatMap(o=>typeof o==='string'||o.votes===undefined?[]:[o.votes]);
    return {...spec,closed,counts:counts?.length===options?.length?counts:undefined};
  }
  const spec=activitySpec.safeParse({kind:'signup',title}).data;
  if (spec) return {...spec,closed,counts:value.count===undefined?undefined:[value.count]};
};
