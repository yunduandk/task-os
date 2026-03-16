import { ZodError } from 'zod';

export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'NOT_IMPLEMENTED'
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'PRECONDITION_REQUIRED'
  | 'PRECONDITION_FAILED'
  | 'POLICY_DENIED'
  | 'REQUIRES_APPROVAL'
  | 'INTERNAL'
  | 'RATE_LIMITED'
  | 'BAD_REQUEST';

export class ApiError extends Error {
  code: ApiErrorCode;
  statusCode: number;
  details?: unknown;

  constructor(opts: {
    code: ApiErrorCode;
    statusCode: number;
    message: string;
    details?: unknown;
  }) {
    super(opts.message);
    this.code = opts.code;
    this.statusCode = opts.statusCode;
    this.details = opts.details;
  }
}

export function zodToApiError(err: ZodError) {
  return new ApiError({
    code: 'VALIDATION_ERROR',
    statusCode: 400,
    message: 'Validation failed',
    details: err.flatten()
  });
}
