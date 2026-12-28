import { Body, ConflictException, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AccountService } from '../../application/services/account.service';
import { ConsentService } from '../../application/services/consent.service';
import { Public } from '../../common/decorators/public.decorator';
import { InternalAuthGuard, InternalCallers } from '@hydromart/platform';
import { BACKEND_SERVICES } from './internal-callers';
import { Role } from '../../domain/customer/role.enum';
import { LookupCustomerIdsDto, RestrictedCustomersDto, WhatsAppConsentResultDto } from './dto/internal.dto';

/**
 * WhatsApp ordering (plan v3): order-service records the Syarat and Kebijakan Privasi a WhatsApp
 * buyer accepted by tapping a pay button. Its own controller so the account controller's
 * constructor (and every test that builds it) stays as it is.
 *
 * @Public() bypasses the JWT guard; InternalAuthGuard (shared key) is then the sole, fail-closed auth.
 */
@ApiTags('Internal')
@Controller({ path: 'auth/internal', version: '1' })
export class InternalConsentController {
  constructor(
    private readonly account: AccountService,
    private readonly consents: ConsentService,
  ) {}

  @ApiOkResponse({ type: WhatsAppConsentResultDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @InternalCallers('order')
  @Post('customers/:id/whatsapp-consent')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record the Terms/Privacy a WhatsApp buyer accepted (internal service auth)' })
  async whatsappConsent(@Param('id', ParseUUIDPipe) id: string): Promise<WhatsAppConsentResultDto> {
    // 404 when no account has that id: a ledger row for nobody would prove nothing.
    const customer = await this.account.getProfile(id);
    if (customer.role !== Role.CUSTOMER) {
      throw new ConflictException('Only a customer account accepts the customer Terms and Privacy.');
    }
    return { recorded: await this.consents.recordWhatsAppAcceptance(id) };
  }

  /** F-019: asked by every service that makes a list of customers to approach. */
  @ApiOkResponse({ type: RestrictedCustomersDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @InternalCallers(...BACKEND_SERVICES)
  @Post('consents/restricted')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Which of these customers restrict processing (internal service auth)' })
  async restricted(@Body() dto: LookupCustomerIdsDto): Promise<RestrictedCustomersDto> {
    return { ids: await this.consents.restrictedAmong(dto.ids) };
  }
}
