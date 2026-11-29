import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';

import { can } from '@hydromart/access';
import {
  Can,
  AuthenticatedUser,
  CurrentUser,
  InternalAuthGuard,
  Public,
} from '@hydromart/platform';

import {
  CampaignService,
  CampaignSweepResult,
} from '../application/services/campaign.service';
import { WaPreview, WaResults } from '../application/services/whatsapp-campaign.service';
import {
  CampaignDto,
  CampaignListDto,
  CampaignPageQueryDto,
  CreateCampaignDto,
  CreateDepotCampaignDto,
  CreateDepotWaCampaignDto,
  CreateWaCampaignDto,
  PreviewWaCampaignDto,
} from './dto/campaign.dto';
import { WaMarketingGuard } from './whatsapp.guards';

@ApiTags('Campaigns')
@ApiBearerAuth()
@Controller({ path: 'campaigns', version: '1' })
export class CampaignController {
  constructor(private readonly campaigns: CampaignService) {}

  @ApiOkResponse({ type: CampaignDto })
  @Can('campaignWrite')
  @Post()
  @ApiOperation({ summary: 'Create a draft broadcast campaign — explicit list or segment (FR-087/088/094)' })
  async create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateCampaignDto,
    @Headers('authorization') authorization: string,
  ): Promise<CampaignDto> {
    const campaign = await this.campaigns.create(
      user.sub,
      dto.name,
      dto.messageTemplate,
      dto.recipients,
      dto.segment,
      authorization,
      dto.scheduledFor ? new Date(dto.scheduledFor) : null,
    );
    return CampaignDto.from(campaign);
  }

  /**
   * A depot's own customer blast (design 11a).
   *
   * `depotId` sits at the TOP level of the body on purpose: that is where DepotScopeGuard
   * looks, so a depot-locked caller naming somebody else's depot is refused before this
   * method runs, and head office keeps the ability to blast on a depot's behalf.
   */
  @ApiOkResponse({ type: CampaignDto })
  @Can('depotCampaign')
  @Post('depot')
  @ApiOperation({ summary: "Create a draft campaign for one depot's own customers (11a)" })
  async createForDepot(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateDepotCampaignDto,
  ): Promise<CampaignDto> {
    const campaign = await this.campaigns.createForDepot(
      user.sub,
      dto.depotId,
      dto.name,
      dto.messageTemplate,
      dto.segment,
      dto.scheduledFor ? new Date(dto.scheduledFor) : null,
    );
    return CampaignDto.from(campaign);
  }

  /** HD-24: a depot's own WhatsApp promo, left DRAFT until a second HQ person presses Kirim. 404 while promo is off. */
  @ApiOkResponse({ type: CampaignDto })
  @Can('depotCampaign')
  @UseGuards(WaMarketingGuard)
  @Post('depot/wa')
  @ApiOperation({ summary: "Draft a WhatsApp promo for one depot's own customers (HD-24)" })
  async createForDepotWa(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateDepotWaCampaignDto,
  ): Promise<CampaignDto> {
    return CampaignDto.from(await this.campaigns.createWa(user.sub, this.waInput(dto)));
  }

  /** HD-24: an HQ WhatsApp promo, for one depot or (no depotId) the whole network. */
  @ApiOkResponse({ type: CampaignDto })
  @Can('campaignWrite')
  @UseGuards(WaMarketingGuard)
  @Post('wa')
  @ApiOperation({ summary: 'Draft a WhatsApp promo campaign (HQ, HD-24)' })
  async createWa(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateWaCampaignDto): Promise<CampaignDto> {
    return CampaignDto.from(await this.campaigns.createWa(user.sub, this.waInput(dto)));
  }

  /** HD-24: who the promo would reach and why the rest are left out. A depot-scoped caller must name their depot. */
  @ApiOkResponse({ description: '{ eligible, excluded, estimatedCostIdr, roomThisMonth }' })
  @Can('depotCampaign')
  @UseGuards(WaMarketingGuard)
  @Post('wa/preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preview the audience of a WhatsApp promo (HD-24)' })
  previewWa(@CurrentUser() user: AuthenticatedUser, @Body() dto: PreviewWaCampaignDto): Promise<WaPreview> {
    if (!dto.depotId && !can('campaignWrite', user?.role)) throw new ForbiddenException('Pilih depot untuk pratinjau.');
    return this.campaigns.previewWa(dto.depotId ?? null, dto.segment);
  }

  private waInput(dto: CreateWaCampaignDto | CreateDepotWaCampaignDto) {
    return {
      depotId: dto.depotId ?? null,
      name: dto.name,
      voucherCode: dto.voucherCode,
      segment: dto.segment,
      scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : null,
    };
  }

  /** HD-24: results of a depot manager's own WhatsApp campaign. Declared before `mine/:id`'s siblings and `:id`. */
  @ApiOkResponse({ description: 'Counts: queued, sent, delivered, read, failed, cancelled, skipped, stoppedAfter, cost, ordersSince.' })
  @Can('depotCampaign')
  @UseGuards(WaMarketingGuard)
  @Get('mine/:id/wa-results')
  @ApiOperation({ summary: 'Results of the depot manager’s own WhatsApp campaign (HD-24)' })
  myWaResults(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser): Promise<WaResults> {
    return this.campaigns.waResults(id, user.sub);
  }

  /** CRM-05: a depot manager reads the result of the campaigns they created. Declared before `:id`. */
  @ApiOkResponse({ type: CampaignListDto })
  @Can('depotCampaign')
  @Get('mine')
  @ApiOperation({ summary: 'List the campaigns the caller created (paginated)' })
  async listMine(
    @Query() query: CampaignPageQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CampaignListDto> {
    return CampaignListDto.from(await this.campaigns.listMine(user.sub, query.page, query.limit));
  }

  @ApiOkResponse({ type: CampaignDto })
  @Can('depotCampaign')
  @Get('mine/:id')
  @ApiOperation({ summary: 'One campaign the caller created, with its recipients (numbers masked)' })
  async getMine(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CampaignDto> {
    const dto = CampaignDto.from(await this.campaigns.getOwn(id, user.sub));
    // Same rule as the head-office detail: names and numbers only for who may read the directory.
    if (!can('customerDirectory', user?.role)) {
      dto.recipients = dto.recipients.map((r) => ({ ...r, name: null, phone: `•••${r.phone.slice(-3)}` }));
    }
    return dto;
  }

  @ApiOkResponse({ type: CampaignListDto })
  @Can('campaignRead')
  @Get()
  @ApiOperation({ summary: 'List broadcast campaigns (paginated)' })
  async list(@Query() query: CampaignPageQueryDto): Promise<CampaignListDto> {
    return CampaignListDto.from(await this.campaigns.list(query.page, query.limit));
  }

  @ApiOkResponse({ type: CampaignDto })
  @Can('campaignRead')
  @Get(':id')
  @ApiOperation({ summary: 'Get a campaign with its recipients' })
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CampaignDto> {
    const dto = CampaignDto.from(await this.campaigns.get(id));
    /*
     * CRM-4: `campaignRead` reaches DIREKTUR, who may not read the customer directory, and
     * the recipient list IS the directory — every name and number the campaign went to.
     * Without `customerDirectory` the report keeps its status per row and loses the person:
     * no name, and the number cut to its last three digits so a failed row is still findable.
     */
    if (!can('customerDirectory', user?.role)) {
      dto.recipients = dto.recipients.map((r) => ({
        ...r,
        name: null,
        phone: `•••${r.phone.slice(-3)}`,
      }));
    }
    return dto;
  }

  /** HD-24: results of any WhatsApp campaign (HQ). */
  @ApiOkResponse({ description: 'Counts: queued, sent, delivered, read, failed, cancelled, skipped, stoppedAfter, cost, ordersSince.' })
  @Can('campaignRead')
  @UseGuards(WaMarketingGuard)
  @Get(':id/wa-results')
  @ApiOperation({ summary: 'Results of a WhatsApp campaign (HQ, HD-24)' })
  waResults(@Param('id', ParseUUIDPipe) id: string): Promise<WaResults> {
    return this.campaigns.waResults(id);
  }

  /**
   * OPS-04 — the depot half of sending.
   *
   * The depot broadcast screen created a DRAFT here and never sent it: sending lived on the
   * route below, behind `campaignWrite`, which is head office's right to blast the network.
   * So the screen said nothing and did nothing, and the "Terkirim" column beside it stayed
   * where it was. This is the same send, bounded to the campaign the caller created.
   *
   * Declared BEFORE `:id/send` so the static `depot` segment cannot be captured by it.
   */
  @ApiOkResponse({ type: CampaignDto })
  @Can('depotCampaign')
  @Post('depot/:id/send')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: "Queue the depot's own draft campaign for broadcast (11a)" })
  async sendOwn(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CampaignDto> {
    return CampaignDto.from(await this.campaigns.sendOwn(id, user.sub));
  }

  @ApiOkResponse({ type: CampaignDto })
  @Can('campaignWrite')
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Cancel a draft or still-sending campaign (CRM-04)',
    description:
      'Recipients not yet reached are skipped; those already messaged are unaffected. A finished campaign answers 409.',
  })
  async cancel(@Param('id', ParseUUIDPipe) id: string): Promise<CampaignDto> {
    return CampaignDto.from(await this.campaigns.cancel(id));
  }

  @ApiOkResponse({ type: CampaignDto })
  @Can('campaignWrite')
  @Post(':id/send')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Queue a draft campaign for broadcast (FR-094)',
    description:
      'Returns as soon as the campaign is claimed. Delivery runs on the scheduler sweep — poll GET /campaigns/:id for progress. This used to send every recipient inside the request and time out at the proxy on any real list (B-17).',
  })
  async send(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser): Promise<CampaignDto> {
    // The caller is the approver: a WhatsApp campaign refuses its own creator (HD-24).
    return CampaignDto.from(await this.campaigns.send(id, user.sub));
  }

  /**
   * The broadcast worker, driven by the scheduler sidecar (crond has no JWT to present).
   * @Public() bypasses the global JWT guard; InternalAuthGuard is then the sole,
   * fail-closed auth — the same shape as every other internal sweep in the repo.
   */
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/process-sending')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    description: 'Counts for this tick: campaigns walked, messages sent, failed, completed.',
  })
  @ApiOperation({
    summary: 'Continue every campaign still broadcasting (internal service auth)',
    description:
      'Bounded per tick and resumable: whatever is not reached stays PENDING for the next sweep.',
  })
  processSending(): Promise<CampaignSweepResult> {
    return this.campaigns.processSending();
  }
}
