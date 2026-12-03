// Mock Vendor API: paginated list, lookup by ID, create, update.
// Zero dependencies. Run: node server.js   (default port 3000)
const http = require("http");
const { URL } = require("url");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || "demo-key-123"; // sent by Boomi in the x-api-key header; set API_KEY in Render to override

let vendors, attempts;
function seed() {
  vendors = new Map();
  attempts = {};
  // V0001-V0012 already exist in the target, so Boomi takes the UPDATE path for them
  for (let i = 1; i <= 12; i++) {
    const id = "V" + String(i).padStart(4, "0");
    vendors.set(id, {
      vendorId: id, name: "OLD NAME " + id, taxId: "OLD", status: "ACTIVE",
      contact: { email: "old@example.com", phone: "0000000000" },
      address: { line1: "Old St", line2: "", city: "Old City", state: "NA", countryCode: "IN", postalCode: "000000" },
      paymentTerms: "NET30", lastModified: "2026-01-01T00:00:00"
    });
  }
}
seed();

const send = (res, code, body) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
const err = (res, code, message, details) => send(res, code, { error: message, details: details || [] });

function validate(v) {
  const d = [];
  if (!v.vendorId) d.push("vendorId is required");
  if (!v.name) d.push("name is required");
  if (v.contact && v.contact.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.contact.email)) d.push("contact.email is invalid");
  if (v.status && !["ACTIVE", "INACTIVE"].includes(v.status)) d.push("status must be ACTIVE or INACTIVE");
  return d;
}

// Failure simulation for write calls (POST/PUT) so every error path can be tested
function simulate(id, res) {
  if (id === "V0097") { err(res, 400, "Business rule rejected this vendor"); return true; }   // never retry
  if (id === "V0099") { err(res, 500, "Internal server error (permanent)"); return true; }   // retries exhausted
  if (id === "V0098") {                                                                       // recovers on 3rd attempt
    attempts[id] = (attempts[id] || 0) + 1;
    if (attempts[id] <= 2) { err(res, 503, "Service temporarily unavailable (attempt " + attempts[id] + ")"); return true; }
  }
  return false;
}

const readBody = (req) => new Promise((resolve) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch { resolve(null); } });
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "");
  console.log(new Date().toISOString(), req.method, req.url);

  if (path === "/health") return send(res, 200, { status: "UP" });
  if (path === "/admin/reset" && req.method === "POST") { seed(); return send(res, 200, { message: "reset done", count: vendors.size }); }

  if (req.headers["x-api-key"] !== API_KEY) return err(res, 401, "Missing or invalid x-api-key");

  // GET /vendors?page=1&pageSize=5[&vendorId=V0001]  -> paginated envelope
  if (path === "/vendors" && req.method === "GET") {
    let list = [...vendors.values()];
    const vid = url.searchParams.get("vendorId");
    if (vid) list = list.filter((v) => v.vendorId === vid);
    const pageSize = Math.min(parseInt(url.searchParams.get("pageSize") || "5", 10), 100);
    const page = Math.max(parseInt(url.searchParams.get("page") || "1", 10), 1);
    const totalRecords = list.length;
    const totalPages = Math.max(Math.ceil(totalRecords / pageSize), 1);
    return send(res, 200, { data: list.slice((page - 1) * pageSize, page * pageSize), page, pageSize, totalPages, totalRecords });
  }

  // GET /vendors/{id}
  const m = path.match(/^\/vendors\/([^/]+)$/);
  if (m && req.method === "GET") {
    const v = vendors.get(m[1]);
    return v ? send(res, 200, v) : err(res, 404, "Vendor " + m[1] + " not found");
  }

  // POST /vendors  -> create
  if (path === "/vendors" && req.method === "POST") {
    const body = await readBody(req);
    if (!body) return err(res, 400, "Invalid JSON");
    if (simulate(body.vendorId, res)) return;
    const d = validate(body);
    if (d.length) return err(res, 400, "Validation failed", d);
    if (vendors.has(body.vendorId)) return err(res, 409, "Vendor already exists");
    vendors.set(body.vendorId, body);
    return send(res, 201, body);
  }

  // PUT /vendors/{id}  -> update
  if (m && req.method === "PUT") {
    const body = await readBody(req);
    if (!body) return err(res, 400, "Invalid JSON");
    body.vendorId = body.vendorId || m[1];
    if (simulate(m[1], res)) return;
    const d = validate(body);
    if (d.length) return err(res, 400, "Validation failed", d);
    if (!vendors.has(m[1])) return err(res, 404, "Vendor " + m[1] + " not found");
    vendors.set(m[1], body);
    return send(res, 200, body);
  }

  err(res, 404, "Route not found");
}).listen(PORT, () => console.log("Mock Vendor API running on http://localhost:" + PORT));
