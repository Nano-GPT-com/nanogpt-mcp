#!/usr/bin/env node
/**
 * NanoGPT MCP Server
 *
 * An MCP server that provides access to NanoGPT's API capabilities:
 * - Chat completion
 * - Image generation
 * - Web search
 * - URL scraping
 * - Application scrapers
 * - X Research and Hunter data tools
 * - Embeddings, audio/music, video, image editing, AI QR, and AI detection
 * - YouTube transcription
 * - Model listing
 * - Feedback to the NanoGPT team
 * - Read-only zero-spend Management API inspection (readonly mode or management token)
 *
 * Uses stdio transport for communication with MCP clients.
 */

import { z } from 'zod';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, log, type Config } from './config.js';
import { read, clearCache } from './resources.js';
import { abortAllRequests, getActiveRequestCount } from './activeRequests.js';
import {
  fetchAgentCapabilitiesManifest,
  isToolEligibleInReadOnlyMode,
  reconcileSecurityPolicy,
  resolveEnabledTools,
  type ToolResolutionResult,
} from './securityPolicy.js';
import {
  applyUntrustedFramingToToolResult,
  untrustedContentMetadataSchema,
  UNTRUSTED_TOOL_DESCRIPTION_SUFFIX,
  type ToolResultLike,
} from './untrustedContent.js';
import {
  balance,
  topupLink,
  chat,
  imageGenerate,
  vision,
  webSearch,
  scrapeUrls,
  firecrawl,
  googleMaps,
  googleMapsReviews,
  reddit,
  facebookAds,
  facebookPosts,
  instagramProfile,
  instagramPosts,
  instagramReels,
  linkedinProfile,
  tiktok,
  hunter,
  xResearch,
  aiDetection,
  aiQr,
  audioTranscribe,
  embeddings,
  imageEdit,
  musicGenerate,
  textToSpeech,
  videoGenerate,
  model3dGenerate,
  youtubeTranscribe,
  listTextModels,
  listImageModels,
  listAudioModels,
  listVideoModels,
  list3dModels,
  sendFeedback,
  getFeedback,
  managementSubscriptionUsage,
  managementListApiKeys,
  managementGetApiKey,
  managementListModelPresets,
} from './tools/index.js';

const ALL_TOOLS = [
  balance,
  topupLink,
  chat,
  imageGenerate,
  vision,
  webSearch,
  scrapeUrls,
  firecrawl,
  googleMaps,
  googleMapsReviews,
  reddit,
  facebookAds,
  facebookPosts,
  instagramProfile,
  instagramPosts,
  instagramReels,
  linkedinProfile,
  tiktok,
  hunter,
  xResearch,
  aiDetection,
  aiQr,
  audioTranscribe,
  embeddings,
  imageEdit,
  musicGenerate,
  textToSpeech,
  videoGenerate,
  model3dGenerate,
  youtubeTranscribe,
  listTextModels,
  listImageModels,
  listAudioModels,
  listVideoModels,
  list3dModels,
  sendFeedback,
  getFeedback,
  managementSubscriptionUsage,
  managementListApiKeys,
  managementGetApiKey,
  managementListModelPresets,
] as const;

/**
 * Main entry point
 */
async function main() {
  // Load and validate configuration (fails closed on missing credentials or invalid allowlists)
  const config = loadConfig();
  log('info', 'NanoGPT MCP server starting', {
    mode: config.mode,
    baseUrl: config.baseUrl,
    managementBaseUrl: config.managementBaseUrl,
    hasAllowlist: Boolean(config.toolAllowlist),
    hasManagementToken: Boolean(config.managementToken),
  });

  // Setup graceful shutdown before network activity
  setupShutdown();

  // Fetch public /api/v1/agent-capabilities manifest with zero credentials and tighten-only policy
  const manifest = await fetchAgentCapabilitiesManifest(
    config.baseUrl,
    Math.min(config.timeoutMs, 3000)
  );
  const policyByTool = reconcileSecurityPolicy(manifest);
  const resolution = resolveEnabledTools(
    ALL_TOOLS.map((tool) => tool.name),
    config,
    policyByTool
  );

  // Create MCP server
  const server = new McpServer({
    name: 'nanogpt-mcp',
    version: '1.9.0',
  });

  // Register permitted tools with runtime policy and untrusted-content guards
  registerTools(server, config, resolution);

  // Register resource handlers
  registerResources(server);

  // Connect via stdio transport
  const transport = new StdioServerTransport();
  await server.connect(transport);

  log('info', 'NanoGPT MCP server connected and ready', {
    mode: config.mode,
    registeredTools: resolution.enabledTools.length,
    untrustedFramedTools: resolution.untrustedToolSet.size,
    capabilitiesSynced: Boolean(manifest),
  });
}

/**
 * Register permitted tools with the MCP server
 */
function registerTools(server: McpServer, config: Config, resolution: ToolResolutionResult) {
  let registeredCount = 0;

  for (const tool of ALL_TOOLS) {
    if (!resolution.enabledToolSet.has(tool.name)) {
      continue;
    }

    const isUntrusted = resolution.untrustedToolSet.has(tool.name);
    const rawOutputSchema = 'outputSchema' in tool ? tool.outputSchema : undefined;
    const outputSchema =
      isUntrusted && rawOutputSchema instanceof z.ZodObject
        ? rawOutputSchema.extend({
            untrusted_content: untrustedContentMetadataSchema.optional(),
          })
        : rawOutputSchema;

    const description = isUntrusted
      ? `${tool.description}${UNTRUSTED_TOOL_DESCRIPTION_SUFFIX}`
      : tool.description;

    const wrappedHandler = async (args: unknown) => {
      if (!resolution.enabledToolSet.has(tool.name)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Tool "${tool.name}" is disabled by server security policy.`
        );
      }

      if (config.mode === 'readonly' && !isToolEligibleInReadOnlyMode(resolution.policyByTool[tool.name])) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Tool "${tool.name}" is disabled in readonly mode.`
        );
      }

      if (isUntrusted) {
        try {
          const result = await tool.handler(args);
          if (result && typeof result === 'object') {
            const framed = applyUntrustedFramingToToolResult(tool.name, result as ToolResultLike);
            if (
              outputSchema instanceof z.ZodObject &&
              !framed.isError &&
              framed.structuredContent !== undefined
            ) {
              const validation = outputSchema.safeParse(framed.structuredContent);
              if (!validation.success) {
                const issues = validation.error.issues
                  .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
                  .join('; ');
                return applyUntrustedFramingToToolResult(tool.name, {
                  content: [{ type: 'text', text: `Structured output validation failed: ${issues}` }],
                  isError: true,
                });
              }
            }
            return framed;
          }
          return result;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return applyUntrustedFramingToToolResult(tool.name, {
            content: [{ type: 'text', text: message }],
            isError: true,
          });
        }
      }

      return await tool.handler(args);
    };

    server.registerTool(
      tool.name,
      {
        description,
        // MCP SDK v1.23+ accepts Zod schemas and converts to JSON Schema internally.
        // Note: CallToolRequestSchema (ZodRecord) strips raw JSON `__proto__` keys before
        // tool dispatch (preventing prototype pollution), and JSON.parse normalizes JSON
        // numeric literals before tool-level validation runs.
        inputSchema: tool.inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
        annotations: tool.annotations,
      },
      wrappedHandler as Parameters<typeof server.registerTool>[2]
    );
    registeredCount += 1;
  }

  log('info', `Registered ${registeredCount} tools`, {
    mode: config.mode,
    untrustedFramedTools: resolution.untrustedToolSet.size,
  });
}

/**
 * Register resource handlers for reading stored resources
 */
function registerResources(server: McpServer) {
  type Variables = Record<string, string | string[]>;

  // Resource template for raw JSON responses
  const rawTemplate = new ResourceTemplate('nanogpt://raw/{id}', { list: undefined });
  server.registerResource(
    'nanogpt-raw',
    rawTemplate,
    {
      description: 'Raw JSON response from NanoGPT API',
      mimeType: 'application/json',
    },
    async (uri: URL, _variables: Variables) => {
      const uriString = uri.toString();
      const result = read(uriString);

      if (!result || !result.text) {
        return {
          contents: [
            {
              uri: uriString,
              mimeType: 'text/plain',
              text: `Resource not found (may have been evicted): ${uriString}`,
            },
          ],
        };
      }

      return {
        contents: [
          {
            uri: uriString,
            mimeType: result.mimeType,
            text: result.text,
          },
        ],
      };
    }
  );

  // Resource template for stored images
  const imageTemplate = new ResourceTemplate('nanogpt://image/{id}', { list: undefined });
  server.registerResource(
    'nanogpt-image',
    imageTemplate,
    {
      description: 'Image generated by NanoGPT',
      mimeType: 'image/*',
    },
    async (uri: URL, _variables: Variables) => {
      const uriString = uri.toString();
      const result = read(uriString);

      if (!result || !result.blob) {
        return {
          contents: [
            {
              uri: uriString,
              mimeType: 'text/plain',
              text: `Resource not found (may have been evicted): ${uriString}`,
            },
          ],
        };
      }

      return {
        contents: [
          {
            uri: uriString,
            mimeType: result.mimeType,
            blob: result.blob,
          },
        ],
      };
    }
  );

  // Resource template for generated media (audio/video)
  const mediaTemplate = new ResourceTemplate('nanogpt://media/{id}', { list: undefined });
  server.registerResource(
    'nanogpt-media',
    mediaTemplate,
    {
      description: 'Media generated by NanoGPT',
      mimeType: 'application/octet-stream',
    },
    async (uri: URL, _variables: Variables) => {
      const uriString = uri.toString();
      const result = read(uriString);

      if (!result || !result.blob) {
        return {
          contents: [
            {
              uri: uriString,
              mimeType: 'text/plain',
              text: `Resource not found (may have been evicted): ${uriString}`,
            },
          ],
        };
      }

      return {
        contents: [
          {
            uri: uriString,
            mimeType: result.mimeType,
            blob: result.blob,
          },
        ],
      };
    }
  );

  log('info', 'Registered resource handlers for nanogpt://raw/*, nanogpt://image/*, and nanogpt://media/*');
}

/**
 * Setup graceful shutdown handlers
 */
function setupShutdown() {
  const shutdown = async (signal: string) => {
    const activeCount = getActiveRequestCount();
    log('info', `Received ${signal}, shutting down...`, { activeRequests: activeCount });

    // Abort all active HTTP requests
    abortAllRequests();

    // Clear resource cache
    clearCache();

    log('info', 'Shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Handle uncaught errors
  process.on('uncaughtException', (err) => {
    log('error', 'Uncaught exception', { error: err.message });
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    log('error', 'Unhandled rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    process.exit(1);
  });
}

// Run the server
main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
