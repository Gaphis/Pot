import type { Segment } from './channel.js';

// Stable display text for review, logs, history and transports without QQ markup.
// A mention is always a selector. No platform ID is stored in a reply segment.
export function inlineText(segment:Segment):string|undefined {
  switch (segment.type) {
    case 'text': return segment.text;
    case 'card': return segment.text;
    case 'mention': return '〔@群成员〕';
    case 'face': return '〔QQ表情 #'+segment.id+'〕';
    default: return undefined;
  }
}
