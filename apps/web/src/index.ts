import { PAYMENT_STATUS } from '@tallipay/shared';
import { paymentStatusSchema } from '@tallipay/validation';

export const WEB_BOOTSTRAP_INFO = {
  app: 'tallipay-web',
  unknownStateSupported: paymentStatusSchema.safeParse(PAYMENT_STATUS.UNKNOWN).success,
};
