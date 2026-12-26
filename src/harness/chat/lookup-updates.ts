import type { Message } from '../contracts.js';
import { untilAborted } from '../../shared/abort.js';
import { containsCredentials } from '../../shared/sensitive-text.js';
import { validInlineText } from '../../shared/inline-text.js';

// Only an unambiguous, adjacent instruction can take ownership of an
// accepted lookup. Ordinary conversation continues through the gate.
const cancel=/^(?:算了[，, ]*)?(?:不用查(?:了)?|别查了|不查了|取消(?:这次)?(?:查询|搜索|检索|查图)|停止(?:查询|搜索|检索)|不用搜了|别搜了|不用找了|不用看了|不用翻了)[。！!啦吧\s]*$/u;
const addition=/^(?:补充(?:一下|一句)?|补一句|更正(?:一下)?|范围限定(?:在|为)?|只(?:看|搜|查|考虑|要)|限定(?:在|为)|改成)[：:，, ]*\S/u;

export class LookupUpdates {
  readonly ids:string[]=[];
  readonly notes:string[]=[];
  private closed=false;
  private revising?:AbortController;
  private readonly oneAuthor:boolean;

  constructor(triggers:readonly Message[]) {
    this.oneAuthor=triggers.every(m=>m.userId===triggers[0]?.userId);
  }

  accept(message:Message,elapsed:number) {
    if (!this.oneAuthor || message.clipped || (message.noRepeat && !message.mentionedBot) || message.embedded?.length || message.attachments.length ||
        message.replyToId || message.unresolvedQuote || message.quoteSourceId || message.isSelf) return;
    const text=message.mentionedBot ? message.text.trim().replace(/^<@!?[a-zA-Z0-9_-]+>\s*/u,'') : message.text.trim();
    if (cancel.test(text)) return 'cancel';
    if (this.closed || elapsed>30000 || this.notes.length>=3 || text.length>96 ||
        !validInlineText(text) || containsCredentials(text) || /^[／/]|[<@＠〔]|https?:|[/／]{2}/iu.test(text) ||
        !addition.test(text)) return;
    this.ids.push(message.id);
    this.notes.push(text);
    this.revising?.abort();
    return 'merged';
  }

  freeze() { this.closed=true; }

  // Retry only the read-only public lookup, at most once. The chat text
  // is never used directly as a search engine query.
  async search<T>(signal:AbortSignal,initial:(signal:AbortSignal)=>Promise<T>,revised:()=>Promise<T>) {
    if (!this.notes.length) {
      const stop=this.revising=new AbortController();
      const active=AbortSignal.any([signal,stop.signal]);
      try {
        const value=await untilAborted(active,()=>initial(active));
        if (!stop.signal.aborted) return value;
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      } finally {this.revising=undefined;}
    }
    signal.throwIfAborted();
    this.freeze();
    return untilAborted(signal,revised);
  }
}
