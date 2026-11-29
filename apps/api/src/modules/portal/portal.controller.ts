import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z, type ZodType } from 'zod';

import {
  JwtAccessGuard,
  PlatformAdminGuard,
} from '../auth/auth.guards.js';
import type { AccessTokenClaims } from '../auth/auth.service.js';
import { PortalService } from './portal.service.js';

const storeSchema = z.object({
  taxId: z.string().min(8).max(20),
  name: z.string().min(2).max(160),
  tradeName: z.string().max(160).optional(),
  currency: z.string().length(3).default('PEN'),
  timeZone: z.string().min(3).max(64).default('America/Lima'),
});
const invitationSchema = z
  .object({
    email: z.string().email().max(254),
    platformRole: z.enum(['PLATFORM_ADMIN', 'USER']),
    storeId: z.string().optional(),
    storeRole: z.enum(['STORE_ADMIN', 'OPERATOR', 'CLIENT']).optional(),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .refine((value) => Boolean(value.storeId) === Boolean(value.storeRole), {
    message: 'storeId y storeRole deben enviarse juntos.',
  });

function parse<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new BadRequestException({
      message: 'La solicitud contiene datos inválidos.',
      issues: result.error.issues,
    });
  }
  return result.data;
}

type AuthenticatedRequest = { user: AccessTokenClaims };

@ApiTags('platform')
@ApiBearerAuth()
@UseGuards(JwtAccessGuard, PlatformAdminGuard)
@Controller('platform')
export class PlatformController {
  constructor(@Inject(PortalService) private readonly service: PortalService) {}

  @Get('stores')
  listStores() {
    return this.service.listStores();
  }

  @Post('stores')
  createStore(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const value = parse(storeSchema, body);
    return this.service.createStore(
      {
        taxId: value.taxId,
        name: value.name,
        currency: value.currency,
        timeZone: value.timeZone,
        ...(value.tradeName === undefined ? {} : { tradeName: value.tradeName }),
      },
      request.user.sub,
    );
  }

  @Delete('stores/:storeId')
  deactivateStore(
    @Param('storeId') storeId: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.service.deactivateStore(storeId, request.user.sub);
  }

  @Post('stores/:storeId/reactivate')
  reactivateStore(@Param('storeId') storeId: string, @Req() request: AuthenticatedRequest) {
    return this.service.reactivateStore(storeId, request.user.sub);
  }

  @Post('invitations')
  createInvitation(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const value = parse(invitationSchema, body);
    return this.service.createInvitation(
      {
        email: value.email,
        platformRole: value.platformRole,
        expiresAt: value.expiresAt,
        ...(value.storeId === undefined ? {} : { storeId: value.storeId }),
        ...(value.storeRole === undefined ? {} : { storeRole: value.storeRole }),
      },
      request.user.sub,
    );
  }

  @Get('users')
  listUsers() {
    return this.service.listUsers();
  }

  @Get('invitations')
  listInvitations() {
    return this.service.listInvitations();
  }

  @Post('invitations/:invitationId/revoke')
  @HttpCode(200)
  revokeInvitation(
    @Param('invitationId') invitationId: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.service.revokeInvitation(invitationId, request.user.sub);
  }

  @Get('audit')
  listAudit(@Query('storeId') storeId?: string) {
    return this.service.listAudit(storeId);
  }
}

@ApiTags('me')
@ApiBearerAuth()
@UseGuards(JwtAccessGuard)
@Controller('me')
export class MeController {
  constructor(@Inject(PortalService) private readonly service: PortalService) {}

  @Get('profile')
  getProfile(@Req() request: AuthenticatedRequest) {
    return this.service.getMyProfile(request.user.sub);
  }

  @Get('accounts')
  getAccounts(@Req() request: AuthenticatedRequest) {
    return this.service.getMyAccounts(request.user.sub);
  }

  @Get('statements')
  getStatements(@Req() request: AuthenticatedRequest) {
    return this.service.getMyStatements(request.user.sub);
  }

  @Get('purchases')
  getPurchases(@Req() request: AuthenticatedRequest) {
    return this.service.getMyPurchases(request.user.sub);
  }

  @Get('schedule')
  getSchedule(@Req() request: AuthenticatedRequest) {
    return this.service.getMySchedule(request.user.sub);
  }

  @Get('payments')
  getPayments(@Req() request: AuthenticatedRequest) {
    return this.service.getMyPayments(request.user.sub);
  }
}
