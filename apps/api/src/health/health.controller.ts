import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { checkDatabaseHealth } from '@tallipay/database';
import { Public } from '../common/decorators/auth.decorators';

@ApiTags('Health')
@Controller('health')
export class HealthController {
  @Public()
  @Get()
  @ApiOperation({ summary: 'Liveness probe' })
  liveness() {
    return { status: 'ok', service: 'tallipay-api' };
  }

  @Public()
  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe (checks PostgreSQL connectivity)' })
  async readiness() {
    const dbReady = await checkDatabaseHealth();
    return {
      status: dbReady ? 'ready' : 'degraded',
      database: dbReady ? 'up' : 'down',
    };
  }
}
