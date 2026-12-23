import { Global, Module } from '@nestjs/common';
import { loadAuthConfig } from '@tallipay/config';
import { UsersModule } from '../users/users.module';
import { AuthController } from './auth.controller';
import { AUTH_CONFIG_TOKEN, AuthService } from './auth.service';

@Global()
@Module({
  imports: [UsersModule],
  controllers: [AuthController],
  providers: [
    {
      provide: AUTH_CONFIG_TOKEN,
      useFactory: () => loadAuthConfig(process.env),
    },
    AuthService,
  ],
  exports: [AuthService, AUTH_CONFIG_TOKEN],
})
export class AuthModule {}
