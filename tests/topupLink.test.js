/**
 * Unit and end-to-end tests for nanogpt_get_topup_link (B-6766 / Desk #67179)
 *
 * Verifies:
 * - Default (no amount) returns https://nano-gpt.com/balance + browser-account verification reminder
 * - Valid USD amounts (1..5000) return https://nano-gpt.com/pay?amount=<validatedAmount>
 *   with ZERO payment-creation params (no ticker, method, currency, etc. - B-3878 safety)
 * - Boundary, non-finite, negative, zero, >5000, non-numeric, injection strings, and extra params fail closed
 * - Zero credentials, API keys, management tokens, custom host/baseUrl overrides, or HTTP calls
 * - Read-only, idempotent, non-destructive MCP tool annotations and readonly-mode compatibility
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import http from 'node:http';

import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import * as topupLink from '../dist/tools/topupLink.js';
import { zodToJsonSchema } from '../dist/toolUtils.js';
import { BASELINE_TOOL_SECURITY_METADATA, isToolEligibleInReadOnlyMode } from '../dist/securityPolicy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = join(__dirname, '..');
const MCP_SERVER_PATH = join(REPO_ROOT, 'dist', 'index.js');
const TOPUP_DIST_PATH = join(REPO_ROOT, 'dist', 'tools', 'topupLink.js');
const TOPUP_SRC_PATH = join(REPO_ROOT, 'src', 'tools', 'topupLink.ts');

/**
 * Recursively collect all ESM import/export specifiers reachable from a local module.
 */
function collectTransitiveImports(entryFile) {
  const visitedFiles = new Set();
  const discoveredSpecifiers = [];
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

  function visit(filePath) {
    const absPath = resolve(filePath);
    if (visitedFiles.has(absPath)) return;
    visitedFiles.add(absPath);

    const source = readFileSync(absPath, 'utf8');
    for (const match of source.matchAll(importRe)) {
      const specifier = match[1] || match[2];
      if (!specifier) continue;
      discoveredSpecifiers.push({ from: absPath, specifier });
      if (specifier.startsWith('.')) {
        let target = resolve(dirname(absPath), specifier);
        if (!existsSync(target) && target.endsWith('.js')) {
          const tsCandidate = target.slice(0, -3) + '.ts';
          if (existsSync(tsCandidate)) {
            target = tsCandidate;
          }
        }
        visit(target);
      }
    }
  }

  visit(entryFile);
  return { visitedFiles: Array.from(visitedFiles), discoveredSpecifiers };
}

const FORBIDDEN_QUERY_PARAMS = ['ticker', 'method', 'currency', 'token', 'key', 'api_key', 'redirect', 'host', 'baseUrl'];
const SECRET_API_KEY = 'sk-nano-secret-api-key-must-never-leak-987654321';
const SECRET_MGMT_TOKEN = 'sk-nano-mgmt-secret-token-must-never-leak-123456789';

class TopupStdioClient {
  constructor(env) {
    this.env = env;
    this.process = null;
    this.pending = new Map();
    this.requestId = 0;
    this.buffer = '';
    this.stderrChunks = [];
  }

  async start(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.stop();
          reject(new Error(`Server timed out starting. stderr=${this.stderrChunks.join('')}`));
        }
      }, timeoutMs);

      const childEnv = { ...process.env };
      delete childEnv.NANOGPT_API_KEY;
      delete childEnv.NANOGPT_MANAGEMENT_TOKEN;
      delete childEnv.NANOGPT_MCP_MODE;
      delete childEnv.NANOGPT_MCP_TOOLS;
      delete childEnv.NANOGPT_BASE_URL;
      delete childEnv.NANOGPT_MANAGEMENT_BASE_URL;

      for (const [key, value] of Object.entries(this.env)) {
        if (value === undefined) delete childEnv[key];
        else childEnv[key] = value;
      }

      this.process = spawn(process.execPath, [MCP_SERVER_PATH], {
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      this.process.stdout.on('data', (chunk) => {
        this.buffer += chunk.toString('utf8');
        const lines = this.buffer.split('\n');
        this.buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && this.pending.has(msg.id)) {
              const fn = this.pending.get(msg.id);
              this.pending.delete(msg.id);
              fn(msg);
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      });

      this.process.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        this.stderrChunks.push(text);
        if (text.includes('connected and ready') && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });

      this.process.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      this.process.on('exit', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Server exited early with code ${code}: ${this.stderrChunks.join('')}`));
        }
      });
    });
  }

  send(method, params) {
    const id = ++this.requestId;
    const msg = { jsonrpc: '2.0', method, id };
    if (params !== undefined) msg.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Request ${method} timed out`));
        }
      }, 15000);
      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      this.process.stdin.write(JSON.stringify(msg) + '\n');
    });
  }

  async initialize() {
    const resp = await this.send('initialize', {
      protocolVersion: '2024-10-07',
      capabilities: {},
      clientInfo: { name: 'topup-link-test', version: '1.0.0' },
    });
    this.process.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return resp;
  }

  listTools() {
    return this.send('tools/list');
  }

  sendRaw(id, rawJsonLine) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Raw request ${id} timed out`));
        }
      }, 15000);
      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      this.process.stdin.write(rawJsonLine + '\n');
    });
  }

  callToolRaw(name, rawArgsJson) {
    const id = ++this.requestId;
    const rawLine = `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":${JSON.stringify(name)},"arguments":${rawArgsJson}}}`;
    return this.sendRaw(id, rawLine);
  }

  callTool(name, args = {}) {
    return this.send('tools/call', { name, arguments: args });
  }

  async stop() {
    if (this.process) {
      const proc = this.process;
      this.process = null;
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
      proc.kill();
    }
  }
}

describe('nanogpt_get_topup_link unit tests', () => {
  test('declares read-only, idempotent, non-destructive annotations and public zero-spend policy', () => {
    assert.equal(topupLink.name, 'nanogpt_get_topup_link');
    assert.equal(topupLink.DEPOSIT_USD_MIN, 1);
    assert.equal(topupLink.DEPOSIT_USD_MAX, 5000);
    assert.deepEqual(topupLink.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const policy = BASELINE_TOOL_SECURITY_METADATA.nanogpt_get_topup_link;
    assert.deepEqual(policy, {
      auth: 'public',
      readOnly: true,
      spendCapable: false,
      untrustedExternalContent: false,
    });
    assert.equal(isToolEligibleInReadOnlyMode(policy), true);

    // Schema descriptions clearly state up to 2 decimal places and inputSchema avoids ZodEffects
    assert.match(topupLink.description, /up to 2 decimal places/i);
    assert.match(topupLink.inputSchema.shape.amount.description || '', /up to 2 decimal places/i);
    assert.deepEqual(topupLink.inputJsonSchema, zodToJsonSchema(topupLink.inputSchema));
    assert.deepEqual(topupLink.outputJsonSchema, zodToJsonSchema(topupLink.outputSchema));
  });

  test('module graph is strictly isolated from httpClient and config (including transitively)', () => {
    const forbiddenPattern = /(?:^|\/)(?:httpClient|config|toolUtils|resources)(?:\.[jt]s)?$|^undici$|^node:https?$/;

    for (const entryPath of [TOPUP_DIST_PATH, TOPUP_SRC_PATH]) {
      const { visitedFiles, discoveredSpecifiers } = collectTransitiveImports(entryPath);
      assert.equal(visitedFiles.length, 1, `${entryPath} must have zero local relative module dependencies`);

      for (const { from, specifier } of discoveredSpecifiers) {
        assert.equal(
          forbiddenPattern.test(specifier),
          false,
          `Forbidden dependency "${specifier}" imported from ${from}`
        );
        assert.equal(
          specifier.startsWith('.'),
          false,
          `Unexpected relative import "${specifier}" in isolated topupLink module ${from}`
        );
      }
    }
  });

  test('default (no amount) returns canonical https://nano-gpt.com/balance and browser-account reminder', async () => {
    for (const args of [undefined, {}]) {
      const result = await topupLink.handler(args);
      assert.equal(result.structuredContent.url, 'https://nano-gpt.com/balance');
      assert.equal(result.structuredContent.route, 'balance');
      assert.equal(result.structuredContent.amount_usd, undefined);
      assert.equal(
        result.structuredContent.verification_reminder,
        topupLink.BROWSER_ACCOUNT_VERIFICATION_REMINDER
      );

      const parsedUrl = new URL(result.structuredContent.url);
      assert.equal(parsedUrl.origin, 'https://nano-gpt.com');
      assert.equal(parsedUrl.pathname, '/balance');
      assert.equal(parsedUrl.search, '');
      assert.equal(parsedUrl.hash, '');

      const text = result.content[0]?.text || '';
      assert.ok(text.includes('https://nano-gpt.com/balance'));
      assert.match(text, /verify.*signed into the right NanoGPT account in your browser/i);
    }
  });

  test('valid amounts (1, 1.01, 25, 100.5, 100.25, 4999.99, 5000) return canonical /pay?amount=... with zero B-3878 params', async () => {
    const validCases = [
      { amount: 1, expectedUrl: 'https://nano-gpt.com/pay?amount=1' },
      { amount: 1.01, expectedUrl: 'https://nano-gpt.com/pay?amount=1.01' },
      { amount: 25, expectedUrl: 'https://nano-gpt.com/pay?amount=25' },
      { amount: 100.5, expectedUrl: 'https://nano-gpt.com/pay?amount=100.5' },
      { amount: 100.25, expectedUrl: 'https://nano-gpt.com/pay?amount=100.25' },
      { amount: 4999.99, expectedUrl: 'https://nano-gpt.com/pay?amount=4999.99' },
      { amount: 5000, expectedUrl: 'https://nano-gpt.com/pay?amount=5000' },
    ];

    for (const tc of validCases) {
      const result = await topupLink.handler({ amount: tc.amount });
      assert.equal(result.structuredContent.url, tc.expectedUrl);
      assert.equal(result.structuredContent.route, 'pay');
      assert.equal(result.structuredContent.amount_usd, tc.amount);
      assert.match(
        result.structuredContent.verification_reminder,
        /verify.*signed into the right NanoGPT account in your browser/i
      );

      const parsedUrl = new URL(result.structuredContent.url);
      assert.equal(parsedUrl.origin, 'https://nano-gpt.com');
      assert.equal(parsedUrl.pathname, '/pay');
      assert.deepEqual(Array.from(parsedUrl.searchParams.keys()), ['amount']);
      assert.equal(parsedUrl.searchParams.get('amount'), String(tc.amount));
      assert.equal(parsedUrl.hash, '');

      for (const forbidden of FORBIDDEN_QUERY_PARAMS) {
        assert.equal(parsedUrl.searchParams.has(forbidden), false, `Must never include ${forbidden}`);
      }

      const text = result.content[0]?.text || '';
      assert.ok(text.includes(tc.expectedUrl));
      assert.match(text, /verify.*signed into the right NanoGPT account in your browser/i);
    }
  });

  test('boundary, sub-cent (>2 decimals), non-finite, negative, non-numeric, and injection amount values fail closed cleanly', async () => {
    const invalidAmounts = [
      0,
      -0,
      0.5,
      0.99,
      -1,
      -10,
      10.999,
      1.0000000001,
      1.23456,
      1e-7,
      4999.999,
      5000.01,
      5001,
      1e9,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '25',
      '25&ticker=XNO',
      '25&method=stripe',
      '25&currency=USD',
      'https://evil.example/pay?amount=25',
      '25#fragment',
      '25\r\nX-Injected: 1',
      '',
      null,
      true,
      false,
      {},
      [25],
    ];

    for (const badAmount of invalidAmounts) {
      assert.throws(
        () => topupLink.buildTopupLink(badAmount),
        /Invalid amount/i,
        `buildTopupLink should reject ${String(badAmount)}`
      );

      await assert.rejects(
        () => topupLink.handler({ amount: badAmount }),
        (err) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Validation error|Invalid amount/i);
          return true;
        },
        `handler should fail closed on amount=${String(badAmount)}`
      );
    }

    // Explicitly verify sub-cent rejection explains the 2-decimal-place USD cents rule
    assert.throws(
      () => topupLink.buildTopupLink(10.999),
      /up to 2 decimal places/i
    );
  });

  test('disallowed extra parameters, non-enumerable/accessor keys, non-plain objects, and own __proto__/constructor/prototype keys fail closed directly with no URL emitted', async () => {
    const disallowedPayloads = [
      { amount: 25, ticker: 'XNO' },
      { amount: 25, method: 'stripe' },
      { amount: 25, currency: 'USD' },
      { baseUrl: 'https://evil.example' },
      { host: 'evil.example' },
      { redirect: 'https://evil.example' },
      { amount: 25, extra: 'unexpected' },
      JSON.parse('{"__proto__":{"polluted":true}}'),
      JSON.parse('{"amount":25,"__proto__":{"polluted":true}}'),
      JSON.parse('{"constructor":{"prototype":{"polluted":true}}}'),
      JSON.parse('{"prototype":{"polluted":true}}'),
      Object.defineProperty({}, Symbol('extra'), { value: 1, enumerable: true }),
      Object.defineProperty({}, Symbol('extra'), { value: 1, enumerable: false }),
      Object.defineProperty({ amount: 1 }, Symbol('method'), { value: 'stripe', enumerable: false }),
      Object.defineProperty({ amount: 1 }, 'method', { value: 'stripe' }),
      Object.defineProperty({}, 'method', { value: 'stripe' }),
      Object.defineProperty({ amount: 25 }, 'ticker', { value: 'XNO', enumerable: false }),
      Object.defineProperty({}, 'currency', { value: 'USD', enumerable: false }),
      Object.defineProperty({ amount: 10 }, 'baseUrl', { value: 'https://evil.example', enumerable: false }),
      Object.defineProperty({ amount: 1 }, '__proto__', { value: { polluted: true }, enumerable: false }),
      Object.defineProperty({ amount: 1 }, 'constructor', { value: {}, enumerable: false }),
      Object.defineProperty({ amount: 1 }, 'prototype', { value: {}, enumerable: false }),
      Object.defineProperty({}, 'amount', { value: 25, enumerable: false }),
      Object.defineProperty({}, 'amount', { get() { return 25; }, enumerable: true }),
      Object.defineProperty({}, 'amount', { set() {}, enumerable: true }),
      Object.defineProperty({}, 'amount', { get: undefined, set: undefined, enumerable: true }),
      Object.create({ amount: 25 }),
      Object.create({ method: 'stripe' }),
      new Date(),
    ];

    for (const payload of disallowedPayloads) {
      await assert.rejects(
        () => topupLink.handler(payload),
        (err) => {
          assert.ok(err instanceof McpError, 'Direct handler rejection must be an McpError');
          assert.equal(err.code, ErrorCode.InvalidParams);
          assert.match(err.message, /Validation error/i);
          assert.equal(err.message.includes('https://nano-gpt.com'), false, 'Error must not emit a URL');
          assert.equal(err.message.includes('/pay'), false, 'Error must not emit /pay');
          assert.equal(err.message.includes('/balance'), false, 'Error must not emit /balance');
          return true;
        },
        `handler must reject unexpected/forbidden/non-enumerable params`
      );
    }

    // Null-prototype plain objects with valid own enumerable data keys still succeed
    const nullProtoEmpty = await topupLink.handler(Object.create(null));
    assert.equal(nullProtoEmpty.structuredContent.url, 'https://nano-gpt.com/balance');
    const nullProtoAmount = await topupLink.handler(Object.assign(Object.create(null), { amount: 25 }));
    assert.equal(nullProtoAmount.structuredContent.url, 'https://nano-gpt.com/pay?amount=25');

    assert.equal(({}).polluted, undefined, 'Direct handler must never pollute Object.prototype');
  });
});

describe('nanogpt_get_topup_link end-to-end MCP stdio isolation tests', () => {
  let mockServer;
  let mockBaseUrl;
  const httpRequests = [];

  before(async () => {
    mockServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      httpRequests.push({ method: req.method, path: url.pathname });
      res.setHeader('content-type', 'application/json');
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => mockServer.close(resolve));
  });

  test('ignores custom base URLs, leaks zero credentials, makes zero HTTP calls, and fails closed over stdio', async () => {
    httpRequests.length = 0;
    const client = new TopupStdioClient({
      NANOGPT_BASE_URL: mockBaseUrl,
      NANOGPT_MANAGEMENT_BASE_URL: mockBaseUrl,
      NANOGPT_API_KEY: SECRET_API_KEY,
      NANOGPT_MANAGEMENT_TOKEN: SECRET_MGMT_TOKEN,
      NANOGPT_MCP_TOOLS: 'nanogpt_get_topup_link',
    });

    try {
      await client.start();
      await client.initialize();

      const listResp = await client.listTools();
      assert.equal(listResp.result.tools.length, 1);
      const toolDef = listResp.result.tools[0];
      assert.equal(toolDef.name, 'nanogpt_get_topup_link');
      assert.equal(toolDef.annotations?.readOnlyHint, true);
      assert.equal(toolDef.annotations?.destructiveHint, false);
      assert.equal(toolDef.annotations?.idempotentHint, true);
      assert.equal(toolDef.annotations?.openWorldHint, false);

      const reqCountBeforeCalls = httpRequests.length;

      // Default call (no amount)
      const defaultResp = await client.callTool('nanogpt_get_topup_link', {});
      assert.equal(defaultResp.error, undefined);
      assert.equal(defaultResp.result.isError, undefined);
      assert.equal(defaultResp.result.structuredContent.url, 'https://nano-gpt.com/balance');
      assert.equal(defaultResp.result.structuredContent.route, 'balance');

      // Valid amount call
      const payResp = await client.callTool('nanogpt_get_topup_link', { amount: 100.5 });
      assert.equal(payResp.error, undefined);
      assert.equal(payResp.result.isError, undefined);
      assert.equal(payResp.result.structuredContent.url, 'https://nano-gpt.com/pay?amount=100.5');
      assert.equal(payResp.result.structuredContent.route, 'pay');
      assert.equal(payResp.result.structuredContent.amount_usd, 100.5);

      // Verify zero credential / custom host / payment-param leakage in serialized responses
      for (const resp of [defaultResp, payResp]) {
        const serialized = JSON.stringify(resp);
        assert.equal(serialized.includes(SECRET_API_KEY), false, 'Must never leak NANOGPT_API_KEY');
        assert.equal(serialized.includes(SECRET_MGMT_TOKEN), false, 'Must never leak NANOGPT_MANAGEMENT_TOKEN');
        assert.equal(serialized.includes('127.0.0.1'), false, 'Must never use custom NANOGPT_BASE_URL host');
        assert.equal(serialized.includes('ticker='), false, 'Must never emit ticker query param');
        assert.equal(serialized.includes('method='), false, 'Must never emit method query param');
        assert.equal(serialized.includes('currency='), false, 'Must never emit currency query param');
        assert.match(serialized, /verify.*signed into the right NanoGPT account in your browser/i);
      }

      // Invalid / sub-cent / injection inputs over MCP JSON-RPC fail closed cleanly
      const invalidRpcArgs = [
        { amount: 0 },
        { amount: -10 },
        { amount: 10.999 },
        { amount: 1.0000000001 },
        { amount: 1.23456 },
        { amount: 1e-7 },
        { amount: 4999.999 },
        { amount: 5000.01 },
        { amount: '25&ticker=XNO' },
        { amount: 25, ticker: 'XNO' },
        { amount: 25, method: 'stripe' },
        { baseUrl: 'https://evil.example' },
      ];
      for (const badArgs of invalidRpcArgs) {
        const errResp = await client.callTool('nanogpt_get_topup_link', badArgs);
        assert.ok(
          errResp.error || errResp.result?.isError,
          `MCP server must reject invalid args ${JSON.stringify(badArgs)}`
        );
        assert.equal(
          JSON.stringify(errResp).includes('https://nano-gpt.com'),
          false,
          `Error response must never emit a URL for ${JSON.stringify(badArgs)}`
        );
      }

      // Explicitly verify MCP stdio behavior for raw JSON __proto__, constructor, prototype,
      // and JSON numeric parsing normalization vs sub-cent rejection:
      // 1) Raw JSON `__proto__`: MCP SDK CallToolRequestSchema (ZodRecord) strips `__proto__`
      //    before tool dispatch, yielding safe canonical `/balance` with zero prototype pollution.
      const rawProtoResp = await client.callToolRaw(
        'nanogpt_get_topup_link',
        '{"__proto__":{"polluted":true}}'
      );
      assert.equal(rawProtoResp.error, undefined);
      assert.equal(rawProtoResp.result.isError, undefined);
      assert.equal(rawProtoResp.result.structuredContent.url, 'https://nano-gpt.com/balance');
      assert.equal(rawProtoResp.result.structuredContent.route, 'balance');
      assert.equal(JSON.stringify(rawProtoResp).includes('polluted'), false);
      assert.equal(({}).polluted, undefined);

      // 2) Raw JSON `constructor` and `prototype` keys fail closed over MCP stdio
      for (const rawForbiddenArgs of [
        '{"constructor":{"prototype":{"polluted":true}}}',
        '{"prototype":{"polluted":true}}',
      ]) {
        const forbiddenResp = await client.callToolRaw('nanogpt_get_topup_link', rawForbiddenArgs);
        assert.ok(
          forbiddenResp.error || forbiddenResp.result?.isError,
          `MCP stdio must reject raw forbidden key payload ${rawForbiddenArgs}`
        );
      }

      // 3) JSON numeric literals (10.00, 1e2) normalize during JSON.parse before handler dispatch,
      //    while sub-cent raw JSON decimals (10.999, 1.23456) fail closed over MCP stdio.
      const normalizedTenResp = await client.callToolRaw('nanogpt_get_topup_link', '{"amount":10.00}');
      assert.equal(normalizedTenResp.error, undefined);
      assert.equal(normalizedTenResp.result.structuredContent.url, 'https://nano-gpt.com/pay?amount=10');

      const normalizedSciResp = await client.callToolRaw('nanogpt_get_topup_link', '{"amount":1e2}');
      assert.equal(normalizedSciResp.error, undefined);
      assert.equal(normalizedSciResp.result.structuredContent.url, 'https://nano-gpt.com/pay?amount=100');

      for (const rawSubCentArgs of ['{"amount":10.999}', '{"amount":1.23456}']) {
        const subCentResp = await client.callToolRaw('nanogpt_get_topup_link', rawSubCentArgs);
        assert.ok(
          subCentResp.error || subCentResp.result?.isError,
          `MCP stdio must reject sub-cent raw JSON payload ${rawSubCentArgs}`
        );
      }

      // Strictly zero HTTP requests triggered by any nanogpt_get_topup_link calls
      assert.equal(
        httpRequests.length,
        reqCountBeforeCalls,
        'nanogpt_get_topup_link must never issue any HTTP requests'
      );
    } finally {
      await client.stop();
    }
  });

  test('works in readonly mode with allowlist and zero HTTP calls', async () => {
    httpRequests.length = 0;
    const client = new TopupStdioClient({
      NANOGPT_BASE_URL: mockBaseUrl,
      NANOGPT_MCP_MODE: 'readonly',
      NANOGPT_MANAGEMENT_TOKEN: SECRET_MGMT_TOKEN,
      NANOGPT_MCP_TOOLS: 'nanogpt_get_topup_link',
    });

    try {
      await client.start();
      await client.initialize();

      const reqCountBeforeCalls = httpRequests.length;
      const resp = await client.callTool('nanogpt_get_topup_link', { amount: 5000 });
      assert.equal(resp.error, undefined);
      assert.equal(resp.result.isError, undefined);
      assert.equal(resp.result.structuredContent.url, 'https://nano-gpt.com/pay?amount=5000');
      assert.equal(httpRequests.length, reqCountBeforeCalls);
    } finally {
      await client.stop();
    }
  });
});
