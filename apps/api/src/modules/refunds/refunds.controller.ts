import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { CORRELATION_ID_HEADER } from '@tallipay/observability';
import {
  API_KEY_SCOPE,
  USER_ROLE,
  type SupportedCurrency,
} from '@tallipay/shared';
import type { RefundStatus } from '@tallipay/database';
import {
  createRefundSchema,
  listRefundsQuerySchema,
} from '@tallipay/validation';
import {
  AllowApiKey,
  CurrentUser,
  Roles,
  Scopes,
} from '../../common/decorators/auth.decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { RefundsService, type CreateRefundInput } from './refunds.service';

@ApiTags('Refunds')
@ApiBearerAuth()
@ApiSecurity('api-key')
@Controller('refunds')
export class RefundsController {
  constructor(private readonly refundsService: RefundsService) {}

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.REFUNDS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Unique key per merchant & operation to prevent duplicate refunds',
  })
  @ApiOperation({ summary: 'Create and initiate a refund idempotently' })
  async createRefund(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createRefundSchema)) body: CreateRefundInput,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    if (!idempotencyKey || idempotencyKey.trim().length === 0 || idempotencyKey.length > 128) {
      throw new BadRequestException(
        'Idempotency-Key header is required (1-128 characters)',
      );
    }

    const result = await this.refundsService.createRefund(
      principal,
      idempotencyKey.trim(),
      body,
      headerMerchantId,
      correlationId,
    );

    res.status(result.statusCode);
    if (result.replayed) {
      res.setHeader('x-idempotent-replayed', 'true');
    }
    return result.body;
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.PAYMENTS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get()
  @ApiOperation({ summary: 'List refunds for the authenticated merchant' })
  listRefunds(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(listRefundsQuerySchema))
    query: {
      paymentId?: string;
      status?: RefundStatus;
      currency?: SupportedCurrency;
      page: number;
      limit: number;
    },
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.refundsService.listRefunds(principal, query, headerMerchantId);
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.PAYMENTS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get('payment/:paymentId')
  @ApiOperation({ summary: 'List refunds for a specific payment' })
  listRefundsForPayment(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.refundsService.listRefundsForPayment(
      principal,
      paymentId,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.PAYMENTS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get(':refundId/status')
  @ApiOperation({ summary: 'Get refund status summary' })
  getRefundStatus(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('refundId', ParseUUIDPipe) refundId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.refundsService.getRefundStatus(
      principal,
      refundId,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.PAYMENTS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get(':refundId')
  @ApiOperation({ summary: 'Get refund by ID' })
  getRefundById(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('refundId', ParseUUIDPipe) refundId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.refundsService.getRefundById(
      principal,
      refundId,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.REFUNDS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @HttpCode(HttpStatus.OK)
  @Post(':refundId/verify')
  @ApiOperation({ summary: 'Verify refund status with provider (resolves UNKNOWN/PENDING)' })
  verifyRefund(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('refundId', ParseUUIDPipe) refundId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.refundsService.verifyRefund(
      principal,
      refundId,
      headerMerchantId,
      correlationId,
    );
  }
}
