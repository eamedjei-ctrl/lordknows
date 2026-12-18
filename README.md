# Lord Knows

The Lord Knows runway site and its CMS: one Python (FastAPI) app that serves the
page from a Postgres database, with an admin dashboard at **/admin** to change
everything on it.

```
frontend/   CSS, JS, fonts and the built-in images (served as static files)
backend/
  app/
    templates/index.html   the page, filled in from the database
    models.py              tables: media, lines, products, looks, content blocks
    content.py             the editable page sections and their fields
    routers/public.py      /  and  /api/site
    routers/checkout.py    /checkout  (payment through Paystack, see paystack.py)
    routers/admin.py       /api/admin/*  (the CMS API)
    routers/auth.py        /api/auth/*   (sign in / out, change password)
    admin/                 the admin dashboard (plain JS, no build step)
    users.py               admin accounts from the command line
    media.py               image uploads: resized to web sizes, stored on disk
    seed.py, seed_data.json  the launch catalogue, loaded into an empty database
  alembic/                 database migrations
  tests/
Dockerfile, docker-compose.yml   deployment (Coolify)
```

## What the CMS controls

| Thing | Admin API | Notes |
|---|---|---|
| Admin users | `/api/admin/users` | Add people, disable, set a new password, delete. |
| Images | `GET/POST /api/admin/media`, `PATCH/DELETE /api/admin/media/{id}` | Upload JPG/PNG/WebP/AVIF; resized to 240–2000px WebP. `frame=look` fits a photo into the 9:16 runway frame. In-use images can't be deleted. |
| Product lines | `/api/admin/lines` (+ `PUT /lines/order`) | Shop filters; each has a colour (`ink red flame green pink gold`). |
| Products | `/api/admin/products` (+ `PUT /products/order`) | Name, meta, sizes, price (`null` hides prices), image, thumbnail, gallery, published. |
| Looks | `/api/admin/looks` (+ `PUT /looks/order`) | Image, colour, pieces with pins `[left %, top %]`, published. |
| Page sections | `GET/PUT /api/admin/content/{key}` | `site runway shop story lookbook club community`: all text and section photos. `PUT` takes the whole section. `*words*` in the story body become italics. |

Interactive docs: `/api/docs`.

## Admin sign-in

- The dashboard is at `/admin`. Sign-in uses a secure, HttpOnly session cookie
  (14 days); every change also needs the session's CSRF token, which the
  dashboard sends automatically.
- Passwords are hashed with scrypt and must not be common or contain the email.
  Failed sign-ins are recorded in the database: 10 per address or 20 per
  account in 15 minutes, then refused. Sessions end after 3 idle days.
- Sign-ins and changes sent from another website are refused (Origin check +
  CSRF token). Request bodies are capped (1 MB; 25 MB for photo uploads).
- Sign-ins, failed attempts and account changes are logged (Coolify › Logs).
- **First admin:** on start, if there are no users, one is created from
  `ADMIN_EMAIL` / `ADMIN_PASSWORD`. Or from a shell:
  `python -m app.users create you@example.com "Your Name"`.
  Forgotten password: `python -m app.users reset you@example.com`.

## Payments

`/checkout` takes the bag, contact details and address, then sends the customer
to Paystack's page to pay by card or mobile money.

- Set `PAYSTACK_SECRET_KEY` (use the `sk_test_` key first). Until then the page
  shows but the Pay button is off.
- Every piece needs a price (admin › Products). A bag with an unpriced piece can't be paid for.
- Complete looks get the full-look saving from Site settings.
- Orders are read in the Paystack dashboard: each payment carries the pieces,
  sizes, name, phone and address. They aren't stored in this database.
- Delivery isn't charged at checkout.

## Run locally

Needs Python 3.13 and Postgres.

```sh
python3 -m venv .venv && .venv/bin/pip install -r backend/requirements-dev.txt
createdb lordknows                       # or any Postgres database
cp backend/.env.example backend/.env     # set DATABASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD
cd backend
../.venv/bin/alembic upgrade head
../.venv/bin/python -m app.seed
../.venv/bin/python -m app.users bootstrap
../.venv/bin/uvicorn app.main:app --reload --reload-dir app --reload-dir ../frontend
```

Open http://127.0.0.1:8000 (site) and http://127.0.0.1:8000/admin (dashboard). Tests: `TEST_DATABASE_URL=postgresql://… ../.venv/bin/python -m pytest`
(they wipe that database, so point it at a throwaway one).

Changing a table: edit `app/models.py`, then
`../.venv/bin/alembic revision --autogenerate -m "what changed"` and check the file it writes.

## Copy on Netlify, with orders in Telegram

Netlify can't run the Python app, so it serves saved pages: the looks, shop and
bag work; the admin and online payment don't. Checkout sends an unpaid order to
your Telegram bot (`functions/`, `orders/`), where you move it from New to
Delivered. `/sales` shows what sold, `/orders` what's open. Orders are kept in
Netlify Blobs. Connect the bot once with `node orders/setup.mjs`; until then
checkout asks people to email. Tests: `npm test`.

Payment: when every piece in the bag has a price, checkout sends the customer to
Moolre's page to pay by mobile money (`orders/moolre.mjs`). An order reaches
Telegram only once Moolre itself confirms it was paid, for the right amount.
Connect once with `node orders/moolre-setup.mjs` (keys from app.moolre.com ›
your wallet's API Service › Security). Money lands in your Moolre wallet;
withdraw or set payouts to your mobile money number in Moolre.
After changing anything in the admin, run `../.venv/bin/python -m app.export` in
`backend/`, then commit and push.

## Deploy on Coolify

1. New resource → **Docker Compose** → this repository (`docker-compose.yml`).
2. Under Environment Variables set `ADMIN_EMAIL` to your email. Coolify
   generates the database password and your first admin password
   (`SERVICE_PASSWORD_ADMIN`, shown in the same list) and assigns the domain.
3. Deploy. On start the app migrates the database, loads the launch catalogue
   if it's empty, and creates your admin account if there are no users.
4. Sign in at `https://<your domain>/admin` and change the password under My account.
5. Once the domain works, set `ALLOWED_HOSTS` (e.g. `lordknows.com,www.lordknows.com`)
   so the app only answers to your own domain, and redeploy.

Two persistent volumes hold the data: `lk-pgdata` (database) and `lk-media`
(uploaded images, at `/data/media`). Back up both.
