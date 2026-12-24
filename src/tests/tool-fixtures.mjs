// Produce the same typed result as a provider. Only text goes through JSON.
export function tool(name,args) { return {text:'',toolCall:{name,arguments:args}}; }
export function modelReply(value) {
  if (value.schedule) {
    const {action,...args}=value.schedule;
    return tool('schedule_'+action,args);
  }
  if (value.voice) return tool('reply_voice',{text:value.text});
  if (value.draw) return tool('draw',{...value.draw,acknowledgement:value.text});
  if (value.webFetch) return tool('web_research',{...value.webFetch,acknowledgement:value.text});
  return {text:typeof value==='string'?value:JSON.stringify(value)};
}
