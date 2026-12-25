# Multi-Tenant Dental Hospital AI Booking SaaS (Cycle 3)

Sell the same AI Dental Booking Agent to **unlimited dental hospitals** from **one single Render / Railway deployment**.

## What's Included in Cycle 3
- **Multi-Tenant Hospital URLs (`/c/<slug>`):** Every client hospital gets its own isolated booking page (`https://yourapp.com/c/pearl-dental`), QR code (`.../c/pearl-dental/?mode=chat&source=qr`), 1-week follow-up links, Staff PIN, doctors, treatment catalog/prices, and Zapier Catch Hook.
- **Private Super-Admin Dashboard (`/superadmin`):** Protected by `SUPER_ADMIN_KEY` — onboard new dental hospitals in 30 seconds, view bookings/QR/follow-up stats, copy 1-line website `<iframe>` embed codes (`/?embed=1`), and **Pause / Activate** any hospital for monthly subscription billing.
- **Customizable Doctors & Treatment Prices per Hospital:** Staff (or Super-Admin) can add/edit/remove doctors, specialties, treatments, durations, and prices in any currency (`PKR`, `$`, `AED`, `£`, `€`).
- **PostgreSQL + JSON Dual Storage (`db.js`):** Add a free **Supabase / Neon / Render PostgreSQL** `DATABASE_URL` env var for permanent persistence across restarts (falls back cleanly to `DATA_DIR` JSON files when unset).
- **All Cycle 1 & 2 Features Preserved:** Conversational AI chat (`gemini-2.5-flash` / `gpt-4o-mini` + built-in fallback), emergency toothache triage + ER red-flag warning, printable branded QR reception standees, automated 1-week post-visit doctor follow-up emails (Zapier + optional direct SMTP), and strict patient PII isolation.

## Render / Railway Environment Variables
| Variable | Required? | Purpose |
|---|---|---|
| `SUPER_ADMIN_KEY` | **Recommended** | Your private password for `/superadmin` (defaults to `super1234` if unset) |
| `DATABASE_URL` | **Recommended** | PostgreSQL URL (Supabase / Neon / Render Postgres) so data persists forever |
| `PUBLIC_BASE_URL` | Recommended | Your live domain (e.g., `https://dental-booking-agent.onrender.com`) for QR & email links |
| `ADMIN_PIN` | Recommended | Default Staff PIN for the primary hospital (`/`) |
| `ZAPIER_WEBHOOK_URL` | Optional | Master Zapier Catch Hook fallback (every payload includes `clinic_slug` for routing) |
| `GEMINI_API_KEY` or `OPENAI_API_KEY` | Optional | Enables full multi-language LLM chat (`gemini-2.5-flash` / `gpt-4o-mini`) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Optional | Direct SMTP delivery for 1-week post-visit follow-up emails |
