#!/usr/bin/env node
'use strict';

/**
 * Cycle 2 Production Server for Branded Dental Hospital Booking Agent
 * - Hospital branding config (name, tagline, brandColor, logoUrl, welcomeMessage, currency, hours)
 * - Conversational AI Chat API (/api/chat supporting Gemini or OpenAI, with graceful built-in fallback)
 * - Scannable QR Code API (/api/qr?format=svg|png) directing walk-in patients straight to chat
 * - Automated 1-Week Post-Visit Follow-Up Email scheduler (Zapier appointment.followup_due + optional direct SMTP)
 * - Privacy-safe public API + ADMIN_PIN protected Staff endpoints
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const nodemailer = require('nodemailer');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ZAPIER_WEBHOOK_URL = (process.env.ZAPIER_WEBHOOK_URL || '').trim();
const ADMIN_PIN = (process.env.ADMIN_PIN || '1234').trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
const DATA_DIR = path.resolve(process.env.DATA_DIR || __dirname);
const DATA_FILE = path.join(DATA_DIR, 'bookings.json');
const LOGS_FILE = path.join(DATA_DIR, 'webhook-logs.json');
const CONFIG_FILE = path.join(DATA_DIR, 'clinic-config.json');
const HTML_FILE = path.join(__dirname, 'index.html');

// Optional LLM Chat keys
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const OPENAI_API_KEY = (process.env.OPENAI_API_KEY || '').trim();
const OPENAI_MODEL = (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();

// Optional Direct SMTP for 1-Week Follow-Up Emails
const SMTP_HOST = (process.env.SMTP_HOST || '').trim();
const SMTP_PORT = Number(process.env.SMTP_PORT) || 587;
const SMTP_USER = (process.env.SMTP_USER || '').trim();
const SMTP_PASS = (process.env.SMTP_PASS || '').trim();
const SMTP_FROM = (process.env.SMTP_FROM || '').trim();

const DEFAULT_CLINIC_CONFIG = {
  clinicName: 'BrightSmile Dental Hospital',
  tagline: 'Gentle, Modern Dental Care for Every Smile',
  brandColor: '#0f766e',
  logoUrl: '',
  welcomeMessage: 'Welcome to BrightSmile Dental Hospital! Tell me what brings you in today — routine cleaning, whitening, braces, or an urgent toothache — and I will help you right away.',
  clinicPhone: '+92 51 555 0199',
  clinicWhatsapp: '+92 300 5550199',
  clinicAddress: 'Suite 204, Medical Plaza, Main Boulevard',
  mapsUrl: '',
  currency: 'PKR',
  startHour: 9,
  endHour: 18,
  slotStep: 30,
  openDays: [1, 2, 3, 4, 5, 6],
  followupEnabled: true,
  followupDays: 7,
  followupSubjectTemplate: '1-Week Check-In: {{dentist_name}} would like to see your condition — {{clinic_name}}',
  followupBodyTemplate: [
    'Dear {{patient_name}},',
    '',
    'It has been one week since your {{service_name}} visit at {{clinic_name}} on {{visit_date}}.',
    '{{dentist_name}} would like to see your condition and make sure you are healing comfortably with no pain or sensitivity.',
    '',
    'Please schedule a quick follow-up checkup here:',
    '{{rebook_url}}',
    '',
    'Or call/WhatsApp our front desk at {{clinic_phone}}.',
    '',
    'Warm regards,',
    '{{dentist_name}} & Care Team',
    '{{clinic_name}}',
    '{{clinic_address}}'
  ].join('\n'),
  publicBaseUrl: '',
  webhookUrl: ''
};

// ---------- Storage Helpers ----------
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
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

function getClinicConfig() {
  return Object.assign({}, DEFAULT_CLINIC_CONFIG, readJsonFile(CONFIG_FILE, {}));
}

function getPublicClinicConfig() {
  const cfg = getClinicConfig();
  delete cfg.webhookUrl; // Never expose webhook URL to public visitors
  return cfg;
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
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (e) { reject(new Error('Invalid JSON body')); }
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

function inferBaseUrl(req) {
  const cfg = getClinicConfig();
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  if (cfg.publicBaseUrl) return String(cfg.publicBaseUrl).trim().replace(/\/+$/, '');
  if (req) {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
    return `${proto}://${host}`;
  }
  return `http://localhost:${PORT}`;
}

function pad2(n) { return String(n).padStart(2, '0'); }

function addDaysToDateKey(dateKey, days) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function todayDateKeyUTC() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${pad2(now.getUTCMonth() + 1)}-${pad2(now.getUTCDate())}`;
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

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// ---------- 1-Week Post-Visit Follow-Up Email System ----------
function buildFollowupContent(booking, cfg, baseUrl) {
  const days = Math.max(1, Number(cfg.followupDays) || 7);
  const dueDate = booking.followupDueDate || addDaysToDateKey(booking.date, days);
  const dueIso = `${dueDate}T10:00:00Z`;
  const rebookUrl = `${baseUrl}/?mode=chat&followup=${encodeURIComponent(booking.id)}`;

  const vars = {
    patient_name: booking.patientName || 'Valued Patient',
    dentist_name: booking.dentistName || 'Your Dentist',
    service_name: booking.serviceName || 'dental',
    visit_date: booking.date || '',
    clinic_name: cfg.clinicName,
    clinic_phone: cfg.clinicPhone,
    clinic_address: cfg.clinicAddress,
    rebook_url: rebookUrl,
    booking_id: booking.id
  };

  const applyTemplate = tpl => String(tpl || '').replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] !== undefined ? vars[k] : '');
  const subject = applyTemplate(cfg.followupSubjectTemplate || DEFAULT_CLINIC_CONFIG.followupSubjectTemplate);
  const textBody = applyTemplate(cfg.followupBodyTemplate || DEFAULT_CLINIC_CONFIG.followupBodyTemplate);
  const brandColor = /^#[0-9a-fA-F]{6}$/.test(cfg.brandColor || '') ? cfg.brandColor : '#0f766e';

  const htmlBody = `<!DOCTYPE html>
<html><body style="margin:0;padding:24px;background:#f6f8f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#13201d;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #dce4e1;border-radius:12px;overflow:hidden;">
    <div style="background:${brandColor};color:#ffffff;padding:20px 24px;">
      <h1 style="margin:0;font-size:18px;font-weight:600;">${escapeHtml(cfg.clinicName)}</h1>
      <p style="margin:4px 0 0;font-size:13px;opacity:0.9;">${escapeHtml(cfg.tagline || '')}</p>
    </div>
    <div style="padding:24px;font-size:14px;line-height:1.6;">
      ${textBody.split('\n').map(line => line.trim() ? `<p style="margin:0 0 12px;">${escapeHtml(line)}</p>` : '').join('')}
      <div style="margin:22px 0;">
        <a href="${escapeHtml(rebookUrl)}" style="display:inline-block;background:${brandColor};color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600;font-size:14px;">Book Your Follow-Up Visit</a>
      </div>
      <p style="margin:0;font-size:12px;color:#566863;">Ref: ${escapeHtml(booking.id)} · ${escapeHtml(cfg.clinicPhone)} · ${escapeHtml(cfg.clinicAddress)}</p>
    </div>
  </div>
</body></html>`;

  return { dueDate, dueIso, rebookUrl, subject, textBody, htmlBody };
}

function isSmtpConfigured() {
  return Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);
}

async function sendDirectSmtpEmail({ to, subject, text, html, clinicName }) {
  if (!isSmtpConfigured()) {
    return { sent: false, reason: 'SMTP not configured' };
  }
  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS }
    });
    const info = await transporter.sendMail({
      from: SMTP_FROM || `"${clinicName}" <${SMTP_USER}>`,
      to,
      subject,
      text,
      html
    });
    return { sent: true, messageId: info.messageId };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

function getEffectiveWebhookUrl(clientOverride) {
  const cfg = getClinicConfig();
  return (ZAPIER_WEBHOOK_URL || cfg.webhookUrl || clientOverride || '').trim();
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
  writeJsonFile(LOGS_FILE, logs.slice(0, 60));
  return entry;
}

async function dispatchFollowupForBooking(booking, baseUrl) {
  const cfg = getClinicConfig();
  const fu = buildFollowupContent(booking, cfg, baseUrl);

  // 1. Optional Direct SMTP Email
  const smtpResult = await sendDirectSmtpEmail({
    to: booking.patientEmail,
    subject: fu.subject,
    text: fu.textBody,
    html: fu.htmlBody,
    clinicName: cfg.clinicName
  });

  // 2. Zapier Catch Hook event (appointment.followup_due)
  const zapPayload = {
    event: 'appointment.followup_due',
    booking_id: booking.id,
    clinic_name: cfg.clinicName,
    clinic_phone: cfg.clinicPhone,
    clinic_address: cfg.clinicAddress,
    dentist_name: booking.dentistName,
    service_name: booking.serviceName,
    original_visit_date: booking.date,
    patient_name: booking.patientName,
    patient_email: booking.patientEmail,
    patient_phone: booking.patientPhone,
    followup_due_date: fu.dueDate,
    followup_rebook_url: fu.rebookUrl,
    followup_email_subject: fu.subject,
    followup_email_body: fu.textBody,
    followup_email_html: fu.htmlBody,
    smtp_sent: smtpResult.sent,
    sent_at: new Date().toISOString()
  };

  const webhook = await forwardToZapier('appointment.followup_due', zapPayload);
  return { smtpResult, webhook, followup: fu };
}

async function runDueFollowupsSweep(baseUrl) {
  const cfg = getClinicConfig();
  if (!cfg.followupEnabled) return { processed: 0 };
  const today = todayDateKeyUTC();
  const bookings = readJsonFile(DATA_FILE, []);
  let processed = 0;

  for (const b of bookings) {
    if (b.status === 'cancelled') continue;
    if (b.followupStatus !== 'scheduled') continue;
    const due = b.followupDueDate || addDaysToDateKey(b.date, Number(cfg.followupDays) || 7);
    if (due <= today) {
      const res = await dispatchFollowupForBooking(b, baseUrl);
      b.followupStatus = 'sent';
      b.followupSentAt = new Date().toISOString();
      b.followupDeliveryNote = res.smtpResult.sent
        ? `Sent via SMTP & Zapier (${res.webhook.status})`
        : `Dispatched to Zapier (${res.webhook.status})`;
      processed++;
    }
  }
  if (processed > 0) writeJsonFile(DATA_FILE, bookings);
  return { processed };
}

// ---------- Conversational AI Chat (Gemini / OpenAI) ----------
function getAiProvider() {
  if (GEMINI_API_KEY) return 'gemini';
  if (OPENAI_API_KEY) return 'openai';
  return 'builtin';
}

function buildHospitalSystemPrompt(cfg, context) {
  const servicesList = (context.services || []).map(s => `- ${s.name} (${s.duration} min, Est. ${s.fee})`).join('\n');
  const dentistsList = (context.dentists || []).map(d => `- ${d.name} (${d.specialty})`).join('\n');
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const openDaysStr = (cfg.openDays || [1, 2, 3, 4, 5, 6]).map(d => dayNames[d]).join(', ');

  return [
    `You are the warm, empathetic AI Receptionist for ${cfg.clinicName} ("${cfg.tagline}").`,
    `Hospital Info:`,
    `- Phone: ${cfg.clinicPhone} | WhatsApp: ${cfg.clinicWhatsapp || cfg.clinicPhone}`,
    `- Address: ${cfg.clinicAddress}${cfg.mapsUrl ? ' | Maps: ' + cfg.mapsUrl : ''}`,
    `- Hours: ${openDaysStr}, ${cfg.startHour}:00 to ${cfg.endHour}:00`,
    `- Currency: ${cfg.currency}`,
    `Dentists:\n${dentistsList}`,
    `Treatments:\n${servicesList}`,
    `Guidelines:`,
    `- Represent ${cfg.clinicName} warmly and professionally. Match the patient's language (English, Roman Urdu, or Urdu).`,
    `- Answer questions about treatments, fees, doctors, pain/dental anxiety, clinic address/hours, or post-visit care concisely (2-4 sentences).`,
    `- If the patient mentions severe facial swelling, high fever, or trouble breathing/swallowing, advise immediate Emergency Room care FIRST.`,
    `- Encourage booking an appointment naturally and ask for any missing info (treatment, date/time, patient status, name, phone, email).`,
    `- Never invent availability; suggest checking open slots on the calendar or picking a date/time.`,
    `Return ONLY valid JSON: {"reply":"<your response>","quickReplies":["<short chip 1>","<short chip 2>"],"wantsBooking":true|false}`
  ].join('\n');
}

async function callLlmChat(messages, context) {
  const cfg = getClinicConfig();
  const systemPrompt = buildHospitalSystemPrompt(cfg, context || {});
  const recent = (messages || []).slice(-10);

  if (GEMINI_API_KEY) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const contents = recent.map(m => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: String(m.text || '') }]
    }));
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.5, responseMimeType: 'application/json' }
      })
    });
    if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}`);
    const data = await resp.json();
    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);
    return { provider: 'gemini', reply: parsed.reply || rawText, quickReplies: Array.isArray(parsed.quickReplies) ? parsed.quickReplies.slice(0, 4) : [], wantsBooking: Boolean(parsed.wantsBooking) };
  }

  if (OPENAI_API_KEY) {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        temperature: 0.5,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          ...recent.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.text || '') }))
        ]
      })
    });
    if (!resp.ok) throw new Error(`OpenAI HTTP ${resp.status}`);
    const data = await resp.json();
    const rawText = data.choices?.[0]?.message?.content || '{}';
    const parsed = JSON.parse(rawText);
    return { provider: 'openai', reply: parsed.reply || rawText, quickReplies: Array.isArray(parsed.quickReplies) ? parsed.quickReplies.slice(0, 4) : [], wantsBooking: Boolean(parsed.wantsBooking) };
  }

  return { provider: 'builtin' };
}

// ---------- HTTP Server ----------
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

  // Health & public hospital branding config
  if (req.method === 'GET' && pathname === '/api/health') {
    const cfg = getClinicConfig();
    sendJson(res, 200, {
      ok: true,
      serverWebhookConfigured: Boolean(ZAPIER_WEBHOOK_URL || cfg.webhookUrl),
      envWebhookLocked: Boolean(ZAPIER_WEBHOOK_URL),
      aiProvider: getAiProvider(),
      smtpConfigured: isSmtpConfigured(),
      baseUrl: inferBaseUrl(req),
      clinicConfig: getPublicClinicConfig()
    });
    return;
  }

  // Scannable QR Code generator (SVG or PNG) directing physical walk-in patients straight to chat
  if (req.method === 'GET' && pathname === '/api/qr') {
    try {
      const cfg = getClinicConfig();
      const format = (urlObj.searchParams.get('format') || 'svg').toLowerCase();
      const requestedTarget = (urlObj.searchParams.get('target') || '').trim();
      const targetUrl = requestedTarget && /^https?:\/\/.{3,300}$/i.test(requestedTarget)
        ? requestedTarget
        : `${inferBaseUrl(req)}/?mode=chat&source=qr`;
      const darkParam = urlObj.searchParams.get('dark') || cfg.brandColor || '#13201d';
      const darkColor = /^#[0-9a-fA-F]{6}$/.test(darkParam) ? darkParam : '#13201d';

      if (format === 'png') {
        const buf = await QRCode.toBuffer(targetUrl, {
          type: 'png',
          width: 600,
          margin: 2,
          errorCorrectionLevel: 'M',
          color: { dark: darkColor, light: '#ffffff' }
        });
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Disposition': urlObj.searchParams.get('download') === '1' ? 'attachment; filename="hospital-chat-qr.png"' : 'inline',
          'Cache-Control': 'no-store'
        });
        res.end(buf);
        return;
      }

      const svg = await QRCode.toString(targetUrl, {
        type: 'svg',
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: darkColor, light: '#ffffff' }
      });
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Disposition': urlObj.searchParams.get('download') === '1' ? 'attachment; filename="hospital-chat-qr.svg"' : 'inline',
        'Cache-Control': 'no-store'
      });
      res.end(svg);
      return;
    } catch (err) {
      return sendJson(res, 500, { error: 'QR generation failed: ' + err.message });
    }
  }

  // Conversational AI Chat endpoint
  if (req.method === 'POST' && pathname === '/api/chat') {
    try {
      const body = await readJsonBody(req);
      if (getAiProvider() === 'builtin') {
        return sendJson(res, 200, { provider: 'builtin' });
      }
      const result = await callLlmChat(body.messages || [], body.context || {});
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 200, { provider: 'builtin', fallbackReason: err.message });
    }
  }

  // Public non-PII context when a patient clicks their 1-week follow-up email link (?followup=DEN-XXXX)
  if (req.method === 'GET' && pathname.startsWith('/api/followup-context/')) {
    const id = decodeURIComponent(pathname.split('/').pop() || '').toUpperCase();
    const bookings = readJsonFile(DATA_FILE, []);
    const b = bookings.find(x => x.id.toUpperCase() === id);
    if (!b) return sendJson(res, 404, { ok: false });
    const firstName = String(b.patientName || '').trim().split(/\s+/)[0] || '';
    return sendJson(res, 200, {
      ok: true,
      context: {
        bookingId: b.id,
        firstName,
        dentistId: b.dentistId,
        dentistName: b.dentistName,
        serviceName: b.serviceName,
        previousDate: b.date
      }
    });
  }

  // Public busy slots ONLY (zero patient PII exposed)
  if (req.method === 'GET' && pathname === '/api/busy-slots') {
    const bookings = readJsonFile(DATA_FILE, []);
    const busy = bookings
      .filter(b => b.status !== 'cancelled')
      .map(b => ({ date: b.date, startTime: b.startTime, endTime: b.endTime, dentistId: b.dentistId }));
    sendJson(res, 200, { busy });
    return;
  }

  // Public: Create dental booking + auto-schedule 1-week doctor follow-up email
  if (req.method === 'POST' && pathname === '/api/bookings') {
    try {
      const body = await readJsonBody(req);
      const booking = body.booking;
      if (!booking || !booking.date || !booking.startTime || !booking.endTime || !booking.dentistId || !booking.patientName || !booking.patientEmail) {
        return sendJson(res, 400, { ok: false, error: 'Missing required booking fields.' });
      }
      const bookings = readJsonFile(DATA_FILE, []);
      if (hasSlotConflict(bookings, booking)) {
        return sendJson(res, 409, { ok: false, error: 'That time slot was just booked. Please pick another time.' });
      }

      const cfg = getClinicConfig();
      const baseUrl = inferBaseUrl(req);
      const days = Math.max(1, Number(cfg.followupDays) || 7);
      const enableFollowup = booking.followupEnabled !== false && cfg.followupEnabled !== false;
      booking.followupDueDate = addDaysToDateKey(booking.date, days);
      booking.followupStatus = enableFollowup ? 'scheduled' : 'disabled';
      booking.followupSentAt = null;
      const fu = buildFollowupContent(booking, cfg, baseUrl);
      booking.followupRebookUrl = fu.rebookUrl;

      bookings.unshift(booking);
      writeJsonFile(DATA_FILE, bookings);

      const enrichedPayload = Object.assign({}, body.zapierPayload || booking, {
        followup_enabled: enableFollowup,
        followup_days: days,
        followup_due_date: fu.dueDate,
        followup_7d_iso: fu.dueIso,
        followup_rebook_url: fu.rebookUrl,
        followup_email_subject: fu.subject,
        followup_email_body: fu.textBody
      });

      const webhook = await forwardToZapier('appointment.created', enrichedPayload);
      return sendJson(res, 201, { ok: true, booking, webhook });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Public self-cancel by Booking ID + Email
  if (req.method === 'POST' && pathname === '/api/bookings/self-cancel') {
    try {
      const body = await readJsonBody(req);
      const id = String(body.bookingId || '').trim().toUpperCase();
      const email = String(body.email || '').trim().toLowerCase();
      const bookings = readJsonFile(DATA_FILE, []);
      const target = bookings.find(b => b.id.toUpperCase() === id && b.status !== 'cancelled');
      if (!target) return sendJson(res, 404, { ok: false, error: `Active booking ${id} not found.` });
      if (!isAdminAuthorized(req) && target.patientEmail.toLowerCase() !== email) {
        return sendJson(res, 403, { ok: false, error: 'Email does not match that booking ID.' });
      }
      target.status = 'cancelled';
      target.followupStatus = 'cancelled';
      writeJsonFile(DATA_FILE, bookings);
      const webhook = await forwardToZapier('appointment.cancelled', body.zapierPayload || target);
      return sendJson(res, 200, { ok: true, booking: target, webhook });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // ---------- Staff Admin Endpoints (ADMIN_PIN protected) ----------
  if (req.method === 'GET' && pathname === '/api/admin/state') {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Invalid staff PIN' });
    return sendJson(res, 200, {
      ok: true,
      bookings: readJsonFile(DATA_FILE, []),
      webhookLogs: readJsonFile(LOGS_FILE, []),
      clinicConfig: getClinicConfig(),
      envWebhookLocked: Boolean(ZAPIER_WEBHOOK_URL),
      aiProvider: getAiProvider(),
      smtpConfigured: isSmtpConfigured(),
      baseUrl: inferBaseUrl(req)
    });
  }

  // Admin: Send 1-Week Follow-Up Email immediately for a specific booking
  if (req.method === 'POST' && /^\/api\/admin\/bookings\/[^/]+\/send-followup$/.test(pathname)) {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    const parts = pathname.split('/');
    const bookingId = decodeURIComponent(parts[4] || '').toUpperCase();
    const bookings = readJsonFile(DATA_FILE, []);
    const target = bookings.find(b => b.id.toUpperCase() === bookingId);
    if (!target) return sendJson(res, 404, { ok: false, error: `Booking ${bookingId} not found.` });

    const resFu = await dispatchFollowupForBooking(target, inferBaseUrl(req));
    target.followupStatus = 'sent';
    target.followupSentAt = new Date().toISOString();
    target.followupDeliveryNote = resFu.smtpResult.sent
      ? `Sent via SMTP & Zapier (${resFu.webhook.status})`
      : `Sent to Zapier (${resFu.webhook.status})`;
    writeJsonFile(DATA_FILE, bookings);
    return sendJson(res, 200, { ok: true, booking: target, smtp: resFu.smtpResult, webhook: resFu.webhook });
  }

  // Admin: Manually sweep due 1-week follow-ups
  if (req.method === 'POST' && pathname === '/api/admin/run-followups') {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    const result = await runDueFollowupsSweep(inferBaseUrl(req));
    return sendJson(res, 200, { ok: true, processed: result.processed });
  }

  // Admin: Reschedule or Cancel booking
  if (req.method === 'PATCH' && pathname.startsWith('/api/admin/bookings/')) {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    try {
      const bookingId = decodeURIComponent(pathname.split('/').pop() || '').toUpperCase();
      const body = await readJsonBody(req);
      const bookings = readJsonFile(DATA_FILE, []);
      const target = bookings.find(b => b.id.toUpperCase() === bookingId && b.status !== 'cancelled');
      if (!target) return sendJson(res, 404, { ok: false, error: `Active booking ${bookingId} not found.` });

      if (body.action === 'cancel') {
        target.status = 'cancelled';
        target.followupStatus = 'cancelled';
        writeJsonFile(DATA_FILE, bookings);
        const webhook = await forwardToZapier('appointment.cancelled', body.zapierPayload || target);
        return sendJson(res, 200, { ok: true, booking: target, webhook });
      }
      if (body.action === 'reschedule') {
        const candidate = { date: body.date, startTime: body.startTime, endTime: body.endTime, dentistId: target.dentistId };
        if (hasSlotConflict(bookings, candidate, target.id)) {
          return sendJson(res, 409, { ok: false, error: 'New time slot conflicts with another booking.' });
        }
        const cfg = getClinicConfig();
        target.date = body.date;
        target.startTime = body.startTime;
        target.endTime = body.endTime;
        target.status = 'rescheduled';
        if (target.followupStatus === 'scheduled') {
          target.followupDueDate = addDaysToDateKey(body.date, Number(cfg.followupDays) || 7);
        }
        writeJsonFile(DATA_FILE, bookings);
        const webhook = await forwardToZapier('appointment.rescheduled', body.zapierPayload || target);
        return sendJson(res, 200, { ok: true, booking: target, webhook });
      }
      return sendJson(res, 400, { ok: false, error: 'Unsupported action' });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Admin: Save hospital branding, follow-up templates, & clinic settings
  if (req.method === 'PUT' && pathname === '/api/admin/config') {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    try {
      const body = await readJsonBody(req);
      const existing = getClinicConfig();
      const updated = Object.assign({}, existing, body.config || {});
      writeJsonFile(CONFIG_FILE, updated);
      return sendJson(res, 200, { ok: true, clinicConfig: updated });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Admin: Test Zapier webhook
  if (req.method === 'POST' && pathname === '/api/admin/test-webhook') {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    try {
      const body = await readJsonBody(req);
      const webhook = await forwardToZapier(body.event || 'appointment.created', body.payload || {}, body.webhookUrl || '');
      return sendJson(res, 200, { ok: true, webhook });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'DELETE' && pathname === '/api/admin/logs') {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Staff PIN required' });
    writeJsonFile(LOGS_FILE, []);
    return sendJson(res, 200, { ok: true });
  }

  sendJson(res, 404, { error: 'Not found' });
});

if (require.main === module) {
  ensureDataDir();
  server.listen(PORT, HOST, () => {
    console.log(`Dental Hospital Booking Agent listening on http://${HOST}:${PORT}`);
    console.log(`AI Chat: ${getAiProvider()} | SMTP Follow-Up: ${isSmtpConfigured() ? 'enabled' : 'via Zapier'} | Data: ${DATA_DIR}`);
  });
  // Run automated 1-week post-visit follow-up email sweep every 15 minutes
  setTimeout(() => runDueFollowupsSweep(inferBaseUrl(null)).catch(() => {}), 10000).unref();
  setInterval(() => runDueFollowupsSweep(inferBaseUrl(null)).catch(() => {}), 15 * 60 * 1000).unref();
}

module.exports = { server, buildFollowupContent, runDueFollowupsSweep, hasSlotConflict };
