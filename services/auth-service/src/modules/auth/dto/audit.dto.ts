import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { AUDIT_KINDS } from '@hydromart/platform';

import { AuditLogListItem } from '../../../application/ports/audit-log.repository';
import { AUDIT_CATEGORIES } from '../../../application/services/audit.service';

const AUDIT_CATEGORY_KEYS = Object.keys(AUDIT_CATEGORIES);

export class AuditQueryDto {
  @ApiPropertyOptional({
    description:
      'Keyset cursor from the previous response (`nextCursor`). Reads the next page ' +
      'without an OFFSET; `page` is ignored when this is given.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cursor?: string;

  @ApiPropertyOptional({ default: 1, maximum: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page?: number;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ description: 'Exact action filter (e.g. depot.suspend).' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  action?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Filter to a single actor.' })
  @IsOptional()
  @IsUUID()
  actorId?: string;

  @ApiPropertyOptional({ description: 'Only entries at or after this instant (ISO 8601).' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ description: 'Only entries strictly before this instant (ISO 8601).' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'Successful vs refused actions.' })
  @IsOptional()
  @IsIn(['true', 'false'])
  success?: string;

  @ApiPropertyOptional({
    description: 'Comma-separated kinds of row: CHANGE, INTENT, VIEW, DOWNLOAD, REFUSED, LOGIN, TRACK.',
    example: 'CHANGE,REFUSED',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z]+(,[A-Z]+){0,6}$/)
  @MaxLength(70)
  kind?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Only rows that name this depot.' })
  @IsOptional()
  @IsUUID()
  depotId?: string;

  @ApiPropertyOptional({ enum: AUDIT_CATEGORY_KEYS, description: 'Category chip filter.' })
  @IsOptional()
  @IsIn(AUDIT_CATEGORY_KEYS)
  type?: string;
}

/** Depot-scoped audit list (design 8b). depotId is required; type is a category chip. */
export class DepotAuditQueryDto {
  @ApiProperty({ format: 'uuid', description: 'Depot to scope the trail to.' })
  @IsUUID()
  depotId!: string;

  @ApiPropertyOptional({ enum: AUDIT_CATEGORY_KEYS, description: 'Category chip filter.' })
  @IsOptional()
  @IsIn(AUDIT_CATEGORY_KEYS)
  type?: string;

  @ApiPropertyOptional({ default: 1, maximum: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page?: number;

  @ApiPropertyOptional({ default: 50, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** Cross-service audit event posted by another service (internal auth). */
export class IngestAuditDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Acting account id (null for system events).',
  })
  @IsOptional()
  @IsUUID()
  actorId?: string;

  @ApiProperty({ example: 'depot.suspend', description: 'Dotted action name.' })
  @IsString()
  @MaxLength(120)
  action!: string;

  @ApiPropertyOptional({ example: 'Depot Kelapa Gading', description: 'Human-readable target.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  target?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  success?: boolean;

  @ApiPropertyOptional({
    description: 'Non-sensitive structured context (e.g. a before/after diff).',
  })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;

  @ApiPropertyOptional({ enum: AUDIT_KINDS, description: 'What sort of row this is; CHANGE when absent.' })
  @IsOptional()
  @IsIn([...AUDIT_KINDS])
  kind?: string;

  @ApiPropertyOptional({ description: 'The caller address as the sending service saw it.' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  ip?: string;

  @ApiPropertyOptional({ description: 'The caller browser or app as the sending service saw it.' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  userAgent?: string;
}

export class AuditLogDto {
  @ApiProperty() id!: string;
  @ApiProperty({ nullable: true }) actorId!: string | null;
  @ApiProperty({ nullable: true }) actorName!: string | null;
  @ApiProperty({ nullable: true }) actorEmail!: string | null;
  @ApiProperty({ nullable: true }) actorRole!: string | null;
  @ApiProperty() action!: string;
  @ApiProperty({ nullable: true }) target!: string | null;
  @ApiProperty() success!: boolean;
  @ApiProperty({ nullable: true, type: Object }) metadata!: Record<string, unknown> | null;
  @ApiProperty({ enum: AUDIT_KINDS }) kind!: string;
  @ApiProperty() longKeep!: boolean;
  @ApiProperty({ nullable: true }) ip!: string | null;
  @ApiProperty({ nullable: true }) userAgent!: string | null;
  @ApiProperty() createdAt!: string;

  /** `withDevice`: head office reads where a change came from; a depot's own screen does not. */
  static from(item: AuditLogListItem, withDevice = true): AuditLogDto {
    const target =
      item.metadata && typeof item.metadata.target === 'string' ? item.metadata.target : null;
    return {
      id: item.id,
      actorId: item.customerId,
      actorName: item.actorName,
      actorEmail: item.actorEmail,
      actorRole: item.actorRole,
      action: item.action,
      target,
      success: item.success,
      metadata: item.metadata,
      kind: item.kind,
      longKeep: item.longKeep,
      ip: withDevice ? item.ipAddress : null,
      userAgent: withDevice ? item.userAgent : null,
      createdAt: item.createdAt.toISOString(),
    };
  }
}
