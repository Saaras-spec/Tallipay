import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CORRELATION_ID_HEADER } from '@tallipay/observability';
import {
  loginSchema,
  refreshTokenSchema,
  registerSchema,
} from '@tallipay/validation';
import { CurrentUser, Public } from '../../common/decorators/auth.decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { AuthService } from './auth.service';

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Throttle({
    default: {
      limit: () => Number(process.env.THROTTLE_REGISTER_LIMIT ?? 5),
      ttl: 60000,
    },
  })
  @Post('register')
  @ApiOperation({ summary: 'Register a new CUSTOMER account' })
  register(
    @Body(new ZodValidationPipe(registerSchema))
    body: { email: string; password: string },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.authService.register(body.email, body.password, correlationId);
  }

  @Public()
  @Throttle({
    default: {
      limit: () => Number(process.env.THROTTLE_LOGIN_LIMIT ?? 10),
      ttl: 60000,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post('login')
  @ApiOperation({ summary: 'Authenticate with email & password' })
  login(
    @Body(new ZodValidationPipe(loginSchema))
    body: { email: string; password: string },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.authService.login(body.email, body.password, correlationId);
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  @ApiOperation({ summary: 'Rotate refresh token and issue new access token' })
  refresh(
    @Body(new ZodValidationPipe(refreshTokenSchema))
    body: { refreshToken: string },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.authService.refresh(body.refreshToken, correlationId);
  }

  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout')
  @ApiOperation({ summary: 'Revoke a single refresh token' })
  async logout(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(refreshTokenSchema))
    body: { refreshToken: string },
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ): Promise<void> {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    await this.authService.logout(principal.userId, body.refreshToken, correlationId);
  }

  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout-all')
  @ApiOperation({ summary: 'Revoke all sessions and invalidate all access JWTs' })
  async logoutAll(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ): Promise<void> {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    await this.authService.logoutAll(principal.userId, correlationId);
  }

  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({ summary: 'Get authenticated user profile and memberships' })
  getMe(@CurrentUser() principal: AuthenticatedPrincipal) {
    return this.authService.getMe(principal);
  }
}
