import { BridgeError } from '../../bridge/protocol.js';
import type { ModelRouter } from '../../harness/models.js';
import type { HarnessPorts } from '../../harness/ports.js';
import type { WebAgent, WebLookup } from '../../harness/web.js';
import { gateLabel, type AdminEvents } from '../events.js';

export class Research {
  constructor(
    private readonly events: AdminEvents,
    private readonly models: Pick<ModelRouter, 'noteFailure'>,
    readonly webAgent?: WebAgent,
    public web?: WebLookup,
  ) {}

  get stats() {
    return this.webAgent?.stats ?? this.web?.stats;
  }

  forSession(
    official: boolean,
    canReply: (group: string) => boolean,
  ): Pick<HarnessPorts, 'web' | 'readCard' | 'research' | 'researchInChat' | 'researchAvailable'> {
    return {
      researchInChat: official,
      readCard: official && this.webAgent ? async (group,url,signal) => {
        if (signal.aborted || !canReply(group)) throw new BridgeError('QQ_DENIED','Card access revoked.');
        return this.webAgent!.readCard(group,url,signal,()=>canReply(group),search=>{
          if (signal.aborted || !canReply(group)) return;
          const result={found:'已读取',empty:'没有公开内容',blocked:'已拦截',failed:'读取失败',
            cancelled:'已取消',partial:'部分可用'}[search.status];
          this.events.record('live','note',['分享卡片',gateLabel(group),result,search.code].filter(Boolean).join(' · '),
            '',undefined,undefined,{search});
        });
      } : undefined,
      researchAvailable:direct=>!!this.webAgent && this.webAgent.available(direct),
      research: this.webAgent
        ? (group, task, signal, progress) => {
            const allowed = () => !signal.aborted && canReply(group);
            return this.webAgent!.run(
              group,
              task,
              signal,
              allowed,
              (search) => {
                if (signal.aborted || !allowed()) return;
                const label = {
                  found: '已总结 ' + search.links.length + ' 个网页',
                  partial: '部分页面失败，已总结 ' + search.links.length + ' 页',
                  empty: search.links.length ? '未找到相关依据' : '未找到来源',
                  failed: '未能核实',
                  blocked: '已拦截',
                  cancelled: '已取消',
                }[search.status];
                const stage =
                  search.stage && { search: '搜索', fetch: '读取网页', summary: '总结' }[search.stage];
                this.events.record(
                  'live',
                  'note',
                  ['WebFetch', gateLabel(group), stage, label, search.code].filter(Boolean).join(' · '),
                  '',
                  undefined,
                  undefined,
                  { search },
                );
              },
              progress,
            );
          }
        : undefined,
      web:
        official && this.web
          ? async (group, query, signal) => {
              if (!this.web || !canReply(group)) return { status: 'blocked', sources: [] };
              return this.web
                .run(query, signal, (search) => {
                  const label = {
                    found: search.links.length + ' 条结果',
                    empty: '无结果',
                    failed: '查询失败',
                    blocked: '查询内容未通过校验',
                    partial: '部分结果',
                    cancelled: '已取消',
                  }[search.status];
                  this.events.record(
                    'live',
                    'note',
                    ['联网搜索', gateLabel(group), label, search.code].filter(Boolean).join(' · '),
                    '',
                    undefined,
                    undefined,
                    { search },
                  );
                })
                .catch((err) => {
                  if (err instanceof BridgeError) this.models.noteFailure('deepseek', err.code);
                  throw err;
                });
            }
          : undefined,
    };
  }
}
