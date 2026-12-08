# Canoptek Wraith

Discord bot + website for the store's special orders of Warhammer product.

```
 Players ──/order──▶ Discord ──HTTPS──▶ Vercel (website + /interactions) ──▶ Supabase Postgres
                        ◀── DMs via Discord REST API ──┘
```

Everything runs on Vercel. Discord sends each slash command and button press to `https://<site>/interactions`, and the site answers them. Nothing has to run on a PC.

## Discord commands
- `/order item quantity`: the item box searches the catalog as you type. Anything not in the catalog can still be requested and is flagged ⚠ for staff.
- `/myorder`, `/cancel item`, `/setname name`, `/help` (lists every command)
- The first time someone orders, the bot asks for their real name and remembers it. Their Discord handle is filled in automatically.

## Website
- **Current Order:** every request, with a prepaid checkbox, editable quantities, a way to add requests by hand, "Match to catalog" for ⚠ items, and Shelf Orders for the store's own stock.
- **Generate documents:** Owner (prices + total), Distributor (codes + quantities), and Staff pickup list. Each can be printed or copied into Google Docs.
- **Seal & submit:** use this after ordering from the distributor. It DMs customers that their order has shipped and starts a new open order.
- **Catalog:** add or edit products, or paste the price spreadsheet in.
- **Archive:** past orders and their documents, plus the "arrived" ping for each customer.

## Setup

### 1. Supabase (database)
1. Create a project at supabase.com and save the database password.
2. Click **Connect** → copy the **Transaction pooler** URI (port 6543), and replace `[YOUR-PASSWORD]` with your database password.
3. Put it in `.env` as `DATABASE_URL=...`, then run `npm run db:setup`.

### 2. The website + bot (Vercel)
1. Push this folder to a GitHub repository and import it at vercel.com. No build settings are needed.
2. Under **Settings → Environment Variables**, add `DATABASE_URL`, `ADMIN_PASSWORD`, `SESSION_SECRET` (a long random string), `STORE_TIMEZONE`, `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_PUBLIC_KEY` and `DISCORD_GUILD_ID`.
3. Deploy. If `ADMIN_PASSWORD` isn't set, the deployed site refuses all logins.
4. Run `npm run register -- https://<your-site>.vercel.app` once. It registers the slash commands in every server the bot is in and points Discord's **Interactions Endpoint URL** at the site. Run it again when the commands change or after inviting the bot to another server.

Locally, `npm start` runs the website at http://localhost:3000.
