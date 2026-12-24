// Static responses for host contract tests. No production entry point imports this module.
import { ModelRouter } from '../../bin/harness/models.js';

export const gate = (reply, reason, needRag = false, interestScore) =>
  ({ text: JSON.stringify({ reply, needRag, reason, interestScore }) });
export const answer = text => ({ text: JSON.stringify({ text }) });

export function directRouter(config) {
  return new ModelRouter(config, 'deepseek', { deepseek: {
    async complete({ role }) { return role === 'interest' ? gate(true, '直接请求') : answer('ok'); },
  } });
}
