#!/usr/bin/env node
'use strict';

/**
 * Production-ready, zero-dependency Node.js server for Render / Railway.
 *
 * Features:
 * - Binds to 0.0.0.0:$PORT (required by Render / Railway)
 * - Persistent storage via DATA_DIR (e.g., /var/data on Render Persistent Disk)
 * - Privacy-safe public API: visitors only see busy time slots, never other patients' PII
 * - Staff Admin PIN protection (ADMIN_PIN env var) for viewing full patient schedule & Zapier logs
 * - Server-side conflict prevention & private ZAPIER_WEBHOOK_URL relay (no CORS, no exposed URL)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ZAPIER_WEBHOOK_URL = (process.env.ZAPIER_WEBHOOK_URL || '').trim();
const ADMIN_PIN = (process.env.ADMIN_PIN || '1234').trim();
const DATA_DIR = path.resolve(process.env.DATA_DIR || __dirname);
const DATA_FILE = path.join(DATA_DIR, 'bookings.json');
const LOGS_FILE = path.join(DATA_DIR, 'webhook-logs.json');
const CONFIG_FILE = path.join(DATA_DIR, 'clinic-config.json');
const HTML_FILE = path.join(__dirname, 'index.html');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw ? JSON.parse(raw) : fallback;
  } catch (err) {
    console.error(`Failed to read ${path.basename(filePath)}:`, err.message);
    return fallback;
  }
}

function writeJsonFile(filePath, data) {
  ensureDataDir();
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function isAdminAuthorized(req) {
  const provided = String(req.headers['x-admin-pin'] || '').trim();
  if (!provided || !ADMIN_PIN) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(ADMIN_PIN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function hhmmToMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

function hasSlotConflict(bookings, { date, startTime, endTime, dentistId }, excludeId = null) {
  const start = hhmmToMinutes(startTime);
  const end = hhmmToMinutes(endTime);
  return bookings.some(b =>
    b.status !== 'cancelled' &&
    b.id !== excludeId &&
    b.date === date &&
    b.dentistId === dentistId &&
    start < hhmmToMinutes(b.endTime) &&
    end > hhmmToMinutes(b.startTime)
  );
}

function getEffectiveWebhookUrl(clientOverride) {
  const savedConfig = readJsonFile(CONFIG_FILE, {});
  return (ZAPIER_WEBHOOK_URL || savedConfig.webhookUrl || clientOverride || '').trim();
}

async function forwardToZapier(eventType, payload, clientOverrideUrl = '') {
  const url = getEffectiveWebhookUrl(clientOverrideUrl);
  const entry = {
    id: 'WH-' + Math.random().toString(36).slice(2, 7).toUpperCase(),
    timestamp: new Date().toISOString(),
    event: eventType || (payload && payload.event) || 'appointment.event',
    bookingId: (payload && payload.booking_id) || 'TEST',
    urgency: (payload && payload.urgency) || 'routine',
    status: 'simulated',
    detail: 'No ZAPIER_WEBHOOK_URL configured (logged on server)',
    payload
  };

  if (url) {
    if (!/^https:\/\/hooks\.zapier\.com\/hooks\/catch\//i.test(url)) {
      entry.status = 'error';
      entry.detail = 'Rejected URL: must start with https://hooks.zapier.com/hooks/catch/';
    } else {
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const text = await resp.text();
        entry.status = resp.ok ? 'delivered' : 'error';
        entry.detail = resp.ok
          ? `HTTP ${resp.status} — Received by Zapier`
          : `HTTP ${resp.status}: ${text.slice(0, 120)}`;
      } catch (err) {
        entry.status = 'error';
        entry.detail = err.message;
      }
    }
  }

  const logs = readJsonFile(LOGS_FILE, []);
  logs.unshift(entry);
  writeJsonFile(LOGS_FILE, logs.slice(0, 50));
  return entry;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  // Serve index.html
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      const html = fs.readFileSync(HTML_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('index.html not found');
    }
    return;
  }

  // Health check (used by Render / Railway)
  if (req.method === 'GET' && pathname === '/api/health') {
    const savedConfig = readJsonFile(CONFIG_FILE, {});
    const publicConfig = Object.assign({}, savedConfig);
    delete publicConfig.webhookUrl; // Never leak webhook URL publicly
    sendJson(res, 200, {
      ok: true,
      serverWebhookConfigured: Boolean(ZAPIER_WEBHOOK_URL || savedConfig.webhookUrl),
      envWebhookLocked: Boolean(ZAPIER_WEBHOOK_URL),
      clinicConfig: publicConfig
    });
    return;
  }

  // Public busy slots ONLY (zero patient PII exposed)
  if (req.method === 'GET' && pathname === '/api/busy-slots') {
    const bookings = readJsonFile(DATA_FILE, []);
    const busy = bookings
      .filter(b => b.status !== 'cancelled')
      .map(b => ({
        date: b.date,
        startTime: b.startTime,
        endTime: b.endTime,
        dentistId: b.dentistId
      }));
    sendJson(res, 200, { busy });
    return;
  }

  // Public: Create a new dental booking (server-side conflict check + Zapier relay)
  if (req.method === 'POST' && pathname === '/api/bookings') {
    try {
      const body = await readJsonBody(req);
      const booking = body.booking;
      const zapierPayload = body.zapierPayload;
      if (!booking || !booking.date || !booking.startTime || !booking.endTime || !booking.dentistId || !booking.patientName || !booking.patientEmail) {
        return sendJson(res, 400, { ok: false, error: 'Missing required booking fields.' });
      }
      const bookings = readJsonFile(DATA_FILE, []);
      if (hasSlotConflict(bookings, booking)) {
        return sendJson(res, 409, { ok: false, error: 'That time slot was just booked. Please pick another time.' });
      }
      bookings.unshift(booking);
      writeJsonFile(DATA_FILE, bookings);
      const webhook = await forwardToZapier('appointment.created', zapierPayload || booking);
      return sendJson(res, 201, { ok: true, booking, webhook });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Public self-service lookup/cancel by Booking ID + Email (safe for patients)
  if (req.method === 'POST' && pathname === '/api/bookings/self-cancel') {
    try {
      const body = await readJsonBody(req);
      const id = String(body.bookingId || '').trim().toUpperCase();
      const email = String(body.email || '').trim().toLowerCase();
      const bookings = readJsonFile(DATA_FILE, []);
      const target = bookings.find(b => b.id.toUpperCase() === id && b.status !== 'cancelled');
      if (!target) {
        return sendJson(res, 404, { ok: false, error: `Active booking ${id} not found.` });
      }
      if (!isAdminAuthorized(req) && target.patientEmail.toLowerCase() !== email) {
        return sendJson(res, 403, { ok: false, error: 'Email does not match that booking ID.' });
      }
      target.status = 'cancelled';
      writeJsonFile(DATA_FILE, bookings);
      const webhook = await forwardToZapier('appointment.cancelled', body.zapierPayload || target);
      return sendJson(res, 200, { ok: true, booking: target, webhook });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Admin: Verify PIN & fetch full schedule + logs + clinic config
  if (req.method === 'GET' && pathname === '/api/admin/state') {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: 'Invalid staff PIN' });
    }
    const savedConfig = readJsonFile(CONFIG_FILE, {});
    return sendJson(res, 200, {
      ok: true,
      bookings: readJsonFile(DATA_FILE, []),
      webhookLogs: readJsonFile(LOGS_FILE, []),
      clinicConfig: savedConfig,
      envWebhookLocked: Boolean(ZAPIER_WEBHOOK_URL)
    });
  }

  // Admin: Reschedule or Cancel any booking
  if (req.method === 'PATCH' && pathname.startsWith('/api/admin/bookings/')) {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    }
    try {
      const bookingId = decodeURIComponent(pathname.split('/').pop() || '').toUpperCase();
      const body = await readJsonBody(req);
      const bookings = readJsonFile(DATA_FILE, []);
      const target = bookings.find(b => b.id.toUpperCase() === bookingId && b.status !== 'cancelled');
      if (!target) {
        return sendJson(res, 404, { ok: false, error: `Active booking ${bookingId} not found.` });
      }
      if (body.action === 'cancel') {
        target.status = 'cancelled';
        writeJsonFile(DATA_FILE, bookings);
        const webhook = await forwardToZapier('appointment.cancelled', body.zapierPayload || target);
        return sendJson(res, 200, { ok: true, booking: target, webhook });
      }
      if (body.action === 'reschedule') {
        const candidate = { date: body.date, startTime: body.startTime, endTime: body.endTime, dentistId: target.dentistId };
        if (hasSlotConflict(bookings, candidate, target.id)) {
          return sendJson(res, 409, { ok: false, error: 'New time slot conflicts with another booking.' });
        }
        target.date = body.date;
        target.startTime = body.startTime;
        target.endTime = body.endTime;
        target.status = 'rescheduled';
        writeJsonFile(DATA_FILE, bookings);
        const webhook = await forwardToZapier('appointment.rescheduled', body.zapierPayload || target);
        return sendJson(res, 200, { ok: true, booking: target, webhook });
      }
      return sendJson(res, 400, { ok: false, error: 'Unsupported action' });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Admin: Save clinic settings / webhook URL
  if (req.method === 'PUT' && pathname === '/api/admin/config') {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    }
    try {
      const body = await readJsonBody(req);
      const existing = readJsonFile(CONFIG_FILE, {});
      const updated = Object.assign({}, existing, body.config || {});
      writeJsonFile(CONFIG_FILE, updated);
      return sendJson(res, 200, { ok: true, clinicConfig: updated });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Admin: Send test Zapier payload or clear webhook logs
  if (req.method === 'POST' && pathname === '/api/admin/test-webhook') {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    }
    try {
      const body = await readJsonBody(req);
      const webhook = await forwardToZapier('appointment.created', body.payload || {}, body.webhookUrl || '');
      return sendJson(res, 200, { ok: true, webhook });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'DELETE' && pathname === '/api/admin/logs') {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    }
    writeJsonFile(LOGS_FILE, []);
    return sendJson(res, 200, { ok: true });
  }

  sendJson(res, 404, { error: 'Not found' });
});

if (require.main === module) {
  ensureDataDir();
  server.listen(PORT, HOST, () => {
    console.log(`Dental Booking Agent listening on http://${HOST}:${PORT}`);
    console.log(`Data directory: ${DATA_DIR}`);
    console.log(
      ZAPIER_WEBHOOK_URL
        ? 'ZAPIER_WEBHOOK_URL is configured (server-side relay active).'
        : 'ZAPIER_WEBHOOK_URL not set (set it in Render/Railway env vars or Staff Admin panel).'
    );
  });
}

module.exports = { server, forwardToZapier, hasSlotConflict };
