// Tiny bank used to self-test the GitHub Action. BUGS=missing-credit drops the credit leg.
import { createServer } from 'node:http';
const bug = process.env.BUGS === 'missing-credit';
let ledger = [];
let n = 0;
createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const send = (status, body) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(body === undefined ? '' : JSON.stringify(body)));
    if (req.method === 'POST' && req.url === '/__reset') return (ledger = []), (n = 0), send(204);
    if (req.method === 'POST' && req.url === '/transfers') {
      const { from, to, amount_minor } = JSON.parse(raw || '{}');
      const txId = `tx${++n}`;
      ledger.push({ txId, account: from, direction: 'debit', amount_minor });
      if (!bug) ledger.push({ txId, account: to, direction: 'credit', amount_minor });
      return send(201, { id: txId });
    }
    if (req.method === 'GET' && req.url === '/ledger') return send(200, { entries: ledger });
    send(404, { error: 'not found' });
  });
}).listen(Number(process.env.PORT ?? 4099), '127.0.0.1');
