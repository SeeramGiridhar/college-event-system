import { chromium } from 'playwright';

const URL = 'https://college-event-hub.giridharpandu22.workers.dev/';

async function run() {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const failedRequests = [];
  const loadedUrls = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('requestfailed', (r) => failedRequests.push(`${r.method()} ${r.url()}`));
  page.on('response', (res) => loadedUrls.push({ url: res.url(), status: res.status(), type: res.request().resourceType() }));

  await page.addInitScript(() => {
    window.__lcp = 0;
    window.__cls = 0;
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__lcp = e.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {}
  });

  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForTimeout(2000);

  const perf = await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime || null;
    const resources = performance.getEntriesByType('resource').map((r) => ({
      name: r.name,
      transferSize: r.transferSize,
      encodedBodySize: r.encodedBodySize,
      decodedBodySize: r.decodedBodySize
    }));
    return {
      ttfbMs: nav ? Math.round(nav.responseStart - nav.requestStart) : null,
      domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd - nav.startTime) : null,
      loadMs: nav ? Math.round(nav.loadEventEnd - nav.startTime) : null,
      fcpMs: fcp ? Math.round(fcp) : null,
      lcpMs: Math.round(window.__lcp || 0),
      cls: Number((window.__cls || 0).toFixed(4)),
      resources
    };
  });

  const a11y = await page.evaluate(() => {
    const tablistCount = document.querySelectorAll('[role="tablist"]').length;
    const tabCount = document.querySelectorAll('[role="tab"]').length;
    const ariaLiveCount = document.querySelectorAll('[aria-live]').length;
    const modalsWithoutTitle = Array.from(document.querySelectorAll('[role="dialog"]'))
      .filter((m) => !m.getAttribute('aria-labelledby') && !m.getAttribute('aria-label'))
      .map((m) => m.id);
    const unlabeledInputs = Array.from(document.querySelectorAll('input, textarea, select'))
      .filter((el) => el.type !== 'hidden')
      .filter((el) => {
        const id = el.id;
        const hasLabel = id && document.querySelector(`label[for="${id}"]`);
        return !hasLabel && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby');
      })
      .map((el) => el.id || el.name || el.outerHTML.slice(0, 80));

    // Check computed colors for contrast audit
    const headerSub = document.getElementById('headerSub');
    const headerBg = document.querySelector('header');
    const statusText = document.getElementById('studentStatusText');
    return {
      tablistCount,
      tabCount,
      ariaLiveCount,
      modalsWithoutTitle,
      unlabeledInputs,
      colors: {
        headerBg: headerBg ? getComputedStyle(headerBg).backgroundColor : null,
        headerSubColor: headerSub ? getComputedStyle(headerSub).color : null,
        statusTextColor: statusText ? getComputedStyle(statusText).color : null
      }
    };
  });

  // Keyboard focus visibility check on portal toggle button
  await page.locator('#tabAdminBtn').focus();
  const focusStyle = await page.evaluate(() => {
    const el = document.activeElement;
    const cs = getComputedStyle(el);
    return { id: el?.id, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, boxShadow: cs.boxShadow };
  });

  // Responsive check on live site (375, 768, 1440)
  const responsive = [];
  for (const vp of [{ width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(200);
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      overflow: document.documentElement.scrollWidth > window.innerWidth
    }));
    responsive.push({ viewport: `${vp.width}x${vp.height}`, ...metrics });
  }

  // Verify lazy CDNs NOT loaded on initial load
  const lazyLoadedOnStart = loadedUrls
    .map((u) => u.url)
    .filter((u) => u.includes('qrcode') || u.includes('chart.js') || u.includes('html5-qrcode'));

  console.log(JSON.stringify({ perf, a11y, focusStyle, responsive, lazyLoadedOnStart, consoleErrors, failedRequests }, null, 2));
  await browser.close();
}

run().catch((e) => { console.error(e); process.exit(1); });
