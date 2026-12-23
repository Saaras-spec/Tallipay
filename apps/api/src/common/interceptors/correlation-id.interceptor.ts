import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { Observable } from 'rxjs';
import { CORRELATION_ID_HEADER } from '@tallipay/observability';

@Injectable()
export class CorrelationIdInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    const existing = req.headers[CORRELATION_ID_HEADER];
    const correlationId =
      typeof existing === 'string' && existing.trim().length > 0
        ? existing.trim()
        : crypto.randomUUID();

    req.headers[CORRELATION_ID_HEADER] = correlationId;
    res.setHeader(CORRELATION_ID_HEADER, correlationId);

    return next.handle();
  }
}
