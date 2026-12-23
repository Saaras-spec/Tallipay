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
import type { PaymentStatus } from '@tallipay/database';
import {
  createPaymentSchema,
  listPaymentsQuerySchema,
} from '@tallipay/validation';
import {
  AllowApiKey,
  CurrentUser,
  Roles,
  Scopes,
} from '../../common/decorators/auth.decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { PaymentsService, type CreatePaymentInput } from './payments.service';

@ApiTags('Payments')
@ApiBearerAuth()
@ApiSecurity('api-key')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.PAYMENTS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Unique key per merchant & operation to prevent duplicate charges',
  })
  @ApiOperation({ summary: 'Create and initiate a payment idempotently' })
  async createPayment(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createPaymentSchema)) body: CreatePaymentInput,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    if (!idempotencyKey || idempotencyKey.trim().length === 0 || idempotencyKey.length > 128) {
      throw new BadRequestException(
        'Idempotency-Key header is required (1-128 characters)',
      );
    }

    const result = await this.paymentsService.createPayment(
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
  @ApiOperation({ summary: 'List payments for the authenticated merchant' })
  listPayments(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(listPaymentsQuerySchema))
    query: {
      status?: PaymentStatus;
      currency?: SupportedCurrency;
      orderId?: string;
      from?: string;
      to?: string;
      page: number;
      limit: number;
    },
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.paymentsService.listPayments(principal, query, headerMerchantId);
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.PAYMENTS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get('order/:orderId')
  @ApiOperation({ summary: 'Get payment by merchant orderId' })
  getPaymentByOrderId(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('orderId') orderId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.paymentsService.getPaymentByOrderId(
      principal,
      orderId,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.PAYMENTS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get(':paymentId')
  @ApiOperation({ summary: 'Get payment by ID' })
  getPaymentById(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.paymentsService.getPaymentById(
      principal,
      paymentId,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.PAYMENTS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @HttpCode(HttpStatus.OK)
  @Post(':paymentId/verify')
  @ApiOperation({ summary: 'Verify payment status with provider (resolves UNKNOWN/PENDING)' })
  verifyPayment(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.paymentsService.verifyPayment(
      principal,
      paymentId,
      headerMerchantId,
      correlationId,
    );
  }
}
