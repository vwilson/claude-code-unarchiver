'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  NAVIGATION_ALLOW,
  NAVIGATION_DENY,
  NAVIGATION_EXTERNAL,
  UNTRUSTED_IPC_ERROR_CODE,
  classifyNavigation,
  createTrustedIpcHandler,
  installNavigationGuards,
  isAllowedExternalUrl,
  isTrustedIpcEvent,
  safeOpenExternal,
} = require('../lib/security');

const APP_URL = 'file:///C:/Program%20Files/Unarchiver/index.html';

test('main process registers every IPC channel through the trusted wrapper', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const directRegistrations = source.match(/\bipcMain[.]handle\s*\(/g) || [];

  assert.equal(directRegistrations.length, 1);
  assert.match(source, /function registerTrustedHandler\s*\(/);
  assert.match(
    source,
    /registerTrustedHandler\(\s*['"]sessions:restoreWorktree['"]/,
  );
});

test('classifies only the exact application URL as in-app navigation', () => {
  assert.equal(classifyNavigation(APP_URL, APP_URL), NAVIGATION_ALLOW);

  const denied = [
    'file:///C:/Program%20Files/Unarchiver/other.html',
    'file:///C:/Program%20Files/Unarchiver/%69ndex.html',
    'file:///C:/Program%20Files/Unarchiver/INDEX.html',
    `${APP_URL}?mode=other`,
    `${APP_URL}#fragment`,
    'FILE:///C:/Program%20Files/Unarchiver/index.html',
    'data:text/html,hello',
    'javascript:alert(1)',
    'about:blank',
  ];

  for (const url of denied) {
    assert.equal(classifyNavigation(url, APP_URL), NAVIGATION_DENY, url);
  }
});

test('recognizes valid HTTP(S) URLs for external opening only', () => {
  for (const url of [
    'https://example.com/path',
    'http://localhost:3000/',
    'HTTPS://example.com/',
  ]) {
    assert.equal(isAllowedExternalUrl(url), true, url);
    assert.equal(classifyNavigation(url, APP_URL), NAVIGATION_EXTERNAL, url);
  }

  for (const url of [
    '',
    null,
    'https://',
    'file:///tmp/index.html',
    'data:text/plain,test',
    'mailto:user@example.com',
  ]) {
    assert.equal(isAllowedExternalUrl(url), false, String(url));
  }
});

test('safeOpenExternal validates URLs and contains sync and async failures', async () => {
  const opened = [];
  assert.equal(
    await safeOpenExternal(async (url) => opened.push(url), 'https://example.com/'),
    true,
  );
  assert.deepEqual(opened, ['https://example.com/']);

  assert.equal(
    await safeOpenExternal(async (url) => opened.push(url), 'file:///secret'),
    false,
  );
  assert.equal(opened.length, 1);

  assert.equal(
    await safeOpenExternal(() => {
      throw new Error('sync failure');
    }, 'https://example.com/'),
    false,
  );
  assert.equal(
    await safeOpenExternal(
      () => Promise.reject(new Error('async failure')),
      'https://example.com/',
    ),
    false,
  );
});

test('installed navigation guards allow only the app URL and deny every popup', async () => {
  let windowOpenHandler;
  let willNavigateHandler;
  const opened = [];
  const webContents = {
    setWindowOpenHandler(handler) {
      windowOpenHandler = handler;
    },
    on(eventName, handler) {
      assert.equal(eventName, 'will-navigate');
      willNavigateHandler = handler;
    },
  };

  const installed = installNavigationGuards(webContents, {
    appUrl: APP_URL,
    openExternal: async (url) => opened.push(url),
  });
  assert.equal(installed.handleWindowOpen, windowOpenHandler);
  assert.equal(installed.handleWillNavigate, willNavigateHandler);

  let prevented = false;
  assert.equal(
    willNavigateHandler({
      url: APP_URL,
      preventDefault() {
        prevented = true;
      },
    }),
    NAVIGATION_ALLOW,
  );
  assert.equal(prevented, false);

  prevented = false;
  assert.equal(
    willNavigateHandler({
      url: 'file:///C:/secret.html',
      preventDefault() {
        prevented = true;
      },
    }),
    NAVIGATION_DENY,
  );
  assert.equal(prevented, true);
  assert.deepEqual(opened, []);

  prevented = false;
  assert.equal(
    willNavigateHandler({
      url: 'https://example.com/navigation',
      preventDefault() {
        prevented = true;
      },
    }),
    NAVIGATION_EXTERNAL,
  );
  assert.equal(prevented, true);
  assert.deepEqual(opened, ['https://example.com/navigation']);

  assert.deepEqual(
    windowOpenHandler({ url: 'https://example.com/popup' }),
    { action: 'deny' },
  );
  assert.deepEqual(windowOpenHandler({ url: APP_URL }), { action: 'deny' });
  assert.deepEqual(
    windowOpenHandler({ url: 'data:text/html,popup' }),
    { action: 'deny' },
  );
  assert.deepEqual(opened, [
    'https://example.com/navigation',
    'https://example.com/popup',
  ]);

  // Let the internally handled promises settle; failures must not leak.
  await new Promise((resolve) => setImmediate(resolve));
});

test('will-navigate guard supports Electron deprecated positional URL fallback', () => {
  let willNavigateHandler;
  let prevented = false;
  const webContents = {
    setWindowOpenHandler() {},
    on(_eventName, handler) {
      willNavigateHandler = handler;
    },
  };
  installNavigationGuards(webContents, {
    appUrl: APP_URL,
    openExternal: async () => {},
  });

  assert.equal(
    willNavigateHandler(
      {
        preventDefault() {
          prevented = true;
        },
      },
      'data:text/html,legacy',
    ),
    NAVIGATION_DENY,
  );
  assert.equal(prevented, true);
});

test('validates the expected web contents, main frame, and exact frame URL', () => {
  const mainFrame = { url: APP_URL };
  const expectedWebContents = {
    mainFrame,
    isDestroyed: () => false,
  };
  const trustedEvent = {
    sender: expectedWebContents,
    senderFrame: mainFrame,
  };

  assert.equal(
    isTrustedIpcEvent(trustedEvent, expectedWebContents, APP_URL),
    true,
  );
  assert.equal(
    isTrustedIpcEvent(
      { ...trustedEvent, sender: { mainFrame } },
      expectedWebContents,
      APP_URL,
    ),
    false,
  );
  assert.equal(
    isTrustedIpcEvent(
      { ...trustedEvent, senderFrame: { url: APP_URL } },
      expectedWebContents,
      APP_URL,
    ),
    false,
    'same-URL subframe must be rejected',
  );
  assert.equal(
    isTrustedIpcEvent(
      { ...trustedEvent, senderFrame: null },
      expectedWebContents,
      APP_URL,
    ),
    false,
  );

  for (const url of [
    'file:///C:/Program%20Files/Unarchiver/other.html',
    'file:///C:/Program%20Files/Unarchiver/%69ndex.html',
    'file:///C:/Program%20Files/Unarchiver/INDEX.html',
    'https://example.com/',
    'data:text/html,hello',
  ]) {
    const frame = { url };
    const webContents = {
      mainFrame: frame,
      isDestroyed: () => false,
    };
    assert.equal(
      isTrustedIpcEvent(
        { sender: webContents, senderFrame: frame },
        webContents,
        APP_URL,
      ),
      false,
      url,
    );
  }

  const destroyedWebContents = {
    mainFrame,
    isDestroyed: () => true,
  };
  assert.equal(
    isTrustedIpcEvent(
      { sender: destroyedWebContents, senderFrame: mainFrame },
      destroyedWebContents,
      APP_URL,
    ),
    false,
  );
});

test('sender validation fails closed for inaccessible frame state', () => {
  const frame = {};
  Object.defineProperty(frame, 'url', {
    get() {
      throw new Error('frame was destroyed');
    },
  });
  const webContents = { mainFrame: frame };
  assert.equal(
    isTrustedIpcEvent(
      { sender: webContents, senderFrame: frame },
      webContents,
      APP_URL,
    ),
    false,
  );
});

test('trusted IPC wrapper forwards trusted calls and blocks before delegation', async () => {
  const mainFrame = { url: APP_URL };
  const webContents = { mainFrame, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: mainFrame };
  const calls = [];
  const wrapped = createTrustedIpcHandler(
    {
      getExpectedWebContents: () => webContents,
      appUrl: APP_URL,
    },
    async (receivedEvent, ...args) => {
      calls.push([receivedEvent, ...args]);
      return { ok: true };
    },
  );

  assert.deepEqual(await wrapped(event, 'one', 2), { ok: true });
  assert.deepEqual(calls, [[event, 'one', 2]]);

  const untrustedFrame = { url: APP_URL };
  assert.throws(
    () =>
      wrapped(
        { sender: webContents, senderFrame: untrustedFrame },
        'must-not-run',
      ),
    (error) => error.code === UNTRUSTED_IPC_ERROR_CODE,
  );
  assert.equal(calls.length, 1);
});

test('trusted IPC wrapper resolves the current window dynamically and fails closed', () => {
  const firstFrame = { url: APP_URL };
  const secondFrame = { url: APP_URL };
  const first = { mainFrame: firstFrame };
  const second = { mainFrame: secondFrame };
  let current = first;
  let calls = 0;

  const wrapped = createTrustedIpcHandler(
    {
      getExpectedWebContents: () => current,
      appUrl: APP_URL,
    },
    () => {
      calls += 1;
      return 'ok';
    },
  );

  assert.equal(
    wrapped({ sender: first, senderFrame: firstFrame }),
    'ok',
  );
  current = second;
  assert.throws(
    () => wrapped({ sender: first, senderFrame: firstFrame }),
    (error) => error.code === UNTRUSTED_IPC_ERROR_CODE,
  );
  assert.equal(
    wrapped({ sender: second, senderFrame: secondFrame }),
    'ok',
  );

  current = null;
  assert.throws(
    () => wrapped({ sender: second, senderFrame: secondFrame }),
    (error) => error.code === UNTRUSTED_IPC_ERROR_CODE,
  );
  assert.equal(calls, 2);
});
