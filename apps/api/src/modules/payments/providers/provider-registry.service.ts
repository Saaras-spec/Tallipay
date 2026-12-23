import { BadRequestException, Injectable } from '@nestjs/common';
import type { PaymentProvider } from './payment-provider.interface';
import { MockPaymentProvider } from './mock-payment.provider';

@Injectable()
export class ProviderRegistryService {
  private readonly providers = new Map<string, PaymentProvider>();

  constructor(mockProvider: MockPaymentProvider) {
    this.register(mockProvider);
  }

  register(provider: PaymentProvider): void {
    this.providers.set(provider.code.toUpperCase(), provider);
  }

  getProvider(code: string): PaymentProvider {
    const provider = this.providers.get(code.toUpperCase());
    if (!provider) {
      throw new BadRequestException(`Unsupported payment provider: ${code}`);
    }
    return provider;
  }
}
