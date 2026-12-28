import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, Length, Matches, MaxLength, MinLength } from 'class-validator';

import { PhoneChangeChallenge } from '../../../application/services/phone-change.service';
import { OtpChallengeResponseDto } from './responses.dto';

/**
 * K1.4, step one. The number the caller wants to move to. One code goes there, one to the present number.
 *
 * Format is checked again in the domain (`PhoneNumber.create`), which is the canonical
 * form the whole system stores. This layer only refuses the obviously-not-a-number so a
 * typo comes back as a 400 with a field name rather than as a domain error.
 */
export class RequestPhoneChangeDto {
  @ApiProperty({ description: 'The new phone number, Indonesian format.', example: '081234567890' })
  @IsString()
  @MinLength(8)
  @MaxLength(20)
  @Matches(/^[0-9+\-\s()]+$/, { message: 'phone must contain digits only' })
  phone!: string;
}

/**
 * K1.4, step two. The codes only — the DESTINATION is read off the stored challenge.
 *
 * Deliberately not `{ phone, code }`. A code proves control of wherever it was delivered,
 * so accepting a number here would let one proof move the account onto a different one.
 * The global pipe runs `forbidNonWhitelisted`, so a client that sends `phone` anyway gets
 * a 400 instead of a field that is quietly ignored.
 */
export class ConfirmPhoneChangeDto {
  @ApiProperty({ description: 'The code sent to the new number.', example: '123456' })
  @IsString()
  @Length(4, 8)
  code!: string;

  @ApiPropertyOptional({ description: 'F-002: the code sent to the number the account has now.', example: '654321' })
  @IsOptional()
  @IsString()
  @Length(4, 8)
  oldCode?: string;

  @ApiPropertyOptional({ description: 'F-002: an authenticator or recovery code, when the old number no longer works.' })
  @IsOptional()
  @Matches(/^(\d{6}|[A-Za-z2-7]{5}-?[A-Za-z2-7]{5})$/, { message: 'appCode is not an authenticator or recovery code' })
  appCode?: string;
}

/** F-002: a super admin moving a customer whose old number is dead. */
export class CorrectCustomerPhoneDto extends RequestPhoneChangeDto {
  @ApiProperty({ example: '+6281234567890', description: 'The number the screen showed. Refused when the account has another one by now.' })
  @IsString()
  @MaxLength(20)
  seenPhone!: string;

  @ApiPropertyOptional({
    description: 'The new number is held by a customer account that was never used: close that one. Without it, 409 AUTH_PHONE_UNUSED_CUSTOMER.',
  })
  @IsOptional()
  @IsBoolean()
  closeUnusedCustomer?: boolean;
}

/** What step one answers: where both codes went. */
export class PhoneChangeChallengeDto extends OtpChallengeResponseDto {
  @ApiProperty({ example: '+62812****890', description: 'The number the account has now, which got a code too.' })
  oldPhoneMasked!: string;

  @ApiProperty({ description: 'False when the SMS to that number was refused: only the authenticator can finish.' })
  oldCodeSent!: boolean;

  @ApiProperty({ description: 'An authenticator is set up, and accepted instead of the code to the old number.' })
  appCodeAccepted!: boolean;

  static fromChange(challenge: PhoneChangeChallenge): PhoneChangeChallengeDto {
    return {
      ...OtpChallengeResponseDto.from(challenge),
      oldPhoneMasked: challenge.oldPhoneMasked,
      oldCodeSent: challenge.oldCodeSent,
      appCodeAccepted: challenge.appCodeAccepted,
    };
  }
}
