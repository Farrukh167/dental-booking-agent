# Dental Clinic Booking Agent — Render / Railway Deployment

A production-ready, zero-dependency **AI Dental Receptionist** + multi-dentist booking calendar wired to **Webhooks by Zapier (`Catch Hook`)**.

## Key Security & Production Features
- **Privacy-Safe Patient Mode (Default):** Public patients only see open/busy time slots (`GET /api/busy-slots`) — zero other patients' names, phone numbers, emails, or medical allergies are ever exposed.
- **Staff Admin Panel (`ADMIN_PIN`):** Click **Staff** (or open `/?admin=1`) and enter your `ADMIN_PIN` to unlock the full Clinic Schedule, Clinic Settings, and Zapier Webhook Delivery Logs.
- **Private Server-Side Zapier Relay:** `ZAPIER_WEBHOOK_URL` stays hidden on the server with zero browser CORS issues and server-side double-booking protection.

---

## Deploy on Render (Free Tier — Recommended)

1. Push this folder to a new GitHub repository.
2. Go to [dashboard.render.com](https://dashboard.render.com) → **New +** → **Blueprint** (auto-reads `render.yaml`) **or** **Web Service** → select your repo:
   - **Runtime:** Node
   - **Build Command:** *(leave empty)*
   - **Start Command:** `node server.js`
   - **Health Check Path:** `/api/health`
3. Add Environment Variables:
   - `ZAPIER_WEBHOOK_URL` = `https://hooks.zapier.com/hooks/catch/YOUR_ID/YOUR_HOOK/`
   - `ADMIN_PIN` = a 4–8 digit staff PIN (e.g., `4829`)
4. Click **Deploy**.
   - Share `https://your-service.onrender.com` with patients.
   - Open `https://your-service.onrender.com/?admin=1` (or click **Staff**) for clinic staff.

*(Note: Free Render instances reset `/tmp/dental-data` when sleeping/redeploying. For permanent local JSON storage across restarts, add a Render Persistent Disk mounted at `/var/data` and set `DATA_DIR=/var/data`.)*

---

## Deploy on Railway

1. Push this folder to GitHub.
2. Go to [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo** (auto-detects `package.json` and runs `npm start`).
3. In **Variables**, add:
   - `ZAPIER_WEBHOOK_URL` = `https://hooks.zapier.com/hooks/catch/YOUR_ID/YOUR_HOOK/`
   - `ADMIN_PIN` = your staff PIN
4. *(Optional)* Attach a Railway **Volume** mounted at `/data` and set `DATA_DIR=/data`.
5. In **Settings → Networking**, click **Generate Domain** to get your live HTTPS URL.

---

## Connect Your Zapier Workflow

1. Create a Zap with trigger **Webhooks by Zapier → Catch Hook** and copy the URL into `ZAPIER_WEBHOOK_URL`.
2. Log in as **Staff** on your deployed app → open **Zapier & Log** → click **Send Dental Test Payload**.
3. Click **Test trigger** in Zapier, then wire your actions:
   - **Google Calendar → Create Detailed Event:** Summary → `calendar_summary`, Start/End → `start_iso` / `end_iso`, Attendees → `patient_email`, Description → `calendar_description`.
   - **WhatsApp / Twilio SMS Confirmation:** To → `patient_phone`, Message → `sms_confirmation_text`.
   - **24-Hour Reminder:** **Delay by Zapier → Delay Until** `reminder_24h_iso` → send SMS/WhatsApp/Email reminder.
   - **Emergency Front-Desk Alert:** Filter where `urgency` equals `emergency` → send immediate Slack/WhatsApp/SMS to reception.
   - **Patient Log (Google Sheets / Airtable):** `booking_id`, `patient_name`, `patient_type`, `patient_phone`, `dentist_name`, `service_name`, `insurance_provider`, `medical_alerts`.
