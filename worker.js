/**
 * worker.js — Cloudflare Worker for College Event Hub
 * Serves static SPA assets with security headers + provides server-side Cloudflare Turnstile verification.
 */

const ALLOWED_ACTIONS = new Set(['signup', 'login', 'forgot_password', 'admin_login']);

const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(self)',
  'Content-Security-Policy':
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com https://www.gstatic.com https://apis.google.com https://challenges.cloudflare.com; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://fonts.gstatic.com; " +
    "font-src https://fonts.gstatic.com; " +
    "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://challenges.cloudflare.com; " +
    "img-src 'self' data: blob: https://*.googleusercontent.com; " +
    "frame-src 'self' https://*.firebaseapp.com https://challenges.cloudflare.com;"
};

function jsonResponse(body, status = 200, method = 'GET') {
  return new Response(method === 'HEAD' ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
    }
  });
}

async function handleVerifyTurnstile(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  }

  const token = payload?.token;
  const action = payload?.action;
  const expectedHostnames = new Set(
    (env.TURNSTILE_HOSTNAMES ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );

  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > 2048 ||
    typeof action !== 'string' ||
    !ALLOWED_ACTIONS.has(action) ||
    !env.TURNSTILE_SECRET ||
    expectedHostnames.size === 0
  ) {
    return jsonResponse({ ok: false, error: 'forbidden' }, 403);
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || '';
  const formBody = new URLSearchParams({
    secret: env.TURNSTILE_SECRET,
    response: token
  });
  if (clientIp) formBody.set('remoteip', clientIp);

  let result;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: formBody
    });
    if (!r.ok) throw new Error(`siteverify ${r.status}`);
    result = await r.json();
  } catch {
    return jsonResponse({ ok: false, error: 'forbidden' }, 403);
  }

  const returnedHost = typeof result?.hostname === 'string' ? result.hostname.toLowerCase() : '';
  if (
    result?.success !== true ||
    result?.action !== action ||
    !expectedHostnames.has(returnedHost)
  ) {
    return jsonResponse({ ok: false, error: 'forbidden' }, 403);
  }

  return jsonResponse({ ok: true }, 200);
}

function serveBlobAsset(content, contentType, cacheControl) {
  return new Response(content, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      ...SECURITY_HEADERS
    }
  });
}

function cacheControlForPath(pathname) {
  if (pathname === '/styles.css' || pathname === '/logo.svg') return 'public, max-age=86400, must-revalidate';
  if (pathname === '/app.js' || pathname === '/firebase-client.js') return 'public, max-age=3600, must-revalidate';
  return 'public, max-age=0, must-revalidate';
}

function withSecurityHeaders(assetResponse, pathname) {
  const headers = new Headers(assetResponse.headers);
  Object.entries(SECURITY_HEADERS).forEach(([k, v]) => headers.set(k, v));
  if (!headers.has('Cache-Control') || pathname === '/' || pathname === '/index.html' || pathname === '/styles.css' || pathname.endsWith('.js')) {
    headers.set('Cache-Control', cacheControlForPath(pathname));
  }
  return new Response(assetResponse.body, {
    status: assetResponse.status,
    statusText: assetResponse.statusText,
    headers
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Enforce HTTPS for non-local traffic
    if (url.protocol === 'http:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    if (pathname === '/api/turnstile-config' && (request.method === 'GET' || request.method === 'HEAD')) {
      return jsonResponse({
        enabled: Boolean(env.TURNSTILE_SITEKEY),
        sitekey: env.TURNSTILE_SITEKEY || null
      }, 200, request.method);
    }

    if (pathname === '/api/verify-turnstile' && request.method === 'POST') {
      return handleVerifyTurnstile(request, env);
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      if ((pathname === '/' || pathname === '/index.html') && env.INDEX_HTML) {
        return serveBlobAsset(env.INDEX_HTML, 'text/html; charset=utf-8', 'public, max-age=0, must-revalidate');
      }
      if (pathname === '/styles.css' && env.STYLES_CSS) {
        return serveBlobAsset(env.STYLES_CSS, 'text/css; charset=utf-8', 'public, max-age=86400, must-revalidate');
      }
      if (pathname === '/app.js' && env.APP_JS) {
        return serveBlobAsset(env.APP_JS, 'application/javascript; charset=utf-8', 'public, max-age=3600, must-revalidate');
      }
      if (pathname === '/firebase-client.js' && env.FIREBASE_CLIENT_JS) {
        return serveBlobAsset(env.FIREBASE_CLIENT_JS, 'application/javascript; charset=utf-8', 'public, max-age=3600, must-revalidate');
      }

      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request);
        return withSecurityHeaders(assetRes, pathname);
      }
    }

    return new Response('Not Found', { status: 404, headers: { 'X-Content-Type-Options': 'nosniff' } });
  }
};
