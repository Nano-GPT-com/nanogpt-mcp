/**
 * HTTP client for NanoGPT API requests
 *
 * Handles authentication, timeouts, fail-closed readonly guards, and error normalization.
 * Never logs or exposes API keys or management tokens.
 */

import { getConfig } from './config.js';
import { registerRequest, unregisterRequest } from './activeRequests.js';
import { fetch as undiciFetch } from 'undici';

export const USER_AGENT = '@nanogpt/mcp/1.8.0';

// Safe headers to expose in raw responses
const SAFE_RESPONSE_HEADERS = [
  'x-request-id',
  'x-vercel-id',
  'x-payment-response', // Exposed for payment flow observability per spec
  'content-type',
  'content-length',
];

export type RequestAuthKind = 'api_key' | 'management_token' | 'public' | 'none';

export interface HttpError {
  status: number;
  message: string;
  code?: string;
  authKind?: RequestAuthKind;
}

export interface HttpResponse<T = unknown> {
  status: number;
  headers: Record<string, string>;
  json: T;
}

export interface RawHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  contentType: string;
}

export interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  query?: Record<string, string>;
  timeoutMs?: number;
  /** Extra request headers; they cannot replace or smuggle authentication headers. */
  headers?: Record<string, string>;
  /** Credential/authorization boundary for this request. Defaults to 'api_key'. */
  auth?: RequestAuthKind;
}

export interface RawRequestOptions extends RequestOptions {
  accept?: string;
}

const UNSAFE_PATH_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)|%2e|%2f|%5c|\\|\?|#/i;

function resolveRequestUrl(baseUrl: string, path: string, query?: Record<string, string>): URL {
  if (!path.startsWith('/') || path.startsWith('//') || UNSAFE_PATH_SEGMENT_RE.test(path)) {
    throw {
      status: 400,
      code: 'invalid_request_path',
      message: `Invalid request path: ${path}`,
    } as HttpError;
  }

  const base = new URL(baseUrl);
  const url = new URL(path, base);
  if (url.origin !== base.origin || url.pathname !== path) {
    throw {
      status: 400,
      code: 'cross_origin_request_blocked',
      message: 'Refusing non-canonical or cross-origin API request path',
    } as HttpError;
  }

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
  }

  return url;
}

function sanitizeExtraHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
  if (!extraHeaders) return {};
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(extraHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'x-api-key') {
      continue;
    }
    safe[key] = value;
  }
  return safe;
}

/**
 * Extract a safe subset of headers for debugging
 */
function extractSafeHeaders(headers: Headers): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of SAFE_RESPONSE_HEADERS) {
    const value = headers.get(key);
    if (value) {
      safe[key] = value;
    }
  }
  return safe;
}

/**
 * Extract error message from upstream response.
 * Handles JSON error objects and plain text responses wrapped as { text }.
 */
function extractErrorMessage(json: unknown): string {
  if (typeof json === 'object' && json !== null) {
    const obj = json as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return obj.error;
    }
    if (typeof obj.error === 'object' && obj.error !== null) {
      const errorObj = obj.error as Record<string, unknown>;
      if (typeof errorObj.message === 'string') {
        return errorObj.message;
      }
    }
    if (typeof obj.message === 'string') {
      return obj.message;
    }
    // Handle non-JSON responses wrapped as { text } (e.g., HTML error pages, plain text)
    if (typeof obj.text === 'string') {
      // Truncate long HTML/text responses to a reasonable length
      const text = obj.text.trim();
      if (text.length > 200) {
        return text.slice(0, 200) + '...';
      }
      return text || 'Unknown error';
    }
  }
  return 'Unknown error';
}

/**
 * Make an HTTP request to NanoGPT
 */
export async function requestJson<T = unknown>({
  method,
  path,
  body,
  query,
  timeoutMs,
  headers: extraHeaders,
  auth = 'api_key',
}: RequestOptions): Promise<HttpResponse<T>> {
  const config = getConfig();
  const timeout = timeoutMs ?? config.timeoutMs;
  const fetchImpl: typeof fetch = (globalThis.fetch ?? undiciFetch) as typeof fetch;

  const targetBaseUrl = auth === 'management_token' ? config.managementBaseUrl : config.baseUrl;
  const url = resolveRequestUrl(targetBaseUrl, path, query);

  // Fail closed on credential boundaries using the normalized URL before attaching credentials
  if (auth === 'api_key') {
    if (config.mode === 'readonly' || !config.apiKey) {
      throw {
        status: 403,
        code: 'readonly_mode_blocked',
        message: 'Spend-capable API key requests are disabled in readonly mode.',
        authKind: auth,
      } as HttpError;
    }
  } else if (auth === 'management_token') {
    if (method !== 'GET' || !url.pathname.startsWith('/api/management/v1/')) {
      throw {
        status: 403,
        code: 'management_readonly_blocked',
        message: 'Only read-only GET requests under /api/management/v1/ are allowed with a management token.',
        authKind: auth,
      } as HttpError;
    }
    if (!config.managementToken) {
      throw {
        status: 401,
        code: 'missing_management_token',
        message: 'NANOGPT_MANAGEMENT_TOKEN is required for management requests.',
        authKind: auth,
      } as HttpError;
    }
  }

  // Build headers (extraHeaders cannot override auth headers)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(auth === 'management_token' || auth === 'none' ? {} : { 'User-Agent': USER_AGENT }),
    ...sanitizeExtraHeaders(extraHeaders),
  };

  if (auth === 'management_token') {
    headers['Authorization'] = `Bearer ${config.managementToken}`;
  } else if (auth === 'api_key' || (auth === 'public' && config.mode !== 'readonly' && config.apiKey)) {
    const authMode = config.authMode;
    if (authMode === 'bearer' || authMode === 'both') {
      headers['Authorization'] = `Bearer ${config.apiKey}`;
    }
    if (authMode === 'x-api-key' || authMode === 'both') {
      headers['x-api-key'] = config.apiKey!;
    }
  }

  // Setup abort controller for timeout and graceful shutdown
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  // Register controller for graceful shutdown support
  registerRequest(controller);

  try {
    const response = await fetchImpl(url.toString(), {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: auth === 'management_token' ? 'manual' : 'follow',
      signal: controller.signal,
    });

    if (auth === 'management_token' && response.status >= 300 && response.status < 400) {
      clearTimeout(timeoutId);
      await response.body?.cancel().catch(() => {});
      throw {
        status: response.status,
        code: 'management_redirect_blocked',
        message: 'Redirects are not allowed for management API requests.',
        authKind: auth,
      } as HttpError;
    }

    // Extract safe headers
    const safeHeaders = extractSafeHeaders(response.headers);

    // Parse JSON response
    let json: unknown;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      try {
        json = await response.json();
      } catch (parseErr) {
        // An abort while the body streams in is a timeout, not malformed JSON.
        if (controller.signal.aborted) throw parseErr;
        json = null;
      }
    } else {
      const text = await response.text();
      json = { text };
    }
    // Keep the timeout armed until the body is read: a stalled body would
    // otherwise hang past timeoutMs.
    clearTimeout(timeoutId);

    // Handle non-2xx responses
    if (!response.ok) {
      const errorMessage = extractErrorMessage(json);
      const error: HttpError = {
        status: response.status,
        message: errorMessage,
        authKind: auth,
      };

      // Extract error code if present
      if (typeof json === 'object' && json !== null) {
        const obj = json as Record<string, unknown>;
        if (typeof obj.code === 'string') {
          error.code = obj.code;
        } else if (typeof obj.error === 'object' && obj.error !== null
          && typeof (obj.error as Record<string, unknown>).code === 'string') {
          error.code = (obj.error as Record<string, unknown>).code as string;
        }
      }

      throw error;
    }

    return {
      status: response.status,
      headers: safeHeaders,
      json: json as T,
    };
  } catch (err) {
    clearTimeout(timeoutId);

    // Handle abort/timeout
    if (err instanceof Error && err.name === 'AbortError') {
      throw {
        status: 408,
        message: 'Request timed out',
        authKind: auth,
      } as HttpError;
    }

    // Re-throw HttpError
    if (isHttpError(err)) {
      throw err;
    }

    // Handle network errors
    if (err instanceof Error) {
      throw {
        status: 0,
        message: `Network error: ${err.message}`,
        authKind: auth,
      } as HttpError;
    }

    throw {
      status: 0,
      message: 'Unknown error occurred',
      authKind: auth,
    } as HttpError;
  } finally {
    // Always unregister the controller when request completes
    unregisterRequest(controller);
  }
}

/**
 * Make an HTTP request to NanoGPT and return raw bytes.
 */
export async function requestRaw({
  method,
  path,
  body,
  query,
  timeoutMs,
  accept,
}: RawRequestOptions): Promise<RawHttpResponse> {
  const config = getConfig();
  if (config.mode === 'readonly' || !config.apiKey) {
    throw {
      status: 403,
      code: 'readonly_mode_blocked',
      message: 'Spend-capable API key requests are disabled in readonly mode.',
      authKind: 'api_key',
    } as HttpError;
  }

  const timeout = timeoutMs ?? config.timeoutMs;
  const fetchImpl: typeof fetch = (globalThis.fetch ?? undiciFetch) as typeof fetch;

  const url = resolveRequestUrl(config.baseUrl, path, query);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
  };
  if (accept) headers.Accept = accept;

  const authMode = config.authMode;
  if (authMode === 'bearer' || authMode === 'both') {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  if (authMode === 'x-api-key' || authMode === 'both') {
    headers['x-api-key'] = config.apiKey;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  registerRequest(controller);

  try {
    const response = await fetchImpl(url.toString(), {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const safeHeaders = extractSafeHeaders(response.headers);
    const contentType = response.headers.get('content-type') || 'application/octet-stream';
    const arrayBuffer = await response.arrayBuffer();
    clearTimeout(timeoutId);
    const buffer = Buffer.from(arrayBuffer);

    if (!response.ok) {
      let parsed: unknown = null;
      const text = buffer.toString('utf-8');
      if (contentType.includes('application/json')) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { text };
        }
      } else {
        parsed = { text };
      }
      throw {
        status: response.status,
        message: extractErrorMessage(parsed),
        authKind: 'api_key',
      } as HttpError;
    }

    return {
      status: response.status,
      headers: safeHeaders,
      body: buffer,
      contentType,
    };
  } catch (err) {
    clearTimeout(timeoutId);
    if (err instanceof Error && err.name === 'AbortError') {
      throw {
        status: 408,
        message: 'Request timed out',
        authKind: 'api_key',
      } as HttpError;
    }
    throw err;
  } finally {
    unregisterRequest(controller);
  }
}

/**
 * Type guard for HttpError
 */
export function isHttpError(err: unknown): err is HttpError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    'message' in err &&
    typeof (err as HttpError).status === 'number' &&
    typeof (err as HttpError).message === 'string'
  );
}

/**
 * Format error for user display (never includes secrets)
 */
export function formatErrorMessage(err: HttpError): string {
  const { status, message, code, authKind } = err;

  if (status === 401) {
    if (authKind === 'management_token') {
      return 'Authentication failed. Check your NANOGPT_MANAGEMENT_TOKEN.';
    }
    return 'Authentication failed. Check your NANOGPT_API_KEY.';
  }
  if (status === 402) {
    return `Insufficient balance: ${message}. Please top up your NanoGPT account.`;
  }
  if (status === 403) {
    if (code === 'paid_features_disabled') {
      return 'Paid features are disabled. Enable paid models in your NanoGPT settings.';
    }
    if (code === 'readonly_mode_blocked') {
      return 'Blocked in readonly mode: spend-capable API key requests are disabled.';
    }
    if (authKind === 'management_token') {
      return `Access denied: ${message}. Check that your NANOGPT_MANAGEMENT_TOKEN has the required read-only scope.`;
    }
    return `Access denied: ${message}`;
  }
  if (status === 408 || status === 499 || status === 504) {
    return `Request timed out or was aborted: ${message}`;
  }
  if (status === 429) {
    return `Rate limited: ${message}. Please wait and try again.`;
  }
  if (status >= 500) {
    return `Server error (${status}): ${message}. Please try again later.`;
  }
  if (status === 400) {
    return `Invalid request: ${message}`;
  }

  return `Error (${status}): ${message}`;
}
