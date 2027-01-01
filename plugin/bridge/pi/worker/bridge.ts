import { parseArgs } from 'node:util';
import { cleanupSessionResources } from '@earendil-works/pi-ai/session-resources';
import { createPi } from './pi.js';
import { drawImage } from './pi-drawing.js';
import { searchWeb } from './search.js';
import { webFetch } from '../../../../bridge/web-fetch.js';
import { configurePiNetwork } from './pi-network.js';
import { interruptedTransport } from './provider-error.js';
import { boundedJsonLines, BoundedJsonlWriter, leadingJsonId } from '../../../../shared/bounded-jsonl.js';
import { BridgeError, maxFrameBytes, maxBridgeRequests, requestSchema, type Completion, type DrawParams, type TokenUsage, type TransportFailure, type WebFetchTask } from '../../../../bridge/protocol.js';

const { values } = parseArgs({
  options: {
    'enable-deepseek': { type: 'boolean', default: false },
    'image-cache': { type: 'string' },
    'enable-openai': { type: 'boolean', default: false },
    'pi-settings': { type: 'boolean', default: false },
    'draw-worker': { type: 'boolean', default: false },
  },
});
const enabled = { deepseek: values['enable-deepseek'], openai: values['enable-openai'] };
if(!values['pi-settings'])configurePiNetwork();
const native = values['pi-settings'] ? await import('./pi-settings.js').then(m=>m.loadPiSettings()).catch(()=>{
  throw new BridgeError('PI_SETTINGS','Could not load the Pi profile.');
}) : undefined;
const pi = createPi(enabled, values['image-cache'],native);

// Standalone JSONL clients keep the single-request contract. The managed host
// correlates responses by ID and can opt into bounded out-of-order completion.
const capacity = !values['draw-worker'] && process.env.POT_PI_PARALLEL === '1' ? maxBridgeRequests : 1;
const active = new Map<string, {controller: AbortController; done: Promise<void>}>();
const output = new BoundedJsonlWriter(process.stdout,maxFrameBytes);

async function send(id: string | null, response: object) {
  if(await output.write({id,...response}))return;
  await output.write({id,error:{code:'TOO_LARGE',message:'Response exceeds 4 MiB.'}});
}

function fail(id: string | null, code: string, message: string, usage?: TokenUsage, transport?:TransportFailure) {
  return send(id, { error: { code, message, usage,transport } });
}

async function complete(id: string, params: Completion | DrawParams | WebFetchTask | {query:string;timeoutMs:number}, controller: AbortController) {
  const timeoutMs = 'url' in params ? (params.timeout ?? 15) * 1000 : params.timeoutMs;
  const timer = setTimeout(() => controller.abort(new BridgeError('TIMEOUT','Deadline exceeded.',undefined,
    interruptedTransport('timeout'))), timeoutMs);
  let next = 0;
  let usage:TokenUsage|undefined;
  const progress = () => {
    if (capacity === 1 || controller.signal.aborted || Date.now() < next) return;
    next = Date.now() + 1000;
    void send(id, {progress:true}).catch(()=>process.exit(1));
  };
  try {
    const result = 'url' in params ? await webFetch(params,controller.signal)
      : 'query' in params
      ? await searchWeb(params.query,controller.signal,native,enabled.deepseek?'deepseek':undefined)
      : 'prompt' in params ? await drawImage(native!,values['image-cache']!,params,controller.signal)
      : await pi.complete(params, controller.signal, params.role==='web' ? progress : undefined);
    usage='usage' in result ? result.usage : undefined;
    controller.signal.throwIfAborted();
    await send(id, { result });
  } catch (err) {
    const failure = controller.signal.aborted ? controller.signal.reason : err;
    if (failure instanceof BridgeError)
      await fail(id,failure.code,failure.message,err instanceof BridgeError ? err.usage??usage : usage,
        err instanceof BridgeError ? err.transport ?? failure.transport : failure.transport);
    else await fail(id, 'PROVIDER_ERROR', 'Pi request failed.');
  } finally {
    clearTimeout(timer);
  }
}

async function handle(line: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return fail(null, 'PARSE_ERROR', 'Expected a single JSON object.');
  }
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) {
    const id = raw && typeof raw === 'object' && 'id' in raw && typeof raw.id === 'string'
      && raw.id.length <= 128 ? raw.id : null;
    return fail(id, 'INVALID_REQUEST', 'Invalid method, fields or parameters.');
  }
  const request = parsed.data;
  const { id } = request;
  if (request.method==='webfetch' && values['draw-worker']) return fail(id,'DISABLED','WebFetch is not available in the draw worker.');
  if(request.method==='draw' && (!values['draw-worker'] || !native || !values['image-cache']))
    return fail(id,'DRAW_DISABLED','Requires an isolated Pi draw worker.');
  if(request.method==='complete' && request.params.role==='stt' && (values['draw-worker'] || !native))
    return fail(id,'DISABLED','Speech requires the Pi chat bridge.');
  if(request.method==='complete' && request.params.role==='draw')
    return fail(id,'INVALID_REQUEST','Use the draw method.');
  if(!native && (request.method==='models'||request.method==='complete') && !Object.hasOwn(enabled,request.params.provider))
    return fail(id,'INVALID_REQUEST','Unknown provider.');
  if (active.has(id)) return fail(id, 'DUPLICATE_ID', 'Request ID already in use.');
  switch (request.method) {
    case 'selection':
      return native ? send(id,{result:native.selection}) : fail(id,'DISABLED','Pi settings disabled.');
    case 'hello':
      return send(id, { result: { protocolVersion: 1, enabled,
        capabilities:['connectionTimeoutMs',...(values['image-cache']?['previewEdge','region']:[])] } });
    case 'models':
      return send(id, { result: pi.list(request.params.provider) });
    case 'cancel': {
      const pending = active.get(request.params.id);
      const found = !!pending && !pending.controller.signal.aborted;
      if (found) pending.controller.abort(new BridgeError('CANCELLED','Cancelled by host.',undefined,
        interruptedTransport()));
      return send(id, { result: { accepted: found } });
    }
    case 'webfetch':
    case 'search':
    case 'draw':
    case 'complete': {
      if (active.size >= capacity) return fail(id, 'BUSY', 'Bridge capacity reached.');
      const controller = new AbortController();
      const done = complete(id, request.params, controller).finally(() => { active.delete(id); });
      active.set(id,{controller,done});
    }
  }
}

process.stdout.on('error', () => process.exit(1));
for await (const frame of boundedJsonLines(process.stdin,maxFrameBytes)) {
  if(frame.oversized)await fail(leadingJsonId(frame.prefix)??null,'TOO_LARGE','Request exceeds 4 MiB.');
  else await handle(frame.line);
}
try {
  await Promise.all(Array.from(active.values(),request=>request.done));
  await output.idle();
} finally {
  // A persistent Codex socket would otherwise keep a closed bridge alive.
  cleanupSessionResources();
  if(values['draw-worker'])await native?.runtime.settleCredentialWrites();
}
