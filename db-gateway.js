// Database gateway for the Vendor Sync mock. Exposes the SOURCE table and the two LOG tables over HTTPS/JSON
// so Boomi can use its HTTP Client connector (the Boomi cloud sandbox blocks modern JDBC drivers).
// All routes live under /db and require the same x-api-key as the rest of the mock API.
const SOURCE_COLS = `row_id, vendor_id, vendor_name, tax_id, email, phone, addr_line1, addr_line2, city, state,
  country, postal_code, payment_terms, status, to_char(last_updated,'YYYY-MM-DD"T"HH24:MI:SS') AS last_updated`;

const toInt = (v, d = null) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const asArray = (b) => (Array.isArray(b) ? b : b && Array.isArray(b.records) ? b.records : [b]);
const asText = (v) => (v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v));

module.exports = function createGateway(getPool, { send, err, readBody }) {
  return async function handle(req, res, url, path, method) {
    if (!path.startsWith('/db/') && path !== '/db') return false;
    const pool = getPool();
    if (!pool) { err(res, 503, 'Database not configured', ['set the DATABASE_URL environment variable']); return true; }
    try {
      // GET /db/health
      if (path === '/db/health' && method === 'GET') {
        const r = await pool.query('SELECT COUNT(*)::int AS source_rows FROM vendor_source');
        send(res, 200, { status: 'UP', sourceRows: r.rows[0].source_rows }); return true;
      }

      // GET /db/source/vendors?limit=&offset=      all source rows (default up to 1000), ordered by row_id
      if (path === '/db/source/vendors' && method === 'GET') {
        const limit = Math.min(toInt(url.searchParams.get('limit'), 1000), 1000);
        const offset = Math.max(toInt(url.searchParams.get('offset'), 0), 0);
        const total = await pool.query('SELECT COUNT(*)::int AS n FROM vendor_source');
        const r = await pool.query(`SELECT ${SOURCE_COLS} FROM vendor_source ORDER BY row_id LIMIT $1 OFFSET $2`, [limit, offset]);
        send(res, 200, { data: r.rows, offset, limit, totalRecords: total.rows[0].n }); return true;
      }

      // POST /db/run-log      one object, an array, or {records:[...]}
      if (path === '/db/run-log' && method === 'POST') {
        const body = await readBody(req);
        if (body === null) { err(res, 400, 'Invalid JSON'); return true; }
        const recs = asArray(body);
        for (const x of recs) if (!x || !x.run_id) { err(res, 400, 'Validation failed', ['run_id is required on every record']); return true; }
        for (const x of recs) {
          await pool.query(
            `INSERT INTO vendor_run_log (run_id, vendor_id, source_row_id, action, outcome, error_category, http_code, retry_count)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [x.run_id, x.vendor_id ?? null, toInt(x.source_row_id), x.action ?? null, x.outcome ?? null,
             x.error_category || null, toInt(x.http_code), toInt(x.retry_count, 0)]);
        }
        send(res, 201, { inserted: recs.length }); return true;
      }

      // GET /db/run-summary?run_id=
      if (path === '/db/run-summary' && method === 'GET') {
        const runId = url.searchParams.get('run_id');
        if (!runId) { err(res, 400, 'Bad request', ['run_id is required']); return true; }
        const o = await pool.query('SELECT outcome, COUNT(*)::int AS n FROM vendor_run_log WHERE run_id=$1 GROUP BY outcome', [runId]);
        const c = await pool.query(
          `SELECT error_category, COUNT(*)::int AS n FROM vendor_run_log
           WHERE run_id=$1 AND outcome='FAILED' GROUP BY error_category`, [runId]);
        const by = (k) => (o.rows.find(r => r.outcome === k) || { n: 0 }).n;
        const cats = {}; c.rows.forEach(r => (cats[r.error_category || 'UNKNOWN'] = r.n));
        send(res, 200, { runId, created: by('CREATED'), updated: by('UPDATED'), failed: by('FAILED'),
                         total: o.rows.reduce((s, r) => s + r.n, 0), failedByCategory: cats }); return true;
      }

      // POST /db/error-log    one object, an array, or {records:[...]}
      if (path === '/db/error-log' && method === 'POST') {
        const body = await readBody(req);
        if (body === null) { err(res, 400, 'Invalid JSON'); return true; }
        const recs = asArray(body);
        for (const x of recs) if (!x || !x.run_id) { err(res, 400, 'Validation failed', ['run_id is required on every record']); return true; }
        const ids = [];
        for (const x of recs) {
          const r = await pool.query(
            `INSERT INTO vendor_error_log (run_id, vendor_id, payload, error_step, error_category, http_code, error_message, retry_count, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING error_id`,
            [x.run_id, x.vendor_id ?? null, asText(x.payload), x.error_step ?? null, x.error_category ?? null,
             toInt(x.http_code), x.error_message ?? null, toInt(x.retry_count, 0), x.status || 'NEW']);
          ids.push(r.rows[0].error_id);
        }
        send(res, 201, { inserted: ids.length, errorIds: ids }); return true;
      }

      // GET /db/error-log?status=NEW&run_id=&category=
      if (path === '/db/error-log' && method === 'GET') {
        const where = []; const p = [];
        const add = (col, v) => { if (v) { p.push(v); where.push(`${col}=$${p.length}`); } };
        add('status', url.searchParams.get('status'));
        add('run_id', url.searchParams.get('run_id'));
        add('error_category', url.searchParams.get('category'));
        const r = await pool.query(
          `SELECT error_id, run_id, vendor_id, payload, error_step, error_category, http_code, error_message, retry_count, status,
                  to_char(created_at,'YYYY-MM-DD"T"HH24:MI:SS') AS created_at, to_char(updated_at,'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at
           FROM vendor_error_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY error_id`, p);
        send(res, 200, { data: r.rows, totalRecords: r.rows.length }); return true;
      }

      // PUT /db/error-log/{id}   body: any of status, retry_count, http_code, error_message, error_category
      let m = path.match(/^\/db\/error-log\/(\d+)$/);
      if (m && method === 'PUT') {
        const body = await readBody(req);
        if (body === null) { err(res, 400, 'Invalid JSON'); return true; }
        const r = await pool.query(
          `UPDATE vendor_error_log SET status=COALESCE($2,status), retry_count=COALESCE($3,retry_count),
             http_code=COALESCE($4,http_code), error_message=COALESCE($5,error_message),
             error_category=COALESCE($6,error_category), updated_at=NOW()
           WHERE error_id=$1 RETURNING error_id, status, retry_count`,
          [toInt(m[1]), body.status ?? null, toInt(body.retry_count), toInt(body.http_code), body.error_message ?? null, body.error_category ?? null]);
        if (!r.rows.length) { err(res, 404, 'Not found', ['error_id ' + m[1] + ' does not exist']); return true; }
        send(res, 200, r.rows[0]); return true;
      }

      // POST /db/admin/clear-logs   empty both log tables (between test runs)
      if (path === '/db/admin/clear-logs' && method === 'POST') {
        await pool.query('TRUNCATE vendor_run_log, vendor_error_log RESTART IDENTITY');
        send(res, 200, { status: 'cleared' }); return true;
      }

      err(res, 404, 'Route not found', [method + ' ' + path]); return true;
    } catch (e) {
      console.error('DB gateway error:', e.message);
      err(res, 500, 'Database error', [e.message]); return true;
    }
  };
};
