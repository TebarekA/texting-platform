# Texting Platform

A two-way SMS platform for real estate outreach teams. It covers the whole job: importing contact lists, sending first texts, answering replies, following up, handing leads to a CRM and reporting on results, with the sending rules enforced on the server.

This is a clean portfolio copy. Company names, contacts, credentials and message history are not included.

## What it does

- **Lists:** CSV import with column mapping, de-duplication, opt-out checks, progress and cancel
- **Campaigns:** rotating templates, per-user assignment, custom restrictions and repeat campaigns
- **My Tasks:** one queue per user for replies, follow-ups due and new first texts
- **Inbox:** full conversation history, quick replies, call-script steps and lead checkboxes
- **Analytics:** funnel, campaigns, templates, numbers and undelivered texts
- **Roles:** admins and users, with seven switchable permissions checked on the server

## Architecture

```mermaid
flowchart LR
  UI[React screens] --> API[Fastify API]
  API --> Rules[Content and sending rules]
  Rules --> Send[Send service]
  Send --> SMS[Telnyx SMS API]
  SMS -->|signed webhooks| Events[Replies and delivery reports]
  Events --> DB[(PostgreSQL)]
  API --> DB
  Jobs[Scheduled jobs] --> DB
  Jobs --> Recon[Daily check against carrier records]
  Recon --> SMS
  API --> CRM[CRM webhook]
```

One Node process serves the API, the webhook and the built screens. Hosted runs use Supabase for PostgreSQL and logins. Local runs use PGlite, so no database install is needed.

## Logic worth reading

| Problem | How it is handled | Where |
|---|---|---|
| Never text someone twice | A text is handed over once. If the answer is unclear, it is marked unconfirmed and settled from the carrier's own records | `services/send.ts`, `services/reconcile.ts` |
| Opt-outs | STOP words close every phone of that contact, across all numbers. Only an admin can reverse it, with a reason | `services/status.ts`, `shared/keywords.ts` |
| Sending rules | Hours, Sundays, holidays, banned words, links and required opt-out lines are checked when Send is clicked | `services/rules.ts`, `services/time.ts` |
| Pacing | Rolling window per user, daily caps per number and per carrier, and auto-pause when delivery drops | `services/send.ts` |
| Follow-ups | An end-of-day job schedules up to two nudges, then marks the contact as gone quiet | `services/followups.ts` |
| Large imports | Batched commits, one import at a time, and duplicate matching | `services/import.ts` |

Paths are under `app/src/server` or `app/src`.

## Safe by default

The app starts in **Simulation**: sends are faked and delivery events are generated. **Testing** texts only approved phones. **Live** needs an SMS key and a confirmation.

## Tech stack

TypeScript, Node, Fastify, React, Vite, PostgreSQL, Drizzle ORM, PGlite, Supabase, Telnyx, Vitest

## Run it

Needs Node 22 or newer.

```bash
cd app
npm install
npm run build
npm start        # http://127.0.0.1:3100
```

The first local login is `admin@local` with the password `change-me-now`. Both are local defaults only.

```bash
npm test
npm run typecheck
```
