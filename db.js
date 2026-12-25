'use strict';

/**
 * Dual Multi-Tenant Storage Layer (PostgreSQL + Local JSON Fallback)
 * - Uses PostgreSQL automatically when DATABASE_URL is configured (Supabase / Neon / Render Postgres)
 * - Falls back seamlessly to atomic JSON files in DATA_DIR when DATABASE_URL is unset
 * - Automatically migrates legacy Cycle 2 single-clinic files into the default tenant ("brightsmile")
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DEFAULT_TENANT_SLUG = 'brightsmile';
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const DATA_DIR = path.resolve(process.env.DATA_DIR || __dirname);
const DEFAULT_ADMIN_PIN = (process.env.ADMIN_PIN || '1234').trim();

const TENANTS_FILE = path.join(DATA_DIR, 'tenants.json');
const BOOKINGS_FILE = path.join(DATA_DIR, 'bookings.json');
const LOGS_FILE = path.join(DATA_DIR, 'webhook-logs.json');
const LEGACY_CONFIG_FILE = path.join(DATA_DIR, 'clinic-config.json');

const DEFAULT_SERVICES = [
  { id: 'checkup', name: 'Checkup & Scaling/Cleaning', category: 'Preventive', duration: 45, price: 4500, defaultUrgency: 'routine', prep: 'Brush normally before your visit. New patients: arrive 15 min early with ID.' },
  { id: 'emergency', name: 'Emergency Toothache / Pain Visit', category: 'Emergency', duration: 30, price: 3500, defaultUrgency: 'emergency', prep: 'List any painkillers taken today. Seek ER care immediately for severe facial swelling or breathing difficulty.' },
  { id: 'filling', name: 'Cavity Filling / Restoration', category: 'Restorative', duration: 45, price: 6500, defaultUrgency: 'routine', prep: 'Eat a light meal beforehand; local numbing lasts 2–3 hours.' },
  { id: 'whitening', name: 'In-Office Teeth Whitening', category: 'Cosmetic', duration: 60, price: 22000, defaultUrgency: 'routine', prep: 'Avoid coffee, tea, or dark sauces for 24 hours after whitening.' },
  { id: 'rootcanal', name: 'Root Canal Consultation & X-Ray', category: 'Endodontics', duration: 60, price: 5000, defaultUrgency: 'urgent', prep: 'Bring any recent dental X-rays and list current medications.' },
  { id: 'ortho', name: 'Braces / Clear Aligners Consult', category: 'Orthodontics', duration: 30, price: 0, defaultUrgency: 'routine', prep: 'Includes digital scan and personalized treatment timeline.' },
  { id: 'extraction', name: 'Tooth Extraction / Wisdom Tooth Consult', category: 'Oral Surgery', duration: 45, price: 4500, defaultUrgency: 'urgent', prep: 'Inform us of blood thinners or allergies. Plan light rest afterwards.' },
  { id: 'pediatric', name: 'Kids Dental Checkup (Pediatric)', category: 'Pediatric', duration: 30, price: 3000, defaultUrgency: 'routine', prep: 'Parent or legal guardian must accompany the child.' },
  { id: 'revisit', name: '1-Week Doctor Condition Follow-Up', category: 'Follow-Up', duration: 20, price: 0, defaultUrgency: 'routine', prep: 'Quick post-treatment review with your doctor to verify comfortable healing.' }
];

const DEFAULT_DENTISTS = [
  { id: 'dr_sarah', name: 'Dr. Sarah Ahmed, DDS', specialty: 'General & Cosmetic', services: ['checkup', 'filling', 'whitening', 'emergency', 'revisit'] },
  { id: 'dr_kamran', name: 'Dr. Kamran Malik, BDS', specialty: 'Endodontics & Emergency', services: ['emergency', 'rootcanal', 'extraction', 'filling', 'checkup', 'revisit'] },
  { id: 'dr_ayesha', name: 'Dr. Ayesha Tariq, DMD', specialty: 'Orthodontics & Pediatric', services: ['ortho', 'pediatric', 'checkup', 'whitening', 'revisit'] }
];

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
  googleReviewUrl: '',
  reviewEnabled: true,
  reviewDelayHours: 2,
  reviewSubjectTemplate: 'How was your visit at {{clinic_name}}? Share a quick Google Review',
  reviewBodyTemplate: [
    'Dear {{patient_name}},',
    '',
    'Thank you for visiting {{clinic_name}} today for your {{service_name}} with {{dentist_name}}.',
    'If you had a positive experience, we would truly appreciate a quick 30-second Google review — it helps other patients in our community find trusted dental care:',
    '{{google_review_url}}',
    '',
    'If you have any questions or discomfort after your visit, please call or WhatsApp us directly at {{clinic_phone}} so we can help right away.',
    '',
    'Warm regards,',
    '{{clinic_name}} Team'
  ].join('\n'),
  reviewSmsTemplate: 'Hi {{patient_name}}, thank you for visiting {{clinic_name}}! If {{dentist_name}} took great care of your smile, a quick Google review means a lot to us: {{google_review_url}}',
  publicBaseUrl: '',
  webhookUrl: ''
};

let pool = null;

function sanitizeSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function buildTenantRecord(slug, input = {}) {
  const cleanSlug = sanitizeSlug(slug);
  const clinicName = (input.config && input.config.clinicName) || input.clinicName || cleanSlug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) + ' Dental';
  const cfg = Object.assign({}, DEFAULT_CLINIC_CONFIG, {
    clinicName,
    welcomeMessage: `Welcome to ${clinicName}! Tell me what brings you in today — routine cleaning, whitening, braces, or an urgent toothache — and I will help you right away.`
  }, input.config || {});
  if (input.clinicName) cfg.clinicName = input.clinicName;
  if (input.tagline !== undefined) cfg.tagline = input.tagline;
  if (input.brandColor) cfg.brandColor = input.brandColor;
  if (input.currency) cfg.currency = input.currency;
  if (input.clinicPhone !== undefined) cfg.clinicPhone = input.clinicPhone;
  if (input.clinicAddress !== undefined) cfg.clinicAddress = input.clinicAddress;
  if (input.googleReviewUrl !== undefined) cfg.googleReviewUrl = input.googleReviewUrl;
  if (input.webhookUrl !== undefined) cfg.webhookUrl = input.webhookUrl;

  const now = new Date().toISOString();
  return {
    slug: cleanSlug,
    active: input.active !== false,
    plan: input.plan || 'pro',
    adminPin: String(input.adminPin || DEFAULT_ADMIN_PIN).trim() || DEFAULT_ADMIN_PIN,
    config: cfg,
    dentists: Array.isArray(input.dentists) && input.dentists.length ? input.dentists : JSON.parse(JSON.stringify(DEFAULT_DENTISTS)),
    services: Array.isArray(input.services) && input.services.length ? input.services : JSON.parse(JSON.stringify(DEFAULT_SERVICES)),
    createdAt: input.createdAt || now,
    updatedAt: now
  };
}

// ---------- Local JSON Helpers ----------
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}
function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw ? JSON.parse(raw) : fallback;
  } catch (err) {
    console.error(`Failed reading ${path.basename(filePath)}:`, err.message);
    return fallback;
  }
}
function writeJsonFile(filePath, data) {
  ensureDataDir();
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

// ---------- Initialization ----------
function getStorageMode() {
  return pool ? 'postgres' : 'json';
}

async function initDb() {
  if (DATABASE_URL) {
    const needsSsl = !/localhost|127\.0\.0\.1/.test(DATABASE_URL);
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: needsSsl ? { rejectUnauthorized: false } : false
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS tenants (
        slug TEXT PRIMARY KEY,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        plan TEXT NOT NULL DEFAULT 'pro',
        admin_pin TEXT NOT NULL,
        config JSONB NOT NULL,
        dentists JSONB NOT NULL,
        services JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS bookings (
        id TEXT PRIMARY KEY,
        tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
        data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_bookings_tenant ON bookings(tenant_slug, created_at DESC);
      CREATE TABLE IF NOT EXISTS webhook_logs (
        id TEXT PRIMARY KEY,
        tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
        data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_logs_tenant ON webhook_logs(tenant_slug, created_at DESC);
    `);

    const existing = await pool.query('SELECT COUNT(*)::int AS c FROM tenants');
    if (existing.rows[0].c === 0) {
      const legacyCfg = readJsonFile(LEGACY_CONFIG_FILE, null);
      const def = buildTenantRecord(DEFAULT_TENANT_SLUG, legacyCfg ? { config: legacyCfg } : {});
      await createTenant(def);
    }
    return;
  }

  // Local JSON mode: ensure default tenant exists (migrating legacy config if present)
  ensureDataDir();
  const tenants = readJsonFile(TENANTS_FILE, []);
  if (!Array.isArray(tenants) || tenants.length === 0) {
    const legacyCfg = readJsonFile(LEGACY_CONFIG_FILE, null);
    const def = buildTenantRecord(DEFAULT_TENANT_SLUG, legacyCfg ? { config: legacyCfg } : {});
    writeJsonFile(TENANTS_FILE, [def]);
  }
  // Ensure any legacy bookings have tenantSlug
  const legacyBookings = readJsonFile(BOOKINGS_FILE, []);
  if (Array.isArray(legacyBookings) && legacyBookings.some(b => !b.tenantSlug)) {
    legacyBookings.forEach(b => { if (!b.tenantSlug) b.tenantSlug = DEFAULT_TENANT_SLUG; });
    writeJsonFile(BOOKINGS_FILE, legacyBookings);
  }
}

async function closeDb() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

// ---------- Tenant CRUD ----------
function rowToTenant(row) {
  return {
    slug: row.slug,
    active: row.active,
    plan: row.plan,
    adminPin: row.admin_pin,
    config: Object.assign({}, DEFAULT_CLINIC_CONFIG, row.config || {}),
    dentists: Array.isArray(row.dentists) ? row.dentists : DEFAULT_DENTISTS,
    services: Array.isArray(row.services) ? row.services : DEFAULT_SERVICES,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function getTenant(slug) {
  const clean = sanitizeSlug(slug || DEFAULT_TENANT_SLUG) || DEFAULT_TENANT_SLUG;
  if (pool) {
    const r = await pool.query('SELECT * FROM tenants WHERE slug = $1', [clean]);
    return r.rows[0] ? rowToTenant(r.rows[0]) : null;
  }
  const list = readJsonFile(TENANTS_FILE, []);
  const found = list.find(t => t.slug === clean);
  if (!found) return null;
  return Object.assign({}, found, { config: Object.assign({}, DEFAULT_CLINIC_CONFIG, found.config || {}) });
}

async function listTenants() {
  if (pool) {
    const r = await pool.query('SELECT * FROM tenants ORDER BY created_at ASC');
    return r.rows.map(rowToTenant);
  }
  return readJsonFile(TENANTS_FILE, []);
}

async function listTenantsWithStats() {
  const tenants = await listTenants();
  const allBookings = await listBookings(null);
  return tenants.map(t => {
    const mine = allBookings.filter(b => (b.tenantSlug || DEFAULT_TENANT_SLUG) === t.slug);
    return Object.assign({}, t, {
      stats: {
        totalBookings: mine.length,
        activeBookings: mine.filter(b => b.status !== 'cancelled').length,
        qrBookings: mine.filter(b => b.source === 'qr_checkin').length,
        followupsSent: mine.filter(b => b.followupStatus === 'sent').length,
        reviewsSent: mine.filter(b => b.reviewStatus === 'sent').length,
        emergencies: mine.filter(b => b.urgency === 'emergency' && b.status !== 'cancelled').length
      }
    });
  });
}

async function createTenant(input) {
  const cleanSlug = sanitizeSlug(input.slug || input.clinicName);
  if (!cleanSlug || cleanSlug.length < 2) {
    throw new Error('Clinic slug must be at least 2 letters or numbers.');
  }
  const exists = await getTenant(cleanSlug);
  if (exists) {
    throw new Error(`Hospital slug "${cleanSlug}" already exists.`);
  }
  const rec = buildTenantRecord(cleanSlug, input);

  if (pool) {
    await pool.query(
      `INSERT INTO tenants (slug, active, plan, admin_pin, config, dentists, services, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, NOW(), NOW())`,
      [rec.slug, rec.active, rec.plan, rec.adminPin, JSON.stringify(rec.config), JSON.stringify(rec.dentists), JSON.stringify(rec.services)]
    );
    return rec;
  }

  const list = readJsonFile(TENANTS_FILE, []);
  list.push(rec);
  writeJsonFile(TENANTS_FILE, list);
  return rec;
}

async function updateTenant(slug, patch = {}) {
  const existing = await getTenant(slug);
  if (!existing) return null;

  const updated = {
    slug: existing.slug,
    active: patch.active !== undefined ? Boolean(patch.active) : existing.active,
    plan: patch.plan || existing.plan,
    adminPin: patch.adminPin !== undefined && String(patch.adminPin).trim() ? String(patch.adminPin).trim() : existing.adminPin,
    config: patch.config ? Object.assign({}, existing.config, patch.config) : existing.config,
    dentists: Array.isArray(patch.dentists) && patch.dentists.length ? patch.dentists : existing.dentists,
    services: Array.isArray(patch.services) && patch.services.length ? patch.services : existing.services,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString()
  };

  if (pool) {
    await pool.query(
      `UPDATE tenants
       SET active = $2, plan = $3, admin_pin = $4, config = $5::jsonb, dentists = $6::jsonb, services = $7::jsonb, updated_at = NOW()
       WHERE slug = $1`,
      [updated.slug, updated.active, updated.plan, updated.adminPin, JSON.stringify(updated.config), JSON.stringify(updated.dentists), JSON.stringify(updated.services)]
    );
    return updated;
  }

  const list = readJsonFile(TENANTS_FILE, []);
  const idx = list.findIndex(t => t.slug === existing.slug);
  if (idx >= 0) list[idx] = updated;
  else list.push(updated);
  writeJsonFile(TENANTS_FILE, list);
  return updated;
}

async function deleteTenant(slug) {
  const clean = sanitizeSlug(slug);
  if (clean === DEFAULT_TENANT_SLUG) {
    throw new Error('Cannot delete the default primary hospital.');
  }
  if (pool) {
    const r = await pool.query('DELETE FROM tenants WHERE slug = $1', [clean]);
    return r.rowCount > 0;
  }
  const list = readJsonFile(TENANTS_FILE, []);
  const next = list.filter(t => t.slug !== clean);
  if (next.length === list.length) return false;
  writeJsonFile(TENANTS_FILE, next);
  const bookings = readJsonFile(BOOKINGS_FILE, []).filter(b => b.tenantSlug !== clean);
  writeJsonFile(BOOKINGS_FILE, bookings);
  const logs = readJsonFile(LOGS_FILE, []).filter(l => l.tenantSlug !== clean);
  writeJsonFile(LOGS_FILE, logs);
  return true;
}

// ---------- Bookings CRUD ----------
async function listBookings(tenantSlug) {
  if (pool) {
    const r = tenantSlug
      ? await pool.query('SELECT data FROM bookings WHERE tenant_slug = $1 ORDER BY created_at DESC', [tenantSlug])
      : await pool.query('SELECT data FROM bookings ORDER BY created_at DESC');
    return r.rows.map(x => x.data);
  }
  const all = readJsonFile(BOOKINGS_FILE, []);
  if (!tenantSlug) return all;
  return all.filter(b => (b.tenantSlug || DEFAULT_TENANT_SLUG) === tenantSlug);
}

async function createBookingRecord(tenantSlug, booking) {
  const rec = Object.assign({}, booking, { tenantSlug });
  if (pool) {
    await pool.query(
      'INSERT INTO bookings (id, tenant_slug, data, created_at) VALUES ($1, $2, $3::jsonb, NOW())',
      [rec.id, tenantSlug, JSON.stringify(rec)]
    );
    return rec;
  }
  const all = readJsonFile(BOOKINGS_FILE, []);
  all.unshift(rec);
  writeJsonFile(BOOKINGS_FILE, all);
  return rec;
}

async function updateBookingRecord(tenantSlug, bookingId, updatedBooking) {
  const rec = Object.assign({}, updatedBooking, { tenantSlug });
  if (pool) {
    await pool.query(
      'UPDATE bookings SET data = $3::jsonb WHERE id = $1 AND tenant_slug = $2',
      [bookingId, tenantSlug, JSON.stringify(rec)]
    );
    return rec;
  }
  const all = readJsonFile(BOOKINGS_FILE, []);
  const idx = all.findIndex(b => b.id.toUpperCase() === bookingId.toUpperCase() && (b.tenantSlug || DEFAULT_TENANT_SLUG) === tenantSlug);
  if (idx >= 0) {
    all[idx] = rec;
    writeJsonFile(BOOKINGS_FILE, all);
  }
  return rec;
}

// ---------- Webhook Logs ----------
async function listWebhookLogs(tenantSlug, limit = 60) {
  if (pool) {
    const r = await pool.query(
      'SELECT data FROM webhook_logs WHERE tenant_slug = $1 ORDER BY created_at DESC LIMIT $2',
      [tenantSlug, limit]
    );
    return r.rows.map(x => x.data);
  }
  return readJsonFile(LOGS_FILE, [])
    .filter(l => (l.tenantSlug || DEFAULT_TENANT_SLUG) === tenantSlug)
    .slice(0, limit);
}

async function addWebhookLog(tenantSlug, entry) {
  const rec = Object.assign({}, entry, { tenantSlug });
  if (pool) {
    await pool.query(
      'INSERT INTO webhook_logs (id, tenant_slug, data, created_at) VALUES ($1, $2, $3::jsonb, NOW())',
      [rec.id, tenantSlug, JSON.stringify(rec)]
    );
    return rec;
  }
  const all = readJsonFile(LOGS_FILE, []);
  all.unshift(rec);
  writeJsonFile(LOGS_FILE, all.slice(0, 200));
  return rec;
}

async function clearWebhookLogs(tenantSlug) {
  if (pool) {
    await pool.query('DELETE FROM webhook_logs WHERE tenant_slug = $1', [tenantSlug]);
    return;
  }
  const kept = readJsonFile(LOGS_FILE, []).filter(l => (l.tenantSlug || DEFAULT_TENANT_SLUG) !== tenantSlug);
  writeJsonFile(LOGS_FILE, kept);
}

module.exports = {
  DEFAULT_TENANT_SLUG,
  DEFAULT_CLINIC_CONFIG,
  DEFAULT_SERVICES,
  DEFAULT_DENTISTS,
  sanitizeSlug,
  initDb,
  closeDb,
  getStorageMode,
  getTenant,
  listTenants,
  listTenantsWithStats,
  createTenant,
  updateTenant,
  deleteTenant,
  listBookings,
  createBookingRecord,
  updateBookingRecord,
  listWebhookLogs,
  addWebhookLog,
  clearWebhookLogs
};
