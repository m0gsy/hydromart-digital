import { Body, Controller, Delete, Get, HttpCode, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  assertCapability,
  assertDepotAccess,
  Can,
  AuthenticatedUser,
  CurrentUser,
  narrowSettingsSchema,
  ownerCan,
} from '@hydromart/platform';

import { SettingsService } from '../application/services/settings.service';
import { PutSettingDto, ResetSettingDto } from './dto/settings.dto';
import { SettingDef, SETTING_DEF_BY_KEY } from '../config/setting-defs';
import { SchemaResponseDto } from './dto/responses.generated.dto';

/** Per-depot business-tunable settings: schema/effective read, GLOBAL/DEPOT put+reset. */
@ApiTags('Settings')
@ApiBearerAuth()
@Can('depotAdmin')
@Controller({ path: 'settings', version: '1' })
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @ApiOkResponse({ type: SchemaResponseDto })
  @Get('schema')
  // CA-2-19/CA-2-11: reading the tunables is not editing a depot. The class gate is
  // `depotAdmin` (MANAGER + SUPER_ADMIN), which shut head office, the director and finance
  // out of every number this returns — so /hq/scorecard was a full-page error for the two
  // roles its rail offers it to. Writes below keep `depotAdmin`.
  @Can('settingsRead')
  @ApiOperation({ summary: 'Setting defs + effective values for an optional depot' })
  async schema(
    @Query('depotId') depotId: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ defs: SettingDef[]; effective: Record<string, number | string> }> {
    // With no depot named the view lists EVERY depot's own value of a key (the fee agreed with each).
    // A depot-scoped reader (a manager, a franchise owner) gets only the rows of its own depots.
    return narrowSettingsSchema(user, await this.settings.schema(depotId ?? null));
  }

  @ApiOkResponse({ description: 'No content.' })
  @Put()
  @HttpCode(204)
  @ApiOperation({ summary: 'Set a GLOBAL or DEPOT override' })
  async put(@Body() dto: PutSettingDto, @CurrentUser() user: AuthenticatedUser): Promise<void> {
    if (dto.scope === 'GLOBAL') {
      assertCapability(user, 'settingsGlobal');
    }
    this.assertMayWriteKey(dto, user);
    await this.settings.put({
      scope: dto.scope,
      depotId: dto.depotId ?? null,
      key: dto.key,
      value: dto.value,
      updatedBy: user.sub,
    });
  }

  @ApiOkResponse({ description: 'No content.' })
  @Delete()
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove an override, falling back to the parent scope' })
  async reset(@Body() dto: ResetSettingDto, @CurrentUser() user: AuthenticatedUser): Promise<void> {
    if (dto.scope === 'GLOBAL') {
      assertCapability(user, 'settingsGlobal');
    }
    this.assertMayWriteKey(dto, user);
    await this.settings.reset(dto.scope, dto.depotId ?? null, dto.key, user.sub);
  }

  /**
   * A tunable may ask for more than `depotAdmin` — and a RESET is a write too.
   *
   * CA-2-20 / owner decision D7: `approvalAutoPassIdr` is the bar an approval item has to
   * clear before a human sees it. It rode on the class gate like every other setting, so the
   * depot manager who decides the queue could raise their own depot's bar until nothing
   * reached it — and clearing the override back to a higher global default does the very
   * same thing by another route, which is why reset is guarded and not only put.
   *
   * A franchise owner sets a key that carries `ownerRequires`, for a depot they own (owner,
   * 2026-12-29). Never the GLOBAL value, which is every depot's.
   */
  private assertMayWriteKey(
    dto: Pick<PutSettingDto, 'key' | 'scope' | 'depotId'>,
    user: AuthenticatedUser,
  ): void {
    const def = SETTING_DEF_BY_KEY[dto.key];
    if (!def?.requires) return;
    if (dto.scope === 'DEPOT' && def.ownerRequires && ownerCan(user, def.ownerRequires, dto.depotId)) {
      assertDepotAccess(user, dto.depotId);
      return;
    }
    assertCapability(user, def.requires);
  }
}
