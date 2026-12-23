import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { CORRELATION_ID_HEADER } from '@tallipay/observability';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    let message: string | string[] = 'Internal server error';
    let issues: unknown;

    if (exception instanceof HttpException) {
      const res = exception.getResponse();
      if (typeof res === 'string') {
        message = res;
      } else if (typeof res === 'object' && res !== null) {
        const obj = res as Record<string, unknown>;
        if (typeof obj.message === 'string' || Array.isArray(obj.message)) {
          message = obj.message;
        }
        if (obj.issues) {
          issues = obj.issues;
        }
      }
    }

    const correlationId =
      (request.headers[CORRELATION_ID_HEADER] as string | undefined) ?? undefined;

    response.status(status).json({
      statusCode: status,
      message,
      ...(issues ? { issues } : {}),
      ...(correlationId ? { correlationId } : {}),
      path: request.url,
      timestamp: new Date().toISOString(),
    });
  }
}
