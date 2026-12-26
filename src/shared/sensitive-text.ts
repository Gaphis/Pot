// Storage and diagnostics share one conservative credential boundary. This
// deliberately targets recognizable secret formats and assignments, leaving
// ordinary prose and public URLs intact.
const privateKeyBlock=/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?-----END [\w ]*PRIVATE KEY-----/giu;
const privateKeyHeader=/-----BEGIN [\w ]*PRIVATE KEY-----/iu;
const privateKeyHeaders=/-----BEGIN [\w ]*PRIVATE KEY-----/giu;
const credentialSource=[
  String.raw`\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|glpat-[\w-]{20,}|xox[baprs]-[\w-]{12,}|AKIA[0-9A-Z]{16})`,
  String.raw`\bBearer\s+[\w./+=-]{12,}`,
  String.raw`\b["']?(?:access[_-]?token|auth[_-]?token|api[_-]?key|app[_-]?secret|client[_-]?secret|rkey|skey|signature|token)["']?\s*[=:]\s*["']?[\w./+=-]+`,
].join('|');
const credential=new RegExp(credentialSource,'iu');
const credentials=new RegExp(credentialSource,'giu');
const hidden='〔凭据已移除〕';

export function containsCredentials(text:string) {
  return privateKeyHeader.test(text) || credential.test(text);
}

export function redactCredentials(text:string) {
  privateKeyBlock.lastIndex=0;
  privateKeyHeaders.lastIndex=0;
  credentials.lastIndex=0;
  return text.replace(privateKeyBlock,hidden).replace(privateKeyHeaders,hidden).replace(credentials,hidden);
}
