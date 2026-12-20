import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

import { TicketAuthorType, TicketPriority, TicketStatus } from '../../domain/ticket';
import {
  SupportTicketRecord,
  TicketMessageRecord,
} from '../../application/ports/support-ticket.repository';

/* ---------- Requests ---------- */

export class SupportTicketQueryDto {
  @ApiPropertyOptional({ enum: TicketStatus })
  @IsOptional()
  @IsEnum(TicketStatus)
  status?: TicketStatus;

  @ApiPropertyOptional({ enum: TicketPriority })
  @IsOptional()
  @IsEnum(TicketPriority)
  priority?: TicketPriority;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'CA-2-58: only complaints about this depot.',
  })
  @IsOptional()
  @IsUUID()
  depotRef?: string;
}

/**
 * A ticket raised by staff on a customer's behalf (counter or phone).
 *
 * `customerRef` is free text, not a uuid: the person complaining at the counter is very
 * often not a registered account, and refusing to record their complaint because they have
 * no id is how a complaint stops existing.
 */
export class CreateTicketDto {
  @ApiProperty({ example: 'Galon bocor saat diterima' })
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  subject!: string;

  @ApiProperty({ example: 'Ibu Rina (Depot Cibubur)' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  customerRef!: string;

  @ApiProperty({ example: '081234567890' })
  @IsString()
  @MinLength(5)
  @MaxLength(30)
  customerPhone!: string;

  @ApiPropertyOptional({ example: 'HM-260816-001' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  orderRef?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'CA-2-58: the depot this complaint is about, when it is about one.',
  })
  @IsOptional()
  @IsUUID()
  depotRef?: string;

  @ApiPropertyOptional({ enum: TicketPriority })
  @IsOptional()
  @IsEnum(TicketPriority)
  priority?: TicketPriority;

  @ApiProperty({ description: 'The complaint itself — becomes the first message.' })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  body!: string;
}

/**
 * K1.5: what a signed-in customer sends when they complain.
 *
 * Deliberately NOT the staff shape. `customerRef` and `customerPhone` come from the token
 * — somebody who can type their own contact details can type somebody else's, and this
 * queue is answered by phoning whoever is on the row. `priority` is not offered either:
 * everyone's own problem is urgent, so a self-selected one sorts nothing, and staff triage
 * it from the console. `forbidNonWhitelisted` on the global pipe turns any of them into a
 * 400 rather than a field that is quietly ignored.
 */
export class RaiseComplaintDto {
  @ApiProperty({ example: 'Galon bocor saat diterima' })
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  subject!: string;

  @ApiPropertyOptional({
    example: 'HM-260816-001',
    description: 'The order this is about, when it is about one.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  orderRef?: string;

  @ApiProperty({ description: 'The complaint itself — becomes the first message.' })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  body!: string;

  @ApiPropertyOptional({
    description:
      'AAS-12: one random value per form submission. Sending the same one again returns the ' +
      'complaint already filed instead of filing a second.',
    example: '2f6c0d1e-8a4b-4f0e-9d63-1c2b5e7a9f10',
  })
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey?: string;
}

export class ReplyTicketDto {
  @ApiProperty({ example: 'We have re-dispatched your order.' })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  body!: string;
}

export class AssignTicketDto {
  @ApiProperty({ description: 'Staff account id to assign the ticket to.' })
  @IsString()
  @MaxLength(200)
  assigneeId!: string;
}

/* ---------- Responses ---------- */

export class TicketMessageDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty({ enum: TicketAuthorType })
  authorType!: TicketAuthorType;
  @ApiProperty()
  body!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  static from(record: TicketMessageRecord): TicketMessageDto {
    return {
      id: record.id,
      authorType: record.authorType,
      body: record.body,
      createdAt: record.createdAt.toISOString(),
    };
  }
}

export class SupportTicketDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty()
  subject!: string;
  @ApiProperty()
  customerRef!: string;
  @ApiProperty()
  customerPhone!: string;
  @ApiProperty({ nullable: true })
  orderRef!: string | null;
  @ApiProperty({ nullable: true, description: 'The depot this complaint is about.' })
  depotRef!: string | null;
  @ApiProperty({ enum: TicketPriority })
  priority!: TicketPriority;
  @ApiProperty({ enum: TicketStatus })
  status!: TicketStatus;
  @ApiProperty({ nullable: true })
  assigneeId!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The assignee by name. Null when unassigned, unreadable, or on a customer-facing route.',
  })
  assigneeName!: string | null;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'When staff first answered.' })
  firstResponseAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  resolvedAt!: string | null;
  @ApiProperty({ type: [TicketMessageDto] })
  messages!: TicketMessageDto[];

  /** The shape every route used before names: handed to `.map`, so it takes ONE argument. */
  static from(record: SupportTicketRecord): SupportTicketDto {
    return SupportTicketDto.withNames(record, new Map());
  }

  /**
   * The staff console's shape, the assignee read by name. The customer-facing routes use
   * `from`, so a customer never receives a staff member's name.
   */
  static withNames(
    record: SupportTicketRecord,
    assigneeNames: ReadonlyMap<string, string>,
  ): SupportTicketDto {
    return {
      id: record.id,
      subject: record.subject,
      customerRef: record.customerRef,
      customerPhone: record.customerPhone,
      orderRef: record.orderRef,
      depotRef: record.depotRef,
      priority: record.priority,
      status: record.status,
      assigneeId: record.assigneeId,
      assigneeName: (record.assigneeId && assigneeNames.get(record.assigneeId)) || null,
      createdAt: record.createdAt.toISOString(),
      firstResponseAt: record.firstResponseAt?.toISOString() ?? null,
      resolvedAt: record.resolvedAt?.toISOString() ?? null,
      messages: record.messages.map(TicketMessageDto.from),
    };
  }
}

/**
 * CA-2-58 — a depot's own complaint, arriving from depot-service.
 *
 * Separate from `CreateTicketDto` on purpose: this one is not typed by a person in the HQ
 * console, it is mirrored from an incident a depot operator already recorded, so it names
 * its depot and cannot be sent without one. Everything else it carries, the operator typed
 * once — the ticket is the same complaint seen from head office, not a second complaint.
 */
export class CreateTicketFromDepotDto {
  @ApiProperty({ example: 'Galon bocor saat diterima' })
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  subject!: string;

  @ApiProperty({ example: 'Ibu Rina' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  customerRef!: string;

  @ApiProperty({ example: '081234567890' })
  @IsString()
  @MinLength(5)
  @MaxLength(30)
  customerPhone!: string;

  @ApiProperty({ format: 'uuid', description: 'The depot the complaint was recorded at.' })
  @IsUUID()
  depotRef!: string;

  @ApiPropertyOptional({ example: 'HM-260816-001' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  orderRef?: string;

  @ApiProperty({ description: 'The complaint itself — becomes the first message.' })
  @IsString()
  @MinLength(3)
  @MaxLength(4000)
  body!: string;
}

/**
 * UU PDP item 13 — who to forget. `phone` rides along because a ticket staff opened at the
 * counter carries the number and no `customerId`.
 */
export class PdpAnonymiseDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string | null;
}
