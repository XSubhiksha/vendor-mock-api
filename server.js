// Mock Target Vendor API for the Vendor Sync use case. Zero dependencies (Node 16+).
//   node server.js            -> http://localhost:3000
//   API_KEY=secret PORT=3000 node server.js
const http = require('http');
const { URL } = require('url');
const createGateway = require('./db-gateway');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || 'vendor-api-key-123';
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 5;

let vendors = new Map();   // vendorId -> vendor
let attempts = {};         // vendorId -> number of POST attempts (for flaky vendors)

function reset() {
  vendors = new Map();
  attempts = {};
  // 12 pre-existing vendors, so /vendors?pageSize=5 gives 3 pages (5,5,2)
  for (let i = 1; i <= 12; i++) {
    const id = 'V' + String(i).padStart(4, '0');
    vendors.set(id, {
      vendorId: id, name: 'OLD NAME ' + id, taxId: 'OLD' + id,
      contact: { email: 'old@' + id.toLowerCase() + '.com', phone: '0000000000' },
      address: { line1: 'Old Address', line2: '', city: 'Old City', state: 'Old State', countryCode: 'IN', postalCode: '000000' },
      paymentTerms: 'NET30', status: 'ACTIVE', lastModified: '2026-01-01T00:00:00'
    });
  }
}
reset();

// Optional database gateway (needs DATABASE_URL and the 'pg' package; the rest of the mock works without it)
let pgPool = null;
function getPool() {
  if (pgPool || !process.env.DATABASE_URL) return pgPool;
  const { Pool } = require('pg');
  pgPool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, ssl: { rejectUnauthorized: false } });
  pgPool.on('error', (e) => console.error('pg pool error', e.message));
  return pgPool;
}

function send(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}
const err = (res, code, error, details) => send(res, code, { error, details: details || [] });

function validate(v) {
  const d = [];
  if (!v || typeof v !== 'object') return ['body must be a JSON object'];
  if (!v.vendorId || !String(v.vendorId).trim()) d.push('vendorId is required');
  if (!v.name || !String(v.name).trim()) d.push('name is required');
  if (v.status && !['ACTIVE', 'INACTIVE'].includes(v.status)) d.push('status must be ACTIVE or INACTIVE');
  return d;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', c => (data += c));
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve(null); } });
  });
}

const gateway = createGateway(getPool, { send, err, readBody });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;
  const t = new Date().toISOString();
  res.on('finish', () => console.log(`${t} ${method} ${req.url} -> ${res.statusCode}`));

  if (path === '/health') return send(res, 200, { status: 'UP', vendors: vendors.size });

  // every other call needs the key
  if (req.headers['x-api-key'] !== API_KEY) return err(res, 401, 'Unauthorized', ['missing or invalid x-api-key']);

  if (await gateway(req, res, url, path, method)) return;

  if (path === '/admin/reset' && method === 'POST') { reset(); return send(res, 200, { status: 'reset', vendors: vendors.size }); }
  if (path === '/admin/vendors' && method === 'GET') return send(res, 200, { count: vendors.size, vendors: [...vendors.values()] });

  // GET /vendors?vendorId=&page=&pageSize=   (paginated envelope)
  if (path === '/vendors' && method === 'GET') {
    let page = parseInt(url.searchParams.get('page') || '1', 10);
    let pageSize = parseInt(url.searchParams.get('pageSize') || String(DEFAULT_PAGE_SIZE), 10);
    if (!(page >= 1)) return err(res, 400, 'Bad request', ['page must be >= 1']);
    if (!(pageSize >= 1) || pageSize > MAX_PAGE_SIZE) return err(res, 400, 'Bad request', [`pageSize must be 1..${MAX_PAGE_SIZE}`]);
    let list = [...vendors.values()];
    const vid = url.searchParams.get('vendorId');
    if (vid !== null) list = list.filter(v => v.vendorId === vid);   // exact match
    const totalRecords = list.length;
    const totalPages = Math.max(1, Math.ceil(totalRecords / pageSize));
    const data = list.slice((page - 1) * pageSize, page * pageSize);
    return send(res, 200, { data, page, pageSize, totalPages, totalRecords });
  }

  // GET /vendors/{id}
  let m = path.match(/^\/vendors\/([^/]+)$/);
  if (m && method === 'GET') {
    const v = vendors.get(decodeURIComponent(m[1]));
    return v ? send(res, 200, v) : err(res, 404, 'Not found', ['vendor ' + m[1] + ' does not exist']);
  }

  // POST /vendors  (create)
  if (path === '/vendors' && method === 'POST') {
    const body = await readBody(req);
    if (body === null) return err(res, 400, 'Invalid JSON');
    const id = body.vendorId;
    // failure injection for the test vendors
    if (id === 'V0097') return err(res, 400, 'Validation failed', ['taxId format rejected for V0097']);
    if (id === 'V0099') return err(res, 500, 'Internal server error', ['simulated permanent 500']);
    if (id === 'V0098') {
      attempts[id] = (attempts[id] || 0) + 1;
      if (attempts[id] <= 2) return err(res, 503, 'Service unavailable', ['simulated outage, attempt ' + attempts[id]]);
    }
    const d = validate(body);
    if (d.length) return err(res, 400, 'Validation failed', d);
    if (vendors.has(id)) return err(res, 409, 'Conflict', ['vendor ' + id + ' already exists']);
    vendors.set(id, body);
    return send(res, 201, body);
  }

  // PUT /vendors/{id}  (update)
  if (m && method === 'PUT') {
    const id = decodeURIComponent(m[1]);
    const body = await readBody(req);
    if (body === null) return err(res, 400, 'Invalid JSON');
    if (!vendors.has(id)) return err(res, 404, 'Not found', ['vendor ' + id + ' does not exist']);
    const d = validate({ vendorId: id, ...body });
    if (d.length) return err(res, 400, 'Validation failed', d);
    const updated = { ...body, vendorId: id };
    vendors.set(id, updated);
    return send(res, 200, updated);
  }

  return err(res, 404, 'Route not found', [method + ' ' + path]);
});

server.listen(PORT, () => console.log(`Mock Vendor API on http://localhost:${PORT}  (x-api-key required, key from API_KEY env, default "${API_KEY}")`));
