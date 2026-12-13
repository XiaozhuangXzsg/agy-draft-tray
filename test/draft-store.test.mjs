import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DraftStore } from '../lib/draft-store.mjs';
import { isAntigravityPageTarget, parseAntigravityUrl, resolveDevToolsEndpoint } from '../lib/cdp-client.mjs';
import { TrayBridge } from '../lib/tray-bridge.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-draft-tray-test-'));
}

test('DraftStore persists unsent drafts across instances', () => {
  const dir = makeTempDir();
  try {
    const store1 = new DraftStore(dir);
    store1.upsertDraft({
      conversationId: 'conv-123',
      project: 'demo-app',
      title: 'Fix login bug',
      text: 'Please refactor the auth token refresh so it...'
    });

    const store2 = new DraftStore(dir);
    const loaded = store2.getDraft('conv-123');
    assert.equal(loaded.text, 'Please refactor the auth token refresh so it...');
    assert.equal(loaded.project, 'demo-app');
    assert.equal(loaded.title, 'Fix login bug');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DraftStore moves cleared drafts into bounded history', () => {
  const dir = makeTempDir();
  try {
    const store = new DraftStore(dir);
    store.upsertDraft({ conversationId: 'c1', text: 'Half-written prompt' });
    assert.equal(store.listDrafts().length, 1);

    store.markCleared('c1');
    assert.equal(store.listDrafts().length, 0);
    assert.equal(store.listHistory().length, 1);
    assert.equal(store.listHistory()[0].text, 'Half-written prompt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DraftStore updates and persists settings', () => {
  const dir = makeTempDir();
  try {
    const store1 = new DraftStore(dir);
    assert.equal(store1.getSettings().autoRestore, true);
    store1.updateSettings({ autoRestore: false, closeGuard: false });

    const store2 = new DraftStore(dir);
    assert.deepEqual(store2.getSettings(), {
      autoRestore: false,
      closeGuard: false,
      minimizeToTrayOnClose: true
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseAntigravityUrl extracts conversationId and project', () => {
  const parsed = parseAntigravityUrl(
    'https://127.0.0.1:11381/c/37438ae2-ea2a-46e4-b8ea-e4a36ca922ef?project=my-repo&tab=1'
  );
  assert.equal(parsed.conversationId, '37438ae2-ea2a-46e4-b8ea-e4a36ca922ef');
  assert.equal(parsed.project, 'my-repo');
});

test('resolveDevToolsEndpoint parses DevToolsActivePort', () => {
  const dir = makeTempDir();
  try {
    const agyDir = path.join(dir, 'Antigravity');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'DevToolsActivePort'), '7894\n/devtools/browser/abc\n');
    assert.equal(resolveDevToolsEndpoint(dir), 'ws://127.0.0.1:7894/devtools/browser/abc');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TrayBridge syncState formats sync command cleanly', () => {
  const sent = [];
  const bridge = new TrayBridge();
  bridge.sendCommand = (cmd) => {
    sent.push(cmd);
    return true;
  };
  const ok = bridge.syncState({
    autoRestore: true,
    closeGuard: false,
    cdpConnected: true,
    draftCount: 3
  });
  assert.equal(ok, true);
  assert.equal(
    sent[0],
    'sync:{"autoRestore":true,"closeGuard":false,"cdpConnected":true,"draftCount":3}'
  );
});

test('isAntigravityPageTarget accepts both HTTP and HTTPS local dynamic ports', () => {
  assert.equal(
    isAntigravityPageTarget({ type: 'page', url: 'http://127.0.0.1:4351/c/abc?project=demo' }),
    true
  );
  assert.equal(
    isAntigravityPageTarget({ type: 'page', url: 'https://127.0.0.1:11381/c/abc' }),
    true
  );
  assert.equal(
    isAntigravityPageTarget({ type: 'page', url: 'http://localhost:5123/' }),
    true
  );
  assert.equal(
    isAntigravityPageTarget({ type: 'page', url: 'data:text/html,<html></html>' }),
    false
  );
  assert.equal(
    isAntigravityPageTarget({ type: 'service_worker', url: 'http://127.0.0.1:4351/sw.js' }),
    false
  );
});
