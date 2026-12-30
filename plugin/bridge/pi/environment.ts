import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Match the pinned Pi providers' environment-based authentication. Explicit
// names keep unrelated credentials out of the bridge and its login process.
const credentials = [
  'AI_GATEWAY_API_KEY','ANT_LING_API_KEY','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_FEDERATION_RULE_ID','ANTHROPIC_ORGANIZATION_ID','ANTHROPIC_SERVICE_ACCOUNT_ID',
  'ANTHROPIC_IDENTITY_TOKEN_FILE','ANTHROPIC_WORKSPACE_ID',
  'AWS_PROFILE','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN','AWS_BEARER_TOKEN_BEDROCK',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI','AWS_CONTAINER_CREDENTIALS_FULL_URI','AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE','AWS_WEB_IDENTITY_TOKEN_FILE','AWS_ROLE_ARN','AWS_ROLE_SESSION_NAME',
  'AWS_REGION','AWS_DEFAULT_REGION','AWS_SHARED_CREDENTIALS_FILE','AWS_CONFIG_FILE',
  'AZURE_OPENAI_API_KEY','AZURE_OPENAI_ENDPOINT','AZURE_OPENAI_RESOURCE_NAME','AZURE_OPENAI_API_VERSION',
  'BASETEN_API_KEY','CEREBRAS_API_KEY','CLOUDFLARE_ACCOUNT_ID','CLOUDFLARE_API_KEY','CLOUDFLARE_GATEWAY_ID',
  'COPILOT_GITHUB_TOKEN','DEEPSEEK_API_KEY','FIREWORKS_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY',
  'GOOGLE_CLOUD_API_KEY','GOOGLE_APPLICATION_CREDENTIALS','GOOGLE_CLOUD_PROJECT','GCLOUD_PROJECT','GOOGLE_CLOUD_LOCATION',
  'GROQ_API_KEY','HF_TOKEN','KIMI_API_KEY','META_API_KEY','MINIMAX_API_KEY','MINIMAX_CN_API_KEY','MISTRAL_API_KEY',
  'MOONSHOT_API_KEY','NVIDIA_API_KEY','OPENAI_API_KEY','OPENCODE_API_KEY','OPENROUTER_API_KEY',
  'QWEN_TOKEN_PLAN_API_KEY','QWEN_TOKEN_PLAN_CN_API_KEY','QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY','QWEN_TOKEN_PLAN_TEAM_API_KEY','QWEN_TOKEN_PLAN_TEAM_CN_API_KEY',
  'RADIUS_API_KEY','TOGETHER_API_KEY','TYPESAFE_API_KEY','XAI_API_KEY','XIAOMI_API_KEY',
  'XIAOMI_TOKEN_PLAN_AMS_API_KEY','XIAOMI_TOKEN_PLAN_CN_API_KEY','XIAOMI_TOKEN_PLAN_SGP_API_KEY',
  'ZAI_API_KEY','ZAI_CODING_CN_API_KEY',
];

export const piKeys=['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','PI_CODING_AGENT_DIR',
  'POT_PI_BRIDGE','PI_OFFLINE','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','NODE_OPTIONS','NODE_USE_ENV_PROXY',
  ...credentials,
  ...['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','WS_PROXY','WSS_PROXY'].flatMap(k=>[k,k.toLowerCase()])];

// Only a local operator can extend the allowlist. Never read names from
// prompts, browser-editable options, or arbitrary entries in models.json.
export function piEnvironmentKeys(file=fileURLToPath(new URL('../../../../config/pi-environment.local.json',import.meta.url))) {
  try {
    const info=lstatSync(file,{throwIfNoEntry:false});
    if (!info) return piKeys;
    if (!info.isFile() || info.size>16384) throw Error();
    const {names}=JSON.parse(readFileSync(file,'utf8'));
    if (!Array.isArray(names) || !names.every(value=>typeof value==='string' &&
        /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value) &&
        !/^(?:ONEBOT_|QQ_|NODE_|LD_|DYLD_|POT_CONTROL_|POT_PI_)/i.test(value))) throw Error();
    return [...new Set([...piKeys,...names])];
  } catch {
    console.error('Pi 自定义环境变量名配置无效，仅使用内置清单。');
    return piKeys;
  }
}
