import { BridgeError, webQuery } from '../../bridge/protocol.js';
import type { answerSchema } from '../agents.js';
import type { Segment } from '../contracts.js';
import type { Delegations, Progress } from '../delegations.js';
import type { GateHistory } from '../gate-history.js';
import type { ImagePreparation } from './image-preparation.js';
import { planImages } from '../image-query.js';
import { includesPage } from './page-targets.js';
import type { HarnessPorts, SelectedTurn } from '../ports.js';
import type { ResearchTask } from '../web.js';

type RetrievalPorts = Pick<HarnessPorts, 'models' | 'search' | 'profiles' | 'web' | 'inspect' | 'research'>;
interface Continuation {
  history: GateHistory;
  send: (segments: Segment[], abort: AbortSignal, sequence?: 1 | 2) => Promise<void>;
  ask: (
    history: GateHistory,
    abort: AbortSignal,
    followUp: boolean,
  ) => Promise<ReturnType<typeof answerSchema.parse>>;
}

// Plan once against the focused turn. Only the isolated continuation sees
// retrieved evidence, and it cannot initiate another effect after WebFetch.
export class Retrieval {
  constructor(
    private readonly ports: RetrievalPorts,
    private readonly images: Pick<ImagePreparation, 'prepareOnce'>,
    private readonly delegations: Delegations,
  ) {}

  plan(turn: SelectedTurn, continuation: Continuation, signal: AbortSignal) {
    const { context, last, decision, recentRefs, sources, allowed } = turn;
    const { groupId, userId } = last;
    const { models, profiles, search } = this.ports;
    const { history, ask: askMain, send } = continuation;
    const assignment = { message: last, sourceIds: context.triggers.map((m) => m.id), send, allowed };
    const plan = context.detailEnabled
      ? planImages(sources, decision.imageQuery, context.triggers)
      : undefined;
    const lookup = decision.needRag && !!search && models.roleReady('rag');
    const memory = lookup || (!!profiles && (decision.needRag || !!recentRefs?.length));
    const legacy = context.webEnabled && decision.webQuery != null && this.ports.web;
    const image = plan?.action === 'inspect';
    const gather = async (abort: AbortSignal, progress?: Progress) => {
      if (
        plan &&
        this.ports.inspect &&
        (plan.action !== 'skip' || sources.some((s) => s.trigger && context.triggers.includes(s.trigger)))
      ) {
        if (plan.action === 'inspect') {
          progress?.('image');
          await this.images.prepareOnce(plan.message, abort);
        }
        abort.throwIfAborted();
        context.detail = await this.ports.inspect!(last, plan, abort);
      }
      abort.throwIfAborted();
      if (legacy) {
        progress?.('search');
        context.web = await legacy(groupId, decision.webQuery!, abort);
      }
      abort.throwIfAborted();
      if (memory) progress?.('memory');
      if (lookup) {
        const retrieval = await models.ask('rag', context, abort);
        const query = retrieval.text.trim().slice(0, 256);
        abort.throwIfAborted();
        if (query) context.evidence = await search!.search(groupId, query, abort);
      }
      abort.throwIfAborted();
      context.profile = await profiles?.get(
        groupId,
        userId,
        context.profileEnabled ? (decision.needRag ? 2 : 1) : decision.needRag ? 1 : 0,
        last.text,
        recentRefs,
      );
    };
    const eligible = (task: ResearchTask) => {
      if (
        !this.ports.research ||
        !context.researchEnabled ||
        context.web ||
        !webQuery.safeParse(task.prompt).success
      )
        return false;
      if (task.url === undefined) return true;
      return context.triggers.some((m) => !m.clipped && includesPage(m.text, task.url!));
    };
    const delegate = (name: string, acknowledgement: string, web?: ResearchTask) => {
      const view = history.fork(context.triggers);
      return this.delegations.submit(
        {
          ...assignment,
          name,
          acknowledgement,
          run: async (abort, progress) => {
            if (!web) {
              await gather(abort, progress);
              for (const m of context.triggers) view.refresh(m);
            }
            const research = async (task: ResearchTask) => {
              abort.throwIfAborted();
              if (!allowed() || !eligible(task)) return { status: 'blocked' as const, sources: [] };
              progress(task.url ? 'fetch' : 'search');
              return this.ports.research!(groupId, task, abort, (value) => progress(value.stage, value));
            };
            if (web) context.web = await research(web);
            progress('writing');
            let final = await askMain(view, abort, true);
            // Main can refine an image or memory question with one public lookup.
            // Neither page data nor a previous lookup can start another action.
            if (!web && !context.web && final.webFetch) {
              context.web = await research(final.webFetch);
              progress('writing');
              final = await askMain(view, abort, true);
            }
            if (final.webFetch || final.draw || final.request || final.schedule || !final.text)
              throw new BridgeError('INVALID_MAIN_SCHEMA', 'Expected a final reply.');
            return [{ type: 'text', text: final.text }];
          },
        },
        signal,
      );
    };

    const name = [image && '原图', memory && '聊天记录', legacy && '网页'].filter(Boolean).join('和');
    return { name, delegate, eligible, gather };
  }
}
