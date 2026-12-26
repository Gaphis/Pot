import { z } from 'zod';
import { shareLinks, shareTarget } from '../share-card.js';
import { cancelledLookup } from '../web.js';
import { lookup, type MainToolRegistry } from './host.js';

export function registerShareCard(tools:MainToolRegistry) {
  tools.register({
    title:'分享卡片解析',
    name:'parse_share_card',description:'解析本轮分享的 B 站视频、b23.tv 短链或 X 帖子，读取公开标题、作者和简介。'+
      '需要弄清本轮公开分享内容时调用 parse_share_card，url 从本轮外层消息原样选取。是否解析由你判断。不读取引用、历史或网页中夹带的链接。',
    schema:z.strictObject({url:z.string().min(1).max(2048)}),phases:['initial','followUp'],
    isAvailable:turn=>!!turn.shareEnabled && shareLinks(turn.triggers).length>0,
    validate:({url},turn)=>{
      const target=shareTarget(url);
      return !!target && shareLinks(turn.triggers).some(raw=>shareTarget(raw)?.url===target.url);
    },
    execute:({url},ctx)=>{
      const host=lookup(ctx.host);
      const view=host.view();
      const name='parse_share_card';
      return {
        kind:'defer',name:'分享卡片解析',acknowledgement:'我去看看这条分享。',acceptUpdates:true,
        run:async (abort,progress)=>{
          host.check(name,abort);
          progress('fetch');
          const card=await host.ports.readCard!(ctx.groupId,url,abort).catch(error=>{
            host.check(name,abort);
            if (cancelledLookup(error)) throw error;
            return undefined;
          });
          host.check(name,abort);
          progress('writing');
          return host.answer(view,name,card ?? {status:'unavailable'},abort);
        },
      };
    },
  });
}
