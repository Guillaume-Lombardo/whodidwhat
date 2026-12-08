import { createServer, type Server } from 'node:http';
import { checkHealth, type HealthConfig } from './health.js';

/** Internal HTTP API of the worker. Lot 1: health only. */
export function createApp(config: HealthConfig): Server {
  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      checkHealth(config).then(
        (report) => {
          res.writeHead(report.status === 'ok' ? 200 : 503, { 'content-type': 'application/json' });
          res.end(JSON.stringify(report));
        },
        () => {
          res.writeHead(500).end();
        },
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
  });
}
