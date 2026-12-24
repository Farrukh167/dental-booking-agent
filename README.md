# Dental Hospital AI Booking Agent — Cycle 2 (Render / Railway + Zapier)

A branded **Dental Hospital AI Receptionist** with physical **QR Code Check-In (Direct to Chat)**, **Conversational AI Chat** (Gemini / OpenAI + smart built-in fallback), and **Automated 1-Week Doctor Follow-Up Emails**.

## Cycle 2 Features
- **Full Hospital Branding:** Customize Hospital Name, Tagline, Brand Color, Logo URL, Welcome Message, Currency (`PKR`, `$`, `AED`, etc.), Phone/WhatsApp, Address, and Hours right in **Staff → Branding**.
- **Conversational Customer Chat (`/api/chat`):** Chats naturally with patients about treatments, doctors, fees, dental anxiety, and hospital location before booking. Set `GEMINI_API_KEY` or `OPENAI_API_KEY` on Render for full multi-language LLM chat (English, Roman Urdu, Urdu), or use the built-in smart assistant with zero API keys.
- **Physical QR Code → Direct to Chat (`/api/qr`):** Staff can download print-ready **PNG/SVG** QR codes or click **Print Reception Poster** for an A4/A5 branded desk standee. Scanning opens `/?mode=chat&source=qr` straight into the hospital chat and tags `source: "qr_checkin"`.
- **Automated 1-Week Post-Visit Follow-Up Email:** Every visit auto-schedules a 7-day check-in email letting the patient know their doctor wants to see their condition, with a 1-click rebooking link (`/?mode=chat&followup=DEN-XXXX`). Dispatches automatically via Zapier (`appointment.followup_due`) and/or direct SMTP (`SMTP_HOST/USER/PASS`), plus a **Send 1-Week Follow-Up Now** button for staff.

## Render / Railway Environment Variables
- `ADMIN_PIN` — Staff PIN (e.g., `4829`)
- `ZAPIER_WEBHOOK_URL` — Zapier Catch Hook URL
- `PUBLIC_BASE_URL` — *(Recommended)* Your live Render URL (e.g., `https://dental-booking-agent.onrender.com`) so QR codes and 1-week follow-up email links always use your exact public domain
- `GEMINI_API_KEY` or `OPENAI_API_KEY` — *(Optional)* Enables full LLM chat (English + Roman Urdu/Urdu)
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` — *(Optional)* Sends 1-week follow-up emails directly from the server in addition to Zapier

## Zapier Setup for 1-Week Follow-Up Emails
In your Zap (triggered by the same **Catch Hook** URL):
- **Path 1 (`event` = `appointment.created`):** Create Google Calendar event (`calendar_summary`, `start_iso`, `end_iso`, `patient_email`, `calendar_description`).
- **Path 2 (`event` = `appointment.followup_due`):** **Gmail → Send Email**:
  - **To:** `patient_email`
  - **Subject:** `followup_email_subject`
  - **Body (Plain or HTML):** `followup_email_body` (or `followup_email_html`)
- **Path 3 (`urgency` = `emergency`):** Instant Slack/WhatsApp/SMS alert to reception.
