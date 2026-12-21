/**
 * nanogpt_get_topup_link tool
 *
 * Strictly read-only, link-only helper that returns a canonical NanoGPT
 * browser URL for topping up account balance.
 *
 * Security invariants:
 * - Hardcoded canonical origin (https://nano-gpt.com) only; ignores all env base URLs.
 * - Zero HTTP calls, zero credentials/API keys/tokens in code, URL, or response.
 * - Strictly isolated module graph: zero imports of httpClient, config, toolUtils, or resources.
 * - B-3878 safe: never emits ticker, method, currency, or any payment-creation query params.
 * - Fail closed on non-finite, non-positive, out-of-range, >2 decimal places, non-numeric,
 *   forbidden own keys (__proto__, constructor, prototype), or unexpected inputs.
 * - Always includes a browser-account verification reminder.
 *
 * Transport / direct-call validation contract:
 * - Direct handler calls require a plain (or null-prototype) object containing at most the
 *   enumerable data property `amount`; they fail closed on own `__proto__`, `constructor`,
 *   `prototype`, any extra enumerable/non-enumerable/symbol own keys, non-enumerable or accessor
 *   `amount` properties, non-plain objects, non-finite numbers, out-of-range values, and sub-cent
 *   amounts (>2 decimal places).
 * - Over MCP stdio JSON-RPC, `@modelcontextprotocol/sdk`'s `CallToolRequestSchema` (`ZodRecord`)
 *   strips raw JSON `__proto__` keys before tool dispatch (producing safe `/balance` with zero
 *   prototype pollution or unsafe URL), rejects `constructor`, and passes `prototype` to our strict
 *   schema (which rejects it). Standard `JSON.parse` normalizes JSON numeric literals (e.g. `10.00`
 *   -> `10`, `1e2` -> `100`) before handler dispatch, while any sub-cent decimal (>2 decimal places,
 *   e.g. `10.999` or `1.23456`) fails closed cleanly.
 */

import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';

export const CANONICAL_TOPUP_ORIGIN = 'https://nano-gpt.com';
export const CANONICAL_BALANCE_URL = 'https://nano-gpt.com/balance';
export const CANONICAL_PAY_URL = 'https://nano-gpt.com/pay';
export const DEPOSIT_USD_MIN = 1;
export const DEPOSIT_USD_MAX = 5000;

export const BROWSER_ACCOUNT_VERIFICATION_REMINDER =
  'Before completing any top-up, verify that you are signed into the right NanoGPT account in your browser. '
  + 'This link is read-only and contains no API keys, credentials, or pre-created payment jobs.';

// @nanogpt/mcp validates exact 0-2 decimal USD amounts ($1 to $5000) and emits exact
// canonical URLs without sub-cent digits; downstream /pay / usd/route.ts IEEE-754 cent
// conversion is handled server-side outside this read-only link builder.
const CANONICAL_POSITIVE_DECIMAL_RE = /^[1-9]\d*(?:\.\d{1,2})?$/;

const FORBIDDEN_OWN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_OWN_KEYS = new Set(['amount']);

export interface TopupTextContent {
  type: 'text';
  text: string;
}

export interface TopupJsonSchema {
  type?: string | string[];
  properties?: Record<string, TopupJsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
}

// Input schema (strict so unexpected query/host override params fail closed;
// intentionally avoids Zod .refine()/ZodEffects so JSON Schema converters stay compatible)
export const inputSchema = z
  .object({
    amount: z
      .number()
      .finite()
      .min(DEPOSIT_USD_MIN)
      .max(DEPOSIT_USD_MAX)
      .optional()
      .describe(
        `Optional USD top-up amount (${DEPOSIT_USD_MIN} to ${DEPOSIT_USD_MAX}, up to 2 decimal places). `
          + 'Omit to link to https://nano-gpt.com/balance; provide a finite number with up to 2 decimal places '
          + 'to link to https://nano-gpt.com/pay?amount=<amount> with no payment-method or currency parameters.'
      ),
  })
  .strict();

// Output schema
export const outputSchema = z.object({
  url: z.string(),
  route: z.enum(['balance', 'pay']),
  amount_usd: z.number().optional(),
  verification_reminder: z.string(),
});

// Pure static JSON Schemas for MCP registration (no toolUtils/httpClient/config imports)
export const inputJsonSchema: TopupJsonSchema = {
  type: 'object',
  properties: {
    amount: {
      type: 'number',
      minimum: DEPOSIT_USD_MIN,
      maximum: DEPOSIT_USD_MAX,
    },
  },
  additionalProperties: false,
};

export const outputJsonSchema: TopupJsonSchema = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    route: { type: 'string', enum: ['balance', 'pay'] },
    amount_usd: { type: 'number' },
    verification_reminder: { type: 'string' },
  },
  additionalProperties: false,
  required: ['url', 'route', 'verification_reminder'],
};

// Tool metadata
export const name = 'nanogpt_get_topup_link';
export const description =
  'Get a canonical NanoGPT browser link to top up your account balance '
  + '(https://nano-gpt.com/balance by default, or https://nano-gpt.com/pay?amount=<USD> when an optional '
  + `amount from ${DEPOSIT_USD_MIN} to ${DEPOSIT_USD_MAX} USD with up to 2 decimal places is provided). `
  + 'Strictly read-only and link-only: makes no API calls, creates no deposit jobs, includes no payment-method '
  + 'or currency query parameters, and embeds no credentials. Always remind the user to verify they are signed '
  + 'into the right NanoGPT account in their browser before completing any top-up.';

// Annotations (read-only, idempotent, non-destructive, closed-world)
export const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export interface TopupLinkResult {
  url: string;
  route: 'balance' | 'pay';
  amountUsd?: number;
}

function assertAllowedOwnKeys(args: unknown): void {
  if (args === undefined || args === null || typeof args !== 'object' || Array.isArray(args)) {
    return;
  }

  const proto = Object.getPrototypeOf(args);
  if (proto !== Object.prototype && proto !== null) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Validation error: Expected a plain object for nanogpt_get_topup_link parameters.'
    );
  }

  for (const key of Reflect.ownKeys(args)) {
    if (typeof key !== 'string' || FORBIDDEN_OWN_KEYS.has(key) || !ALLOWED_OWN_KEYS.has(key)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Validation error: Disallowed parameter key "${String(key)}".`
      );
    }

    const descriptor = Object.getOwnPropertyDescriptor(args, key);
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.prototype.hasOwnProperty.call(descriptor, 'value') ||
      typeof descriptor.get !== 'undefined' ||
      typeof descriptor.set !== 'undefined'
    ) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Validation error: Parameter key "${key}" must be an enumerable data property.`
      );
    }
  }
}

function handleTopupToolError(err: unknown): never {
  if (err instanceof McpError) {
    throw err;
  }

  if (err instanceof z.ZodError) {
    const messages = err.errors.map((e) => `${e.path.join('.')}: ${e.message}`);
    throw new McpError(ErrorCode.InvalidParams, `Validation error: ${messages.join(', ')}`);
  }

  if (err instanceof Error) {
    throw new McpError(ErrorCode.InternalError, err.message);
  }

  throw new McpError(ErrorCode.InternalError, 'Unknown error occurred');
}

/**
 * Validate optional USD amount and build the canonical top-up URL.
 * Fails closed on any non-finite, non-positive, non-numeric, out-of-range, or >2 decimal places amount.
 */
export function buildTopupLink(amount?: unknown): TopupLinkResult {
  if (amount === undefined) {
    return {
      url: CANONICAL_BALANCE_URL,
      route: 'balance',
    };
  }

  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid amount: expected a finite USD number between ${DEPOSIT_USD_MIN} and ${DEPOSIT_USD_MAX} with up to 2 decimal places.`
    );
  }

  if (amount < DEPOSIT_USD_MIN || amount > DEPOSIT_USD_MAX) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid amount: must be between ${DEPOSIT_USD_MIN} and ${DEPOSIT_USD_MAX} USD.`
    );
  }

  const amountStr = String(amount);
  if (!CANONICAL_POSITIVE_DECIMAL_RE.test(amountStr)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid amount format: expected a finite USD number between ${DEPOSIT_USD_MIN} and ${DEPOSIT_USD_MAX} with up to 2 decimal places.`
    );
  }

  const url = new URL('/pay', CANONICAL_TOPUP_ORIGIN);
  url.searchParams.set('amount', amountStr);

  // Defense-in-depth invariant check: canonical host, /pay path, and ONLY the amount query param
  const paramKeys = Array.from(url.searchParams.keys());
  if (
    url.origin !== CANONICAL_TOPUP_ORIGIN ||
    url.pathname !== '/pay' ||
    paramKeys.length !== 1 ||
    paramKeys[0] !== 'amount'
  ) {
    throw new McpError(ErrorCode.InternalError, 'Failed to construct canonical NanoGPT top-up URL.');
  }

  return {
    url: url.toString(),
    route: 'pay',
    amountUsd: amount,
  };
}

/**
 * Handler for nanogpt_get_topup_link
 */
export async function handler(args: unknown = {}) {
  try {
    const normalizedArgs = args === undefined ? {} : args;
    assertAllowedOwnKeys(normalizedArgs);
    const input = inputSchema.parse(normalizedArgs);
    const link = buildTopupLink(input.amount);

    const output: Record<string, unknown> = {
      url: link.url,
      route: link.route,
      verification_reminder: BROWSER_ACCOUNT_VERIFICATION_REMINDER,
    };
    if (link.amountUsd !== undefined) {
      output.amount_usd = link.amountUsd;
    }

    const header =
      link.amountUsd !== undefined
        ? `NanoGPT top-up link ($${link.amountUsd} USD): ${link.url}`
        : `NanoGPT top-up link: ${link.url}`;
    const displayText = `${header}\n\n${BROWSER_ACCOUNT_VERIFICATION_REMINDER}`;
    const content: TopupTextContent[] = [{ type: 'text', text: displayText }];

    return {
      content,
      structuredContent: output,
    };
  } catch (err) {
    return handleTopupToolError(err);
  }
}
