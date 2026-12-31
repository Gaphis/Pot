import type { ServicePlugin } from '../../../harness/service-plugin.js';

// Reconstruct the query from a public vocabulary. Arbitrary substrings,
// filenames, user IDs and free-form model output never become a search term.
const vocabulary=[
  'Node.js','Python','TypeScript','JavaScript','Java','Rust','Go','npm','pnpm','pip','Git',
  'Linux','Windows','Ubuntu','Docker','Kubernetes','PostgreSQL','SQLite','Redis','MySQL',
  'React','Vue','Vite','Next.js','Express','Nginx','Apache','Chrome','Firefox','Android',
  'QQ','OneBot','OpenAI','ChatGPT','Codex','MCP','WebSocket','HTTP','HTTPS','TLS','DNS',
  'JSON','PDF','DOCX','CUDA','PyTorch','ComfyUI','FFmpeg','WebP','PNG','JPEG','UTF-8',
  'ECONNREFUSED','ECONNRESET','ETIMEDOUT','EADDRINUSE','ENOENT','EACCES','ENOSPC',
  'ENOTFOUND','EPIPE','EAGAIN','EPERM','EINVAL','EEXIST','EISDIR','ENOTDIR','ENOMEM',
  'ERR_MODULE_NOT_FOUND','ERR_REQUIRE_ESM','ERR_INVALID_ARG_TYPE','ERR_SOCKET_CLOSED',
  'TypeError','SyntaxError','ReferenceError','ImportError','ModuleNotFoundError','TimeoutError',
  '403','404','408','409','413','429','500','502','503','504','850019',
  '官方文档','解决方法','版本','兼容性','发布日期','更新','价格','政策','天气','新闻','公告',
];
export default {
  id:'public-query',
  capabilities:{verify_public:{default:true,run(proposal,evidence) {
    const selected=new Set(proposal.toLowerCase().split(/\s+/u));
    // Han characters delimit English product names. Keep identifiers and
    // numeric codes intact so a longer name never matches a shorter token.
    const allowed=new Set(evidence.toLowerCase().split(/[^\p{Script=Latin}\d_.-]+/u)
      .map(word=>word.replace(/^[.-]+|[.-]+$/g,'')));
    const terms=vocabulary.filter(term=>{
      const key=term.toLowerCase();
      if (!selected.has(key)) return false;
      return allowed.has(key) || /[\p{Script=Han}]/u.test(key) && evidence.includes(key);
    });
    return terms.slice(0,5).join(' ');
  }}},
} satisfies ServicePlugin;
