import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  PayloadTooLargeException,
  Post,
  Put,
  Query,
  ServiceUnavailableException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  depotScopeIds,
  InternalAuthGuard,
  InternalCallers,
  OwnerCan,
  Public,
  recordAuditEvent,
  Role,
  Roles,
  SelfScoped,
  SNIFFED_MIME,
  sniffFileType,
  UPLOAD_LIMITS,
} from '@hydromart/platform';

import { can } from '@hydromart/access';
import { DepotOwnerShare, ownerIdsOf } from '../domain/depot-owners';
import { OwnershipType } from '../domain/inventory';
import { parseServiceArea, type ServiceArea } from '../domain/service-area';
import { DEPOT_TOKENS } from '../application/tokens';
import { StoragePort } from '../application/ports/storage.port';
import { DepotService } from '../application/services/depot.service';
import { HierarchyService } from '../application/services/hierarchy.service';
import { DepotConfigService } from '../config/depot-config.service';
import { CreateDepotData, DepotRecord } from '../application/ports/depot.repository';
import { Page } from '../application/pagination';
import {
  BrowseDepotsQueryDto,
  CreateDepotDto,
  DepotContactView,
  DepotGallonDepositView,
  DepotPaymentInfoView,
  IncludeAreaQueryDto,
  InternalOwnerQueryDto,
  NearbyDepotsQueryDto,
  NearbyDepotView,
  PublicDepotView,
  UpdateDepotDto,
  UpdateDepotOwnersDto,
  publicDepotWithArea,
} from './dto/depot.dto';
import {
  DepotResponseDto,
  InternalContactsResponseDto,
  InternalOwnedResponseDto,
  InternalActiveResponseDto,
  InternalQrisResponseDto,
  InternalAssistantResponseDto,
  InternalOverseersResponseDto,
  InternalOwnerResponseDto,
  NearbyDepotResponseDto,
  PagedDepotResponseDto,
  PagedPublicDepotResponseDto,
} from './dto/responses.generated.dto';

/** The caller when they are a franchise owner: head office closes and opens a depot on other terms. */
const asOwner = (user: AuthenticatedUser) => (user.role === Role.FRANCHISE_OWNER ? user.sub : undefined);

/** A depot's owners as the audit trail records them. */
function shares(depot: DepotRecord): DepotOwnerShare[] {
  return (depot.owners ?? []).map(({ ownerId, sharePct, isPrimary }) => ({
    ownerId,
    sharePct,
    isPrimary,
  }));
}

/** Is this account one of the depot's current owners (falls back to the mirrored primary)? */
function isOwnerOf(depot: DepotRecord, accountId: string): boolean {
  return ownerIdsOf(depot).includes(accountId);
}

// Multipart QRIS image (design 4b). Minimal file shape avoids a hard @types/multer dep.
const QRIS_MAX_BYTES = 5 * 1024 * 1024;
interface UploadedImage {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname: string;
}

@ApiTags('Depots')
@Controller({ path: 'depots', version: '1' })
export class DepotController {
  private readonly logger = new Logger(DepotController.name);

  constructor(
    private readonly depots: DepotService,
    @Inject(DEPOT_TOKENS.Storage) private readonly storage: StoragePort,
    // Optional so the controller specs that build it by hand keep compiling; the module
    // always provides it.
    @Optional() private readonly config?: DepotConfigService,
    @Optional() private readonly hierarchy?: HierarchyService,
  ) {}

  /**
   * `acceptsPickup` is a per-depot setting, so it is set here, where the config is, and not in
   * `PublicDepotView.from` — a single-parameter projection that `Array.map` is handed. Keyed by
   * the view's own `id`, so it fits every projection (plain, with area, nearby). No config wired
   * (a hand-built controller) reads as off.
   */
  private withPickup<T extends PublicDepotView>(view: T): T {
    return { ...view, acceptsPickup: this.config?.pickupEnabled(view.id) ?? false };
  }

  // Anonymous browse: the trimmed projection only. Serving the whole DepotRecord here
  // published every depot's bank account to the open internet — see PublicDepotView.
  @ApiOkResponse({ type: PagedPublicDepotResponseDto })
  @Public()
  @Get()
  @ApiOperation({ summary: 'Browse depots (paginated, active only)' })
  async browse(@Query() query: BrowseDepotsQueryDto): Promise<Page<PublicDepotView>> {
    const page = await this.depots.browse(query, true);
    // Separate function, not a flag: see PublicDepotView.from.
    const project = query.includeArea ? publicDepotWithArea : PublicDepotView.from;
    return { ...page, items: page.items.map((d) => this.withPickup(project(d))) };
  }

  // Static `nearby` segment declared before `:id` so it is not swallowed by the param route.
  @ApiOkResponse({ type: NearbyDepotResponseDto, isArray: true })
  @Public()
  @Get('nearby')
  @ApiOperation({ summary: 'Find active depots near a coordinate (nearest first)' })
  async nearby(@Query() query: NearbyDepotsQueryDto): Promise<NearbyDepotView[]> {
    const found = await this.depots.findNearby(query.lat, query.lng, query.limit ?? 10);
    return found.map((d) => this.withPickup(NearbyDepotView.fromNearby(d)));
  }

  // Service-to-service: forecast-service resolves which depots a franchise owner owns so it
  // can reject a forecast query for a depot they don't own (forecast has no ownership data of
  // its own). No end-user token — authenticated by the shared INTERNAL_SERVICE_KEY. Declared
  // before `:id` so it is not swallowed by that param route.
  @ApiOkResponse({ type: InternalOwnedResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @Get('internal/owned/:ownerId')
  @ApiOperation({ summary: 'Depot IDs owned by a franchise owner (internal service auth)' })
  async internalOwned(
    @Param('ownerId', ParseUUIDPipe) ownerId: string,
  ): Promise<{ depotIds: string[] }> {
    const depots = await this.depots.listMine(ownerId);
    return { depotIds: depots.map((d) => d.id) };
  }

  // Service-to-service: order-service asks who owns the fulfilling depot so a completed
  // order can be credited to that franchise owner's payout ledger. Ownership is kept out
  // of the public depot projection on purpose, hence the internal-key route.
  @ApiOkResponse({ type: InternalOwnerResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @Get('internal/:id/owner')
  @ApiOperation({ summary: 'Franchise owner of one depot (internal service auth)' })
  async internalOwner(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: InternalOwnerQueryDto,
  ): Promise<{ ownerId: string | null; owners: DepotOwnerShare[]; ownershipType: OwnershipType }> {
    const depot = await this.depots.get(id, false);
    // `asOf` is when the order completed: the split that applied THEN, not the current one, so
    // a payout retried after an ownership edit still books the original agreement.
    const owners = await this.depots.ownersAsOf(id, query.asOf ? new Date(query.asOf) : undefined);
    // ownershipType rides along so the caller can tell "company depot, nobody to credit"
    // from "franchise depot missing its owner" — the second one is a defect worth logging.
    // `ownerId` stays the primary for callers that predate multi-owner depots.
    return {
      ownerId: owners.find((o) => o.isPrimary)?.ownerId ?? depot.ownerId,
      owners,
      ownershipType: depot.ownershipType,
    };
  }

  /*
   * Service-to-service: hr-service asks who decides a kasbon raised at this depot.
   *
   * The assistant supervisor of the depot is that person, and the link lives here — it is
   * the same column `/hq/hierarchy` writes and the same one `depotsForAssistant` reads to
   * derive everyone's scope. hr-service has no copy of it and must not grow one:
   * `Employee.supervisorId` stopped being written when this became the single place a
   * reporting line is recorded, and a second copy is a second answer.
   *
   * Null is a real answer, not an error: a depot may genuinely have no assistant yet, and
   * the caller decides what that means. For a kasbon it means the request is refused —
   * there is nobody with the authority to approve it.
   *
   * Declared before `:id` so that param route does not swallow it.
   */
  @ApiOkResponse({ type: InternalAssistantResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @Get('internal/:id/assistant')
  @ApiOperation({ summary: 'Assistant supervisor of one depot (internal service auth)' })
  async internalAssistant(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ assistantSupervisorId: string | null }> {
    const depot = await this.depots.get(id, false);
    return { assistantSupervisorId: depot.assistantSupervisorId };
  }

  /**
   * Service-to-service: crm-service asks who oversees a depot, so a supervisor or manager can
   * be woken by the alerts that are theirs (stock, meters, couriers) and not only the staff
   * assigned to the depot. Ids only - the roster is not a directory.
   *
   * The depot's CURRENT OWNERS are in the answer too: a franchise owner runs their own depot and may
   * decide its leave, kasbon and approvals, yet is on no supervision chain, so every alert and decision
   * that went to "the people above the depot" never reached them. crm checks each id against the
   * capability it is waking people for, so an owner is only woken for what an owner may do.
   *
   * Declared before `:id` so that param route does not swallow it.
   */
  @ApiOkResponse({ type: InternalOverseersResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @Get('internal/:id/overseers')
  @ApiOperation({ summary: 'Account ids that oversee one depot (internal service auth)' })
  async internalOverseers(@Param('id', ParseUUIDPipe) id: string): Promise<{ ids: string[] }> {
    const depot = await this.depots.get(id, false);
    const chain = (await this.hierarchy?.overseersOfAssistant(depot.assistantSupervisorId)) ?? [];
    return { ids: [...new Set([...chain, ...ownerIdsOf(depot)])] };
  }

  /**
   * Service-to-service: hr-service asks whether a depot is open before sending anybody to it
   * (a loan or a permanent move to a closed depot would strand the person at a counter that
   * does not exist). A depot that does not exist is a 404, which is its own answer.
   *
   * Declared before `:id` so that param route does not swallow it.
   */
  @ApiOkResponse({ type: InternalActiveResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @Get('internal/:id/active')
  @ApiOperation({
    summary: 'Whether one depot is open, its name and location (internal service auth)',
  })
  async internalActive(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ active: boolean; name: string; code: string; lat: number; lng: number }> {
    const depot = await this.depots.get(id, false);
    // The name rides along so a payslip can print where the pay was split to; the location so
    // the attendance fence is centred on the depot's own coordinates when HR set no point.
    // HD-23: the code names the depot in a bill's report beside its name.
    return { active: depot.active, name: depot.name, code: depot.code, lat: depot.lat, lng: depot.lng };
  }

  /**
   * HD-4: an open depot's own QRIS image, for the pay card on a WhatsApp order's tracking page
   * (order-service serves that page without login). The QRIS only: never the bank account,
   * which stays behind the signed-in `:id/payment-info`. A closed depot is a 404, so a
   * customer is never invited to pay a depot that cannot confirm the payment.
   */
  @ApiOkResponse({ type: InternalQrisResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @Get('internal/:id/qris')
  @ApiOperation({ summary: "An open depot's QRIS image (internal service auth)" })
  async internalQris(@Param('id', ParseUUIDPipe) id: string): Promise<{ qrisImageUrl: string | null }> {
    const depot = await this.depots.get(id, true);
    return { qrisImageUrl: depot.paymentQrisImageUrl?.trim() ? depot.paymentQrisImageUrl : null };
  }

  /**
   * Service-to-service: every active depot's name and own WhatsApp number, for the SOP's
   * twice-daily sales update that order-service's cron sends.
   *
   * `contactPhone` is deliberately NOT in `PublicDepotView`. It belongs to depot staff and
   * would be harvestable in bulk from an anonymous route — the same objection that moved
   * the bank details behind a signed-in route. Internal key only.
   */
  @ApiOkResponse({ type: InternalContactsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @Get('internal/contacts')
  @ApiOperation({ summary: 'Active depots with their own phone number (internal service auth)' })
  async internalContacts(): Promise<{
    depots: { id: string; name: string; contactPhone: string | null }[];
  }> {
    // listAllActive, not browse: browse clamps to 100 and the hundred-and-first depot
    // would silently never get its sales report.
    const depots = await this.depots.listAllActive();
    return {
      depots: depots.map((d) => ({ id: d.id, name: d.name, contactPhone: d.contactPhone })),
    };
  }

  // Admin listing includes inactive depots (public browse is active-only), so a
  // deactivated depot stays reachable to reactivate. Declared before `:id`.
  // `depotDirectory`, not `depotAdmin` — the same capability its read-one sibling
  // `manage/:id` carries twenty lines below. Listing depots is a READ, and gating it behind
  // the WRITE capability meant the network console could not enumerate its own network:
  // sixteen /hq pages read this list, and for HEAD_OFFICE and DIREKTUR — the two roles the
  // console admits — every one of them 403'd. On /hq/reconciliation that is a hard
  // `ErrorState`, so the whole page died. Creating, editing and deactivating a depot below
  // are still `depotAdmin`.
  //
  // DPT-1: this is the FULL record — bank account and QRIS — and `depotDirectory` also
  // admits KEPALA_DEPOT, MANAGER and FRANCHISE_OWNER. DepotScopeGuard only checks a depot
  // the request names and this route names none, so each of them read every depot's
  // payment destination. Cut to the caller's own set here, the same rule `scope` uses.
  @ApiOkResponse({ type: PagedDepotResponseDto })
  @ApiBearerAuth()
  @Can('depotDirectoryFinance')
  @InternalCallers('dashboard')
  @Get('manage')
  @ApiOperation({ summary: 'List depots incl. inactive, within the caller scope (admin)' })
  manage(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: BrowseDepotsQueryDto,
  ): Promise<Page<DepotRecord>> {
    if (user.role === Role.FRANCHISE_OWNER) {
      return this.depots.browse({ ...query, ownerId: user.sub }, false);
    }
    const depotIds = depotScopeIds(user);
    return this.depots.browse(depotIds ? { ...query, depotIds } : query, false);
  }

  /**
   * The depots THIS caller may act on — the list every staff console's depot switcher is
   * built from. Declared before `:id` so the static `scope` segment wins the route match.
   *
   * The consoles used to build that switcher from `GET /depots` — the anonymous browse of
   * the whole network. A kepala depot therefore opened /dashboard with somebody else's
   * depot pre-selected (the network's first, alphabetically by whatever the page returned),
   * and every scoped screen underneath it asked for that depot until it was refused. The
   * mobile manager console had no switcher at all, so it never got past that first depot:
   * its approval queue was permanently another depot's queue.
   *
   * The answer is the same set the server already enforces with — `depotScopeIds`, filled
   * in by DepotScopeGuard — so the switcher can no longer offer a depot the API will
   * refuse, and an unscoped role (HQ, finance, direktur) still sees the whole network.
   *
   * A franchise owner is resolved from ownership instead, the same rule `manage/:depotId`
   * applies: their depots come from `Depot.ownerId`, not from a supervision chain.
   *
   * PublicDepotView, not the full record: a switcher needs a name and a code, and this
   * route is reachable by every signed-in staff role — bank details are not theirs to see.
   */
  @ApiOkResponse({ type: PublicDepotView, isArray: true })
  @ApiBearerAuth()
  @SelfScoped()
  @Get('scope')
  @ApiOperation({ summary: 'Depots the calling account may act on (its own scope)' })
  async scope(@CurrentUser() user: AuthenticatedUser): Promise<PublicDepotView[]> {
    if (user.role === Role.FRANCHISE_OWNER) {
      return (await this.depots.listMine(user.sub)).map((d) => this.withPickup(PublicDepotView.from(d)));
    }
    const allowed = depotScopeIds(user);
    // `undefined` = unscoped caller: the whole active network, the answer browse gave.
    const depots = allowed
      ? await this.depots.listByIds([...allowed])
      : await this.depots.listAllActive();
    return depots.map((d) => this.withPickup(PublicDepotView.from(d)));
  }

  // Franchise owner's own depots (active + inactive). Declared before `:id` so the
  // static `mine` segment wins the route match.
  @ApiOkResponse({ type: DepotResponseDto, isArray: true })
  @ApiBearerAuth()
  @Roles(Role.FRANCHISE_OWNER)
  @Get('mine')
  @ApiOperation({ summary: 'List depots managed by the calling franchise owner' })
  mine(@CurrentUser() user: AuthenticatedUser): Promise<DepotRecord[]> {
    return this.depots.listMine(user.sub);
  }

  // Full record for staff/owner tooling (edit forms, HQ onboarding, payment setup).
  // Declared before ':id' so the static `manage` segment wins the route match.
  // AUTHZ-B1: the param is named `depotId`, not `id`, and that name is the whole guard.
  // `DepotScopeGuard` reads `depotId`/`depotIds` out of query, body and route params — a
  // route that calls its depot `:id` is invisible to it, so `depotDirectory` (KEPALA_DEPOT,
  // MANAGER — both depot-scoped) handed any depot's full record, bank account included, to
  // anyone who knew a UUID. Renaming the param changes no URL and adds no branch; it just
  // puts the value where the guard already looks.
  @ApiOkResponse({ type: DepotResponseDto })
  @ApiBearerAuth()
  @Can('depotDirectory')
  @Get('manage/:depotId')
  @ApiOperation({ summary: 'Get one depot in full, incl. payment + ownership (staff)' })
  async manageOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('depotId', ParseUUIDPipe) id: string,
  ): Promise<DepotRecord> {
    const depot = await this.depots.get(id, false);
    // A franchise owner may only open their OWN depot's record.
    if (user.role === Role.FRANCHISE_OWNER && !isOwnerOf(depot, user.sub)) {
      throw new ForbiddenException('This depot belongs to another owner.');
    }
    return depot;
  }

  // Where to send money for ONE depot. Any signed-in user (a customer paying for an
  // order needs it), never anonymous and never in bulk.
  //
  // route-authz: takes no subject — the id in the path is the DEPOT's, not the caller's,
  // and every signed-in account gets the same answer for it. Public information gated only
  // on "must be signed in", the same shape as `contact` below and push's vapid-public-key.
  @ApiOkResponse({ type: DepotPaymentInfoView })
  @ApiBearerAuth()
  @SelfScoped()
  @Get(':id/payment-info')
  @ApiOperation({ summary: "A depot's payment destination (signed-in callers)" })
  async paymentInfo(@Param('id', ParseUUIDPipe) id: string): Promise<DepotPaymentInfoView> {
    return DepotPaymentInfoView.from(await this.depots.get(id, true));
  }

  // The depot's own phone, for the customer help screen. Same guard as payment-info and
  // for the same reason: one depot at a time to a signed-in caller is fine, a public bulk
  // directory of every depot's line is not. Declared before `:id` so it is not swallowed.
  //
  // route-authz: takes no subject, same shape as payment-info just above.
  @ApiOkResponse({ type: DepotContactView })
  @ApiBearerAuth()
  @SelfScoped()
  @Get(':id/contact')
  @ApiOperation({ summary: "A depot's contact phone (signed-in callers)" })
  async contact(@Param('id', ParseUUIDPipe) id: string): Promise<DepotContactView> {
    return DepotContactView.from(await this.depots.get(id, true));
  }

  // The per-gallon deposit this depot books, for the checkout summary. Same guard as `contact`:
  // one depot at a time to a signed-in caller. Declared before `:id` so it is not swallowed.
  //
  // route-authz: takes no subject, same shape as contact/payment-info just above.
  @ApiOkResponse({ type: DepotGallonDepositView })
  @ApiBearerAuth()
  @SelfScoped()
  @Get(':id/gallon-deposit')
  @ApiOperation({ summary: "A depot's per-gallon deposit (signed-in callers)" })
  async gallonDeposit(@Param('id', ParseUUIDPipe) id: string): Promise<DepotGallonDepositView> {
    await this.depots.get(id, true); // 404 for an unknown or inactive depot, like its siblings
    return { gallonDepositIdr: this.config?.gallonDepositIdr(id) ?? 0 };
  }

  @ApiOkResponse({ type: PublicDepotView })
  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Get an active depot by id (public projection)' })
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: IncludeAreaQueryDto,
  ): Promise<PublicDepotView> {
    const depot = await this.depots.get(id, true);
    return this.withPickup(
      query.includeArea ? publicDepotWithArea(depot) : PublicDepotView.from(depot),
    );
  }

  @ApiOkResponse({ type: DepotResponseDto })
  @ApiBearerAuth()
  @Can('depotLifecycle')
  @Post()
  @ApiOperation({ summary: 'Create a depot (head office)' })
  async create(
    @Body() dto: CreateDepotDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DepotRecord> {
    const created = await this.depots.create(toCreateDepotData(dto));
    await this.audit('depot.create', user, created.code, {
      depotId: created.id,
      ownershipType: created.ownershipType,
    });
    return created;
  }

  // AUTHZ-B1, and this is the one that moved money. `depotAdmin` is MANAGER + SUPER_ADMIN,
  // and MANAGER is depot-scoped — so with the param called `:id` a manager could PATCH the
  // bank account and QRIS of EVERY depot in the network, their own or not. Same rename, same
  // reason: `DepotScopeGuard` only ever looked for a parameter called `depotId`.
  @ApiOkResponse({ type: DepotResponseDto })
  @ApiBearerAuth()
  @Can('depotAdmin')
  @Patch(':depotId')
  @ApiOperation({ summary: 'Update a depot: hours, delivery zone/fee, holidays (admin)' })
  async update(
    @Param('depotId', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDepotDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DepotRecord> {
    // `seenUpdatedAt` is the version the client read, a token for the freshness check and not a column:
    // it has to stop here. Forwarded with the rest of the patch it reached Prisma as an unknown field
    // ("Unknown argument `seenUpdatedAt`") and the save answered 500 — for every console form that
    // sends the stamp, which is what CA-2-53 made them all do.
    const { seenUpdatedAt, serviceArea, ...rest } = dto;
    const patch = {
      ...rest,
      ...(serviceArea !== undefined ? { serviceArea: toServiceArea(serviceArea) } : {}),
    };
    // A MANAGER may edit the depot; only head office may change who owns it (see DepotService.update).
    const updated = await this.depots.update(
      id,
      patch,
      seenUpdatedAt,
      // With the depot named, so a per-depot grant or deny reads the same as on DELETE.
      can('depotLifecycle', user.role, [id]),
    );
    // Field NAMES only, never values: the bank account and QRIS are in this patch, and a trail
    // that repeated them would be the next place those numbers leak from.
    await this.audit('depot.update', user, updated.code, {
      depotId: id,
      changed: Object.keys(patch).sort(),
    });
    return updated;
  }

  // 2026-11-21: who owns a depot is head office's (depotLifecycle), and the only route that
  // changed it was the PATCH above, which is the manager's (depotAdmin) — so HEAD_OFFICE and
  // DIREKTUR could not change an owner at all, and a manager was refused by the service.
  @ApiOkResponse({ type: DepotResponseDto })
  @ApiBearerAuth()
  @Can('depotLifecycle')
  @Put(':depotId/owners')
  @ApiOperation({ summary: 'Set a depot ownership type, owners and shares (head office)' })
  async setOwners(
    @Param('depotId', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDepotOwnersDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DepotRecord> {
    const { seenUpdatedAt, ownershipType, owners } = dto;
    const { before, after } = await this.depots.setOwners(id, ownershipType, owners, seenUpdatedAt);
    if (!after) return before;
    // Who was made the payee, and who stopped being one: unlike the bank fields, owner ids and
    // shares are not secrets, and the trail is the one place a later dispute can read them.
    await this.audit('depot.owners.update', user, after.code, {
      depotId: id,
      from: { ownershipType: before.ownershipType, owners: shares(before) },
      to: { ownershipType: after.ownershipType, owners: shares(after) },
    });
    return after;
  }

  // AUTHZ-B1 — see `update` above. Writing another depot's QRIS is writing where its
  // customers' money lands.
  @ApiOkResponse({ type: DepotResponseDto })
  @ApiBearerAuth()
  @Can('depotAdmin')
  @Post(':depotId/qris')
  @ApiOperation({
    summary: 'Upload the depot static QRIS image (admin); returns the updated depot',
  })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { ...UPLOAD_LIMITS, fileSize: QRIS_MAX_BYTES } }))
  async uploadQris(
    @Param('depotId', ParseUUIDPipe) id: string,
    @UploadedFile() file?: UploadedImage,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<DepotRecord> {
    if (!file) {
      throw new BadRequestException('file is required');
    }
    // H-20: `file.mimetype` is the Content-Type the CLIENT typed into the multipart part.
    // Trust the bytes instead — the bucket serves whatever lands there straight back to
    // browsers, so a .html or an .svg wearing an image/jpeg label is a stored XSS.
    const sniffed = sniffFileType(file.buffer);
    const ext = sniffed && sniffed !== 'pdf' ? sniffed : undefined;
    if (!ext) {
      throw new BadRequestException('unsupported file type (allowed: jpeg, png, webp)');
    }
    if (file.size > QRIS_MAX_BYTES) {
      throw new PayloadTooLargeException('file exceeds 5MB');
    }
    // The stored URL is ABSOLUTE and public: the customer's payment screen renders it with
    // no console base URL to prepend. This used to record `/uploads/qris/<id>.<ext>` without
    // writing the file anywhere, so every QRIS was a broken image on both sides.
    let url: string;
    try {
      ({ url } = await this.storage.put({
        body: file.buffer,
        contentType: SNIFFED_MIME[ext],
        ext,
      }));
    } catch (error) {
      this.logger.error(`QRIS upload failed for depot ${id}: ${(error as Error).message}`);
      throw new ServiceUnavailableException(
        'Penyimpanan gambar sedang tidak tersedia. Coba lagi sebentar lagi.',
      );
    }
    const updated = await this.depots.setQrisImage(id, url);
    await this.audit('depot.qris.update', user, updated.code, { depotId: id });
    return updated;
  }

  // AUTHZ-B1 — see `update` above.
  @ApiOkResponse({ type: DepotResponseDto })
  @ApiBearerAuth()
  @Can('depotLifecycle')
  @OwnerCan('ownerDepot')
  @Delete(':depotId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Deactivate a depot (soft delete: head office, or its franchise owner)' })
  async remove(
    @Param('depotId', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('force') force?: string,
  ): Promise<DepotRecord> {
    const owner = asOwner(user);
    // Past work still in flight (customers' orders among it) only head office closes a depot.
    const forced = force === 'true' && !owner;
    const removed = await this.depots.deactivate(id, { force: forced, owner });
    await this.audit('depot.deactivate', user, removed.code, { depotId: id, force: forced });
    return removed;
  }

  // 2026-11-20: switching a depot back on is head office's, like switching it off. It was a
  // PATCH, which only a manager or super admin may send — so head office could close a depot
  // and never reopen it, and the HQ screen swallowed the 403.
  @ApiOkResponse({ type: DepotResponseDto })
  @ApiBearerAuth()
  @Can('depotLifecycle')
  @OwnerCan('ownerDepot')
  @Post(':depotId/reactivate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reactivate a depot (head office, or its franchise owner when an owner closed it)' })
  async reactivate(
    @Param('depotId', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DepotRecord> {
    const back = await this.depots.reactivate(id, { owner: asOwner(user) });
    await this.audit('depot.reactivate', user, back.code, { depotId: id });
    return back;
  }

  /**
   * Who changed a depot, and which fields. Depot edits move money (bank account, QRIS) and
   * routing (radius, drawn area), and before this none of them left a trace. Fail-open, like
   * every audit write here: a depot that is already saved is not rolled back because the
   * trail could not be reached.
   */
  private async audit(
    action: string,
    user: AuthenticatedUser | undefined,
    target: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await recordAuditEvent(
      {
        authServiceUrl: process.env.AUTH_SERVICE_URL ?? '',
        internalServiceKey: process.env.INTERNAL_SERVICE_KEY ?? '',
      },
      { action, actorId: user?.sub ?? null, target, metadata },
      this.logger,
    );
  }
}

/**
 * The wire value for a depot's drawn area -> what is stored. Absent stays absent (an update
 * leaves it alone); null or an empty list clears it (radius routing again); anything else must
 * be a valid area or the request is refused with the reason, rather than saved and discovered
 * wrong at checkout.
 */
function toServiceArea(value: unknown[] | null | undefined): ServiceArea | null | undefined {
  if (value === undefined) return undefined;
  const parsed = parseServiceArea(value);
  if (!parsed.ok) throw new BadRequestException(`serviceArea: ${parsed.error}`);
  return parsed.value;
}

/** The depot a create body describes, with the defaults a plain create applies. Shared with HD-21b's activation. */
export function toCreateDepotData(dto: CreateDepotDto): CreateDepotData {
  return {
    code: dto.code,
    name: dto.name,
    ownershipType: dto.ownershipType,
    address: dto.address,
    city: dto.city,
    province: dto.province,
    lat: dto.lat,
    lng: dto.lng,
    serviceRadiusKm: dto.serviceRadiusKm ?? 5,
    deliveryFee: dto.deliveryFee,
    minOrderAmount: dto.minOrderAmount ?? null,
    ownerId: dto.ownerId ?? null,
    owners: dto.owners,
    contactPhone: dto.contactPhone ?? null,
    paymentBankName: dto.paymentBankName ?? null,
    paymentBankAccountNumber: dto.paymentBankAccountNumber ?? null,
    paymentBankAccountHolder: dto.paymentBankAccountHolder ?? null,
    paymentQrisImageUrl: dto.paymentQrisImageUrl ?? null,
    operatingHours: dto.operatingHours ?? {},
    holidays: dto.holidays ?? [],
    serviceArea: toServiceArea(dto.serviceArea) ?? null,
  };
}
