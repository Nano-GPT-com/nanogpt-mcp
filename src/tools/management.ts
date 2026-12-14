/**
 * Read-only zero-spend Management API tools.
 *
 * Uses NANOGPT_MANAGEMENT_TOKEN (sk-nano-mgmt-...) against /api/management/v1/*.
 * These tools can never trigger inference, spend account balance, or mutate resources.
 */

import { z } from 'zod';
import { requestJson } from '../httpClient.js';
import { handleToolError, processRawResponse, buildContent, zodToJsonSchema } from '../toolUtils.js';

const baseInputSchema = z.object({
  include_raw: z.boolean().optional().default(false)
    .describe('Include the raw Management API response for debugging'),
});

const getApiKeyInputSchema = z.object({
  id: z.string().regex(/^[1-9][0-9]*$/, 'API key id must be a positive integer string')
    .describe('Numeric inference API key ID to inspect'),
  include_raw: z.boolean().optional().default(false)
    .describe('Include the raw Management API response for debugging'),
});

const recordOutputSchema = z.object({
  data: z.record(z.unknown()),
  raw: z.union([z.record(z.unknown()), z.string()]).optional(),
});

const listOutputSchema = z.object({
  data: z.array(z.record(z.unknown())),
  raw: z.union([z.record(z.unknown()), z.string()]).optional(),
});

const readOnlyManagementAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function summarizeApiKey(item: Record<string, unknown>): string {
  const id = typeof item.id === 'string' ? item.id : 'unknown';
  const name = typeof item.name === 'string' ? item.name : 'unnamed';
  const status = typeof item.status === 'string' ? item.status : 'unknown';
  const parts: string[] = [`#${id} "${name}" (${status})`];

  if (typeof item.zdr_policy === 'string') {
    parts.push(`zdr=${item.zdr_policy}`);
  }
  if (typeof item.daily_usd_limit === 'number') {
    parts.push(`daily_usd_limit=$${item.daily_usd_limit}`);
  }
  if (typeof item.allowed_models_mode === 'string' && item.allowed_models_mode !== 'all') {
    parts.push(`models=${item.allowed_models_mode}`);
  }
  if (typeof item.allowed_providers_mode === 'string' && item.allowed_providers_mode !== 'all') {
    parts.push(`providers=${item.allowed_providers_mode}`);
  }
  if (typeof item.pii_redaction_default === 'boolean') {
    parts.push(`pii=${item.pii_redaction_default}`);
  }
  if (typeof item.expires_at === 'string') {
    parts.push(`expires=${item.expires_at}`);
  }

  return `- ${parts.join(', ')}`;
}

// ============================================================================
// nanogpt_management_subscription_usage
// ============================================================================

export const managementSubscriptionUsage = {
  name: 'nanogpt_management_subscription_usage',
  description:
    'Read personal subscription quotas via the Management API (requires NANOGPT_MANAGEMENT_TOKEN with usage:read scope). Read-only and zero-spend; cannot run inference or modify account resources.',
  inputSchema: baseInputSchema,
  outputSchema: recordOutputSchema,
  inputJsonSchema: zodToJsonSchema(baseInputSchema),
  outputJsonSchema: zodToJsonSchema(recordOutputSchema),
  annotations: readOnlyManagementAnnotations,
  async handler(args: unknown) {
    try {
      const input = baseInputSchema.parse(args);

      const response = await requestJson<Record<string, unknown>>({
        method: 'GET',
        path: '/api/management/v1/subscription/usage',
        auth: 'management_token',
      });

      const snapshot = response.json && typeof response.json === 'object' ? response.json : {};
      const output: Record<string, unknown> = { data: snapshot };

      const { raw, resourceLink } = processRawResponse(
        { status: response.status, headers: response.headers, body: snapshot },
        input.include_raw
      );
      if (raw !== undefined) {
        output.raw = raw;
      }

      const state = typeof snapshot.state === 'string' ? snapshot.state : 'unknown';
      const active = typeof snapshot.active === 'boolean' ? snapshot.active : false;
      const period = snapshot.period && typeof snapshot.period === 'object'
        ? (snapshot.period as Record<string, unknown>)
        : {};
      const periodEnd = typeof period.currentPeriodEnd === 'string' ? period.currentPeriodEnd : 'none';

      const displayText = `Subscription state: ${state} (active: ${active}). Current period end: ${periodEnd}.`;

      return {
        content: buildContent(displayText, resourceLink),
        structuredContent: output,
      };
    } catch (err) {
      return handleToolError(err);
    }
  },
};

// ============================================================================
// nanogpt_management_list_api_keys
// ============================================================================

export const managementListApiKeys = {
  name: 'nanogpt_management_list_api_keys',
  description:
    'List inference API key metadata and policy restrictions (limits, ZDR, allowed models/providers/origins/IPs, PII redaction) via the Management API (requires NANOGPT_MANAGEMENT_TOKEN with api_keys:read scope). Never returns key secrets. Read-only and zero-spend.',
  inputSchema: baseInputSchema,
  outputSchema: listOutputSchema,
  inputJsonSchema: zodToJsonSchema(baseInputSchema),
  outputJsonSchema: zodToJsonSchema(listOutputSchema),
  annotations: readOnlyManagementAnnotations,
  async handler(args: unknown) {
    try {
      const input = baseInputSchema.parse(args);

      const response = await requestJson<{ data?: Record<string, unknown>[] }>({
        method: 'GET',
        path: '/api/management/v1/api-keys',
        auth: 'management_token',
      });

      const keys = Array.isArray(response.json?.data) ? response.json.data : [];
      const output: Record<string, unknown> = { data: keys };

      const { raw, resourceLink } = processRawResponse(
        { status: response.status, headers: response.headers, body: response.json },
        input.include_raw
      );
      if (raw !== undefined) {
        output.raw = raw;
      }

      const preview = keys.slice(0, 20).map((item) => summarizeApiKey(item)).join('\n');
      const displayText = keys.length > 0
        ? `Found ${keys.length} inference API key(s):\n${preview}`
        : 'Found 0 inference API keys.';

      return {
        content: buildContent(displayText, resourceLink),
        structuredContent: output,
      };
    } catch (err) {
      return handleToolError(err);
    }
  },
};

// ============================================================================
// nanogpt_management_get_api_key
// ============================================================================

export const managementGetApiKey = {
  name: 'nanogpt_management_get_api_key',
  description:
    'Read one inference API key\'s metadata and policy restrictions via the Management API (requires NANOGPT_MANAGEMENT_TOKEN with api_keys:read scope). Never returns key secrets. Read-only and zero-spend.',
  inputSchema: getApiKeyInputSchema,
  outputSchema: recordOutputSchema,
  inputJsonSchema: zodToJsonSchema(getApiKeyInputSchema),
  outputJsonSchema: zodToJsonSchema(recordOutputSchema),
  annotations: readOnlyManagementAnnotations,
  async handler(args: unknown) {
    try {
      const input = getApiKeyInputSchema.parse(args);

      const response = await requestJson<Record<string, unknown>>({
        method: 'GET',
        path: `/api/management/v1/api-keys/${encodeURIComponent(input.id)}`,
        auth: 'management_token',
      });

      const keyRecord = response.json && typeof response.json === 'object' ? response.json : {};
      const output: Record<string, unknown> = { data: keyRecord };

      const { raw, resourceLink } = processRawResponse(
        { status: response.status, headers: response.headers, body: keyRecord },
        input.include_raw
      );
      if (raw !== undefined) {
        output.raw = raw;
      }

      const displayText = `API key metadata:\n${summarizeApiKey(keyRecord)}`;

      return {
        content: buildContent(displayText, resourceLink),
        structuredContent: output,
      };
    } catch (err) {
      return handleToolError(err);
    }
  },
};

// ============================================================================
// nanogpt_management_list_model_presets
// ============================================================================

export const managementListModelPresets = {
  name: 'nanogpt_management_list_model_presets',
  description:
    'List API-managed model presets via the Management API (requires NANOGPT_MANAGEMENT_TOKEN with model_presets:read scope). Read-only and zero-spend.',
  inputSchema: baseInputSchema,
  outputSchema: listOutputSchema,
  inputJsonSchema: zodToJsonSchema(baseInputSchema),
  outputJsonSchema: zodToJsonSchema(listOutputSchema),
  annotations: readOnlyManagementAnnotations,
  async handler(args: unknown) {
    try {
      const input = baseInputSchema.parse(args);

      const response = await requestJson<{ data?: Record<string, unknown>[] }>({
        method: 'GET',
        path: '/api/management/v1/model-presets',
        auth: 'management_token',
      });

      const presets = Array.isArray(response.json?.data) ? response.json.data : [];
      const output: Record<string, unknown> = { data: presets };

      const { raw, resourceLink } = processRawResponse(
        { status: response.status, headers: response.headers, body: response.json },
        input.include_raw
      );
      if (raw !== undefined) {
        output.raw = raw;
      }

      const preview = presets.slice(0, 20).map((preset) => {
        const name = typeof preset.name === 'string' ? preset.name : 'unnamed';
        const model = typeof preset.model === 'string' ? preset.model : 'unknown';
        return `- ${name}: ${model}`;
      }).join('\n');

      const displayText = presets.length > 0
        ? `Found ${presets.length} model preset(s):\n${preview}`
        : 'Found 0 model presets.';

      return {
        content: buildContent(displayText, resourceLink),
        structuredContent: output,
      };
    } catch (err) {
      return handleToolError(err);
    }
  },
};
