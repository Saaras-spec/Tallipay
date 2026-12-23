import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';

export function configureApp(app: INestApplication): void {
  app.setGlobalPrefix('api');

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Tallipay API')
    .setDescription(
      'Distributed Payment Orchestration, Processing and Reconciliation Platform',
    )
    .setVersion('0.1.0')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', in: 'header', name: 'x-api-key' }, 'api-key')
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api/docs', app, document);
}

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  configureApp(app);

  const port = Number(process.env.API_PORT ?? 3001);
  await app.listen(port);
  console.log(`Tallipay API listening on http://localhost:${port}/api`);
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.error('Failed to start Tallipay API:', err);
    process.exit(1);
  });
}
