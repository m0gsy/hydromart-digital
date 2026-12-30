import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import { InternalAuthGuard, Public } from '@hydromart/platform';

import { ClosingNotice, ClosingNoticeService } from '../application/services/closing-notice.service';
import { ClosingNoticeDto, ClosingNoticeResultDto } from './dto/notification.dto';

/** depot-service's closing-report notices. Internal key only, never a user token. */
@ApiTags('Notifications')
@Controller({ path: 'notifications', version: '1' })
export class ClosingNoticeController {
  constructor(private readonly notices: ClosingNoticeService) {}

  @ApiOkResponse({ type: ClosingNoticeResultDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/closing-notice')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Tell of a closed day, or of the depots that have not closed (internal)' })
  closingNotice(@Body() dto: ClosingNoticeDto): Promise<ClosingNoticeResultDto> {
    // The DTO's ValidateIf rules give each kind exactly the fields of its half of the union.
    return this.notices.run(dto as ClosingNotice);
  }
}
