/**
 * nanogpt_get_topup_link tool
 *
 * Strictly read-only, link-only helper that returns a canonical NanoGPT
 * browser URL for topping up account balance.
 *
 * Security invariants:
 * - Hardcoded canonical origin (https://nano-gpt.com) only; ignores all env base URLs.
 * - Zero HTTP calls, zero credentials/API keys/tokens in code, URL, or response.
 * - B-3878 safe: never emits ticker, method, currency, or any payment-creation query params.
 * - Fail closed on non-finite, non-positive, out-of-range, non-numeric, or unexpected inputs.
 * - Always includes a browser-account verification reminder.
 */

import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { buildContent, handleToolError, zodToJsonSchema } from '../toolUtils.js';

export const CANONICAL_TOPUP_ORIGIN = 'https://nano-gpt.com';
export const CANONICAL_BALANCE_URL = 'https://nano-gpt.com/balance';
export const CANONICAL_PAY_URL = 'https://nano-gpt.com/pay';
export const DEPOSIT_USD_MIN = 1;
export const DEPOSIT_USD_MAX = 5000;

export const BROWSER_ACCOUNT_VERIFICATION_REMINDER =
  'Before completing any top-up, verify that you are signed into the right NanoGPT account in your browser. '
  + 'This link is read-only and contains no API keys, credentials, or pre-created payment jobs.';

const CANONICAL_POSITIVE_DECIMAL_RE = /^[1-9]\d*(?:\.\d+)?$/;

// Input schema (strict so unexpected query/host override params fail closed)
export const inputSchema = z
  .object({
    amount: z
      .number()
      .finite()
      .min(DEPOSIT_USD_MIN)
      .max(DEPOSIT_USD_MAX)
      .optional()
      .describe(
        `Optional USD top-up amount (${DEPOSIT_USD_MIN} to ${DEPOSIT_USD_MAX}). `
          + 'Omit to link to https://nano-gpt.com/balance; provide a finite number to link to '
          + 'https://nano-gpt.com/pay?amount=<amount> with no payment-method or currency parameters.'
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

// JSON Schemas for MCP registration
export const inputJsonSchema = zodToJsonSchema(inputSchema);
export const outputJsonSchema = zodToJsonSchema(outputSchema);

// Tool metadata
export const name = 'nanogpt_get_topup_link';
export const description =
  'Get a canonical NanoGPT browser link to top up your account balance '
  + '(https://nano-gpt.com/balance by default, or https://nano-gpt.com/pay?amount=<USD> when an optional '
  + `amount from ${DEPOSIT_USD_MIN} to ${DEPOSIT_USD_MAX} USD is provided). `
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

/**
 * Validate optional USD amount and build the canonical top-up URL.
 * Fails closed on any non-finite, non-positive, non-numeric, or out-of-range amount.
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
      `Invalid amount: expected a finite USD number between ${DEPOSIT_USD_MIN} and ${DEPOSIT_USD_MAX}.`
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
      `Invalid amount format: expected a finite USD number between ${DEPOSIT_USD_MIN} and ${DEPOSIT_USD_MAX}.`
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
    const input = inputSchema.parse(args === undefined ? {} : args);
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

    return {
      content: buildContent(displayText),
      structuredContent: output,
    };
  } catch (err) {
    return handleToolError(err);
  }
}
