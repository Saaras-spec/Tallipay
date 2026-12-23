import { prisma, disconnectPrisma } from './client';
import { SEED_IDS } from './seed-ids';

export { SEED_IDS };

/**
 * Deterministic development & test seed script for Tallipay.
 * Idempotent: safe to run repeatedly without duplicating records.
 */

async function main(): Promise<void> {
  // Note: placeholder non-loginable hashes for Phase 3 dev seed; real argon2/bcrypt hashes start in Phase 4.
  await prisma.user.upsert({
    where: { id: SEED_IDS.ADMIN_USER },
    update: {},
    create: {
      id: SEED_IDS.ADMIN_USER,
      email: 'admin@tallipay.local',
      passwordHash: 'SEED_PLACEHOLDER_REPLACE_IN_PHASE_4',
      role: 'ADMIN',
    },
  });

  await prisma.user.upsert({
    where: { id: SEED_IDS.MERCHANT_USER_A },
    update: {},
    create: {
      id: SEED_IDS.MERCHANT_USER_A,
      email: 'merchant-a@tallipay.local',
      passwordHash: 'SEED_PLACEHOLDER_REPLACE_IN_PHASE_4',
      role: 'MERCHANT',
    },
  });

  await prisma.user.upsert({
    where: { id: SEED_IDS.MERCHANT_USER_B },
    update: {},
    create: {
      id: SEED_IDS.MERCHANT_USER_B,
      email: 'merchant-b@tallipay.local',
      passwordHash: 'SEED_PLACEHOLDER_REPLACE_IN_PHASE_4',
      role: 'MERCHANT',
    },
  });

  await prisma.merchant.upsert({
    where: { id: SEED_IDS.MERCHANT_A },
    update: {},
    create: {
      id: SEED_IDS.MERCHANT_A,
      name: 'Tallipay Demo Store A',
      slug: 'demo-store-a',
      defaultCurrency: 'INR',
    },
  });

  await prisma.merchant.upsert({
    where: { id: SEED_IDS.MERCHANT_B },
    update: {},
    create: {
      id: SEED_IDS.MERCHANT_B,
      name: 'Tallipay Demo Store B',
      slug: 'demo-store-b',
      defaultCurrency: 'INR',
    },
  });

  await prisma.merchantUser.upsert({
    where: {
      merchantId_userId: {
        merchantId: SEED_IDS.MERCHANT_A,
        userId: SEED_IDS.MERCHANT_USER_A,
      },
    },
    update: {},
    create: {
      merchantId: SEED_IDS.MERCHANT_A,
      userId: SEED_IDS.MERCHANT_USER_A,
      role: 'OWNER',
    },
  });

  await prisma.merchantUser.upsert({
    where: {
      merchantId_userId: {
        merchantId: SEED_IDS.MERCHANT_B,
        userId: SEED_IDS.MERCHANT_USER_B,
      },
    },
    update: {},
    create: {
      merchantId: SEED_IDS.MERCHANT_B,
      userId: SEED_IDS.MERCHANT_USER_B,
      role: 'OWNER',
    },
  });

  await prisma.paymentProvider.upsert({
    where: { id: SEED_IDS.PROVIDER_MOCK },
    update: {},
    create: {
      id: SEED_IDS.PROVIDER_MOCK,
      code: 'MOCK',
      name: 'Tallipay Mock Provider',
      isEnabled: true,
      supportedCurrencies: ['INR', 'USD'],
      priority: 10,
      minAmountMinor: 100n,
      maxAmountMinor: 50000000n,
    },
  });

  await prisma.paymentProvider.upsert({
    where: { id: SEED_IDS.PROVIDER_RAZORPAY },
    update: {},
    create: {
      id: SEED_IDS.PROVIDER_RAZORPAY,
      code: 'RAZORPAY',
      name: 'Razorpay Test Mode',
      isEnabled: false,
      supportedCurrencies: ['INR'],
      priority: 20,
      minAmountMinor: 100n,
      maxAmountMinor: 50000000n,
    },
  });

  // System ledger accounts (isSystem = true, merchantId = null)
  const systemAccounts = [
    {
      id: SEED_IDS.SYS_CLEARING_INR,
      code: 'PAYMENT_CLEARING',
      name: 'Payment Clearing Account (INR)',
      accountType: 'CLEARING' as const,
      currency: 'INR',
    },
    {
      id: SEED_IDS.SYS_FEES_INR,
      code: 'PROVIDER_FEES',
      name: 'Provider Fee Expense (INR)',
      accountType: 'EXPENSE' as const,
      currency: 'INR',
    },
    {
      id: SEED_IDS.SYS_CLEARING_USD,
      code: 'PAYMENT_CLEARING',
      name: 'Payment Clearing Account (USD)',
      accountType: 'CLEARING' as const,
      currency: 'USD',
    },
  ];

  for (const acc of systemAccounts) {
    await prisma.ledgerAccount.upsert({
      where: { id: acc.id },
      update: {},
      create: {
        ...acc,
        merchantId: null,
        isSystem: true,
      },
    });
  }

  // Merchant ledger accounts (isSystem = false, merchantId non-null)
  const merchantAccounts = [
    {
      id: SEED_IDS.MERCHANT_A_PAYABLE_INR,
      merchantId: SEED_IDS.MERCHANT_A,
      code: 'MERCHANT_PAYABLE',
      name: 'Merchant A Payable (INR)',
      accountType: 'PAYABLE' as const,
      currency: 'INR',
    },
    {
      id: SEED_IDS.MERCHANT_B_PAYABLE_INR,
      merchantId: SEED_IDS.MERCHANT_B,
      code: 'MERCHANT_PAYABLE',
      name: 'Merchant B Payable (INR)',
      accountType: 'PAYABLE' as const,
      currency: 'INR',
    },
    {
      id: SEED_IDS.MERCHANT_A_PAYABLE_USD,
      merchantId: SEED_IDS.MERCHANT_A,
      code: 'MERCHANT_PAYABLE',
      name: 'Merchant A Payable (USD)',
      accountType: 'PAYABLE' as const,
      currency: 'USD',
    },
  ];

  for (const acc of merchantAccounts) {
    await prisma.ledgerAccount.upsert({
      where: { id: acc.id },
      update: {},
      create: {
        ...acc,
        isSystem: false,
      },
    });
  }

  console.log('Tallipay Phase 3 seed completed deterministically.');
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectPrisma();
  });
