// 默认只验证模型目录。--pi 会经 Pi SDK 请求一次简短回复，可能产生费用。
import { env, argv } from 'node:process';

const target = 'deepseek-flash';

async function check() {
  const args = argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--pi')) {
    return '用法为 node bin/bridge/check-deepseek.mjs [--pi]';
  }
  const key = env.DEEPSEEK_API_KEY;
  if (!key?.trim()) return '请在本地临时设置 DEEPSEEK_API_KEY。';

  const response = await fetch('https://api.deepseek.com/models', {
    headers: { Authorization: `Bearer ${key}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 401) return 'DeepSeek 拒绝鉴权（HTTP 401）。';
  if (response.status === 402) return 'DeepSeek 余额不足（HTTP 402），停止验证。';
  if (response.status === 429) return 'DeepSeek 已限流（HTTP 429），停止验证。';
  if (!response.ok) return `查询模型列表失败（HTTP ${response.status}）。`;
  const { data } = await response.json();
  if (!Array.isArray(data)) return '模型列表的返回格式异常。';
  console.log(`DeepSeek 鉴权通过，目录中有 ${data.length} 个模型。`);
  if (!data.some(model => model.id === target)) return `目录中未找到 ${target}。`;
  console.log(`目录包含 ${target}。`);
  if (!args.length) return;

  const { createPi } = await import('./pi.js');
  const pi = createPi({ deepseek: true, openai: false });
  const result = await pi.complete({
    provider: 'deepseek', model: target, reasoning: 'none',
    messages: [{ role: 'user', content: 'Reply only with OK.' }],
    maxTokens: 32, timeoutMs: 30_000,
  }, AbortSignal.timeout(30_000));

  // 只报告结果，避免把 SDK 错误详情或响应正文中的敏感信息写入日志。
  if (result.stopReason !== 'stop') return 'Pi 推理未正常完成，请检查额度、超时和模型配置。';
  if (result.text.trim() !== 'OK') return 'Pi 已收到回复，但内容与预期不符。';
  console.log(`Pi 调用 ${target} 成功，回复符合预期。`);
}

const error = await check().catch(err => {
  if (err.code === 'ERR_MODULE_NOT_FOUND') return '未找到桥接组件，请运行 node src/build.mjs --ci。';
  if (err.code === 'INSUFFICIENT_BALANCE') return 'DeepSeek 余额不足（HTTP 402），停止验证。';
  if (err.code === 'AUTH_FAILED') return 'DeepSeek 拒绝鉴权（HTTP 401）。';
  if (err.code === 'RATE_LIMITED') return 'DeepSeek 已限流（HTTP 429），停止验证。';
  if (err.code === 'PROVIDER_ERROR') return 'Pi 推理失败，请检查账号、额度及网络。';
  if (err.name === 'TimeoutError') return '请求超时。';
  if (err.cause?.code) return '网络请求失败，请检查 DNS、网络权限和 TLS。';
  return '验证失败，请检查响应格式和 Pi SDK 版本。';
});
if (error) {
  console.error(error);
  process.exitCode = 1;
}
