import type { HistoryRequest } from '../history-search.js';
import type { ToolOutcome } from '../tools.js';
import { backgroundTool, setFeedback } from './tool-results.js';
import { mainTools } from '../main-tools.js';
import { permitted, type ToolPolicy } from '../tools.js';
import { BridgeError, webQuery } from '../../bridge/protocol.js';
import type { MainAnswer } from '../models/output.js';
import type { Segment } from '../contracts.js';
import type { Delegations, Progress } from '../delegations.js';
import type { GateHistory } from '../gate-history.js';
import type { ImagePreparation } from './image-preparation.js';
import { planImages } from '../image-query.js';
import { includesPage } from './page-targets.js';
import type { HarnessPorts, SelectedTurn } from '../ports.js';
import { cancelledLookup, type ResearchTask } from '../web.js';

type RetrievalPorts = Pick<HarnessPorts, 'models' | 'archive' | 'readCard' | 'search' | 'profiles' | 'web' | 'inspect' | 'research' | 'researchAvailable'>;
interface Continuation {
  history: GateHistory;
  send: (segments: Segment[], abort: AbortSignal, sequence?: 1 | 2) => Promise<void>;
  ask: (
    history: GateHistory,
    abort: AbortSignal,
    followUp: boolean,
  ) => Promise<MainAnswer>;
}

// Plan once against the focused turn. Only the isolated continuation sees
// retrieved evidence, and it cannot initiate another effect after WebFetch.
export class Retrieval {
  constructor(
    private readonly ports: RetrievalPorts,
    private readonly images: Pick<ImagePreparation, 'prepareOnce'>,
    private readonly delegations: Delegations,
    private readonly policy: ToolPolicy,
  ) {}

  plan(turn: SelectedTurn, continuation: Continuation, signal: AbortSignal) {
    const { context, last, decision, recentRefs, sources, allowed } = turn;
    const { groupId, userId } = last;
    const { models, profiles, search } = this.ports;
    const { history, ask: askMain, send } = continuation;
    const assignment = { message: last, sourceIds: context.triggers.map((m) => m.id), send, allowed };
    const internal=(context.tools ?? mainTools).resolve(context,this.policy,()=>models.mainModelKey,true);
    const plan = context.detailEnabled && internal.has('inspect_image')
      ? planImages(sources, decision.imageQuery, context.triggers)
      : undefined;
    const lookup = internal.has('recall_memory') && decision.needRag && !!search &&
      search.available?.(groupId)!==false && models.roleReady('rag');
    const readableProfile = profiles && profiles.available?.(groupId,userId)!==false;
    const memory = internal.has('recall_memory') && (lookup || (readableProfile && (decision.needRag || !!recentRefs?.length)));
    const legacy = context.webEnabled && decision.webQuery != null && this.ports.web;
    const image = plan?.action === 'inspect';
    const gather = async (abort: AbortSignal, progress?: Progress) => {
      const run = async (name:'inspect_image'|'recall_memory', work:(valid:()=>boolean)=>Promise<void>) => {
        const invocation=internal.bind({name,arguments:{}});
        const valid=()=>!abort.aborted && allowed() && invocation.active();
        if (!valid()) return;
        await invocation.invoke({
          groupId,triggers:context.triggers,signal:abort,allowed,
          actions:{[name]:async()=>{await work(valid);return 'observed' as const;}},
        });
      };
      if (plan && this.ports.inspect &&
          (plan.action !== 'skip' || sources.some(s=>s.trigger && context.triggers.includes(s.trigger)))) {
        await run('inspect_image',async valid=>{
          if (plan.action === 'inspect') {
            progress?.('image');
            await this.images.prepareOnce(plan.message, abort);
          }
          abort.throwIfAborted();
          if (valid()) context.detail = await this.ports.inspect!(last, plan, abort);
        });
      }
      abort.throwIfAborted();
      if (legacy && permitted(this.policy,groupId,'web_research',models.mainModelKey)) {
        progress?.('search');
        context.web = await legacy(groupId, decision.webQuery!, abort);
      }
      abort.throwIfAborted();
      if (internal.has('recall_memory') && (memory || readableProfile)) await run('recall_memory',async valid=>{
        if (memory) progress?.('memory');
        if (lookup) {
          const retrieval = await models.ask('rag', context, abort);
          const query = retrieval.text.trim().slice(0, 256);
          abort.throwIfAborted();
          if (query && valid()) context.evidence = await search!.search(groupId, query, abort);
        }
        abort.throwIfAborted();
        if (readableProfile && valid()) context.profile = await profiles.get(
          groupId,userId,context.profileEnabled ? (decision.needRag ? 2 : 1) : decision.needRag ? 1 : 0,
          last.text,recentRefs,
        );
      });
    };
    const eligible = (task: ResearchTask) => {
      if (
        !permitted(this.policy,groupId,'web_research',models.mainModelKey) ||
        !this.ports.research || this.ports.researchAvailable?.(!!task.url) === false ||
        !context.researchEnabled ||
        context.web ||
        !webQuery.safeParse(task.prompt).success
      )
        return false;
      if (task.url === undefined) return true;
      return context.triggers.some((m) => !m.clipped && includesPage(m.text, task.url!));
    };
    const cardTool = (url:string,view=history.fork(context.triggers)):ToolOutcome => {
      return {
        kind:'defer', name:'分享卡片解析', acknowledgement:'我去看看这条分享。',
        run:async (abort,progress)=>{
          const check=()=>{
            abort.throwIfAborted();
            if (!allowed() || !permitted(this.policy,groupId,'parse_share_card',models.mainModelKey))
              throw new BridgeError('QQ_DENIED','Card access revoked.');
          };
          check();
          progress('fetch');
          const card=await this.ports.readCard!(groupId,url,abort).catch(error=>{
            check();
            if (cancelledLookup(error)) throw error;
            return undefined;
          });
          check();
          setFeedback(context,'parse_share_card',card ?? {status:'unavailable'});
          progress('writing');
          const answer=await askMain(view,abort,true);
          check();
          if (answer.tool || !answer.text) throw new BridgeError('INVALID_MAIN_SCHEMA','Expected card response.');
          return [{type:'text',text:answer.text}];
        },
      };
    };
    const historyTool = (request:HistoryRequest,view=history.fork(context.triggers)):ToolOutcome => {
      const archive=this.ports.archive;
      if (!archive) throw new BridgeError('HISTORY_UNAVAILABLE','No group archive.');
      return {
        kind:'defer', name:'群记录查询', acknowledgement:'我翻一下群里的聊天记录。',
        run:async (abort,progress)=>{
          const check=(signal:AbortSignal)=>{
            signal.throwIfAborted();
            if (!allowed() || !permitted(this.policy,groupId,request.name,models.mainModelKey))
              throw new BridgeError('QQ_DENIED','History access revoked.');
          };
          check(abort);
          progress('memory');
          return archive.withHistory(last,context.triggers[0]!.id,request,abort,async (result,current)=>{
            check(current);
            const items=request.name==='history_fuzzy'
              ? await models.rankHistory(request.args.query,result.items,request.args.limit ?? 6,current)
              : result.items;
            check(current);
            setFeedback(context,request.name,{...result,items});
            progress('writing');
            const answer=await askMain(view,current,true);
            check(current);
            if (answer.tool || !answer.text) throw new BridgeError('INVALID_MAIN_SCHEMA','Expected history answer.');
            return [{type:'text',text:answer.text}];
          });
        },
      };
    };
    const delegate = (name: string, acknowledgement: string, web?: ResearchTask) => {
      const provider=this.policy.providers.web_research ?? 'pi';
      const view = history.fork(context.triggers);
      return this.delegations.submit(
        {
          ...assignment,
          name,
          acknowledgement,
          run: async (abort, progress) => {
            if (!web) {
              await gather(abort, progress);
              for (const m of context.triggers) view.refresh(m);
            }
            const research = async (task: ResearchTask) => {
              abort.throwIfAborted();
              if (!allowed() || !eligible(task)) return { status: 'blocked' as const, sources: [] };
              progress(task.url ? 'fetch' : 'search');
              return this.ports.research!(groupId, task, abort, (value) => progress(value.stage, value));
            };
            // Never forward a previously acknowledged query to a newly selected service.
            if (web && !web.url && provider!==(this.policy.providers.web_research ?? 'pi'))
              return [{type:'text',text:'搜索服务已切换，这次查询已取消。需要的话请重新发起。'}];
            if (web) context.web = await research(web);
            progress('writing');
            let final = await askMain(view, abort, true);
            // Main can refine an image or memory question with one public lookup.
            // Neither page data nor a previous lookup can start another action.
            if (!web && !context.web && final.tool) {
              const segments=await backgroundTool(final.tool,context,abort,allowed,{
                // Nested lookups must stay on the original, refreshed view.
                history:request=>historyTool(request,view),
                card:url=>cardTool(url,view),
                research:async task=>{
                  context.web=await research(task);
                  return 'observed';
                },
              },progress);
              if (segments) return segments;
              progress('writing');
              final = await askMain(view, abort, true);
            }
            if (final.tool || !final.text)
              throw new BridgeError('INVALID_MAIN_SCHEMA', 'Expected a final reply.');
            return [{ type: 'text', text: final.text }];
          },
        },
        signal,
      );
    };

    const name = [image && '原图', memory && '聊天记录', legacy && '网页'].filter(Boolean).join('和');
    return { name, delegate, eligible, gather, historyTool, cardTool };
  }
}
