import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { Can, OwnerCan, AuthenticatedUser, CurrentUser, SelfScoped } from '@hydromart/platform';

import { FaceService } from '../application/services/face.service';
import { EnrollFaceDto, FaceEnrolledResponseDto, WithdrawFaceResponseDto } from './dto/attendance.dto';
import { decodeBase64Image } from './decode-image';
import { FaceEmbedding } from '../../prisma/generated/client';
import { FaceEmbeddingResponseDto } from './dto/responses.generated.dto';

/**
 * What an enrolment answers. Face plan PR-2: it used to be the whole row, so every enrolment
 * sent the face template back to the browser — encrypted, but a biometric template has no
 * business leaving the service at all, and the screen reads none of it.
 */
export type FaceView = Omit<FaceEmbedding, 'vector' | 'vectorEnc'>;
export const faceView = ({ vector: _vector, vectorEnc: _vectorEnc, ...rest }: FaceEmbedding): FaceView =>
  rest;

/** Self face-enrollment (PWA): a linked employee enrolls their own face. No @Roles —
 *  ownership is the caller's authSubjectId. Static path sits under the attendance segment. */
@ApiTags('HR Face')
@ApiBearerAuth()
@Controller({ path: 'attendance/me/face', version: '1' })
export class SelfFaceController {
  constructor(private readonly face: FaceService) {}

  @ApiOkResponse({ type: FaceEmbeddingResponseDto })
  @SelfScoped()
  @Post('enroll')
  @ApiOperation({ summary: 'Enroll my own face frames (self)' })
  async enroll(@Body() dto: EnrollFaceDto, @CurrentUser() user: AuthenticatedUser): Promise<FaceView> {
    return faceView(
      await this.face.enrollSelf(user, dto.images.map(decodeBase64Image), dto.consent === true),
    );
  }

  /** Flow 5d: is my face enrolled? Asked before a punch needs it. */
  @ApiOkResponse({ type: FaceEnrolledResponseDto })
  @SelfScoped()
  @Get()
  @ApiOperation({ summary: 'Whether my face is enrolled (self)' })
  async status(@CurrentUser() user: AuthenticatedUser): Promise<{ enrolled: boolean }> {
    return this.face.selfEnrolled(user);
  }

  /** HR-3: withdraw my consent — templates and stored frames deleted, consent cleared. */
  @ApiOkResponse({ type: WithdrawFaceResponseDto })
  @SelfScoped()
  @Delete()
  @ApiOperation({ summary: 'Withdraw my biometric consent and delete my face data' })
  async withdraw(@CurrentUser() user: AuthenticatedUser): Promise<{ deleted: number }> {
    return this.face.withdrawConsent(await this.face.employeeFor(user));
  }
}

/** Face enrollment for an employee (HR admin). One active embedding set per employee. */
@ApiTags('HR Face')
@ApiBearerAuth()
@Controller({ path: 'employees/:id/face', version: '1' })
export class FaceController {
  constructor(private readonly face: FaceService) {}

  @ApiOkResponse({ type: FaceEmbeddingResponseDto })
  @Post('enroll')
  @Can('hrAdmin')
  @OwnerCan('ownerStaff')
  @ApiOperation({ summary: 'Enroll aligned face frames (replaces the current set)' })
  async enroll(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EnrollFaceDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<FaceView> {
    const images = dto.images.map(decodeBase64Image);
    return faceView(
      await this.face.enroll(user, id, images, dto.sourcePhotoUrl ?? null, dto.consent === true),
    );
  }

  /** HR-3: withdrawal on the employee's behalf (they asked at the desk, or they left). */
  @ApiOkResponse({ type: WithdrawFaceResponseDto })
  @Delete()
  @Can('hrAdmin')
  @OwnerCan('ownerStaff')
  @ApiOperation({ summary: 'Delete this employee’s face data and clear their consent' })
  async withdraw(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ deleted: number }> {
    return this.face.withdrawConsent(await this.face.employeeFor(user, id));
  }
}
