import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { CORRELATION_ID_HEADER } from '@tallipay/observability';
import { API_KEY_SCOPE, USER_ROLE } from '@tallipay/shared';
import type {
  LedgerAccountType,
  LedgerEntryDirection,
  LedgerTransactionType,
} from '@tallipay/database';
import {
  createLedgerAccountSchema,
  listLedgerEntriesQuerySchema,
  listLedgerTransactionsQuerySchema,
  reverseLedgerTransactionSchema,
  updateLedgerAccountStatusSchema,
} from '@tallipay/validation';
import {
  AllowApiKey,
  CurrentUser,
  Roles,
  Scopes,
} from '../../common/decorators/auth.decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { LedgerAccountService } from './ledger-account.service';
import { LedgerBalanceService } from './ledger-balance.service';
import { LedgerReversalService } from './ledger-reversal.service';
import { LedgerService } from './ledger.service';

@ApiTags('Ledger')
@ApiBearerAuth()
@Controller('ledger')
export class LedgerController {
  constructor(
    private readonly ledgerService: LedgerService,
    private readonly accountService: LedgerAccountService,
    private readonly balanceService: LedgerBalanceService,
    private readonly reversalService: LedgerReversalService,
  ) {}

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.LEDGER_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get('accounts')
  @ApiOperation({ summary: 'List merchant-owned ledger accounts' })
  listAccounts(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.ledgerService.listMerchantAccounts(principal, headerMerchantId);
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.LEDGER_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get('accounts/:accountId')
  @ApiOperation({ summary: 'Get a single merchant ledger account' })
  getAccount(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.ledgerService.getMerchantAccount(
      principal,
      accountId,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.LEDGER_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get('accounts/:accountId/balance')
  @ApiOperation({ summary: 'Get aggregated balance for a merchant ledger account' })
  getAccountBalance(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.ledgerService.getMerchantAccountBalance(
      principal,
      accountId,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.LEDGER_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get('transactions')
  @ApiOperation({ summary: 'List posted ledger transactions for the merchant' })
  listTransactions(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(listLedgerTransactionsQuerySchema))
    query: {
      transactionType?: LedgerTransactionType;
      currency?: string;
      paymentId?: string;
      page: number;
      limit: number;
    },
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.ledgerService.listMerchantTransactions(
      principal,
      query,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.LEDGER_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get('transactions/:transactionId')
  @ApiOperation({ summary: 'Get a single posted ledger transaction with entries' })
  getTransaction(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('transactionId', ParseUUIDPipe) transactionId: string,
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.ledgerService.getMerchantTransactionById(
      principal,
      transactionId,
      headerMerchantId,
    );
  }

  @AllowApiKey()
  @Scopes(API_KEY_SCOPE.LEDGER_READ)
  @Roles(USER_ROLE.MERCHANT, USER_ROLE.ADMIN)
  @ApiSecurity('api-key')
  @Get('entries')
  @ApiOperation({ summary: 'List ledger entries for merchant-owned accounts' })
  listEntries(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(listLedgerEntriesQuerySchema))
    query: {
      accountId?: string;
      direction?: LedgerEntryDirection;
      currency?: string;
      page: number;
      limit: number;
    },
    @Headers('x-merchant-id') headerMerchantId?: string,
  ) {
    return this.ledgerService.listMerchantEntries(
      principal,
      query,
      headerMerchantId,
    );
  }

  // -------------------------------------------------------------------------
  // Explicit ADMIN-only Ledger Operations
  // -------------------------------------------------------------------------

  @Roles(USER_ROLE.ADMIN)
  @Post('admin/accounts')
  @ApiOperation({ summary: 'Create a system or merchant ledger account (ADMIN only)' })
  createAccountAdmin(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(createLedgerAccountSchema))
    body: {
      merchantId: string | null;
      isSystem: boolean;
      code: string;
      name: string;
      accountType: LedgerAccountType;
      currency: string;
    },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    const actorUserId = principal.authType === 'JWT' ? principal.userId : '';
    return this.accountService.createAccountAdmin(actorUserId, body, correlationId);
  }

  @Roles(USER_ROLE.ADMIN)
  @Patch('admin/accounts/:accountId/status')
  @ApiOperation({ summary: 'Activate or deactivate a ledger account (ADMIN only)' })
  updateAccountStatusAdmin(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Body(new ZodValidationPipe(updateLedgerAccountStatusSchema))
    body: { isActive: boolean },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    const actorUserId = principal.authType === 'JWT' ? principal.userId : '';
    return this.accountService.setAccountActiveStatusAdmin(
      actorUserId,
      accountId,
      body.isActive,
      correlationId,
    );
  }

  @Roles(USER_ROLE.ADMIN)
  @Get('admin/accounts/:accountId/balance')
  @ApiOperation({ summary: 'Get balance for any system or merchant account (ADMIN only)' })
  getSystemOrMerchantBalanceAdmin(
    @Param('accountId', ParseUUIDPipe) accountId: string,
  ) {
    return this.balanceService.getAccountBalance(accountId);
  }

  @Roles(USER_ROLE.ADMIN)
  @Post('admin/transactions/:transactionId/reverse')
  @ApiOperation({ summary: 'Post a full reversal for a POSTED ledger transaction (ADMIN only)' })
  reverseTransactionAdmin(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Param('transactionId', ParseUUIDPipe) transactionId: string,
    @Body(new ZodValidationPipe(reverseLedgerTransactionSchema))
    body: { reason: string },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    const actorUserId = principal.authType === 'JWT' ? principal.userId : '';
    return this.reversalService.reverseTransaction(
      actorUserId,
      transactionId,
      body.reason,
      undefined,
      correlationId,
    );
  }
}
