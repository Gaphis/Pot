import type { OutputAdapter,Segment } from '../../shared/channel.js';

export interface MessageCard {
  markdown:string;
  text:string;
  image?():Promise<Buffer>;
}

// Select a representation before sending. A missing delivery receipt must
// never cause the same card to be sent a second time in another format.
export async function cardSegment(output:OutputAdapter,groupId:string,card:MessageCard,signal:AbortSignal):Promise<Segment> {
  signal.throwIfAborted();
  if (output.supports?.(groupId,'card')) return {type:'card',format:'markdown',content:card.markdown,text:card.text};
  if (card.image && output.supports?.(groupId,'image')) {
    try {
      const data=await card.image();
      signal.throwIfAborted();
      return {type:'image',data};
    } catch {
      signal.throwIfAborted();
    }
  }
  return {type:'text',text:card.text};
}
