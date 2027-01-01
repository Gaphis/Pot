import { BridgeError, transportFailure, type TransportFailure } from './errors.js';

// Never copy model text, arbitrary field names or a validator's issue details
// into the console or the next request.
export const gateIssues = Object.freeze({
  json: 'JSON 无法解析',
  schema: '需要单个 JSON 对象',
  compact: 'g 须依次为布尔值、分类、0–10 的整数，不得重复字段',
  extra: '含未定义的顶层字段',
  reply: 'reply 必填且须为布尔值',
  focus: 'focus 须为本批 triggerIds 中有效的消息 id 数组',
  defer: 'defer 须为布尔值',
  needRag: 'needRag 须为布尔值',
});
export type GateIssue = keyof typeof gateIssues;

export class GateOutputError extends BridgeError {
  constructor(readonly issue: GateIssue, readonly retries: number) {
    super('INVALID_MODEL_OUTPUT', gateIssues[issue]);
  }
}

export const failureLabels:Readonly<Record<string,string>>=Object.freeze({
  AUTH_FAILED:'账号认证失败',INSUFFICIENT_BALANCE:'账户余额不足',NO_KEY:'凭据未配置',
  UNKNOWN_MODEL:'模型不可用',RATE_LIMITED:'服务限流',NETWORK_ERROR:'网络连接失败',TIMEOUT:'请求超时',
  BRIDGE_EXIT:'Pi 连接中断',BUSY:'服务繁忙',PROVIDER_ERROR:'模型服务失败',PROTOCOL_ERROR:'响应协议异常',
  INCOMPLETE:'输出未完成',EMPTY_RESPONSE:'模型未返回内容',DISABLED:'模型未就绪',CANCELLED:'请求已中断',
  WEB_SEARCH_RESPONSE:'搜索响应异常',INVALID_MAIN_JSON:'回复格式错误',INVALID_MAIN_SCHEMA:'回复字段错误',
  INVALID_MODEL_OUTPUT:'模型输出无效',PROFILE_INVALID:'画像输出无效',VOICE_CAPABILITY:'语音调用无效',
  TOO_LARGE:'请求或响应过大',MODEL_ERROR:'模型调用异常',
  IMAGE_REGION_UNSUPPORTED:'外置 Pi 桥未声明区域裁剪能力，请更新桥接程序',
});

export const transportLabels:Readonly<Record<TransportFailure['kind'],string>>=Object.freeze({
  network:'网络连接失败',overload:'服务端过载',api_error:'API 临时错误',rate_limit:'服务限流',timeout:'请求超时',
  interrupted:'连接中断',account:'账号异常',rejected:'服务端拒绝请求',unknown:'传输异常',
});

export function safeFailureCode(value:unknown) {
  return typeof value==='string' && Object.hasOwn(failureLabels,value) ? value : undefined;
}

export function safeTransport(value:unknown) {
  return transportFailure.safeParse(value).data;
}

export function safeRetryDelay(value:unknown) {
  return Number.isSafeInteger(value) && (value as number)>=0 && (value as number)<=86_400_000
    ? value as number : undefined;
}

export function safeAttempt(value:unknown) {
  return Number.isSafeInteger(value) && (value as number)>0 && (value as number)<100
    ? value as number : undefined;
}
