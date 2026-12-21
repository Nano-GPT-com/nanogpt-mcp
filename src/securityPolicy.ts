/**
 * Security policy, read-only zero-spend mode rules, allowlist validation,
 * and fail-closed reconciliation with /api/v1/agent-capabilities.
 */

import { fetch as undiciFetch } from 'undici';
import { registerRequest, unregisterRequest } from './activeRequests.js';

export type McpMode = 'full' | 'readonly';
export type ToolAuthRequirement = 'public' | 'api_key' | 'management_token';

export interface ToolSecurityMetadata {
  readonly auth: ToolAuthRequirement;
  readonly readOnly: boolean;
  readonly spendCapable: boolean;
  readonly untrustedExternalContent: boolean;
}

export interface AgentCapabilityManifestItem {
  mcpTool?: unknown;
  auth?: unknown;
  readOnly?: unknown;
  spendCapable?: unknown;
  untrustedExternalContent?: unknown;
}

export interface AgentCapabilitiesManifest {
  object?: unknown;
  mcp?: {
    localStdio?: {
      untrustedContentTools?: unknown;
    };
  };
  capabilities?: unknown;
}

export interface PolicyConfigView {
  mode: McpMode;
  apiKey?: string;
  managementToken?: string;
  toolAllowlist?: string[];
}

export interface ToolResolutionResult {
  enabledTools: string[];
  enabledToolSet: ReadonlySet<string>;
  untrustedToolSet: ReadonlySet<string>;
  policyByTool: Readonly<Record<string, ToolSecurityMetadata>>;
}

/**
 * Canonical external-content tools declared in /api/v1/agent-capabilities.
 */
export const CANONICAL_UNTRUSTED_CONTENT_TOOLS: readonly string[] = [
  'nanogpt_web_search',
  'nanogpt_scrape_urls',
  'nanogpt_firecrawl',
  'nanogpt_reddit',
  'nanogpt_x_research',
  'nanogpt_youtube_transcribe',
];

/**
 * Built-in fail-closed security classification for every MCP tool in this server.
 *
 * Remote /api/v1/agent-capabilities reconciliation may only TIGHTEN this baseline
 * (marking additional tools spend-capable, non-read-only, API-key-bound, or untrusted),
 * never loosen it.
 */
export const BASELINE_TOOL_SECURITY_METADATA: Readonly<Record<string, ToolSecurityMetadata>> = {
  // Public zero-spend read-only model catalogs (5)
  nanogpt_list_text_models: {
    auth: 'public',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_list_image_models: {
    auth: 'public',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_list_audio_models: {
    auth: 'public',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_list_video_models: {
    auth: 'public',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_list_3d_models: {
    auth: 'public',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },

  // Public zero-spend read-only link helper (1) - canonical browser top-up URL only, zero API calls
  nanogpt_get_topup_link: {
    auth: 'public',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },

  // Read-only zero-spend Management API tools (4)
  nanogpt_management_subscription_usage: {
    auth: 'management_token',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_management_list_api_keys: {
    auth: 'management_token',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_management_get_api_key: {
    auth: 'management_token',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_management_list_model_presets: {
    auth: 'management_token',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },

  // Free inference-key account and feedback tools (3) - require NANOGPT_API_KEY, disabled in readonly mode
  nanogpt_get_balance: {
    auth: 'api_key',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_get_feedback: {
    auth: 'api_key',
    readOnly: true,
    spendCapable: false,
    untrustedExternalContent: false,
  },
  nanogpt_send_feedback: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: false,
    untrustedExternalContent: false,
  },

  // Spend-capable inference, generation, and analysis tools (12)
  nanogpt_chat: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_vision: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_image_generate: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_image_edit: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_ai_qr: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_video_generate: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_3d_generate: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_text_to_speech: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_music_generate: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_audio_transcribe: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_embeddings: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },
  nanogpt_ai_detection: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: false,
  },

  // Spend-capable untrusted external-content tools: canonical 6 from agent-capabilities
  nanogpt_web_search: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_scrape_urls: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_firecrawl: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_reddit: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_x_research: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_youtube_transcribe: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },

  // Additional spend-capable third-party scraper/enrichment tools (10)
  nanogpt_google_maps_scrape: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_google_maps_reviews_scrape: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_facebook_ads: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_facebook_posts_scrape: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_instagram_profile: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_instagram_posts_scrape: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_instagram_reels: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_linkedin_profile: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_tiktok_scrape: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
  nanogpt_hunter: {
    auth: 'api_key',
    readOnly: false,
    spendCapable: true,
    untrustedExternalContent: true,
  },
};

export const KNOWN_TOOL_NAMES: readonly string[] = Object.keys(BASELINE_TOOL_SECURITY_METADATA);

const MAX_MANIFEST_BYTES = 262_144; // 256 KiB

/**
 * Determine whether a tool is eligible in zero-spend readonly management-token mode.
 * Fails closed if metadata is missing.
 */
export function isToolEligibleInReadOnlyMode(meta: ToolSecurityMetadata | undefined): boolean {
  if (!meta) return false;
  return (
    meta.readOnly === true &&
    meta.spendCapable === false &&
    (meta.auth === 'public' || meta.auth === 'management_token')
  );
}

/**
 * Reconcile the built-in fail-closed security policy with a fetched
 * /api/v1/agent-capabilities manifest.
 *
 * Security invariant: reconciliation is strictly monotonic (tighten-only).
 * A remote manifest can mark additional tools as spend-capable, non-read-only,
 * API-key-bound, or untrustedExternalContent, but can NEVER weaken built-in restrictions.
 */
export function reconcileSecurityPolicy(
  manifest?: AgentCapabilitiesManifest | null
): Record<string, ToolSecurityMetadata> {
  const reconciled: Record<string, {
    auth: ToolAuthRequirement;
    readOnly: boolean;
    spendCapable: boolean;
    untrustedExternalContent: boolean;
  }> = {};

  for (const [name, meta] of Object.entries(BASELINE_TOOL_SECURITY_METADATA)) {
    reconciled[name] = { ...meta };
  }

  if (!manifest || typeof manifest !== 'object') {
    return reconciled;
  }

  if (manifest.object !== undefined && manifest.object !== 'agent_capabilities.manifest') {
    return reconciled;
  }

  const localUntrusted = manifest.mcp?.localStdio?.untrustedContentTools;
  if (Array.isArray(localUntrusted)) {
    for (const entry of localUntrusted) {
      if (typeof entry === 'string' && Object.prototype.hasOwnProperty.call(reconciled, entry)) {
        reconciled[entry].untrustedExternalContent = true;
      }
    }
  }

  if (Array.isArray(manifest.capabilities)) {
    for (const rawCap of manifest.capabilities) {
      if (!rawCap || typeof rawCap !== 'object') continue;
      const cap = rawCap as AgentCapabilityManifestItem;
      if (typeof cap.mcpTool !== 'string') continue;
      if (!Object.prototype.hasOwnProperty.call(reconciled, cap.mcpTool)) continue;

      const target = reconciled[cap.mcpTool];

      if (cap.untrustedExternalContent === true) {
        target.untrustedExternalContent = true;
      }

      if (cap.spendCapable === true) {
        target.spendCapable = true;
        target.readOnly = false;
      }

      if (cap.readOnly === false) {
        target.readOnly = false;
      }

      if (cap.auth === 'api_key' || cap.auth === 'api_key_or_session') {
        target.readOnly = false;
        // Preserve monotonicity: never convert management_token into api_key,
        // which could otherwise enable a disabled management tool in full mode.
        if (target.auth === 'public') {
          target.auth = 'api_key';
        }
      } else if (cap.auth === 'management_token' && target.auth === 'public') {
        target.auth = 'management_token';
      }
    }
  }

  return reconciled;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  controller: AbortController
): Promise<string | null> {
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        controller.abort();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

/**
 * Fetch the public /api/v1/agent-capabilities manifest with zero credentials
 * and bounded timeout/size. Returns null on any failure so callers fall back
 * cleanly to the built-in fail-closed policy.
 */
export async function fetchAgentCapabilitiesManifest(
  baseUrl: string,
  timeoutMs: number = 3000
): Promise<AgentCapabilitiesManifest | null> {
  const fetchImpl: typeof fetch = (globalThis.fetch ?? undiciFetch) as typeof fetch;
  let url: URL;
  try {
    url = new URL('/api/v1/agent-capabilities', baseUrl);
  } catch {
    return null;
  }

  const controller = new AbortController();
  const boundedTimeout = Math.max(250, Math.min(timeoutMs, 5000));
  const timeoutId = setTimeout(() => controller.abort(), boundedTimeout);
  registerRequest(controller);

  try {
    const response = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal: controller.signal,
    });

    if (response.status !== 200) {
      clearTimeout(timeoutId);
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
      clearTimeout(timeoutId);
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_MANIFEST_BYTES) {
        clearTimeout(timeoutId);
        await response.body?.cancel().catch(() => {});
        return null;
      }
    }

    const text = await readBoundedResponseText(response, MAX_MANIFEST_BYTES, controller);
    clearTimeout(timeoutId);

    if (text === null) {
      return null;
    }

    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    return parsed as AgentCapabilitiesManifest;
  } catch {
    clearTimeout(timeoutId);
    return null;
  } finally {
    unregisterRequest(controller);
  }
}

/**
 * Check whether a tool is permitted by mode and available credentials under the given policy.
 */
export function isToolPermittedByConfig(
  toolName: string,
  config: PolicyConfigView,
  policyByTool: Readonly<Record<string, ToolSecurityMetadata>>
): boolean {
  const meta = Object.prototype.hasOwnProperty.call(policyByTool, toolName)
    ? policyByTool[toolName]
    : undefined;
  if (!meta) return false;

  if (config.mode === 'readonly') {
    if (!isToolEligibleInReadOnlyMode(meta)) {
      return false;
    }
    if (meta.auth === 'management_token') {
      return Boolean(config.managementToken);
    }
    return meta.auth === 'public';
  }

  // Full mode
  if (meta.auth === 'public') return true;
  if (meta.auth === 'api_key') return Boolean(config.apiKey);
  if (meta.auth === 'management_token') return Boolean(config.managementToken);
  return false;
}

/**
 * Resolve the exact enabled tools and untrusted-content tool set.
 * Fails closed on unclassified tools, empty allowlists, unknown allowlist entries,
 * or allowlist entries disallowed in the active mode / credential configuration.
 */
export function resolveEnabledTools(
  allToolNames: readonly string[],
  config: PolicyConfigView,
  policyByTool: Readonly<Record<string, ToolSecurityMetadata>> = BASELINE_TOOL_SECURITY_METADATA
): ToolResolutionResult {
  const knownSet = new Set<string>(allToolNames);

  // Fail closed if any registered tool lacks an explicit security classification
  const unclassified = allToolNames.filter(
    (name) => !Object.prototype.hasOwnProperty.call(policyByTool, name)
  );
  if (unclassified.length > 0) {
    throw new Error(`Unclassified MCP tool(s) missing security policy: ${unclassified.join(', ')}`);
  }

  const modePermitted = new Set<string>();
  for (const name of allToolNames) {
    if (isToolPermittedByConfig(name, config, policyByTool)) {
      modePermitted.add(name);
    }
  }

  let enabledTools: string[];

  if (config.toolAllowlist !== undefined) {
    if (config.toolAllowlist.length === 0) {
      throw new Error(
        'NANOGPT_MCP_TOOLS cannot be empty when set. Omit it to use the default tools for the selected mode.'
      );
    }

    const unknownTools: string[] = [];
    const disallowedInMode: string[] = [];
    const missingManagementToken: string[] = [];

    for (const requested of config.toolAllowlist) {
      if (!knownSet.has(requested)) {
        unknownTools.push(requested);
        continue;
      }

      if (!modePermitted.has(requested)) {
        const meta = policyByTool[requested];
        if (meta?.auth === 'management_token' && !config.managementToken) {
          missingManagementToken.push(requested);
        } else {
          disallowedInMode.push(requested);
        }
      }
    }

    if (unknownTools.length > 0) {
      throw new Error(`Unknown tool(s) in NANOGPT_MCP_TOOLS: ${unknownTools.join(', ')}`);
    }

    if (missingManagementToken.length > 0) {
      throw new Error(
        `Tool(s) in NANOGPT_MCP_TOOLS require NANOGPT_MANAGEMENT_TOKEN: ${missingManagementToken.join(', ')}`
      );
    }

    if (disallowedInMode.length > 0) {
      throw new Error(
        `Tool(s) in NANOGPT_MCP_TOOLS are not allowed in ${config.mode} mode: ${disallowedInMode.join(', ')}`
      );
    }

    const allowSet = new Set<string>(config.toolAllowlist);
    enabledTools = allToolNames.filter((name) => allowSet.has(name));
  } else {
    enabledTools = allToolNames.filter((name) => modePermitted.has(name));
  }

  if (enabledTools.length === 0) {
    throw new Error(`No MCP tools enabled for mode "${config.mode}" after applying security policy.`);
  }

  const enabledToolSet = new Set<string>(enabledTools);
  const untrustedToolSet = new Set<string>();
  for (const name of enabledTools) {
    if (policyByTool[name]?.untrustedExternalContent) {
      untrustedToolSet.add(name);
    }
  }

  return {
    enabledTools,
    enabledToolSet,
    untrustedToolSet,
    policyByTool,
  };
}
