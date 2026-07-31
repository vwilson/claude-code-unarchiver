'use strict';

const NAVIGATION_ALLOW = 'allow';
const NAVIGATION_EXTERNAL = 'external';
const NAVIGATION_DENY = 'deny';
const UNTRUSTED_IPC_ERROR_CODE = 'ERR_UNTRUSTED_IPC_SENDER';

function isAllowedExternalUrl(targetUrl) {
  if (typeof targetUrl !== 'string' || !targetUrl) return false;

  try {
    const parsed = new URL(targetUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function classifyNavigation(targetUrl, appUrl) {
  if (
    typeof appUrl === 'string' &&
    appUrl &&
    typeof targetUrl === 'string' &&
    targetUrl === appUrl
  ) {
    return NAVIGATION_ALLOW;
  }

  return isAllowedExternalUrl(targetUrl)
    ? NAVIGATION_EXTERNAL
    : NAVIGATION_DENY;
}

async function safeOpenExternal(openExternal, targetUrl) {
  if (
    typeof openExternal !== 'function' ||
    !isAllowedExternalUrl(targetUrl)
  ) {
    return false;
  }

  try {
    await openExternal(targetUrl);
    return true;
  } catch {
    return false;
  }
}

function installNavigationGuards(
  webContents,
  { appUrl, openExternal } = {},
) {
  if (
    !webContents ||
    typeof webContents.setWindowOpenHandler !== 'function' ||
    typeof webContents.on !== 'function'
  ) {
    throw new TypeError('A WebContents-like object is required.');
  }
  if (typeof appUrl !== 'string' || !appUrl) {
    throw new TypeError('A non-empty application URL is required.');
  }
  if (typeof openExternal !== 'function') {
    throw new TypeError('An external URL opener is required.');
  }

  const handleWindowOpen = ({ url } = {}) => {
    if (classifyNavigation(url, appUrl) === NAVIGATION_EXTERNAL) {
      void safeOpenExternal(openExternal, url);
    }
    return { action: 'deny' };
  };

  const handleWillNavigate = (event, legacyUrl) => {
    // Current Electron exposes navigation details on the event object. Retain
    // the deprecated positional URL as a compatibility fallback.
    const targetUrl =
      event && typeof event.url === 'string' ? event.url : legacyUrl;
    const classification = classifyNavigation(targetUrl, appUrl);

    if (classification === NAVIGATION_ALLOW) return classification;

    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    if (classification === NAVIGATION_EXTERNAL) {
      void safeOpenExternal(openExternal, targetUrl);
    }
    return classification;
  };

  webContents.setWindowOpenHandler(handleWindowOpen);
  webContents.on('will-navigate', handleWillNavigate);

  return { handleWindowOpen, handleWillNavigate };
}

function isTrustedIpcEvent(event, expectedWebContents, appUrl) {
  if (
    !event ||
    !expectedWebContents ||
    typeof appUrl !== 'string' ||
    !appUrl
  ) {
    return false;
  }

  try {
    if (
      typeof expectedWebContents.isDestroyed === 'function' &&
      expectedWebContents.isDestroyed()
    ) {
      return false;
    }

    const senderFrame = event.senderFrame;
    const mainFrame = expectedWebContents.mainFrame;
    return (
      event.sender === expectedWebContents &&
      senderFrame != null &&
      mainFrame != null &&
      senderFrame === mainFrame &&
      senderFrame.url === appUrl
    );
  } catch {
    return false;
  }
}

function createTrustedIpcHandler(
  { getExpectedWebContents, appUrl } = {},
  handler,
) {
  if (typeof getExpectedWebContents !== 'function') {
    throw new TypeError('getExpectedWebContents must be a function.');
  }
  if (typeof appUrl !== 'string' || !appUrl) {
    throw new TypeError('A non-empty application URL is required.');
  }
  if (typeof handler !== 'function') {
    throw new TypeError('The IPC handler must be a function.');
  }

  return function trustedIpcHandler(event, ...args) {
    let expectedWebContents = null;
    try {
      expectedWebContents = getExpectedWebContents();
    } catch {
      // A missing or stale application window fails closed.
    }

    if (!isTrustedIpcEvent(event, expectedWebContents, appUrl)) {
      const error = new Error('Blocked IPC call from an untrusted renderer.');
      error.code = UNTRUSTED_IPC_ERROR_CODE;
      throw error;
    }

    return handler(event, ...args);
  };
}

module.exports = {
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
};
