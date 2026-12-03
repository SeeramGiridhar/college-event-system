import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.TEST_SERVER_PORT || 4173);
const ROOT = process.cwd();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname;

  if (pathname === '/api/turnstile-config' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ enabled: false, sitekey: null }));
    return;
  }

  let filePath = pathname === '/' ? '/index.html' : pathname;
  const absPath = path.join(ROOT, filePath.replace(/^\/+/, ''));

  if (!absPath.startsWith(ROOT) || !fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) {
    // SPA fallback like Cloudflare Assets
    const fallback = fs.readFileSync(path.join(ROOT, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fallback);
    return;
  }

  const ext = path.extname(absPath);
  if (filePath === '/firebase-client.js') {
    let content = fs.readFileSync(absPath, 'utf8');
    content = content
      .replace(
        'const _db     = firebase.firestore();',
        `const _db     = firebase.firestore();\n_auth.useEmulator('http://127.0.0.1:9099', { disableWarnings: true });\n_db.useEmulator('127.0.0.1', 8080);`
      )
      .replace('_db.enablePersistence({ synchronizeTabs: true }).catch(() => {});', '// persistence disabled in test server');
    res.writeHead(200, { 'Content-Type': MIME['.js'] });
    res.end(content);
    return;
  }

  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(absPath).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Test server listening on http://127.0.0.1:${PORT}`);
});
