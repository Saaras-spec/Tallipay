import { Module } from '@nestjs/common';
import { MerchantsModule } from '../merchants/merchants.module';
import { LedgerAccountService } from './ledger-account.service';
import { LedgerBalanceService } from './ledger-balance.service';
import { LedgerController } from './ledger.controller';
import { LedgerPostingService } from './ledger-posting.service';
import { LedgerReversalService } from './ledger-reversal.service';
import { LedgerService } from './ledger.service';

@Module({
  imports: [MerchantsModule],
  controllers: [LedgerController],
  providers: [
    LedgerAccountService,
    LedgerPostingService,
    LedgerBalanceService,
    LedgerReversalService,
    LedgerService,
  ],
  exports: [
    LedgerAccountService,
    LedgerPostingService,
    LedgerBalanceService,
    LedgerReversalService,
    LedgerService,
  ],
})
export class LedgerModule {}
