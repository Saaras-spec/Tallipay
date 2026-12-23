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
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import type { WebhookDeliveryStatus } from '@tallipay/database';
import { CORRELATION_ID_HEADER } from '@tallipay/observability';
import {
  API_KEY_SCOPE,
  USER_ROLE,
  type WebhookEventType,
} from '@tallipay/shared';
import {
  createWebhookEndpointSchema,
  listWebhookDeliveriesQuerySchema,
  listWebhookEndpointsQuerySchema,
  rotateWebhookSecretSchema,
  updateWebhookEndpointSchema,
} from '@tallipay/validation';
import {
  AllowApiKey,
  CurrentUser,
  Roles,
  Scopes,
} from '../../common/decorators/auth.decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { WebhooksService } from './webhooks.service';

@ApiTags('Webhooks')
@ApiBearerAuth()
@ApiSecurity('api-key')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooksService: WebhooksService) {}

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post('endpoints')
  @ApiOperation({ summary: 'Register a merchant webhook endpoint (returns secret once)' })
  registerEndpoint(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(createWebhookEndpointSchema))
    body: { url: string; subscribedEvents: WebhookEventType[] },
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.webhooksService.registerEndpoint(
      principal,
      body,
      headerMerchantId,
      correlationId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get('endpoints')
  @ApiOperation({ summary: 'List registered webhook endpoints for the merchant' })
  listEndpoints(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query(
      new ZodValidationPipe(
        listWebhookEndpointsQuerySchema as unknown as import('zod').ZodType<{
          isActive?: boolean;
          page?: number;
          limit?: number;
        }>,
      ),
    )
    query: { isActive?: boolean; page?: number; limit?: number },
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.webhooksService.listEndpoints(
      principal,
      { isActive: query.isActive, page: query.page ?? 1, limit: query.limit ?? 20 },
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get('endpoints/:id')
  @ApiOperation({ summary: 'Get a single webhook endpoint by ID' })
  getEndpoint(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) endpointId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.webhooksService.getEndpoint(principal, endpointId, headerMerchantId);
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Patch('endpoints/:id')
  @ApiOperation({ summary: 'Update webhook endpoint URL, subscriptions, or active status' })
  updateEndpoint(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) endpointId: string,
    @Body(new ZodValidationPipe(updateWebhookEndpointSchema))
    body: {
      url?: string;
      subscribedEvents?: WebhookEventType[];
      isActive?: boolean;
    },
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.webhooksService.updateEndpoint(
      principal,
      endpointId,
      body,
      headerMerchantId,
      correlationId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Delete('endpoints/:id')
  @ApiOperation({ summary: 'Safely delete or deactivate a webhook endpoint' })
  deleteEndpoint(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) endpointId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.webhooksService.deleteEndpoint(
      principal,
      endpointId,
      headerMerchantId,
      correlationId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post('endpoints/:id/rotate-secret')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate webhook signing secret with optional grace period' })
  rotateSecret(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) endpointId: string,
    @Body(new ZodValidationPipe(rotateWebhookSecretSchema))
    body: { gracePeriodSeconds?: number },
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.webhooksService.rotateSecret(
      principal,
      endpointId,
      { gracePeriodSeconds: body.gracePeriodSeconds ?? 3600 },
      headerMerchantId,
      correlationId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get('deliveries')
  @ApiOperation({ summary: 'List webhook deliveries with pagination and filters' })
  listDeliveries(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(listWebhookDeliveriesQuerySchema))
    query: {
      endpointId?: string;
      eventType?: WebhookEventType;
      status?: WebhookDeliveryStatus;
      page?: number;
      limit?: number;
    },
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.webhooksService.listDeliveries(
      principal,
      {
        endpointId: query.endpointId,
        eventType: query.eventType,
        status: query.status,
        page: query.page ?? 1,
        limit: query.limit ?? 20,
      },
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Get('deliveries/:id')
  @ApiOperation({ summary: 'Get a single webhook delivery and attempt history' })
  getDelivery(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) deliveryId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.webhooksService.getDelivery(principal, deliveryId, headerMerchantId);
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.WEBHOOKS_WRITE)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post('deliveries/:id/redeliver')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manually schedule a controlled webhook redelivery' })
  redeliver(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) deliveryId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.webhooksService.redeliver(
      principal,
      deliveryId,
      headerMerchantId,
      correlationId,
    );
  }
}
