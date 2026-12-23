import { Global, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { prisma, disconnectPrisma } from '@tallipay/database';

@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly client = prisma;

  async onModuleDestroy(): Promise<void> {
    await disconnectPrisma();
  }
}

@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class DatabaseModule {}
