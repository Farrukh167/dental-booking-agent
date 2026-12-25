#!/usr/bin/env node
'use strict';

/**
 * Cycle 3 Multi-Tenant Dental Hospital SaaS Server
 * - Serves unlimited hospitals at /c/<clinic-slug> (and default hospital at /)
 * - Private SaaS Owner dashboard at /superadmin (protected by SUPER_ADMIN_KEY)
 * - Dual storage via db.js (PostgreSQL when DATABASE_URL is set, JSON fallback otherwise)
 * - Per-hospital branding, custom dentists & treatments/prices, Staff PIN, QR standees,
 *   conversational AI chat (Gemini/OpenAI + built-in fallback), and 1-week follow-up emails
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const nodemailer = require('nodemailer');
const db = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MASTER_ZAPIER_URL = (process.env.ZAPIER_WEBHOOK_URL || '').trim();
const SUPER_ADMIN_KEY = (process.env.SUPER_ADMIN_KEY || 'super1234').trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');

const HTML_FILE = path.join(__dirname, 'index.html');
const SUPERADMIN_HTML_FILE = path.join(__dirname, 'superadmin.html');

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

// ---------- Helpers ----------
function timingSafeMatch(provided, expected) {
  const a = Buffer.from(String(provided || '').trim());
  const b = Buffer.from(String(expected || '').trim());
  if (!a.length || !b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isSuperAdminAuthorized(req) {
  return timingSafeMatch(req.headers['x-super-admin-key'], SUPER_ADMIN_KEY);
}

function isTenantAdminAuthorized(req, tenant) {
  if (isSuperAdminAuthorized(req)) return true;
  const provided = req.headers['x-admin-pin'];
  return timingSafeMatch(provided, tenant.adminPin) || timingSafeMatch(provided, SUPER_ADMIN_KEY);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1.5e6) {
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

function sendHtmlFile(res, filePath) {
  try {
    const html = fs.readFileSync(filePath, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('HTML file not found');
  }
}

function inferBaseUrl(req, tenant) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  if (tenant && tenant.config && tenant.config.publicBaseUrl) {
    return String(tenant.config.publicBaseUrl).trim().replace(/\/+$/, '');
  }
  if (req) {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
    return `${proto}://${host}`;
  }
  return `http://localhost:${PORT}`;
}

function tenantPublicUrl(baseUrl, slug) {
  return slug === db.DEFAULT_TENANT_SLUG ? baseUrl : `${baseUrl}/c/${encodeURIComponent(slug)}`;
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

function getAiProvider() {
  if (GEMINI_API_KEY) return 'gemini';
  if (OPENAI_API_KEY) return 'openai';
  return 'builtin';
}

function isSmtpConfigured() {
  return Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);
}

// ---------- Follow-Up Email System (Per-Tenant Branded) ----------
function buildFollowupContent(booking, tenant, baseUrl) {
  const cfg = tenant.config;
  const days = Math.max(1, Number(cfg.followupDays) || 7);
  const dueDate = booking.followupDueDate || addDaysToDateKey(booking.date, days);
  const dueIso = `${dueDate}T10:00:00Z`;
  const clinicBase = tenantPublicUrl(baseUrl, tenant.slug);
  const rebookUrl = `${clinicBase}/?mode=chat&followup=${encodeURIComponent(booking.id)}`;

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

  const applyTpl = tpl => String(tpl || '').replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] !== undefined ? vars[k] : '');
  const subject = applyTpl(cfg.followupSubjectTemplate || db.DEFAULT_CLINIC_CONFIG.followupSubjectTemplate);
  const textBody = applyTpl(cfg.followupBodyTemplate || db.DEFAULT_CLINIC_CONFIG.followupBodyTemplate);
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

async function sendDirectSmtpEmail({ to, subject, text, html, clinicName }) {
  if (!isSmtpConfigured()) return { sent: false, reason: 'SMTP not configured' };
  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS }
    });
    const info = await transporter.sendMail({
      from: SMTP_FROM || `"${clinicName}" <${SMTP_USER}>`,
      to, subject, text, html
    });
    return { sent: true, messageId: info.messageId };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

async function forwardToZapier(tenant, eventType, payload, clientOverrideUrl = '') {
  const url = (tenant.config.webhookUrl || clientOverrideUrl || MASTER_ZAPIER_URL || '').trim();
  const enriched = Object.assign({ clinic_slug: tenant.slug, clinic_name: tenant.config.clinicName }, payload || {});
  const entry = {
    id: 'WH-' + Math.random().toString(36).slice(2, 7).toUpperCase(),
    timestamp: new Date().toISOString(),
    event: eventType || enriched.event || 'appointment.event',
    bookingId: enriched.booking_id || 'TEST',
    urgency: enriched.urgency || 'routine',
    status: 'simulated',
    detail: 'No Zapier Catch Hook URL configured (logged on server)',
    payload: enriched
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
          body: JSON.stringify(enriched)
        });
        const text = await resp.text();
        entry.status = resp.ok ? 'delivered' : 'error';
        entry.detail = resp.ok ? `HTTP ${resp.status} — Received by Zapier` : `HTTP ${resp.status}: ${text.slice(0, 120)}`;
      } catch (err) {
        entry.status = 'error';
        entry.detail = err.message;
      }
    }
  }

  await db.addWebhookLog(tenant.slug, entry);
  return entry;
}

async function dispatchFollowupForBooking(tenant, booking, baseUrl) {
  const cfg = tenant.config;
  const fu = buildFollowupContent(booking, tenant, baseUrl);
  const smtpResult = await sendDirectSmtpEmail({
    to: booking.patientEmail,
    subject: fu.subject,
    text: fu.textBody,
    html: fu.htmlBody,
    clinicName: cfg.clinicName
  });

  const zapPayload = {
    event: 'appointment.followup_due',
    clinic_slug: tenant.slug,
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

  const webhook = await forwardToZapier(tenant, 'appointment.followup_due', zapPayload);
  return { smtpResult, webhook, followup: fu };
}

async function runDueFollowupsSweep(baseUrl, onlySlug = null) {
  const today = todayDateKeyUTC();
  const tenants = onlySlug ? [await db.getTenant(onlySlug)].filter(Boolean) : await db.listTenants();
  let processed = 0;

  for (const tenant of tenants) {
    if (!tenant.active || tenant.config.followupEnabled === false) continue;
    const bookings = await db.listBookings(tenant.slug);
    for (const b of bookings) {
      if (b.status === 'cancelled' || b.followupStatus !== 'scheduled') continue;
      const due = b.followupDueDate || addDaysToDateKey(b.date, Number(tenant.config.followupDays) || 7);
      if (due <= today) {
        const res = await dispatchFollowupForBooking(tenant, b, baseUrl);
        b.followupStatus = 'sent';
        b.followupSentAt = new Date().toISOString();
        b.followupDeliveryNote = res.smtpResult.sent
          ? `Sent via SMTP & Zapier (${res.webhook.status})`
          : `Dispatched to Zapier (${res.webhook.status})`;
        await db.updateBookingRecord(tenant.slug, b.id, b);
        processed++;
      }
    }
  }
  return { processed };
}

// ---------- Automated Post-Visit Google Review Request System ----------
function computeReviewDueIso(dateKey, endTime, delayHours) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const [hh, mm] = String(endTime || '17:00').split(':').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, 0));
  dt.setUTCHours(dt.getUTCHours() + Math.max(0, Number(delayHours) || 2));
  return dt.toISOString();
}

function buildReviewContent(booking, tenant) {
  const cfg = tenant.config;
  const delayHours = Math.max(0, Number(cfg.reviewDelayHours) || 2);
  const dueIso = booking.reviewDueIso || computeReviewDueIso(booking.date, booking.endTime, delayHours);
  const reviewUrl = String(cfg.googleReviewUrl || '').trim();

  const vars = {
    patient_name: booking.patientName || 'Valued Patient',
    dentist_name: booking.dentistName || 'Your Dentist',
    service_name: booking.serviceName || 'dental visit',
    visit_date: booking.date || '',
    clinic_name: cfg.clinicName,
    clinic_phone: cfg.clinicPhone,
    clinic_address: cfg.clinicAddress,
    google_review_url: reviewUrl || '(Set Google Review URL in Hospital Branding)'
  };

  const applyTpl = tpl => String(tpl || '').replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] !== undefined ? vars[k] : '');
  const subject = applyTpl(cfg.reviewSubjectTemplate || db.DEFAULT_CLINIC_CONFIG.reviewSubjectTemplate);
  const textBody = applyTpl(cfg.reviewBodyTemplate || db.DEFAULT_CLINIC_CONFIG.reviewBodyTemplate);
  const smsText = applyTpl(cfg.reviewSmsTemplate || db.DEFAULT_CLINIC_CONFIG.reviewSmsTemplate);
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
      ${reviewUrl ? `<div style="margin:22px 0;"><a href="${escapeHtml(reviewUrl)}" style="display:inline-block;background:${brandColor};color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;font-size:14px;">Leave a Google Review ★</a></div>` : ''}
      <p style="margin:0;font-size:12px;color:#566863;">${escapeHtml(cfg.clinicPhone)} · ${escapeHtml(cfg.clinicAddress)}</p>
    </div>
  </div>
</body></html>`;

  return { dueIso, reviewUrl, subject, textBody, smsText, htmlBody };
}

async function dispatchReviewForBooking(tenant, booking) {
  const cfg = tenant.config;
  const rev = buildReviewContent(booking, tenant);
  const smtpResult = await sendDirectSmtpEmail({
    to: booking.patientEmail,
    subject: rev.subject,
    text: rev.textBody,
    html: rev.htmlBody,
    clinicName: cfg.clinicName
  });

  const zapPayload = {
    event: 'appointment.review_requested',
    clinic_slug: tenant.slug,
    booking_id: booking.id,
    clinic_name: cfg.clinicName,
    clinic_phone: cfg.clinicPhone,
    dentist_name: booking.dentistName,
    service_name: booking.serviceName,
    visit_date: booking.date,
    patient_name: booking.patientName,
    patient_email: booking.patientEmail,
    patient_phone: booking.patientPhone,
    google_review_url: rev.reviewUrl,
    review_sms_text: rev.smsText,
    review_email_subject: rev.subject,
    review_email_body: rev.textBody,
    review_email_html: rev.htmlBody,
    smtp_sent: smtpResult.sent,
    sent_at: new Date().toISOString()
  };

  const webhook = await forwardToZapier(tenant, 'appointment.review_requested', zapPayload);
  return { smtpResult, webhook, review: rev };
}

async function runDueReviewsSweep(onlySlug = null) {
  const nowIso = new Date().toISOString();
  const tenants = onlySlug ? [await db.getTenant(onlySlug)].filter(Boolean) : await db.listTenants();
  let processed = 0;

  for (const tenant of tenants) {
    if (!tenant.active || tenant.config.reviewEnabled === false) continue;
    if (!String(tenant.config.googleReviewUrl || '').trim()) continue;
    const bookings = await db.listBookings(tenant.slug);
    for (const b of bookings) {
      if (b.status === 'cancelled' || b.reviewStatus !== 'scheduled') continue;
      const due = b.reviewDueIso || computeReviewDueIso(b.date, b.endTime, tenant.config.reviewDelayHours);
      if (due <= nowIso) {
        const res = await dispatchReviewForBooking(tenant, b);
        b.reviewStatus = 'sent';
        b.reviewSentAt = new Date().toISOString();
        b.reviewDeliveryNote = res.smtpResult.sent
          ? `Sent via SMTP & Zapier (${res.webhook.status})`
          : `Dispatched to Zapier (${res.webhook.status})`;
        await db.updateBookingRecord(tenant.slug, b.id, b);
        processed++;
      }
    }
  }
  return { processed };
}

// ---------- Conversational AI Chat (Per-Tenant Branded Prompt) ----------
function formatPriceForPrompt(svc, currency) {
  if (!svc.price || Number(svc.price) === 0) return 'Complimentary';
  return currency === 'PKR' ? `PKR ${Number(svc.price).toLocaleString()}` : `${currency}${svc.price}`;
}

function buildHospitalSystemPrompt(tenant) {
  const cfg = tenant.config;
  const servicesList = (tenant.services || []).map(s => `- ${s.name} (${s.duration} min, Est. ${formatPriceForPrompt(s, cfg.currency)})`).join('\n');
  const dentistsList = (tenant.dentists || []).map(d => `- ${d.name} (${d.specialty})`).join('\n');
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const openDaysStr = (cfg.openDays || [1, 2, 3, 4, 5, 6]).map(d => dayNames[d]).join(', ');

  return [
    `You are the warm, empathetic AI Receptionist for ${cfg.clinicName} ("${cfg.tagline}").`,
    `Hospital Info:`,
    `- Phone: ${cfg.clinicPhone} | WhatsApp: ${cfg.clinicWhatsapp || cfg.clinicPhone}`,
    `- Address: ${cfg.clinicAddress}${cfg.mapsUrl ? ' | Maps: ' + cfg.mapsUrl : ''}`,
    `- Hours: ${openDaysStr}, ${cfg.startHour}:00 to ${cfg.endHour}:00`,
    cfg.googleReviewUrl ? `- Google Review Link: ${cfg.googleReviewUrl}` : '',
    `Dentists:\n${dentistsList}`,
    `Treatments:\n${servicesList}`,
    `Guidelines:`,
    `- Represent ${cfg.clinicName} warmly. Match the patient's language (English, Roman Urdu, or Urdu).`,
    `- Keep answers helpful and concise (2-4 sentences).`,
    `- If the patient mentions severe facial swelling, high fever, or trouble breathing/swallowing, advise immediate Emergency Room care FIRST.`,
    `- When a patient expresses thanks, shares a positive visit experience, or says they feel better, warmly ask them to leave a quick Google Review${cfg.googleReviewUrl ? ' using ' + cfg.googleReviewUrl : ''}.`,
    `- Encourage booking an appointment naturally without inventing slot availability.`,
    `Return ONLY valid JSON: {"reply":"<your response>","quickReplies":["<short chip 1>","<short chip 2>"]}`
  ].filter(Boolean).join('\n');
}

async function callLlmChat(tenant, messages) {
  const systemPrompt = buildHospitalSystemPrompt(tenant);
  const recent = (messages || []).slice(-10);

  if (GEMINI_API_KEY) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const contents = recent.map(m => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: String(m.text || '') }] }));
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
    return { provider: 'gemini', reply: parsed.reply || rawText, quickReplies: Array.isArray(parsed.quickReplies) ? parsed.quickReplies.slice(0, 4) : [] };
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
    return { provider: 'openai', reply: parsed.reply || rawText, quickReplies: Array.isArray(parsed.quickReplies) ? parsed.quickReplies.slice(0, 4) : [] };
  }

  return { provider: 'builtin' };
}

// ---------- Route Resolver (Tenant-Scoped + Legacy /api/* Aliases) ----------
function parseTenantApiRoute(pathname) {
  // Explicit multi-tenant API: /api/c/:slug/<rest>
  const m = pathname.match(/^\/api\/c\/([^/]+)(\/.*)$/);
  if (m) return { slug: decodeURIComponent(m[1]), subPath: m[2] };
  // Legacy / default tenant API: /api/<rest> (excluding /api/superadmin/*)
  if (pathname.startsWith('/api/') && !pathname.startsWith('/api/superadmin')) {
    return { slug: db.DEFAULT_TENANT_SLUG, subPath: pathname.slice(4) };
  }
  return null;
}

function publicTenantPayload(tenant, req) {
  const safeCfg = Object.assign({}, tenant.config);
  delete safeCfg.webhookUrl;
  const baseUrl = inferBaseUrl(req, tenant);
  return {
    ok: true,
    multiTenant: true,
    storageMode: db.getStorageMode(),
    tenantSlug: tenant.slug,
    active: tenant.active,
    plan: tenant.plan,
    serverWebhookConfigured: Boolean(tenant.config.webhookUrl || MASTER_ZAPIER_URL),
    masterWebhookFallback: Boolean(!tenant.config.webhookUrl && MASTER_ZAPIER_URL),
    aiProvider: getAiProvider(),
    smtpConfigured: isSmtpConfigured(),
    baseUrl,
    publicUrl: tenantPublicUrl(baseUrl, tenant.slug),
    clinicConfig: safeCfg,
    dentists: tenant.dentists,
    services: tenant.services
  };
}

// ---------- HTTP Server ----------
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  try {
    // 1. HTML Routes
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return sendHtmlFile(res, HTML_FILE);
    }
    if (req.method === 'GET' && /^\/c\/[a-zA-Z0-9-]+\/?$/.test(pathname)) {
      return sendHtmlFile(res, HTML_FILE);
    }
    if (req.method === 'GET' && (pathname === '/superadmin' || pathname === '/superadmin/')) {
      return sendHtmlFile(res, SUPERADMIN_HTML_FILE);
    }

    // 2. Super-Admin SaaS APIs
    if (pathname.startsWith('/api/superadmin')) {
      if (!isSuperAdminAuthorized(req)) {
        return sendJson(res, 401, { ok: false, error: 'Invalid Super-Admin Key' });
      }

      if (req.method === 'GET' && pathname === '/api/superadmin/overview') {
        const tenants = await db.listTenantsWithStats();
        return sendJson(res, 200, {
          ok: true,
          storageMode: db.getStorageMode(),
          aiProvider: getAiProvider(),
          smtpConfigured: isSmtpConfigured(),
          masterWebhookConfigured: Boolean(MASTER_ZAPIER_URL),
          baseUrl: inferBaseUrl(req, null),
          tenants
        });
      }

      if (req.method === 'POST' && pathname === '/api/superadmin/tenants') {
        const body = await readJsonBody(req);
        const created = await db.createTenant(body);
        return sendJson(res, 201, { ok: true, tenant: created });
      }

      if (req.method === 'PATCH' && pathname.startsWith('/api/superadmin/tenants/')) {
        const slug = decodeURIComponent(pathname.split('/').pop() || '');
        const body = await readJsonBody(req);
        const updated = await db.updateTenant(slug, body);
        if (!updated) return sendJson(res, 404, { ok: false, error: `Hospital "${slug}" not found.` });
        return sendJson(res, 200, { ok: true, tenant: updated });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/superadmin/tenants/')) {
        const slug = decodeURIComponent(pathname.split('/').pop() || '');
        const deleted = await db.deleteTenant(slug);
        if (!deleted) return sendJson(res, 404, { ok: false, error: `Hospital "${slug}" not found.` });
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { ok: false, error: 'Unknown superadmin route' });
    }

    // 3. Tenant-Scoped APIs (/api/c/:slug/* or default /api/*)
    const route = parseTenantApiRoute(pathname);
    if (!route) return sendJson(res, 404, { error: 'Not found' });

    const tenant = await db.getTenant(route.slug);
    if (!tenant) {
      return sendJson(res, 404, { ok: false, error: `Hospital "${route.slug}" not found.` });
    }
    const { subPath } = route;

    // Health & public tenant branding/catalog
    if (req.method === 'GET' && subPath === '/health') {
      return sendJson(res, 200, publicTenantPayload(tenant, req));
    }

    // Scannable QR Code (SVG or PNG) directing walk-in patients straight to this hospital's chat
    if (req.method === 'GET' && subPath === '/qr') {
      const format = (urlObj.searchParams.get('format') || 'svg').toLowerCase();
      const requestedTarget = (urlObj.searchParams.get('target') || '').trim();
      const defaultTarget = `${tenantPublicUrl(inferBaseUrl(req, tenant), tenant.slug)}/?mode=chat&source=qr`;
      const targetUrl = requestedTarget && /^https?:\/\/.{3,300}$/i.test(requestedTarget) ? requestedTarget : defaultTarget;
      const darkParam = urlObj.searchParams.get('dark') || tenant.config.brandColor || '#13201d';
      const darkColor = /^#[0-9a-fA-F]{6}$/.test(darkParam) ? darkParam : '#13201d';

      if (format === 'png') {
        const buf = await QRCode.toBuffer(targetUrl, { type: 'png', width: 600, margin: 2, errorCorrectionLevel: 'M', color: { dark: darkColor, light: '#ffffff' } });
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Disposition': urlObj.searchParams.get('download') === '1' ? `attachment; filename="${tenant.slug}-chat-qr.png"` : 'inline',
          'Cache-Control': 'no-store'
        });
        res.end(buf);
        return;
      }

      const svg = await QRCode.toString(targetUrl, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: darkColor, light: '#ffffff' } });
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Disposition': urlObj.searchParams.get('download') === '1' ? `attachment; filename="${tenant.slug}-chat-qr.svg"` : 'inline',
        'Cache-Control': 'no-store'
      });
      res.end(svg);
      return;
    }

    // Conversational AI Chat
    if (req.method === 'POST' && subPath === '/chat') {
      const body = await readJsonBody(req);
      if (getAiProvider() === 'builtin') return sendJson(res, 200, { provider: 'builtin' });
      try {
        const result = await callLlmChat(tenant, body.messages || []);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 200, { provider: 'builtin', fallbackReason: err.message });
      }
    }

    // Non-PII Follow-Up Context
    if (req.method === 'GET' && subPath.startsWith('/followup-context/')) {
      const id = decodeURIComponent(subPath.split('/').pop() || '').toUpperCase();
      const bookings = await db.listBookings(tenant.slug);
      const b = bookings.find(x => x.id.toUpperCase() === id);
      if (!b) return sendJson(res, 404, { ok: false });
      const firstName = String(b.patientName || '').trim().split(/\s+/)[0] || '';
      return sendJson(res, 200, {
        ok: true,
        context: { bookingId: b.id, firstName, dentistId: b.dentistId, dentistName: b.dentistName, serviceName: b.serviceName, previousDate: b.date }
      });
    }

    // Public Busy Slots ONLY (zero patient PII)
    if (req.method === 'GET' && subPath === '/busy-slots') {
      const bookings = await db.listBookings(tenant.slug);
      const busy = bookings
        .filter(b => b.status !== 'cancelled')
        .map(b => ({ date: b.date, startTime: b.startTime, endTime: b.endTime, dentistId: b.dentistId }));
      return sendJson(res, 200, { busy });
    }

    // Public Create Booking
    if (req.method === 'POST' && subPath === '/bookings') {
      if (!tenant.active) {
        return sendJson(res, 403, { ok: false, error: `Online booking is temporarily paused for ${tenant.config.clinicName}. Please call ${tenant.config.clinicPhone}.` });
      }
      const body = await readJsonBody(req);
      const booking = body.booking;
      if (!booking || !booking.date || !booking.startTime || !booking.endTime || !booking.dentistId || !booking.patientName || !booking.patientEmail) {
        return sendJson(res, 400, { ok: false, error: 'Missing required booking fields.' });
      }
      const bookings = await db.listBookings(tenant.slug);
      if (hasSlotConflict(bookings, booking)) {
        return sendJson(res, 409, { ok: false, error: 'That time slot was just booked. Please pick another time.' });
      }

      const baseUrl = inferBaseUrl(req, tenant);
      const days = Math.max(1, Number(tenant.config.followupDays) || 7);
      const enableFollowup = booking.followupEnabled !== false && tenant.config.followupEnabled !== false;
      booking.tenantSlug = tenant.slug;
      booking.followupDueDate = addDaysToDateKey(booking.date, days);
      booking.followupStatus = enableFollowup ? 'scheduled' : 'disabled';
      booking.followupSentAt = null;
      const fu = buildFollowupContent(booking, tenant, baseUrl);
      booking.followupRebookUrl = fu.rebookUrl;

      const enableReview = tenant.config.reviewEnabled !== false && Boolean(String(tenant.config.googleReviewUrl || '').trim());
      const rev = buildReviewContent(booking, tenant);
      booking.reviewDueIso = rev.dueIso;
      booking.reviewStatus = enableReview ? 'scheduled' : 'disabled';
      booking.reviewSentAt = null;

      await db.createBookingRecord(tenant.slug, booking);

      const enrichedPayload = Object.assign({}, body.zapierPayload || booking, {
        clinic_slug: tenant.slug,
        followup_enabled: enableFollowup,
        followup_days: days,
        followup_due_date: fu.dueDate,
        followup_7d_iso: fu.dueIso,
        followup_rebook_url: fu.rebookUrl,
        followup_email_subject: fu.subject,
        followup_email_body: fu.textBody,
        google_review_url: rev.reviewUrl,
        review_due_iso: rev.dueIso,
        review_sms_text: rev.smsText,
        review_email_subject: rev.subject,
        review_email_body: rev.textBody
      });

      const webhook = await forwardToZapier(tenant, 'appointment.created', enrichedPayload);
      return sendJson(res, 201, { ok: true, booking, webhook });
    }

    // Public Self-Cancel by Booking ID + Email
    if (req.method === 'POST' && subPath === '/bookings/self-cancel') {
      const body = await readJsonBody(req);
      const id = String(body.bookingId || '').trim().toUpperCase();
      const email = String(body.email || '').trim().toLowerCase();
      const bookings = await db.listBookings(tenant.slug);
      const target = bookings.find(b => b.id.toUpperCase() === id && b.status !== 'cancelled');
      if (!target) return sendJson(res, 404, { ok: false, error: `Active booking ${id} not found.` });
      if (!isTenantAdminAuthorized(req, tenant) && target.patientEmail.toLowerCase() !== email) {
        return sendJson(res, 403, { ok: false, error: 'Email does not match that booking ID.' });
      }
      target.status = 'cancelled';
      target.followupStatus = 'cancelled';
      target.reviewStatus = 'cancelled';
      await db.updateBookingRecord(tenant.slug, target.id, target);
      const webhook = await forwardToZapier(tenant, 'appointment.cancelled', body.zapierPayload || target);
      return sendJson(res, 200, { ok: true, booking: target, webhook });
    }

    // ---------- Staff Admin Endpoints (Per-Tenant ADMIN_PIN) ----------
    if (subPath.startsWith('/admin')) {
      if (!isTenantAdminAuthorized(req, tenant)) {
        return sendJson(res, 401, { ok: false, error: 'Invalid staff PIN' });
      }

      if (req.method === 'GET' && subPath === '/admin/state') {
        const baseUrl = inferBaseUrl(req, tenant);
        return sendJson(res, 200, {
          ok: true,
          tenantSlug: tenant.slug,
          active: tenant.active,
          plan: tenant.plan,
          storageMode: db.getStorageMode(),
          bookings: await db.listBookings(tenant.slug),
          webhookLogs: await db.listWebhookLogs(tenant.slug),
          clinicConfig: tenant.config,
          dentists: tenant.dentists,
          services: tenant.services,
          masterWebhookConfigured: Boolean(MASTER_ZAPIER_URL),
          aiProvider: getAiProvider(),
          smtpConfigured: isSmtpConfigured(),
          baseUrl,
          publicUrl: tenantPublicUrl(baseUrl, tenant.slug)
        });
      }

      if (req.method === 'POST' && /^\/admin\/bookings\/[^/]+\/send-followup$/.test(subPath)) {
        const bookingId = decodeURIComponent(subPath.split('/')[3] || '').toUpperCase();
        const bookings = await db.listBookings(tenant.slug);
        const target = bookings.find(b => b.id.toUpperCase() === bookingId);
        if (!target) return sendJson(res, 404, { ok: false, error: `Booking ${bookingId} not found.` });
        const resFu = await dispatchFollowupForBooking(tenant, target, inferBaseUrl(req, tenant));
        target.followupStatus = 'sent';
        target.followupSentAt = new Date().toISOString();
        target.followupDeliveryNote = resFu.smtpResult.sent
          ? `Sent via SMTP & Zapier (${resFu.webhook.status})`
          : `Sent to Zapier (${resFu.webhook.status})`;
        await db.updateBookingRecord(tenant.slug, target.id, target);
        return sendJson(res, 200, { ok: true, booking: target, smtp: resFu.smtpResult, webhook: resFu.webhook });
      }

      if (req.method === 'POST' && subPath === '/admin/run-followups') {
        const result = await runDueFollowupsSweep(inferBaseUrl(req, tenant), tenant.slug);
        return sendJson(res, 200, { ok: true, processed: result.processed });
      }

      if (req.method === 'POST' && /^\/admin\/bookings\/[^/]+\/send-review$/.test(subPath)) {
        const bookingId = decodeURIComponent(subPath.split('/')[3] || '').toUpperCase();
        const bookings = await db.listBookings(tenant.slug);
        const target = bookings.find(b => b.id.toUpperCase() === bookingId);
        if (!target) return sendJson(res, 404, { ok: false, error: `Booking ${bookingId} not found.` });
        const resRev = await dispatchReviewForBooking(tenant, target);
        target.reviewStatus = 'sent';
        target.reviewSentAt = new Date().toISOString();
        target.reviewDeliveryNote = resRev.smtpResult.sent
          ? `Sent via SMTP & Zapier (${resRev.webhook.status})`
          : `Sent to Zapier (${resRev.webhook.status})`;
        await db.updateBookingRecord(tenant.slug, target.id, target);
        return sendJson(res, 200, { ok: true, booking: target, smtp: resRev.smtpResult, webhook: resRev.webhook });
      }

      if (req.method === 'POST' && subPath === '/admin/run-reviews') {
        const result = await runDueReviewsSweep(tenant.slug);
        return sendJson(res, 200, { ok: true, processed: result.processed });
      }

      if (req.method === 'PATCH' && subPath.startsWith('/admin/bookings/')) {
        const bookingId = decodeURIComponent(subPath.split('/').pop() || '').toUpperCase();
        const body = await readJsonBody(req);
        const bookings = await db.listBookings(tenant.slug);
        const target = bookings.find(b => b.id.toUpperCase() === bookingId && b.status !== 'cancelled');
        if (!target) return sendJson(res, 404, { ok: false, error: `Active booking ${bookingId} not found.` });

        if (body.action === 'cancel') {
          target.status = 'cancelled';
          target.followupStatus = 'cancelled';
          target.reviewStatus = 'cancelled';
          await db.updateBookingRecord(tenant.slug, target.id, target);
          const webhook = await forwardToZapier(tenant, 'appointment.cancelled', body.zapierPayload || target);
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
          if (target.followupStatus === 'scheduled') {
            target.followupDueDate = addDaysToDateKey(body.date, Number(tenant.config.followupDays) || 7);
          }
          if (target.reviewStatus === 'scheduled') {
            target.reviewDueIso = computeReviewDueIso(body.date, body.endTime, tenant.config.reviewDelayHours);
          }
          await db.updateBookingRecord(tenant.slug, target.id, target);
          const webhook = await forwardToZapier(tenant, 'appointment.rescheduled', body.zapierPayload || target);
          return sendJson(res, 200, { ok: true, booking: target, webhook });
        }
        return sendJson(res, 400, { ok: false, error: 'Unsupported action' });
      }

      if (req.method === 'PUT' && subPath === '/admin/config') {
        const body = await readJsonBody(req);
        const updated = await db.updateTenant(tenant.slug, {
          config: body.config,
          dentists: body.dentists,
          services: body.services
        });
        return sendJson(res, 200, { ok: true, clinicConfig: updated.config, dentists: updated.dentists, services: updated.services });
      }

      if (req.method === 'POST' && subPath === '/admin/test-webhook') {
        const body = await readJsonBody(req);
        const webhook = await forwardToZapier(tenant, body.event || 'appointment.created', body.payload || {}, body.webhookUrl || '');
        return sendJson(res, 200, { ok: true, webhook });
      }

      if (req.method === 'DELETE' && subPath === '/admin/logs') {
        await db.clearWebhookLogs(tenant.slug);
        return sendJson(res, 200, { ok: true });
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Server error:', err);
    sendJson(res, 500, { ok: false, error: err.message || 'Internal server error' });
  }
});

async function startServer() {
  await db.initDb();
  server.listen(PORT, HOST, () => {
    console.log(`Multi-Tenant Dental SaaS listening on http://${HOST}:${PORT}`);
    console.log(`Storage: ${db.getStorageMode()} | AI Chat: ${getAiProvider()} | SMTP: ${isSmtpConfigured() ? 'enabled' : 'via Zapier'}`);
  });
  const runSweeps = () => {
    runDueFollowupsSweep(inferBaseUrl(null, null)).catch(() => {});
    runDueReviewsSweep(null).catch(() => {});
  };
  setTimeout(runSweeps, 10000).unref();
  setInterval(runSweeps, 15 * 60 * 1000).unref();
}

if (require.main === module) {
  startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

module.exports = { server, db, buildFollowupContent, buildReviewContent, runDueFollowupsSweep, runDueReviewsSweep, hasSlotConflict };
