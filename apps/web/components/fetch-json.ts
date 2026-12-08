import { withBasePath } from '@/lib/base-path';
import type { ApiErrorBody } from '@/lib/types';

/** Browser-side calls to the app's own API (same origin, under the base path). */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function toError(response: Response): Promise<ApiError> {
  try {
    const body = (await response.json()) as Partial<ApiErrorBody>;
    if (body.error) return new ApiError(response.status, body.error.code, body.error.message);
  } catch {
    // not JSON
  }
  return new ApiError(
    response.status,
    'http_error',
    `Request failed (HTTP ${String(response.status)}).`,
  );
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(withBasePath(path), { ...init, credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, 'network', 'The server could not be reached.');
  }
  if (!response.ok) throw await toError(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function isSessionEnded(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}
