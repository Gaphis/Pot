import type { ModelRequest } from '../../../shared/bridge-contract.js';

export const gateRowHint='前文 m=[发言人ID,时间戳,原文,昵称?]。';

// Project only at the provider boundary. Keep original IDs, block boundaries,
// quotes, media and all flags. The live batch keeps its normal message schema.
export function compactGate(request:ModelRequest,parts:readonly {role:'user';content:string}[]) {
  if (request.role!=='interest' || !request.historyLayout) return parts;
  let past=request.historyLayout.past-(parts.length>1 ? request.historyLayout.linked : 0);
  return parts.map(part=>{
    if (past<=0) return part;
    const data=JSON.parse(part.content);
    if (!Array.isArray(data.messages)) return part;
    const count=Math.min(past,data.messages.length);
    for (let i=0;i<count;i++) {
      const row=data.messages[i];
      if (!row?.userId || row.withdrawn || typeof row.timestamp!=='number' || typeof row.text!=='string') continue;
      const {id,userId,timestamp,text,senderName,...extra}=row;
      const m=[userId,timestamp,text];
      if (senderName) m.push(senderName);
      data.messages[i]={id,m,...extra};
    }
    past-=count;
    return {...part,content:JSON.stringify(data)};
  });
}
