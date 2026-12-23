import { Module } from '@nestjs/common';
import { MerchantsModule } from '../merchants/merchants.module';
import { PaymentExpirationService } from './payment-expiration.service';
import { PaymentIdempotencyService } from './payment-idempotency.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { MockPaymentProvider } from './providers/mock-payment.provider';
import { ProviderRegistryService } from './providers/provider-registry.service';

@Module({
  imports: [MerchantsModule],
  controllers: [PaymentsController],
  providers: [
    MockPaymentProvider,
    ProviderRegistryService,
    PaymentIdempotencyService,
    PaymentExpirationService,
    PaymentsService,
  ],
  exports: [
    PaymentsService,
    PaymentExpirationService,
    MockPaymentProvider,
    ProviderRegistryService,
  ],
})
export class PaymentsModule {}
