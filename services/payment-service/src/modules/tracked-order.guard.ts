import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Request } from 'express';

import { PAYMENT_TOKENS } from '../application/tokens';
import { OrderCoordinationPort, TrackedOrder } from '../application/ports/order-coordination.port';

export type TrackedRequest = Request & { trackedOrder?: TrackedOrder };

/**
 * HD-4: the tracking link is the only credential of `track/:token/proof`, so it is checked in a
 * guard, which Nest runs before the FileInterceptor: an unknown link, or an order that is not a
 * WhatsApp QRIS order, is refused before multer buffers a byte of the upload.
 */
@Injectable()
export class TrackedOrderGuard implements CanActivate {
  private readonly logger = new Logger(TrackedOrderGuard.name);

  constructor(
    @Inject(PAYMENT_TOKENS.OrderCoordination) private readonly orders: OrderCoordinationPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<TrackedRequest>();
    const token = typeof req.params?.token === 'string' ? req.params.token : '';
    let order: TrackedOrder | null = null;
    try {
      if (token) order = await this.orders.orderByTrackingToken(token);
    } catch (error) {
      this.logger.warn(`Tracked order unreadable: ${(error as Error).message}`);
      throw new ServiceUnavailableException('Pesanan belum bisa dibaca. Coba lagi sebentar lagi.');
    }
    // One answer for "no such link" and "not a WhatsApp QRIS order": the route tells a guesser
    // nothing about which links exist.
    if (order?.waPaymentMethod !== 'QRIS') {
      throw new NotFoundException('Pesanan tidak ditemukan.');
    }
    req.trackedOrder = order;
    return true;
  }
}
