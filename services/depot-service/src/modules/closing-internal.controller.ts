import { Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import { InternalAuthGuard, Public } from '@hydromart/platform';

import { ClosingReminderService } from '../application/services/closing-reminder.service';

/** The closing report's scheduler route. Internal key only, never a user token. */
@ApiTags('Daily close')
@Controller({ path: 'closing', version: '1' })
export class ClosingInternalController {
  constructor(private readonly reminders: ClosingReminderService) {}

  @ApiOkResponse({ description: '`{ ok, date, depots }`: the business day and how many depots were reminded.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/unclosed-reminder')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remind the depots that sold today and have not closed their day (internal)' })
  unclosedReminder(): Promise<{ ok: boolean; date: string; depots: number }> {
    return this.reminders.remind();
  }
}
