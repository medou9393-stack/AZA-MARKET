'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const ROOT = __dirname;
const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'aza-market-shutdown-'));
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    NODE_ENV: 'test',
    QR_SECRET: 'shutdown-test-secret',
    HOST: '127.0.0.1',
    PORT: '0',
    DATA_DIR: runtime,
    DB_PATH: path.join(runtime, 'shutdown.db'),
    UPLOAD_DIR: path.join(runtime, 'uploads')
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

let output = '';
child.stdout.on('data', chunk => { output += chunk.toString(); });
child.stderr.on('data', chunk => { output += chunk.toString(); });

function waitForStartup() {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Server did not start in time: ' + output)), 10000);
    const inspect = () => {
      if (/AZA MARKET running at http:\/\//.test(output)) {
        clearTimeout(timeout);
        resolve();
      } else if (child.exitCode !== null) {
        clearTimeout(timeout);
        reject(new Error('Server exited before startup: ' + output));
      }
    };
    child.stdout.on('data', inspect);
    child.stderr.on('data', inspect);
    child.once('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    inspect();
  });
}

async function main() {
  try {
    await waitForStartup();
    child.kill('SIGTERM');
    let timeout;
    const exit = await Promise.race([
      once(child, 'exit'),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Server did not exit after SIGTERM: ' + output)), 12000);
      })
    ]).finally(() => clearTimeout(timeout));
    assert.equal(exit[1], null, 'server should exit cleanly after SIGTERM');
    assert.match(output, /Received SIGTERM; shutting down AZA MARKET gracefully\./);
    assert.match(output, /SQLite database closed\./);
    assert.match(output, /HTTP server closed\./);
    const backupPath = path.join(runtime, 'backups', 'daily-' + new Date().toISOString().slice(0, 10) + '.db');
    assert.ok(fs.existsSync(backupPath), 'startup daily backup should finish before SQLite closes');
    assert.ok(fs.statSync(backupPath).size > 0, 'startup daily backup should not be empty');
    console.log('PASS graceful SIGTERM shutdown completes the daily backup and closes HTTP server and SQLite');
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => {});
    }
    fs.rmSync(runtime, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error('SHUTDOWN TEST FAILED:', error);
  process.exitCode = 1;
});
