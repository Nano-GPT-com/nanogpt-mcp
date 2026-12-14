import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

function loadConfigInChild(env) {
  const merged = { ...process.env };
  delete merged.NANOGPT_API_KEY;
  delete merged.NANOGPT_MANAGEMENT_TOKEN;
  delete merged.NANOGPT_MCP_MODE;
  delete merged.NANOGPT_MCP_TOOLS;
  delete merged.NANOGPT_BASE_URL;
  delete merged.NANOGPT_MANAGEMENT_BASE_URL;

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }

  const stdout = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { loadConfig } from './dist/config.js'; console.log(JSON.stringify(loadConfig()));",
    ],
    { env: merged, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );

  return JSON.parse(stdout.trim());
}

function expectConfigError(env, pattern) {
  assert.throws(
    () => loadConfigInChild(env),
    (err) => {
      const stderr = String(err.stderr || err.message || '');
      assert.match(stderr, pattern);
      return true;
    }
  );
}

test('defaults to the direct API host and website management host', () => {
  const cfg = loadConfigInChild({ NANOGPT_API_KEY: 'test-key' });
  assert.equal(cfg.baseUrl, 'https://api.nano-gpt.com');
  assert.equal(cfg.managementBaseUrl, 'https://nano-gpt.com');
  assert.equal(cfg.mode, 'full');
});

test('honours NANOGPT_BASE_URL, for clients with only IPv6', () => {
  const cfg = loadConfigInChild({
    NANOGPT_API_KEY: 'test-key',
    NANOGPT_BASE_URL: 'https://nano-gpt.com/',
  });
  assert.equal(cfg.baseUrl, 'https://nano-gpt.com');
  assert.equal(cfg.managementBaseUrl, 'https://nano-gpt.com');
});

test('honours NANOGPT_MANAGEMENT_BASE_URL override', () => {
  const cfg = loadConfigInChild({
    NANOGPT_MCP_MODE: 'readonly',
    NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-mock-token',
    NANOGPT_MANAGEMENT_BASE_URL: 'http://127.0.0.1:4000/',
  });
  assert.equal(cfg.managementBaseUrl, 'http://127.0.0.1:4000');
  assert.equal(cfg.apiKey, undefined);
});

test('rejects invalid URL schemes and embedded URL credentials', () => {
  expectConfigError(
    { NANOGPT_API_KEY: 'test-key', NANOGPT_BASE_URL: 'file:///etc/passwd' },
    /protocol must be http: or https:/
  );
  expectConfigError(
    { NANOGPT_API_KEY: 'test-key', NANOGPT_BASE_URL: 'https://user:pass@api.nano-gpt.com' },
    /credentials in URL are not allowed/
  );
});

test('readonly mode requires NANOGPT_MANAGEMENT_TOKEN and ignores NANOGPT_API_KEY', () => {
  const cfg = loadConfigInChild({
    NANOGPT_MCP_MODE: 'readonly',
    NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-mock-token',
    NANOGPT_API_KEY: 'spend-capable-key-should-be-ignored',
  });
  assert.equal(cfg.mode, 'readonly');
  assert.equal(cfg.apiKey, undefined);
  assert.equal(cfg.managementToken, 'sk-nano-mgmt-mock-token');

  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_API_KEY: 'spend-capable-key' },
    /Missing required environment variables: NANOGPT_MANAGEMENT_TOKEN/
  );
});

test('rejects credential confusion and invalid NANOGPT_MCP_MODE values', () => {
  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_MANAGEMENT_TOKEN: 'not-a-mgmt-token' },
    /expected a non-empty NanoGPT management token starting with sk-nano-mgmt-/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'full', NANOGPT_API_KEY: 'sk-nano-mgmt-wrong-slot' },
    /appears to be a management token/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'read-only', NANOGPT_API_KEY: 'test-key' },
    /Invalid NANOGPT_MCP_MODE/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: '   ', NANOGPT_API_KEY: 'test-key' },
    /Invalid NANOGPT_MCP_MODE/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-' },
    /expected a non-empty NanoGPT management token starting with sk-nano-mgmt-/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-bad\ntoken' },
    /printable ASCII characters with no whitespace or control characters/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-trailing\n' },
    /printable ASCII characters with no whitespace or control characters/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_MANAGEMENT_TOKEN: ' sk-nano-mgmt-leading' },
    /printable ASCII characters with no whitespace or control characters/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-c1\u0085ctrl' },
    /printable ASCII characters with no whitespace or control characters/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-c1\u009fctrl' },
    /printable ASCII characters with no whitespace or control characters/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'readonly', NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-nonascii-\u00e9' },
    /printable ASCII characters with no whitespace or control characters/
  );
  expectConfigError(
    { NANOGPT_MCP_MODE: 'full', NANOGPT_API_KEY: 'test-key\t' },
    /printable ASCII characters with no whitespace or control characters/
  );
});

test('NANOGPT_MCP_TOOLS fails closed on empty, unknown, or disallowed entries', () => {
  expectConfigError(
    { NANOGPT_API_KEY: 'test-key', NANOGPT_MCP_TOOLS: '' },
    /NANOGPT_MCP_TOOLS cannot be empty/
  );
  expectConfigError(
    { NANOGPT_API_KEY: 'test-key', NANOGPT_MCP_TOOLS: ' , , ' },
    /NANOGPT_MCP_TOOLS cannot be empty/
  );
  expectConfigError(
    { NANOGPT_API_KEY: 'test-key', NANOGPT_MCP_TOOLS: 'nanogpt_unknown_tool' },
    /Unknown tool\(s\) in NANOGPT_MCP_TOOLS: nanogpt_unknown_tool/
  );
  expectConfigError(
    { NANOGPT_API_KEY: 'test-key', NANOGPT_MCP_TOOLS: '*' },
    /Unknown tool\(s\) in NANOGPT_MCP_TOOLS: \*/
  );
  expectConfigError(
    {
      NANOGPT_MCP_MODE: 'readonly',
      NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-mock-token',
      NANOGPT_MCP_TOOLS: 'nanogpt_list_text_models,nanogpt_chat',
    },
    /not allowed in readonly mode: nanogpt_chat/
  );
  expectConfigError(
    {
      NANOGPT_MCP_MODE: 'readonly',
      NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-mock-token',
      NANOGPT_MCP_TOOLS: 'nanogpt_get_balance',
    },
    /not allowed in readonly mode: nanogpt_get_balance/
  );
  expectConfigError(
    {
      NANOGPT_API_KEY: 'test-key',
      NANOGPT_MCP_TOOLS: 'nanogpt_management_list_api_keys',
    },
    /require NANOGPT_MANAGEMENT_TOKEN: nanogpt_management_list_api_keys/
  );

  const valid = loadConfigInChild({
    NANOGPT_MCP_MODE: 'readonly',
    NANOGPT_MANAGEMENT_TOKEN: 'sk-nano-mgmt-mock-token',
    NANOGPT_MCP_TOOLS: ' nanogpt_list_text_models , nanogpt_management_subscription_usage , nanogpt_list_text_models ',
  });
  assert.deepEqual(valid.toolAllowlist, [
    'nanogpt_list_text_models',
    'nanogpt_management_subscription_usage',
  ]);
});
