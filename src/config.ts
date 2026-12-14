/**
 * Configuration management for NanoGPT MCP server
 *
 * All configuration is read from environment variables.
 * API keys and management tokens are never logged or exposed.
 */

import {
  KNOWN_TOOL_NAMES,
  resolveEnabledTools,
  type McpMode,
} from './securityPolicy.js';

export type { McpMode };
export type AuthMode = 'bearer' | 'x-api-key' | 'both';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export const MANAGEMENT_TOKEN_PREFIX = 'sk-nano-mgmt-';
const DEFAULT_BASE_URL = 'https://api.nano-gpt.com';
const DEFAULT_MANAGEMENT_BASE_URL = 'https://nano-gpt.com';
const PRINTABLE_ASCII_NO_WHITESPACE_RE = /^[\x21-\x7e]+$/;

export interface Config {
  baseUrl: string;
  managementBaseUrl: string;
  mode: McpMode;
  apiKey?: string;
  managementToken?: string;
  toolAllowlist?: string[];
  authMode: AuthMode;
  timeoutMs: number;
  maxRetries: number;
  defaultModel?: string;
  visionModel: string;
  logLevel: LogLevel;
  maxInlineJsonChars: number;
  maxResourceCacheItems: number;
  maxResourceBytes: number;
  scrapeMaxUrls: number;
}

let config: Config | null = null;

function parseHttpBaseUrl(rawValue: string, envVarName: string): string {
  const trimmed = rawValue.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${envVarName}: must be a valid http(s) URL`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${envVarName}: protocol must be http: or https:`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${envVarName}: credentials in URL are not allowed`);
  }

  return trimmed.replace(/\/+$/, '');
}

function parseMode(rawValue: string | undefined): McpMode {
  if (rawValue === undefined || rawValue === '') {
    return 'full';
  }
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'full' || normalized === 'readonly') {
    return normalized;
  }
  throw new Error(`Invalid NANOGPT_MCP_MODE: ${rawValue}. Must be: full or readonly`);
}

function parseToolAllowlist(rawValue: string | undefined): string[] | undefined {
  if (rawValue === undefined) {
    return undefined;
  }
  const items = rawValue
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (items.length === 0) {
    throw new Error(
      'NANOGPT_MCP_TOOLS cannot be empty when set. Omit it to use the default tools for the selected mode.'
    );
  }
  return Array.from(new Set(items));
}

function validateCredentialString(value: string, envVarName: string): string {
  if (!PRINTABLE_ASCII_NO_WHITESPACE_RE.test(value)) {
    throw new Error(
      `Invalid ${envVarName}: credential must contain only printable ASCII characters with no whitespace or control characters`
    );
  }
  return value;
}

/**
 * Validate and load configuration from environment variables.
 * Fails fast with clear error messages (never prints API keys or management tokens).
 */
export function loadConfig(): Config {
  const mode = parseMode(process.env.NANOGPT_MCP_MODE);

  const rawBaseUrl = process.env.NANOGPT_BASE_URL || DEFAULT_BASE_URL;
  const baseUrl = parseHttpBaseUrl(rawBaseUrl, 'NANOGPT_BASE_URL');

  const rawManagementBaseUrl = process.env.NANOGPT_MANAGEMENT_BASE_URL?.trim();
  const managementBaseUrl = rawManagementBaseUrl
    ? parseHttpBaseUrl(rawManagementBaseUrl, 'NANOGPT_MANAGEMENT_BASE_URL')
    : new URL(baseUrl).hostname === 'api.nano-gpt.com'
      ? DEFAULT_MANAGEMENT_BASE_URL
      : baseUrl;

  // Validate raw (untrimmed) management token if provided
  const rawManagementToken = process.env.NANOGPT_MANAGEMENT_TOKEN;
  let managementToken: string | undefined;
  if (rawManagementToken !== undefined && rawManagementToken !== '') {
    validateCredentialString(rawManagementToken, 'NANOGPT_MANAGEMENT_TOKEN');
    if (
      !rawManagementToken.startsWith(MANAGEMENT_TOKEN_PREFIX) ||
      rawManagementToken.length <= MANAGEMENT_TOKEN_PREFIX.length
    ) {
      throw new Error(
        `Invalid NANOGPT_MANAGEMENT_TOKEN: expected a non-empty NanoGPT management token starting with ${MANAGEMENT_TOKEN_PREFIX}`
      );
    }
    managementToken = rawManagementToken;
  }

  let apiKey: string | undefined;
  if (mode === 'readonly') {
    if (!managementToken) {
      throw new Error('Missing required environment variables: NANOGPT_MANAGEMENT_TOKEN');
    }
    // Never load or retain NANOGPT_API_KEY in readonly mode.
    apiKey = undefined;
  } else {
    const rawApiKey = process.env.NANOGPT_API_KEY;
    if (rawApiKey === undefined || rawApiKey === '') {
      throw new Error('Missing required environment variables: NANOGPT_API_KEY');
    }
    validateCredentialString(rawApiKey, 'NANOGPT_API_KEY');
    if (rawApiKey.startsWith(MANAGEMENT_TOKEN_PREFIX)) {
      throw new Error(
        'NANOGPT_API_KEY appears to be a management token (sk-nano-mgmt-...). Use NANOGPT_MANAGEMENT_TOKEN with NANOGPT_MCP_MODE=readonly instead.'
      );
    }
    apiKey = rawApiKey;
  }

  const toolAllowlist = parseToolAllowlist(process.env.NANOGPT_MCP_TOOLS);

  // Validate auth mode
  const authModeRaw = process.env.NANOGPT_AUTH_MODE || 'bearer';
  if (!['bearer', 'x-api-key', 'both'].includes(authModeRaw)) {
    throw new Error(`Invalid NANOGPT_AUTH_MODE: ${authModeRaw}. Must be: bearer, x-api-key, or both`);
  }
  const authMode = authModeRaw as AuthMode;

  // Validate log level
  const logLevelRaw = process.env.NANOGPT_LOG_LEVEL || 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(logLevelRaw)) {
    throw new Error(`Invalid NANOGPT_LOG_LEVEL: ${logLevelRaw}. Must be: debug, info, warn, or error`);
  }
  const logLevel = logLevelRaw as LogLevel;

  // Parse numeric values with defaults
  const timeoutMs = parseIntWithDefault(process.env.NANOGPT_TIMEOUT_MS, 120000);
  if (timeoutMs <= 0) {
    throw new Error(`NANOGPT_TIMEOUT_MS must be positive, got: ${timeoutMs}`);
  }

  const maxRetries = parseIntWithDefault(process.env.NANOGPT_MAX_RETRIES, 0);
  if (maxRetries < 0) {
    throw new Error(`NANOGPT_MAX_RETRIES must be non-negative, got: ${maxRetries}`);
  }

  const visionModelRaw = process.env.NANOGPT_VISION_MODEL;
  const visionModel =
    visionModelRaw && visionModelRaw.trim().length > 0 ? visionModelRaw.trim() : 'Qwen/Qwen3-VL-235B-A22B-Instruct';

  const maxInlineJsonChars = parseIntWithDefault(process.env.NANOGPT_MAX_INLINE_JSON_CHARS, 10000);
  if (maxInlineJsonChars <= 0) {
    throw new Error(`NANOGPT_MAX_INLINE_JSON_CHARS must be positive, got: ${maxInlineJsonChars}`);
  }

  const maxResourceCacheItems = parseIntWithDefault(process.env.NANOGPT_MAX_RESOURCE_CACHE_ITEMS, 100);
  if (maxResourceCacheItems <= 0) {
    throw new Error(`NANOGPT_MAX_RESOURCE_CACHE_ITEMS must be positive, got: ${maxResourceCacheItems}`);
  }

  const maxResourceBytes = parseIntWithDefault(process.env.NANOGPT_MAX_RESOURCE_BYTES, 10485760);
  if (maxResourceBytes <= 0) {
    throw new Error(`NANOGPT_MAX_RESOURCE_BYTES must be positive, got: ${maxResourceBytes}`);
  }

  const scrapeMaxUrls = parseIntWithDefault(process.env.NANOGPT_SCRAPE_MAX_URLS, 5);
  if (scrapeMaxUrls <= 0) {
    throw new Error(`NANOGPT_SCRAPE_MAX_URLS must be positive, got: ${scrapeMaxUrls}`);
  }

  const loaded: Config = {
    baseUrl,
    managementBaseUrl,
    mode,
    apiKey,
    managementToken,
    toolAllowlist,
    authMode,
    timeoutMs,
    maxRetries,
    defaultModel: process.env.NANOGPT_DEFAULT_MODEL,
    visionModel,
    logLevel,
    maxInlineJsonChars,
    maxResourceCacheItems,
    maxResourceBytes,
    scrapeMaxUrls,
  };

  // Fail closed on invalid or disallowed NANOGPT_MCP_TOOLS entries during config load.
  resolveEnabledTools(KNOWN_TOOL_NAMES, loaded);

  config = loaded;

  if (mode === 'readonly' && process.env.NANOGPT_API_KEY) {
    log('warn', 'Ignoring NANOGPT_API_KEY in readonly mode; spend-capable tools are disabled');
  }

  return config;
}

/**
 * Get the current configuration. Throws if not loaded.
 */
export function getConfig(): Config {
  if (!config) {
    throw new Error('Configuration not loaded. Call loadConfig() first.');
  }
  return config;
}

/**
 * Parse an integer with a default value
 */
function parseIntWithDefault(value: string | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

/**
 * Safe logging that never exposes API keys or management tokens
 */
export function log(level: LogLevel, message: string, data?: Record<string, unknown>): void {
  const cfg = config || { logLevel: 'info' as LogLevel };
  const levels: LogLevel[] = ['debug', 'info', 'warn', 'error'];
  const currentLevel = levels.indexOf(cfg.logLevel);
  const msgLevel = levels.indexOf(level);

  // Skip if message level is below configured level
  if (msgLevel < currentLevel) {
    return;
  }

  // Sanitize data to remove any potential API key or token leaks
  const sanitized = data ? sanitizeForLogging(data) : undefined;

  const timestamp = new Date().toISOString();
  const prefix = `[${timestamp}] [${level.toUpperCase()}]`;

  if (sanitized) {
    console.error(`${prefix} ${message}`, JSON.stringify(sanitized));
  } else {
    console.error(`${prefix} ${message}`);
  }
}

function sanitizeValueForLogging(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.includes(MANAGEMENT_TOKEN_PREFIX)) {
      return '[REDACTED]';
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueForLogging(item));
  }
  if (typeof value === 'object' && value !== null) {
    return sanitizeForLogging(value as Record<string, unknown>);
  }
  return value;
}

/**
 * Remove sensitive data from objects before logging
 */
function sanitizeForLogging(data: Record<string, unknown>): Record<string, unknown> {
  const sensitive = ['apiKey', 'api_key', 'authorization', 'x-api-key', 'password', 'secret', 'token'];
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(data)) {
    if (sensitive.some((s) => key.toLowerCase().includes(s.toLowerCase()))) {
      result[key] = '[REDACTED]';
    } else {
      result[key] = sanitizeValueForLogging(value);
    }
  }

  return result;
}
