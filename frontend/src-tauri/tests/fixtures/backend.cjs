const fs = require('node:fs');
const http = require('node:http');
if (process.argv.includes('--crash')) {
  console.error('fixture: native dependency unavailable');
  process.exit(17);
}
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/v1/service/prepare-exit' && req.method === 'POST') {
    let payload = '';
    req.on('data', part => { payload += part; });
    req.on('end', () => {
      const { starts, failures, owner } = JSON.parse(payload);
      if (starts === 2) {
        fs.writeFileSync('reserved',owner);
        const timer = setInterval(() => {
          if (!fs.existsSync('continue')) return;
          clearInterval(timer);
          res.end(JSON.stringify({ ready: true }));
        },10);
        return;
      }
      if (failures !== 0) res.end(JSON.stringify({ ready: false, reason: '上传失败' }));
      else res.end(JSON.stringify({ ready: starts === 1 }));
    });
    return;
  }
  if (req.url === '/api/v1/service/release-exit') {
    let payload = '';
    req.on('data', part => { payload += part; });
    req.on('end', () => {
      fs.writeFileSync('released', JSON.parse(payload).owner);
      res.end(JSON.stringify({ released:true }));
    });
    return;
  }
  res.end(JSON.stringify({ serviceStatus: { ...instance, ready: true, version: 'test' } }));
});
let instance;
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  instance = { instanceId: `fixture-${process.pid}`, pid: process.pid, port, host: '127.0.0.1', baseUrl: `http://127.0.0.1:${port}`, apiVersion: 'v1', startedAt: new Date().toISOString() };
  fs.writeFileSync(process.env.LIVE_RECORDER_READY_FILE, JSON.stringify(instance));
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
