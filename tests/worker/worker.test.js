import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '../../worker.js';

describe('Layer F — Cloudflare Worker (worker.js) Tests', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('TC-CF-01: GET /api/turnstile-config returns sitekey and security/no-store headers', async () => {
    const req = new Request('https://college-event-hub.giridharpandu22.workers.dev/api/turnstile-config', { method: 'GET' });
    const res = await worker.fetch(req, { TURNSTILE_SITEKEY: '0xTESTKEY' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Strict-Transport-Security')).toContain('max-age=');
    expect(await res.json()).toEqual({ enabled: true, sitekey: '0xTESTKEY' });
  });

  it('TC-CF-02: HEAD /api/turnstile-config returns API headers cleanly instead of falling through to ASSETS', async () => {
    const assetsFetch = vi.fn(async () => new Response('<html>SPA</html>', { headers: { 'Content-Type': 'text/html' } }));
    const req = new Request('https://college-event-hub.giridharpandu22.workers.dev/api/turnstile-config', { method: 'HEAD' });
    const res = await worker.fetch(req, { TURNSTILE_SITEKEY: '0xTESTKEY', ASSETS: { fetch: assetsFetch } });
    expect(assetsFetch).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.text()).toBe('');
  });

  it('TC-CF-03: POST /api/verify-turnstile rejects invalid JSON, missing secret, invalid action, and bad token length', async () => {
    const badJsonReq = new Request('https://example.com/api/verify-turnstile', { method: 'POST', body: '{bad' });
    expect((await worker.fetch(badJsonReq, {})).status).toBe(400);

    const badActionReq = new Request('https://example.com/api/verify-turnstile', {
      method: 'POST',
      body: JSON.stringify({ token: 'tok', action: 'evil_action' })
    });
    expect((await worker.fetch(badActionReq, { TURNSTILE_SECRET: 'sec', TURNSTILE_HOSTNAMES: 'example.com' })).status).toBe(403);

    const noSecretReq = new Request('https://example.com/api/verify-turnstile', {
      method: 'POST',
      body: JSON.stringify({ token: 'tok', action: 'login' })
    });
    expect((await worker.fetch(noSecretReq, { TURNSTILE_HOSTNAMES: 'example.com' })).status).toBe(403);

    const longTokenReq = new Request('https://example.com/api/verify-turnstile', {
      method: 'POST',
      body: JSON.stringify({ token: 'a'.repeat(2049), action: 'login' })
    });
    expect((await worker.fetch(longTokenReq, { TURNSTILE_SECRET: 'sec', TURNSTILE_HOSTNAMES: 'example.com' })).status).toBe(403);
  });

  it('TC-CF-04: POST /api/verify-turnstile verifies valid siteverify response & rejects mismatched host/action', async () => {
    const env = {
      TURNSTILE_SECRET: 'secret-123',
      TURNSTILE_HOSTNAMES: 'college-event-hub.giridharpandu22.workers.dev'
    };

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({
        success: true,
        action: 'login',
        hostname: 'college-event-hub.giridharpandu22.workers.dev'
      }), { status: 200 })
    );

    const okReq = new Request('https://college-event-hub.giridharpandu22.workers.dev/api/verify-turnstile', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({ token: 'valid-token', action: 'login' })
    });
    const okRes = await worker.fetch(okReq, env);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({
        success: true,
        action: 'login',
        hostname: 'evil.com'
      }), { status: 200 })
    );
    const badHostReq = new Request('https://college-event-hub.giridharpandu22.workers.dev/api/verify-turnstile', {
      method: 'POST',
      body: JSON.stringify({ token: 'valid-token', action: 'login' })
    });
    expect((await worker.fetch(badHostReq, env)).status).toBe(403);
  });

  it('TC-CF-07: env.ASSETS responses are wrapped with SECURITY_HEADERS and Cache-Control, and HTTP redirects to HTTPS', async () => {
    const httpReq = new Request('http://college-event-hub.giridharpandu22.workers.dev/', { method: 'GET' });
    const httpRes = await worker.fetch(httpReq, {});
    expect(httpRes.status).toBe(301);
    expect(httpRes.headers.get('Location')).toBe('https://college-event-hub.giridharpandu22.workers.dev/');

    const assetsRes = new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    const req = new Request('https://college-event-hub.giridharpandu22.workers.dev/', { method: 'GET' });
    const res = await worker.fetch(req, { ASSETS: { fetch: async () => assetsRes } });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
  });

  it('TC-CF-08: POST to unknown route returns 404 Not Found', async () => {
    const req = new Request('https://college-event-hub.giridharpandu22.workers.dev/unknown', { method: 'POST' });
    const res = await worker.fetch(req, {});
    expect(res.status).toBe(404);
  });
});
