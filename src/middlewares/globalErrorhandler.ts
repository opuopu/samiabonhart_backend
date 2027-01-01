/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable no-unused-vars */
import { hideLinkToken } from '../lib/logUrl';
import { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '../../generated/prisma/client';
import config from '../config';
import AppError from '../errors/AppError';
import handlePrismaError from '../errors/handlePrismaError';
import handlePrismaValidationError from '../errors/handlePrismaValidationError';
import handleZodError from '../errors/handleZodError';
import { TErrorSources } from '../interface/error';
import { logger } from '../lib/logger';

export const PAYMENT_ERROR_MESSAGE = 'Payment could not be processed. Please try again or contact support.';

/** Stripe SDK errors carry a type such as StripeInvalidRequestError. Their text names provider ids, so it never reaches a client. */
export function isProviderError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { type?: unknown; rawType?: unknown; name?: unknown };
  const tag = [e.type, e.name].find((v) => typeof v === 'string' && v.startsWith('Stripe'));
  return Boolean(tag) || (typeof e.rawType === 'string' && 'requestId' in (err as object));
}


const globalErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  // Setting default values
  let statusCode = 500;
  let message = 'Something went wrong!';
  let code: string | undefined;
  let data: unknown;
  let errorSources: TErrorSources = [
    {
      path: '',
      message: 'Something went wrong',
    },
  ];

  // Zod validation errors
  if (err instanceof ZodError) {
    const simplifiedError = handleZodError(err);
    statusCode = simplifiedError?.statusCode;
    message = simplifiedError?.message;
    errorSources = simplifiedError?.errorSources;
  }
  // Prisma Known Request Errors (constraint violations, not found, etc.)
  else if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const simplifiedError = handlePrismaError(err);
    statusCode = simplifiedError?.statusCode;
    message = simplifiedError?.message;
    errorSources = simplifiedError?.errorSources;
  }
  // Prisma Validation Errors (schema mismatch)
  else if (err instanceof Prisma.PrismaClientValidationError) {
    const simplifiedError = handlePrismaValidationError(err);
    statusCode = simplifiedError?.statusCode;
    message = simplifiedError?.message;
    errorSources = simplifiedError?.errorSources;
  }
  // Prisma Initialization Error
  else if (err instanceof Prisma.PrismaClientInitializationError) {
    statusCode = 503;
    message = 'Database Connection Error';
    errorSources = [
      {
        path: '',
        message: 'Unable to connect to the database',
      },
    ];
  }
  // Payment provider errors: log the detail, send a safe message
  else if (isProviderError(err)) {
    const e = err as { type?: string; code?: string; requestId?: string; statusCode?: number; message?: string };
    logger.error(
      { providerType: e.type, providerCode: e.code, providerRequestId: e.requestId, providerStatus: e.statusCode, detail: e.message, path: hideLinkToken(req.originalUrl) },
      'payment provider error',
    );
    statusCode = 502;
    message = PAYMENT_ERROR_MESSAGE;
    code = 'PAYMENT_PROVIDER_ERROR';
    errorSources = [{ path: '', message: PAYMENT_ERROR_MESSAGE }];
  }
  // Custom App Error
  else if (err instanceof AppError) {
    statusCode = err?.statusCode;
    message = err.message;
    code = err.code;
    data = err.data;
    errorSources = [
      {
        path: '',
        message: err?.message,
      },
    ];
  }






  // Generic Error
  else if (err instanceof Error) {
    message = err.message;
    errorSources = [
      {
        path: '',
        message: err?.message,
      },
    ];
  }

  // Ultimate return
  return res.status(statusCode).json({
    success: false,
    message,
    ...(code ? { code } : {}),
    ...(data !== undefined ? { data } : {}),
    errorSources,
    ...(config.NODE_ENV === 'development' && !isProviderError(err) ? { err } : {}),
    stack: config.NODE_ENV === 'development' && !isProviderError(err) ? err?.stack : null,
  });
};

export default globalErrorHandler;

/*
Response Pattern:
{
  success: false,
  message: "Error message",
  errorSources: [
    {
      path: "field_name",
      message: "Specific error message"
    }
  ],
  stack: "..." // Only in development
}
*/
