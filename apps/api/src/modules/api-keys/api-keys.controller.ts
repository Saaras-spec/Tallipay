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
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CORRELATION_ID_HEADER } from '@tallipay/observability';
import { API_KEY_SCOPE, USER_ROLE, type ApiKeyScope } from '@tallipay/shared';
import { createApiKeySchema } from '@tallipay/validation';
import {
  AllowApiKey,
  CurrentUser,
  Roles,
  Scopes,
} from '../../common/decorators/auth.decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { ApiKeysService } from './api-keys.service';

@ApiTags('API Keys')
@ApiBearerAuth()
@Controller('merchants/api-keys')
export class ApiKeysController {
  constructor(private readonly apiKeysService: ApiKeysService) {}

  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post()
  @ApiOperation({ summary: 'Create a merchant API key (plaintext returned once)' })
  createApiKey(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(createApiKeySchema))
    body: { name: string; scopes: ApiKeyScope[]; expiresAt?: string },
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.apiKeysService.createApiKey(
      principal,
      body,
      headerMerchantId,
      correlationId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.API_KEYS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get()
  @ApiOperation({ summary: 'List API keys for the authenticated merchant (metadata only)' })
  listApiKeys(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.apiKeysService.listApiKeys(principal, headerMerchantId);
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.API_KEYS_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get(':id')
  @ApiOperation({ summary: 'Get a single API key by ID for the authenticated merchant' })
  getApiKeyById(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.apiKeysService.getApiKeyById(principal, id, headerMerchantId);
  }

  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @Post(':id/rotate')
  @ApiOperation({ summary: 'Rotate an API key (revokes old key and returns new plaintext once)' })
  rotateApiKey(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.apiKeysService.rotateApiKey(
      principal,
      id,
      headerMerchantId,
      correlationId,
    );
  }

  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':id')
  @ApiOperation({ summary: 'Revoke an API key' })
  revokeApiKey(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.apiKeysService.revokeApiKey(
      principal,
      id,
      headerMerchantId,
      correlationId,
    );
  }
}
