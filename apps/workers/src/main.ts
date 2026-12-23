import { SERVICE_NAMES } from '@tallipay/config';
import { DATABASE_PACKAGE_READY } from '@tallipay/database';

export const WORKERS_BOOTSTRAP_INFO = {
  service: SERVICE_NAMES.WORKERS,
  databaseReady: DATABASE_PACKAGE_READY,
};
