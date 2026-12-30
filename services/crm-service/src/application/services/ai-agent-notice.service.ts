import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

import { can, rolesFor } from '@hydromart/access';

import { CrmConfigService } from '../../config/crm-config.service';
import { BossRoleUnknownError } from '../../domain/errors';
import { NotificationEvent } from '../../domain/notification-event';
import { AiAgentNoticeKind } from '../../domain/ai-agent-notice';
import { ApproverDirectoryPort } from '../ports/approver-directory.port';
import { CRM_TOKENS } from '../tokens';
import { NotificationService } from './notification.service';

export interface AiAgentNoticeResult {
  recipients: number;
  notified: number;
  whatsapp: 'pending';
}

const EVENT_OF: Record<AiAgentNoticeKind, NotificationEvent> = {
  FLAG: NotificationEvent.AI_AGENT_FLAG,
  CAP_REACHED: NotificationEvent.AI_AGENT_CAP,
  STOPPED: NotificationEvent.AI_AGENT_STOPPED,
  STOPPED_ALL: NotificationEvent.AI_AGENT_STOPPED,
  CONTENT_READY: NotificationEvent.AI_CONTENT_READY,
  AD_READY: NotificationEvent.AI_AD_READY,
};

const READY_PAGE: Partial<Record<AiAgentNoticeKind, string>> = { CONTENT_READY: '/konten', AD_READY: '/inbox' };

/**
 * AI-31: an AI agent of the "Tim AI" flagged something, hit its cap, was stopped, or has posts or ads ready. n8n carries
 * ids and a kind; the words, the link and the recipients are hydromart's: the holders of
 * `aiTeamManage` (Direksi), plus the agent's boss role when that role holds `aiTeamRead`. No amount
 * and no depot staff are told. There is no depotId: the depot-scope guard reads that body field before validation, so a machine token sending one is refused 403 (checked in the e2e).
 */
@Injectable()
export class AiAgentNoticeService {
  private readonly logger = new Logger(AiAgentNoticeService.name);

  constructor(
    private readonly notifications: NotificationService,
    private readonly config: CrmConfigService,
    @Inject(CRM_TOKENS.ApproverDirectory) private readonly directory: ApproverDirectoryPort,
  ) {}

  /** THROWS 503 when the directory cannot be read or a recipient could not be filed; the same retry finishes the rest. */
  async run(dto: {
    eventId: string;
    agentId: string;
    agentName: string;
    kind: AiAgentNoticeKind;
    bossRole?: string;
  }): Promise<AiAgentNoticeResult> {
    const origin = this.config.aiWebUrl;
    if (!/^https:\/\/[^/\s]+$/.test(origin)) {
      throw new ServiceUnavailableException('AI_WEB_URL is not set to the AI web origin');
    }
    // A wrong key is the AI web's mistake: say so (400), rather than quietly telling nobody extra.
    if (dto.bossRole && !can('aiTeamRead', dto.bossRole)) throw new BossRoleUnknownError();
    const roles = new Set(rolesFor('aiTeamManage'));
    if (dto.bossRole) roles.add(dto.bossRole);
    const recipients = await this.recipients([...roles], dto.bossRole);
    const all = dto.kind === 'STOPPED_ALL';
    const vars = {
      who: all ? 'Semua agen AI' : `Agen ${dto.agentName}`,
      // What is ready is handled on its own screen (the content calendar; the inbox for ads that wait for approval), not on the agent's page.
      link: READY_PAGE[dto.kind] ? `${origin}${READY_PAGE[dto.kind]}` : `${origin}/tim-ai${all ? '' : `/${dto.agentId}`}`,
    };
    let notified = 0;
    let failed = 0;
    for (const id of recipients) {
      try {
        await this.notifications.notify(EVENT_OF[dto.kind], '', vars, id, null, `ai-agent:${dto.kind}:${dto.agentId}:${dto.eventId}:${id}`);
        notified += 1;
      } catch (e) {
        failed += 1;
        this.logger.warn(`ai agent notice for ${id} failed: ${(e as Error).message}`);
      }
    }
    if (failed > 0) {
      throw new ServiceUnavailableException(`${failed} recipient(s) could not be told; retry the same eventId`);
    }
    return { recipients: recipients.length, notified, whatsapp: 'pending' };
  }

  /** Active accounts whose role is in `roles` (read again per account, so a moved person drops out). */
  private async recipients(roles: string[], boss: string | undefined): Promise<string[]> {
    try {
      const ids = await this.directory.staffIdsByRoles(roles);
      const held = await this.directory.rolesOf(ids);
      return ids.filter((id) => {
        const role = held.get(id);
        return role !== undefined && (can('aiTeamManage', role) || (role === boss && can('aiTeamRead', role)));
      });
    } catch (e) {
      this.logger.warn(`ai agent notice: recipients unreadable: ${(e as Error).message}`);
      throw new ServiceUnavailableException('The recipients could not be read; retry the same eventId');
    }
  }
}
