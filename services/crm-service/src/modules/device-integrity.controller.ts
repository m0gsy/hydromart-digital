import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

import { InternalAuthGuard, Public } from '@hydromart/platform';

import { PlayIntegrity } from '../infrastructure/google/play-integrity';

export class DeviceIntegrityDto {
  @ApiProperty({ description: 'The Play Integrity token the staff app sent along.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(8192)
  token!: string;

  @ApiProperty({ description: 'SHA-256 (hex) of what the token has to be bound to.' })
  @Matches(/^[0-9a-f]{64}$/)
  requestHash!: string;
}

export class DeviceIntegrityResultDto {
  @ApiProperty({ example: 'MEETS_DEVICE_INTEGRITY' })
  verdict!: string;
}

/** F-005: hr-service and delivery-service ask here. Internal key only, never a user token. */
@ApiTags('Device integrity')
@Controller({ path: 'device-integrity', version: '1' })
export class DeviceIntegrityController {
  constructor(private readonly play: PlayIntegrity) {}

  @ApiOkResponse({ type: DeviceIntegrityResultDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/verdict')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'What Google says about the phone a punch or handover came from (internal)' })
  async verdict(@Body() dto: DeviceIntegrityDto): Promise<DeviceIntegrityResultDto> {
    return { verdict: await this.play.verdict(dto.token, dto.requestHash) };
  }
}
