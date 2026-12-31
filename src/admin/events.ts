import { currentTurnId } from '../harness/turn.js';
import type { Message } from '../harness/contracts.js';
import type { DrawingIssue } from '../harness/drawing-results.js';
import type { Detail } from '../harness/image-query.js';
import type { SearchLog } from '../harness/web.js';
import type { GateSample, HarnessPorts } from '../harness/ports.js';
import type { Task } from '../harness/scheduler.js';
import type { UsageEvent } from '../harness/models.js';
import type { ImageView } from './images.js';
import { recognitionScope } from '../harness/recognition.js';
import { mediaMaxAge } from '../shared/media.js';
import { redactCredentials } from '../shared/sensitive-text.js';
import { failureLabels, gateIssues, safeAttempt, safeFailureCode, safeRetryDelay, safeTransport, transportLabels } from '../shared/model-diagnostics.js';

export const gateLabel = recognitionScope;

type Nested = {
  rows: NonNullable<Message['embedded']>;
  clipped: boolean;
  attachments: { path: string; kind: string }[];
};
type Entry = {
  turnId?: string;
  failureCode?:string;
  delivery?: 'receipt'|'result'|'repeat';
  decision?: { sample?: GateSample; reply: boolean; reason?: string; score?: number; threshold?: number; mode?: string };
  search?: SearchLog;
  check?: Detail;
  nested?: Nested;
  time: number;
  type: string;
  text: string;
  label: string;
  images?: ImageView[];
};

export class AdminEvents {
  trace?:import('./turn-index.js').TurnIndex;
  private readonly gateCost=new Map<string,number>();
  private readonly shortCosts=new Map<string,Map<string,number>>();
  shortPreview(scopes:string[]) {
    return Object.fromEntries(scopes.map(scope=>{
      const values=[...(this.shortCosts.get(scope)?.values()??[])];
      return [scope,{count:values.length,tokens:values.reduce((sum,n)=>sum+n,0)}];
    }));
  }
  version = Date.now();
  // Buffered messages have no logical turn until the scheduler has finished
  // merging them. Keep source identifiers out of snapshots and persisted logs.
  private readonly sources = new WeakMap<Entry,{group:string;id:string}>();
  private readonly added = new WeakMap<Entry,number>();
  private readonly edited = new WeakMap<Entry,number>();

  // Retain only the common suffix. Clearing a list or rotating its 50 rows
  // cannot reintroduce events, even when multiple polls were skipped.
  since(version:number) {
    const diff=(rows:Entry[])=>{
      const start=rows.findIndex(row=>(this.added.get(row) ?? Infinity)>version);
      const keep=start<0 ? rows.length : start;
      const updates=rows.slice(0,keep).flatMap((row,index)=>
        (this.edited.get(row) ?? 0)>version ? [{index,row}] : []);
      return {keep,append:rows.slice(keep),...(updates.length && {updates})};
    };
    return {live:diff(this.entries.live),log:diff(this.entries.log)};
  }

  addImage(views:ImageView[],image:ImageView) {
    views.push(image);
    const event=this.entries.live.find(row=>row.images===views);
    if (event) this.edited.set(event,++this.version);
  }

  readonly counts = { received: 0, replies: 0, sent: 0 };
  readonly entries = { live: [] as Entry[], log: [] as Entry[] };
  // Decision-only samples keep busy rooms from evicting quiet rooms. Never
  // copy the text, room label, attachments or sender into this buffer.
  private readonly comparisons=new Map<string,{turnId?:string;decision:Entry['decision'];confirmed:boolean}[]>();
  forgetSamples(scope:string) {
    this.shortCosts.delete(scope);
    if (this.comparisons.delete(scope)) this.changed();
  }
  gateSamples(scopes:readonly string[]) {
    return scopes.flatMap(scope=>this.comparisons.get(scope)??[]);
  }
  readonly decisions = new Map<string, { passed: number; skipped: number; messages: number }>();
  private modelIssue?:{key:string;entry:Entry;base:string;count:number;time:number};
  readonly changed = () => {
    this.version++;
  };

  clear(channel: keyof AdminEvents['entries']) {
    this.entries[channel] = [];
    if (channel==='live') {this.comparisons.clear();this.shortCosts.clear();}
    this.changed();
  }

  expireMedia(now = Date.now()) {
    for (const event of this.entries.live) {
      if (now - event.time < mediaMaxAge) continue;
      if (event.images || event.check || event.nested?.attachments.length) {
        delete event.images;
        delete event.check;
        if (event.nested) event.nested.attachments = [];
        this.edited.set(event,++this.version);
      }
    }
  }

  record(
    channel: keyof AdminEvents['entries'],
    type: string,
    text: string,
    label = '',
    images?: ImageView[],
    nested?: Nested,
    extra?: Pick<Entry, 'turnId' | 'check' | 'search' | 'decision' | 'delivery' | 'failureCode'>,
    source?: Pick<Message,'id'|'groupId'>,
  ) {
    const list = this.entries[channel];
    const storedText=channel==='log' ? redactCredentials(text) : text;
    const storedLabel=channel==='log' ? redactCredentials(label) : label;
    const turnId=source ? undefined : currentTurnId();
    list.push({ ...(turnId && {turnId}), time: Date.now(), type, text: storedText.slice(0, 1600), label:storedLabel, images, nested, ...extra });
    const item=list.at(-1)!;
    if (source) this.sources.set(item,{group:source.groupId,id:source.id});
    const scope=item.decision?.sample?.scope;
    if (scope && item.decision?.score!=null) {
      const rows=this.comparisons.get(scope)??[];
      const {score,threshold,mode,reply,sample}=item.decision;
      rows.push({turnId:item.turnId,decision:{score,threshold,mode,reply,sample},confirmed:false});
      if (rows.length>50) rows.shift();
      this.comparisons.set(scope,rows);
    }
    if (item.delivery) this.trace?.delivery(item.turnId,item.delivery);
    if (item.turnId && item.delivery==='result') {
      for (const rows of this.comparisons.values()) {
        const row=rows.findLast(r=>r.turnId===item.turnId);
        if (row) {row.confirmed=true;break;}
      }
    }
    if (list.length > 50) list.shift();
    this.added.set(list.at(-1)!,++this.version);
  }

  readonly drawingIssue = ({stage, id, groupId, code, retained}: DrawingIssue) => {
    const step = {reference:'参考图', render:'生成', caption:'配文', delivery:'投递', retrieve:'领取'}[stage];
    this.record('log', 'error', [
      '绘图' + step, gateLabel(groupId), id, code,
      retained ? '未确认送达，申请人可在原会话使用 /draw result 领取' : undefined,
    ].filter(Boolean).join(' · '));
  };

  private modelRecord(key:string,type:string,text:string) {
    const now=Date.now(),previous=this.modelIssue;
    const turnId=currentTurnId();
    if (turnId) key += ':'+turnId;
    if(previous?.key===key && now-previous.time<5000 && this.entries.log.includes(previous.entry)) {
      previous.count++;
      previous.time=now;
      previous.entry.text=previous.base+' · 重复 '+previous.count+' 次';
      this.edited.set(previous.entry,++this.version);
      return;
    }
    this.record('log',type,text);
    this.modelIssue={key,entry:this.entries.log.at(-1)!,base:text,count:1,time:now};
  }

  usage(event: UsageEvent) {
    this.trace?.usage(event);
    if (event.turnId && event.role==='interest') {
      const usage=event.usage;
      const tokens=usage?.totalTokens??((usage?.input??0)+(usage?.output??0)+(usage?.cacheRead??0)+(usage?.cacheWrite??0));
      this.gateCost.set(event.turnId,(this.gateCost.get(event.turnId)??0)+tokens);
      if (this.gateCost.size>256) this.gateCost.delete(this.gateCost.keys().next().value!);
    }
    const stages:Record<string,string>={
      outbound:'出站检查',personality:'人格更新',interest:'门控',main:'主回复',web:'WebFetch',
      task:'后台任务',stt:'语音转写',vision:'原图识别',detail:'原图补查',memory:'记忆',rag:'检索',compact:'门控压缩',mainCompact:'主回复压缩',draw:'普通绘图',
    };
    const code=safeFailureCode(event.failureCode);
    const retryCode=safeFailureCode(event.retryCause);
    const displayCode=code ?? retryCode;
    const transport=safeTransport(event.transport);
    const codeLabel=displayCode ? failureLabels[displayCode] : undefined;
    const kindLabel=transport ? transportLabels[transport.kind] : undefined;
    const status=transport?.status;
    const attempt=safeAttempt(event.attempt) ?? 1;
    const retryDelay=safeRetryDelay(event.retryDelayMs);
    const parts=[stages[event.role] ?? '模型调用'];
    if(displayCode && codeLabel)parts.push(codeLabel+'（'+displayCode+'）');
    else if(kindLabel)parts.push(kindLabel);
    else if(event.failed)parts.push('模型调用失败');
    const issue = event.gateIssue && Object.hasOwn(gateIssues,event.gateIssue) ? gateIssues[event.gateIssue] : undefined;
    if (issue) parts.push(issue);
    if(kindLabel && code && kindLabel!==failureLabels[code])parts.push(kindLabel);
    if(status!==undefined)parts.push('HTTP '+status);
    if(event.failed && retryDelay!==undefined)parts.push('第 '+attempt+' 次失败',retryDelay<1000?'即将重试':(retryDelay/1000).toFixed(1)+' 秒后重试');
    else if(event.failed)parts.push(attempt>1 ? '第 '+attempt+' 次尝试仍失败，已停止重试' : '最终失败');
    else if(attempt>1 || event.retryCause)parts.push('第 '+attempt+' 次尝试成功');
    const observable=event.failed || attempt>1 || !!event.retryCause;
    if (event.role === 'draw') {
      const label: Record<string, string> = {
        AUTH_FAILED: '绘图凭据失效',
        INSUFFICIENT_BALANCE: '绘图账户余额不足',
        DRAW_NO_IMAGE: '未返回成图',
        DRAW_TOOL_FAILED: '绘图工具未完成',
        DRAW_REFUSED: '模型拒绝绘图',
        DRAW_TEXT_ONLY: '仅收到文字，未检测到绘图调用',
        DRAW_INCOMPLETE: '绘图响应未完成',
        DRAW_ACTION_MISMATCH: '绘图操作类型不匹配',
        DRAW_EMPTY_RESULT: '工具完成但图片为空',
        DRAW_SIZE: '图片压缩失败或超过上传限制',
        DRAW_UNCHANGED: '返回内容与原图相同',
        DRAW_FORMAT: '返回图片格式无效',
        TIMEOUT: '绘图超时',
        BRIDGE_EXIT: '绘图进程退出',
      };
      this.record(
        'log',
        event.failed ? 'error' : 'system',
        [
          'GPT Image',
          event.failed ? (label[event.drawError ?? ''] ?? '未取得成图') : '已生成图片',
          event.drawError,
          kindLabel,
          status!==undefined ? 'HTTP '+status : undefined,
          retryDelay!==undefined ? (retryDelay<1000?'即将重试':(retryDelay/1000).toFixed(1)+' 秒后重试') : undefined,
          (event.durationMs / 1000).toFixed(1) + ' 秒',
        ]
          .filter(Boolean)
          .join(' · '),
      );
    }
    if(event.role!=='draw' && observable) this.modelRecord(
      [event.role,event.failed ? retryDelay===undefined?'final':'retrying' : 'recovered',
        displayCode??transport?.kind??'generic',status,attempt,issue].join(':'),
      event.failed && retryDelay===undefined ? 'error' : 'system',parts.join(' · '));
    this.version++;
  }

  readonly onDecision: NonNullable<HarnessPorts['onDecision']> = ({
    reply, reason, count, gateGroup, interestScore, threshold, interest, sample,
  }) => {
    const decision = {reply, reason, score: interestScore, threshold, mode: interest?.mode, ...(sample && {sample})};
    const id=currentTurnId();
    this.trace?.decision(id,decision,!!gateGroup);
    if (sample?.short && id) {
      const costs=this.shortCosts.get(sample.scope)??new Map<string,number>();
      costs.set(id,this.gateCost.get(id)??0);
      if (costs.size>50) costs.delete(costs.keys().next().value!);
      this.shortCosts.set(sample.scope,costs);
    }
    const score = threshold === undefined ? undefined
      : interestScore === undefined ? '未评分'
      : `兴趣 ${interestScore}/10（${interest?.mode === 'direct' ? '提示线' : '门槛'} ${threshold}）`;
    const bonus = interest?.mentionBonus ? '点名加 ' + interest.mentionBonus + ' 分' : undefined;
    const hint = !reply || gateGroup ? undefined : interest?.windDown ? '本轮自然收尾' : interest?.lowInterest && interest.mode === 'direct'
      ? '低兴趣，交给主回复决定' : undefined;
    if (gateGroup) {
      const stats = this.decisions.get(gateGroup) ?? { passed: 0, skipped: 0, messages: 0 };
      stats[reply ? 'passed' : 'skipped']++;
      stats.messages += count;
      this.decisions.set(gateGroup, stats);
      this.record(
        'live',
        'note',
        ['仅门控 ' + gateGroup, count + ' 条', reply ? '通过，未回复' : '跳过', reason, bonus, score, hint]
          .filter(Boolean)
          .join(' · '), '', undefined, undefined, {decision},
      );
      return;
    }
    const action = reply ? '兴趣门控通过' : '兴趣门控跳过了这批消息';
    const cause = sample?.blocked==='declined' ? '门控未选择参与' :
      sample?.blocked==='closed' ? '续聊已收尾' :
      !reply && interestScore!==undefined && threshold!==undefined && interestScore<threshold ? '未达门槛' : undefined;
    const raw = sample?.raw!==undefined && sample.raw!==interestScore ? '原始 '+sample.raw+' 分' : undefined;
    const trigger = sample?.kind==='direct' ? '直接触发' : sample?.kind==='batch' ? '群聊批次' : undefined;
    this.record('live', 'note', [action, trigger, count + ' 条', reason, cause, raw, bonus, score, hint]
      .filter(Boolean).join(' · '), '', undefined, undefined, {decision});
  };

  readonly onSkip: NonNullable<HarnessPorts['onSkip']> = (group, reason, count) => {
    const label = { QUEUE_FULL: '队列已满', STALE_BATCH: '等待超时', BATCH_LIMIT: '合并后超过批次上限' }[
      reason
    ];
    this.record('log', 'note', gateLabel(group) + ' · ' + label + '，跳过 ' + count + ' 条消息的回复任务。');
  };

  task(task: Task) {
    this.trace?.task(task);
    if (/^\d+$/.test(task.id) && (task.state==='running' || task.state==='cancelled')) {
      const ids=new Set(task.sourceIds);
      for (const entry of this.entries.live) {
        const source=this.sources.get(entry);
        if (source?.group!==task.groupId || !ids.has(source.id) || entry.turnId) continue;
        entry.turnId=task.turnId;
        this.edited.set(entry,++this.version);
      }
    }
    if (task.state==='cancelled' && task.kind!=='memory')
      this.record('live','note',gateLabel(task.groupId)+' · '+(task.id.startsWith('background-')?'后台任务':'回复任务')+'已取消');
    if (task.kind === 'batch' && task.state === 'queued') {
      this.record('log', 'system', '普通群消息已入队，本批 ' + task.sourceIds.length + ' 条。');
    }
    if (task.state === 'failed') {
      const explanations: Record<string, string> = {
        INSUFFICIENT_BALANCE: '模型余额不足，已暂停自动回复。',
        OUTBOUND_BLOCKED: '出站检查拦截了这条消息。',
        INVALID_MAIN_JSON: '主回复返回的 JSON 无法解析，未调用发送接口。',
        INVALID_MAIN_SCHEMA: '主回复的字段未通过校验，未调用发送接口。',
        INVALID_MODEL_OUTPUT: '模型输出未通过校验，已停止本轮处理。',
        QQ_REPLY_EXPIRED: '原消息回复窗口已过，请重新提交请求。',
        QQ_UPLOAD_850019: 'QQ 拒绝了图片格式，图片未发送。',
        QQ_MATERIAL: 'QQ 图文素材上传未完成，未投递图文消息。',
        QQ_SEND_850019: 'QQ 拒绝了富媒体文件格式，未重复发送。',
      };
      const gate = task.gateFailure;
      const failure = gate
        ? ['门控输出未通过校验',gateIssues[gate.issue],gate.retries ? '已重试 '+gate.retries+' 次' : '未重试'].join(' · ')
        : explanations[task.error ?? ''] ?? failureLabels[safeFailureCode(task.error) ?? ''] ?? (task.error?.startsWith('QQ_SEND') ? 'QQ 未确认发送' : '任务失败');
      const stage = {command:'命令',direct:'直接回复',batch:'群聊批次',memory:'后台处理'}[task.kind];
      this.record('live', 'error', [gateLabel(task.groupId), stage + ' #' + task.id, failure, task.error].join(' · '),'',undefined,undefined,{
        failureCode:task.error && Object.hasOwn(explanations,task.error) ? task.error : safeFailureCode(task.error),
      });
    }
  }
}
