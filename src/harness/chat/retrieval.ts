import { requestedSearch } from '../tools/verify.js';
import { boundedText } from '../gate-summary.js';
import { randomUUID } from 'node:crypto';
import { sharedText, userText } from '../../shared/content.js';
import { isGroup } from '../../shared/channel.js';
import type { LookupHost,LookupRequest } from '../tools/host.js';
import { pinResearch } from './research-binding.js';
import { backgroundTool, ReplyChecks, setFeedback } from './tool-results.js';
import { toolModel, permitted, type ToolPolicy } from '../tools.js';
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

type RetrievalPorts = Pick<HarnessPorts, 'models' | 'archive' | 'readCard' | 'search' | 'profiles' | 'web' | 'inspect' | 'research' | 'bindResearch' | 'researchAvailable' | 'stickers'>;
interface Continuation {
  history: GateHistory;
  updates: LookupUpdates;
  send: (segments: Segment[], abort: AbortSignal, sequence?: 1 | 2, replyToId?:string, beforeDelivery?:()=>void,commit?:()=>void) => Promise<void>;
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
    const { context, last, sources, allowed } = turn;
    const { groupId, userId } = last;
    const { models, profiles, search } = this.ports;
    const { history, ask: askMain, send, updates } = continuation;
    const assignment = { message: last, sourceIds: context.triggers.map((m) => m.id), send, allowed };
    const permittedNow=(name:string)=>allowed() && permitted(this.policy,groupId,name,toolModel(models));
    const readable=()=>!!profiles && context.profileEnabled!==false && profiles.available?.(groupId,userId)!==false;
    const multiple=context.triggers.some(m=>m.userId!==userId);
    context.profileRead=!!profiles?.prepareRead && !!context.profileEnabled && isGroup(groupId) &&
      !last.isSelf && !last.clipped && permittedNow('recall_memory');
    context.profileMention=context.profileRead && profiles?.hasMention?.(context.triggers);
    // Ordinary personalization is a bounded local read. No retrieval model
    // or detailed inspection starts until Main calls an offered tool.
    const brief=async()=>{
      if (context.profileEnabled && readable() && permittedNow('recall_memory')) {
        context.profile=await profiles!.get(groupId,userId,1,userText(last),undefined,multiple);
      }
    };
    const gather=async (request:LookupRequest,abort:AbortSignal,progress:Progress)=>{
      const check=()=>{
        abort.throwIfAborted();
        if ((request.image && !permittedNow('inspect_image')) || (request.memory && !permittedNow('recall_memory')))
          throw new BridgeError('QQ_DENIED','Lookup access revoked.');
      };
      check();
      if (request.image) {
        const plan=planImages(sources,request.image,context.triggers);
        if (!this.ports.inspect || plan.action!=='inspect') throw new BridgeError('IMAGE_UNAVAILABLE','Invalid source.');
        progress('image');
        await this.images.prepareOnce(plan.message,abort);
        check();
        context.detail=await this.ports.inspect(last,plan,abort,this.policy.reuse.inspect_image===false?randomUUID():undefined);
        check();
      }
      if (!request.memory) return;
      progress('memory');
      if (search && search.available?.(groupId)!==false && models.roleReady('rag')) {
        const retrieval=await models.ask('rag',this.policy.reuse.recall_memory===false ? {...context,retrievalScope:randomUUID()} : context,abort);
        check();
        const query=retrieval.text.trim().slice(0,256);
        if (query) context.evidence=await search.search(groupId,query,abort);
        check();
      }
      if (readable()) {
        context.profile=await profiles!.get(groupId,userId,context.profileEnabled?2:1,userText(last),request.refs,multiple);
        check();
        context.profileLookup=!!(profiles!.lookup && context.profileEnabled);
      }
    };
    const eligible = (task: ResearchTask) => {
      if (
        !permitted(this.policy,groupId,'web_research',toolModel(models)) ||
        (this.ports.research ? this.ports.researchAvailable?.(!!task.url) === false : !this.ports.web || !!task.url) ||
        !context.researchEnabled ||
        context.web ||
        !webQuery.safeParse(task.prompt).success
      )
        return false;
      if (task.url === undefined) return true;
      return context.triggers.some((m) => !m.clipped && includesPage(sharedText(m), task.url!));
    };
    const checksForEvidence=new ReplyChecks();
    const verificationTypes=this.delegations.agents?.publicLookups(groupId)??[];
    const canSearch=!!this.ports.research && !!context.researchEnabled && !context.directResearchOnly;
    const mainRoute=models.mainModelKey;
    const pin=canSearch && requestedSearch(context) && pinResearch(this.ports,this.policy,groupId,false,allowed);
    const verify=async (query:string,type:string|undefined,abort:AbortSignal)=>{
      const guard=()=>{abort.throwIfAborted();checksForEvidence.verify();};
      guard();
      if (type) {
        const agents=this.delegations.agents!;
        const route=agents.prepare(last,type);
        checksForEvidence.require(route.valid);
        const summary=await agents.run('task.'+type,last,abort,async(signal,execution)=>{
          guard();
          return execution!.perform!({type,goal:query,original:'',publicQuery:query},
            assignment.sourceIds,signal,()=>{},()=>{guard();return true;});
        },undefined,true);
        return {status:'found',summary:boundedText(summary,3000)};
      }
      if (!pin || !pin.valid()) throw new BridgeError('QQ_DENIED','Search revoked.');
      checksForEvidence.require(pin.valid);
      const result=await this.ports.research!(groupId,{prompt:query},abort,()=>{},pin.binding && {
        ...pin.binding,valid:()=>checksForEvidence.valid(),
      });
      guard();
      return {status:result.status,summary:boundedText(result.summary??'',3000),
        sources:result.sources.slice(0,4).map(s=>({site:s.site,title:boundedText(s.title,120)}))};
    };
    const finishEvidence=async(timeline:GateHistory,abort:AbortSignal,first:MainAnswer)=>{
      context.externalCheck=false;
      const tool=first.tool;
      if (!tool) return first;
      if (tool.name!=='verify_public') throw new BridgeError('INVALID_MAIN_SCHEMA','Expected verification.');
      checksForEvidence.require(tool.active);
      const result=await tool.invoke({groupId,triggers:context.triggers,signal:abort,allowed,
        host:{phase:'verification',turn,verify}});
      if (result.kind!=='feedback') throw new BridgeError('INVALID_MAIN_SCHEMA','Expected verification result.');
      checksForEvidence.verify();
      setFeedback(context,tool.name,result.data);
      const final=await askMain(timeline,abort,true,true);
      checksForEvidence.verify();
      return final;
    };
    const enableVerification=(name:string)=>{
      if (!requestedSearch(context) || !permittedNow('verify_public') || (!canSearch && !verificationTypes.length)) return;
      checksForEvidence.require(()=>permittedNow(name) && models.mainModelKey===mainRoute);
      context.externalCheck=true;
      context.taskTypes=verificationTypes;
      context.researchEnabled=canSearch;
    };
    const lookupHost = (view:()=>GateHistory):LookupHost => {
      const check=(name:string,abort:AbortSignal)=>{
        abort.throwIfAborted();
        if (!allowed() || !permitted(this.policy,groupId,name,toolModel(models)))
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
          if (name==='document_read' || (name==='parse_share_card' && data && typeof data==='object' && 'title' in data))
            enableVerification(name);
          const first=await askMain(timeline,abort,true);
          const answer=context.externalCheck ? await finishEvidence(timeline,abort,first) : first;
          check(name,abort);
          if (answer.tool || !answer.text) throw new BridgeError('INVALID_MAIN_SCHEMA','Expected lookup reply.');
          return [{type:'text',text:answer.text}];
        },
      };
    };
    const delegate = (agentKey:string,name:string, acknowledgement:string, web?:ResearchTask, request?:LookupRequest,active=allowed) => {
      const provider=this.policy.providers.web_research ?? 'pi';
      // Capture the real endpoint/model before acknowledging. A stable
      // configuration alias does not guarantee a stable implementation.
      const primary=web && pinResearch(this.ports,this.policy,groupId,!!web.url,active);
      const switched=()=>primary?.switched()??false;
      const checks=new ReplyChecks();
      let writing=false;
      const view = history.fork(context.triggers);
      return this.delegations.submit(
        {
          ...assignment,agentKey,
          allowed:()=>allowed() && active() && checksForEvidence.valid() && (!writing || !switched()) && (!request?.image || permittedNow('inspect_image')) &&
            (!request?.memory || permittedNow('recall_memory')) && (!web || permittedNow('web_research')),
          updates,
          name,
          acknowledgement,
          run: async (abort, progress) => {
            if (request) {
              await gather(request,abort,progress);
              for (const m of context.triggers) view.refresh(m);
            }
            const research = async (task: ResearchTask,signal=abort,pinned=primary) => {
              signal.throwIfAborted();
              if (!allowed() || !active() || !pinned?.valid() || !eligible(task) || (!task.url && provider!==(this.policy.providers.web_research ?? 'pi')))
                return { status: 'blocked' as const, sources: [] };
              progress(task.url ? 'fetch' : 'search');
              if (!this.ports.research) return this.ports.web!(groupId,task.prompt,signal);
              return this.ports.research(groupId,task,signal,value=>{
                if (!signal.aborted) progress(value.stage,value);
              },pinned.binding);
            };
            // Never forward a previously acknowledged query to a newly selected service.
            if (switched())
              return [{type:'text',text:'搜索服务已切换，这次查询已取消。需要的话请重新发起。'}];
            // The URL is already fixed. Keep its fetch and apply any new
            // constraints in the final answer rather than restarting it.
            if (web?.url) context.web=await research(web);
            else if (web) context.web = await updates.search(abort,active=>research(web,active),async()=>{
              if (!allowed() || switched() || !eligible(web)) return {status:'blocked' as const,sources:[]};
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
            if (switched()) return [{type:'text',text:'搜索服务已切换，这次查询已取消。需要的话请重新发起。'}];
            if (primary) checks.require(primary.valid);
            checks.verify();
            writing=true;
            progress('writing');
            if (request?.image) {
              // A screenshot may only initiate the restricted public lookup.
              // A disabled verifier must not open the unrestricted web tool.
              context.researchEnabled=false;
              context.webEnabled=false;
              if (context.detail && ['observed','candidate','album'].includes(context.detail.status) && !request.memory &&
                  context.imageOptions?.find(row=>row.source===request.image?.source)?.from==='current') {
                enableVerification('inspect_image');
              }
            }
            let final = await askMain(view, abort, true);
            if (context.externalCheck) final=await finishEvidence(view,abort,final);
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
                  const pin=pinResearch(this.ports,this.policy,groupId,!!task.url,()=>allowed() && tool.active());
                  checks.require(pin.valid);
                  checks.verify();
                  context.web=await research(task,abort,pin);
                  return 'observed';
                },
              },progress,this.delegations.agents);
              if (reply) return reply;
              checks.require(tool.active);
              checks.verify();
              progress('writing');
              final = await askMain(view, abort, true);
            }
            if (final.tool || !final.text)
              throw new BridgeError('INVALID_MAIN_SCHEMA', 'Expected a final reply.');
            return checks.text(final.text);
          },
        },
        signal,
      );
    };

    const lookup=(key:string,request:LookupRequest,active:()=>boolean)=>delegate(key,
      request.image ? request.memory?'原图和聊天记录查询':'原图查询' : '聊天记录查询',
      request.acknowledgement,undefined,request,active);
    return { lookup,delegate,eligible,brief,lookupHost,checksForEvidence };
  }
}
