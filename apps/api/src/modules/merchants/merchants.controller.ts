import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CORRELATION_ID_HEADER } from '@tallipay/observability';
import { API_KEY_SCOPE, USER_ROLE, type SupportedCurrency } from '@tallipay/shared';
import type { MerchantStatus, MerchantUserRole } from '@tallipay/database';
import {
  addMerchantUserSchema,
  createMerchantSchema,
  updateMerchantSchema,
  updateMerchantStatusSchema,
  updateMerchantUserRoleSchema,
} from '@tallipay/validation';
import {
  AllowApiKey,
  CurrentUser,
  Roles,
  Scopes,
} from '../../common/decorators/auth.decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { MerchantsService } from './merchants.service';

@ApiTags('Merchants')
@ApiBearerAuth()
@Controller('merchants')
export class MerchantsController {
  constructor(private readonly merchantsService: MerchantsService) {}

  @Roles(USER_ROLE.CUSTOMER, USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post()
  @ApiOperation({ summary: 'Register a new merchant (starts in PENDING_REVIEW)' })
  registerMerchant(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(createMerchantSchema))
    body: {
      name: string;
      slug: string;
      contactEmail: string;
      defaultCurrency: SupportedCurrency;
    },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.merchantsService.registerMerchant(principal, body, correlationId);
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.MERCHANT_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get('me')
  @ApiOperation({ summary: 'Get authenticated merchant profile' })
  getMyMerchant(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.merchantsService.getMyMerchant(principal, headerMerchantId);
  }

  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Patch('me')
  @ApiOperation({ summary: 'Update authenticated merchant profile (OWNER only)' })
  updateMyMerchant(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(updateMerchantSchema))
    body: {
      name?: string;
      contactEmail?: string;
      defaultCurrency?: SupportedCurrency;
    },
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.merchantsService.updateMyMerchant(
      principal,
      body,
      headerMerchantId,
      correlationId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.AUDIT_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get('audit-logs')
  @ApiOperation({ summary: 'List audit logs scoped to the authenticated merchant' })
  listMerchantAuditLogs(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.merchantsService.listMerchantAuditLogs(principal, headerMerchantId);
  }

  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post('users')
  @ApiOperation({ summary: 'Add a user to the authenticated merchant (OWNER only)' })
  addMerchantUser(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(addMerchantUserSchema))
    body: { email: string; role: MerchantUserRole },
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.merchantsService.addMerchantUser(
      principal,
      body,
      headerMerchantId,
      correlationId,
    );
  }

  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get('users')
  @ApiOperation({ summary: 'List users belonging to the authenticated merchant' })
  listMerchantUsers(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.merchantsService.listMerchantUsers(principal, headerMerchantId);
  }

  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Patch('users/:userId')
  @ApiOperation({ summary: 'Update a merchant member role (OWNER only)' })
  updateMerchantUserRole(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body(new ZodValidationPipe(updateMerchantUserRoleSchema))
    body: { role: MerchantUserRole },
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.merchantsService.updateMerchantUserRole(
      principal,
      userId,
      body.role,
      headerMerchantId,
      correlationId,
    );
  }

  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('users/:userId')
  @ApiOperation({ summary: 'Remove a user from the authenticated merchant (OWNER only)' })
  removeMerchantUser(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.merchantsService.removeMerchantUser(
      principal,
      userId,
      headerMerchantId,
      correlationId,
    );
  }

  @Roles(USER_ROLE.ADMIN)
  @Get(':id')
  @ApiOperation({ summary: 'Get any merchant by ID (ADMIN only)' })
  getMerchantById(@Param('id', ParseUUIDPipe) id: string) {
    return this.merchantsService.getMerchantByIdAdmin(id);
  }

  @Roles(USER_ROLE.ADMIN)
  @Patch(':id/status')
  @ApiOperation({ summary: 'Activate, suspend, or reject a merchant (ADMIN only)' })
  updateMerchantStatus(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateMerchantStatusSchema))
    body: { status: MerchantStatus; reason?: string },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    const actorUserId = principal.authType === 'JWT' ? principal.userId : '';
    return this.merchantsService.updateMerchantStatusAdmin(
      actorUserId,
      id,
      body.status,
      body.reason,
      correlationId,
    );
  }
}
