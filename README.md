# Canoptek Wraith

Discord bot + website for the store's special orders of Warhammer product.

```
 Players ──/order──▶ Bot (store PC) ──▶ Supabase Postgres ◀── Website (Vercel) ◀── you & staff
                         ▲                    │
                         └─── queued DMs ─────┘   ("your order has arrived")
```

The website and the bot never talk to each other directly. They share the database. To send a DM, the website adds a message to a queue table, and the bot picks it up and sends it. The bot also checks in every 30 seconds, which is how the website knows whether it's online.

## Discord commands
- `/order item quantity`: the item box searches the catalog as you type. Anything not in the catalog can still be requested and is flagged ⚠ for staff.
- `/myorder`, `/cancel item`, `/setname name`
- The first time someone orders, the bot asks for their real name and remembers it. Their Discord handle is filled in automatically.

## Website
- **Current Order:** every request, with a prepaid checkbox, editable quantities, a way to add requests by hand, "Match to catalog" for ⚠ items, and store restock lines.
- **Generate documents:** Owner (prices + total), Distributor (codes + quantities), and Staff pickup list. Each can be printed or copied into Google Docs.
- **Seal & submit:** use this after ordering from the distributor. It moves those orders to **Pickups** and starts a new open order.
- **Pickups:** mark orders Arrived or Collected, toggle prepaid, and DM the customer.
- **Catalog:** add or edit products, or paste the price spreadsheet in.
- **Archive:** past orders and their documents.

## Setup

### 1. Supabase (database)
1. Create a project at supabase.com and save the database password.
2. Click **Connect** → copy the **Transaction pooler** URI (port 6543), and replace `[YOUR-PASSWORD]` with your database password.
3. Put it in `.env` as `DATABASE_URL=...`, then run `npm run db:setup`.

### 2. The bot (on your PC)
```
npm install
npm run bot
```
The window has to stay open for the bot to answer. To check everything locally, `npm start` runs the bot and the website (http://localhost:3000) together.

### 3. The website (Vercel)
1. Push this folder to a GitHub repository and import it at vercel.com. No build settings are needed.
2. Under **Settings → Environment Variables**, add `DATABASE_URL`, `ADMIN_PASSWORD`, `SESSION_SECRET` (a long random string) and `STORE_TIMEZONE`. Leave out the Discord token, because the website doesn't need it.
3. Deploy. If `ADMIN_PASSWORD` isn't set, the deployed site refuses all logins.
