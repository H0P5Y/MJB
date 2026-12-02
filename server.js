const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

loadEnvFile();

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const DATA_PATH = process.env.DATABASE_PATH
  ? path.resolve(process.env.DATABASE_PATH)
  : path.join(__dirname, "data", "fanclub.sqlite");
const MAX_BODY_BYTES = 16 * 1024;
const APPOINTMENT_PRICE_CENTS = 17500;
const CHECKOUT_WINDOW_MS = 35 * 60 * 1000;

const products = {
  live_ticket: {
    id: "live_ticket",
    name: "Live show ticket",
    description: "Sample listing · replace with an authorized event and ticket details.",
    amount: 12500,
    interval: null,
    type: "ticket",
  },
  gold_membership: {
    id: "gold_membership",
    name: "Gold fan membership",
    description: "Sample listing · replace with authorized membership benefits.",
    amount: 4900,
    interval: "year",
    type: "membership",
  },
};

fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
const database = new DatabaseSync(DATA_PATH);
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS appointments (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    slot TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed')),
    expires_at TEXT NOT NULL,
    stripe_session_id TEXT UNIQUE,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_active_booking_per_slot
    ON appointments(slot)
    WHERE status IN ('pending', 'confirmed');
`);

function loadEnvFile() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match || match[1].startsWith("#") || process.env[match[1]] !== undefined) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
    process.env[match[1]] = value;
  }
}

function stripeKey() {
  const key = process.env.STRIPE_SECRET_KEY || "";
  return key.startsWith("sk_test_") ? key : null;
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(data));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body is too large"), { status: 413 }));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON"), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function cleanExpiredAppointments() {
  database.prepare(`
    DELETE FROM appointments
    WHERE status = 'pending' AND expires_at <= ?
  `).run(new Date().toISOString());
}

function getAvailableSlots(now = new Date()) {
  cleanExpiredAppointments();
  const booked = new Set(
    database.prepare("SELECT slot FROM appointments").all().map((row) => row.slot),
  );
  const slots = [];
  const eligibleDays = new Set([3, 5, 6]);

  for (let offset = 1; offset <= 21; offset += 1) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
    if (!eligibleDays.has(day.getUTCDay())) continue;
    const date = day.toISOString().slice(0, 10);
    for (const time of ["18:00", "19:00"]) {
      const value = `${date} ${time}`;
      if (booked.has(value)) continue;
      const labelDate = new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        weekday: "short",
        month: "short",
        day: "numeric",
      }).format(day);
      const [hour, minute] = time.split(":").map(Number);
      const labelTime = `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
      slots.push({ value, label: `${labelDate} · ${labelTime} ET` });
    }
  }
  return slots;
}

function stripeForm(fields) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) body.set(key, String(value));
  return body;
}

async function stripeRequest(endpoint, options = {}) {
  const key = stripeKey();
  if (!key) throw Object.assign(new Error("Test-mode checkout is not configured."), { status: 503 });

  const response = await fetch(`https://api.stripe.com/v1/${endpoint}`, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${key}`,
      ...(options.body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: options.body,
  });
  const result = await response.json();
  if (!response.ok) {
    const message = result.error && result.error.message
      ? result.error.message
      : "Stripe could not complete the request.";
    throw Object.assign(new Error(message), { status: response.status });
  }
  return result;
}

async function createCheckout(product, appointmentId, customerEmail) {
  const fields = {
    mode: "payment",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][product_data][name]": product.name,
    "line_items[0][price_data][unit_amount]": product.amount,
    "line_items[0][quantity]": 1,
    success_url: `${BASE_URL}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${BASE_URL}/?checkout=cancel`,
  };
  if (appointmentId) {
    fields.expires_at = Math.floor(Date.now() / 1000) + 31 * 60;
    fields.customer_email = customerEmail;
  }
  if (product.interval) {
    fields["line_items[0][price_data][recurring][interval]"] = product.interval;
    fields.mode = "subscription";
  }
  if (appointmentId) fields["metadata[appointment_id]"] = appointmentId;
  if (product.id) fields["metadata[product_id]"] = product.id;

  const session = await stripeRequest("checkout/sessions", {
    method: "POST",
    body: stripeForm(fields),
  });
  return session;
}

function reserveAppointment({ name, email, slot }) {
  cleanExpiredAppointments();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CHECKOUT_WINDOW_MS).toISOString();
  try {
    const result = database.prepare(`
      INSERT INTO appointments (name, email, slot, status, expires_at, created_at)
      VALUES (?, ?, ?, 'pending', ?, ?)
    `).run(name.trim(), email.trim().toLowerCase(), slot, expiresAt, now.toISOString());
    return Number(result.lastInsertRowid);
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      throw Object.assign(new Error("That appointment time was just booked. Please choose another."), {
        status: 409,
      });
    }
    throw error;
  }
}

function confirmAppointment(appointmentId, sessionId) {
  if (!appointmentId) return;
  database.prepare(`
    UPDATE appointments
    SET status = 'confirmed', stripe_session_id = ?, expires_at = ?
    WHERE id = ? AND status = 'pending'
  `).run(sessionId, "9999-12-31T23:59:59.999Z", appointmentId);
}

function verifyWebhookSignature(rawBody, signatureHeader, secret) {
  if (!signatureHeader || !secret) return false;
  const parts = signatureHeader.split(",").map((part) => part.split("=", 2));
  const timestamp = parts.find(([key]) => key === "t")?.[1];
  const signatures = parts.filter(([key]) => key === "v1").map(([, value]) => value);
  if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return signatures.some((signature) => {
    const actual = Buffer.from(signature, "hex");
    const wanted = Buffer.from(expected, "hex");
    return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
  });
}

function updateAppointmentForSession(session, status) {
  const appointmentId = Number(session.metadata && session.metadata.appointment_id);
  if (!Number.isSafeInteger(appointmentId) || appointmentId < 1) return;
  if (status === "confirmed" && session.payment_status === "paid") {
    confirmAppointment(appointmentId, session.id);
  }
  if (status === "expired") {
    database.prepare(`
      DELETE FROM appointments WHERE id = ? AND status = 'pending'
    `).run(appointmentId);
  }
}

async function handleApi(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/config") {
    return sendJson(response, 200, { checkoutEnabled: Boolean(stripeKey()) });
  }
  if (request.method === "GET" && url.pathname === "/api/products") {
    return sendJson(response, 200, {
      products: Object.values(products).map(({ id, name, description, amount, type }) => ({
        id,
        name,
        description,
        amount,
        type,
      })),
    });
  }
  if (request.method === "GET" && url.pathname === "/api/appointments/slots") {
    return sendJson(response, 200, { slots: getAvailableSlots() });
  }
  if (request.method === "POST" && url.pathname === "/api/checkout") {
    const body = await readBody(request);
    const product = products[body.productId];
    if (!product) return sendJson(response, 400, { error: "Choose a valid item." });
    if (product.type === "membership") {
      return sendJson(response, 503, {
        error: "Gift-card and cryptocurrency payments are not configured yet.",
      });
    }
    const session = await createCheckout(product);
    return sendJson(response, 200, { url: session.url });
  }
  if (request.method === "POST" && url.pathname === "/api/appointments") {
    const body = await readBody(request);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const slot = typeof body.slot === "string" ? body.slot : "";
    if (name.length < 2 || name.length > 120) {
      return sendJson(response, 400, { error: "Enter a name between 2 and 120 characters." });
    }
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendJson(response, 400, { error: "Enter a valid email address." });
    }
    if (!getAvailableSlots().some((available) => available.value === slot)) {
      return sendJson(response, 400, { error: "Choose an available appointment time." });
    }
    if (!stripeKey()) {
      return sendJson(response, 503, { error: "Test-mode checkout is not configured yet." });
    }

    const appointmentId = reserveAppointment({ name, email, slot });
    try {
      const session = await createCheckout(
        { id: "appointment", name: "Virtual fan appointment", amount: APPOINTMENT_PRICE_CENTS },
        appointmentId,
        email,
      );
      database.prepare("UPDATE appointments SET stripe_session_id = ? WHERE id = ?")
        .run(session.id, appointmentId);
      return sendJson(response, 200, { url: session.url });
    } catch (error) {
      database.prepare("DELETE FROM appointments WHERE id = ? AND status = 'pending'").run(appointmentId);
      throw error;
    }
  }
  if (request.method === "POST" && url.pathname === "/api/checkout/verify") {
    const body = await readBody(request);
    if (typeof body.sessionId !== "string" || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(body.sessionId)) {
      return sendJson(response, 400, { error: "Invalid checkout session." });
    }
    const session = await stripeRequest(`checkout/sessions/${encodeURIComponent(body.sessionId)}`);
    const paid = session.payment_status === "paid";
    if (paid) updateAppointmentForSession(session, "confirmed");
    return sendJson(response, 200, { paid });
  }
  if (request.method === "POST" && url.pathname === "/api/webhook") {
    const rawBody = await readRawBody(request);
    if (!verifyWebhookSignature(rawBody, request.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET)) {
      return sendJson(response, 400, { error: "Invalid webhook signature." });
    }
    const event = JSON.parse(rawBody);
    if (event.type === "checkout.session.completed") {
      updateAppointmentForSession(event.data.object, "confirmed");
    } else if (event.type === "checkout.session.expired") {
      updateAppointmentForSession(event.data.object, "expired");
    }
    return sendJson(response, 200, { received: true });
  }
  return false;
}

function readRawBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body is too large"), { status: 413 }));
        request.destroy();
      }
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

const publicFiles = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
};

function createServer() {
  return http.createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
    );

    const url = new URL(request.url, BASE_URL);
    try {
      if (url.pathname.startsWith("/api/")) {
        const handled = await handleApi(request, response, url);
        if (handled !== false) return;
        return sendJson(response, 404, { error: "Not found." });
      }
      if (request.method !== "GET") return sendJson(response, 405, { error: "Method not allowed." });
      const file = publicFiles[url.pathname];
      if (!file) return sendJson(response, 404, { error: "Not found." });
      const contents = fs.readFileSync(path.join(__dirname, file[0]));
      response.writeHead(200, {
        "Content-Type": file[1],
        "Cache-Control": "no-cache",
      });
      response.end(contents);
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status === 500) console.error("Request failed:", error.message);
      if (!response.headersSent) sendJson(response, status, {
        error: status === 500 ? "Something went wrong. Please try again." : error.message,
      });
    }
  });
}

if (require.main === module) {
  createServer().listen(PORT, () => {
    console.log(`Fan experience site running at ${BASE_URL}`);
  });
}

module.exports = { createServer, database, getAvailableSlots };
