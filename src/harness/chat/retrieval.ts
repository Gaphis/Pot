import { isGroup } from '../../shared/channel.js';
import type { LookupHost } from '../tools/host.js';
import { backgroundTool, setFeedback } from './tool-results.js';
import { mainTools } from '../main-tools.js';
import { permitted, type ToolPolicy } from '../tools.js';
import { BridgeError } from '../../shared/errors.js';
import { webQuery } from '../../shared/web-contract.js';
import type { MainAnswer } from '../models/output.js';
import type { Segment } from '../contracts.js';
import type { Delegations, Progress } from '../delegations.js';
import type { GateHistory } from '../gate-history.js';
import type { ImagePreparation } from './image-preparation.js';
import type { LookupUpdates } from './lookup-updates.js';
import { planImages } from '../image-query.js';
import { includesPage } from './page-targets.js';
import type { HarnessPorts, SelectedTurn } from '../ports.js';
import { type ResearchTask } from '../web.js';

type RetrievalPorts = Pick<HarnessPorts, 'models' | 'archive' | 'readCard' | 'search' | 'profiles' | 'web' | 'inspect' | 'research' | 'researchAvailable' | 'stickers'>;
interface Continuation {
  history: GateHistory;
  updates: LookupUpdates;
  send: (segments: Segment[], abort: AbortSignal, sequence?: 1 | 2, replyToId?:string, beforeDelivery?:()=>void) => Promise<void>;
  ask: (
    history: GateHistory,
    abort: AbortSignal,
    followUp: boolean,
    textOnly?: boolean,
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
    const { history, ask: askMain, send, updates } = continuation;
    const assignment = { message: last, sourceIds: context.triggers.map((m) => m.id), send, allowed };
    const internal=(context.tools ?? mainTools).resolve(context,this.policy,()=>models.mainModelKey,true);
    context.profileRead=!!profiles?.prepareRead && !!context.profileEnabled && isGroup(groupId) &&
      !last.isSelf && !last.clipped && internal.has('recall_memory');
    context.profileMention=context.profileRead && profiles?.hasMention?.(context.triggers);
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
          host:{phase:'internal',run:async()=>{await work(valid);return 'observed' as const;}},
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
        if (readableProfile && valid()) {
          context.profile = await profiles.get(
            groupId,userId,context.profileEnabled ? (decision.needRag ? 2 : 1) : decision.needRag ? 1 : 0,
            last.text,recentRefs,context.triggers.some(m=>m.userId!==userId),
          );
          // Ordinary replies use the brief directly. Offer an extra query only
          // during an acknowledged memory lookup, without a second receipt.
          context.profileLookup = !!(memory && profiles.lookup && context.profileEnabled && valid());
        }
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
    const lookupHost = (view:()=>GateHistory):LookupHost => {
      const check=(name:string,abort:AbortSignal)=>{
        abort.throwIfAborted();
        if (!allowed() || !permitted(this.policy,groupId,name,models.mainModelKey))
          throw new BridgeError('QQ_DENIED','Lookup access revoked.');
      };
      return {
        turn,view,check,
        ports:{
          archive:this.ports.archive,readCard:this.ports.readCard,
          prepareProfileRead:profiles?.prepareRead && (target=>profiles.prepareRead!(context.triggers,target)),
          lookupProfile:profiles?.lookup && (topic=>profiles.lookup!(groupId,userId,topic)),
          rankHistory:(...args)=>models.rankHistory(...args),
        },
        answer:async (timeline,name,data,abort)=>{
          check(name,abort);
          setFeedback(context,name,data);
          const answer=await askMain(timeline,abort,true);
          check(name,abort);
          if (answer.tool || !answer.text) throw new BridgeError('INVALID_MAIN_SCHEMA','Expected lookup reply.');
          return [{type:'text',text:answer.text}];
        },
      };
    };
    const delegate = (name: string, acknowledgement: string, web?: ResearchTask) => {
      const provider=this.policy.providers.web_research ?? 'pi';
      const view = history.fork(context.triggers);
      return this.delegations.submit(
        {
          ...assignment,
          updates,
          name,
          acknowledgement,
          run: async (abort, progress) => {
            if (!web) {
              await gather(abort, progress);
              for (const m of context.triggers) view.refresh(m);
            }
            const research = async (task: ResearchTask,active=abort) => {
              active.throwIfAborted();
              if (!allowed() || !eligible(task) || (!task.url && provider!==(this.policy.providers.web_research ?? 'pi')))
                return { status: 'blocked' as const, sources: [] };
              progress(task.url ? 'fetch' : 'search');
              return this.ports.research!(groupId, task, active, value=>{
                if (!active.aborted) progress(value.stage, value);
              });
            };
            // Never forward a previously acknowledged query to a newly selected service.
            if (web && !web.url && provider!==(this.policy.providers.web_research ?? 'pi'))
              return [{type:'text',text:'搜索服务已切换，这次查询已取消。需要的话请重新发起。'}];
            // The URL is already fixed. Keep its fetch and apply any new
            // constraints in the final answer rather than restarting it.
            if (web?.url) context.web=await research(web);
            else if (web) context.web = await updates.search(abort,active=>research(web,active),async()=>{
              if (!allowed() || !eligible(web)) return {status:'blocked' as const,sources:[]};
              progress('search');
              let prompt;
              try {prompt=await models.reviseSearch(web.prompt,updates.notes,abort);}
              catch (error) {
                abort.throwIfAborted();
                // Format retries are exhausted. Only the original public goal
                // may be reused. A deliberate null or unsafe query stays blocked.
                if (!(error instanceof BridgeError) || !['INVALID_MODEL_OUTPUT','EMPTY_RESPONSE','INCOMPLETE'].includes(error.code)) throw error;
                return research(web);
              }
              return prompt ? research({...web,prompt}) : {status:'blocked' as const,sources:[]};
            });
            progress('writing');
            let final = await askMain(view, abort, true);
            // Main can refine an image or memory question with one public lookup.
            // Neither page data nor a previous lookup can start another action.
            if (!web && !context.web && final.tool) {
              const tool=final.tool;
              const reply=await backgroundTool(tool,context,abort,allowed,{
                // Nested lookups must stay on the original, refreshed view.
                phase:'followUp',...lookupHost(()=>view),
                stickers:this.ports.stickers,active:()=>allowed() && tool.active(),
                textOnly:async signal=>{
                  const answer=await askMain(view,signal,true,true);
                  if (answer.tool || !answer.text) throw new BridgeError('INVALID_MAIN_SCHEMA','Expected text reply.');
                  return [{type:'text',text:answer.text}];
                },
                research:async task=>{
                  context.web=await research(task);
                  return 'observed';
                },
              },progress);
              if (reply) return reply;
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
    return { name, delegate, eligible, gather, lookupHost };
  }
}
