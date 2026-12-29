const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');

const apiRoutes = require('../server/routes/api');

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
}

test('PHP sandbox hardening is present in source', () => {
  const api = readRepoFile('server/routes/api.js');
  const preview = readRepoFile('client/src/components/PHPSandbox.tsx');
  const userAuth = readRepoFile('server/lib/userAuth.js');
  const admin = readRepoFile('server/routes/admin.js');

  assert.ok(api.includes('fs.mkdtempSync'), 'each PHP run gets its own temp directory');
  assert.ok(api.includes('execFile('), 'PHP is executed without a shell');
  assert.ok(api.includes('maxBuffer:'), 'PHP output is bounded');
  assert.ok(api.includes("'pcntl_fork'"), 'process forking is disabled');
  assert.ok(api.includes("'posix_kill'"), 'POSIX process control is disabled');
  assert.ok(!preview.includes('allow-same-origin'), 'preview iframe must stay cross-origin');
  assert.ok(!/process\.env\.JWT_SECRET\s*\|\|/.test(userAuth), 'no known JWT fallback secret');
  assert.ok(!/process\.env\.(JWT_SECRET|ADMIN_SECRET_KEY)\s*\|\|/.test(admin), 'no known admin fallback secret');
});

test('PHP endpoint rejects dangerous and oversized code', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  async function runPhp(code) {
    const res = await fetch(`http://localhost:${port}/api/php/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    });
    return { status: res.status, body: await res.json() };
  }

  try {
    const shell = await runPhp('<?php echo shell_exec("id");');
    assert.strictEqual(shell.status, 403);

    const fork = await runPhp('<?php pcntl_fork();');
    assert.strictEqual(fork.status, 403);

    const oversized = await runPhp(`<?php echo "${'a'.repeat(12001)}";`);
    assert.strictEqual(oversized.status, 400);

    let phpAvailable = true;
    try {
      execFileSync('php', ['-v'], { stdio: 'ignore' });
    } catch {
      phpAvailable = false;
    }

    if (phpAvailable) {
      const hello = await runPhp('<?php echo "halo";');
      assert.strictEqual(hello.status, 200);
      assert.strictEqual(hello.body.success, true, hello.body.error);
      assert.strictEqual(hello.body.output, 'halo');

      process.env.STUDYHUB_TEST_SECRET = 'must-not-leak';
      try {
        const env = await runPhp('<?php echo $_SERVER["STUDYHUB_TEST_SECRET"] ?? "aman";');
        assert.strictEqual(env.body.output, 'aman');
      } finally {
        delete process.env.STUDYHUB_TEST_SECRET;
      }
    }
  } finally {
    server.close();
  }
});
