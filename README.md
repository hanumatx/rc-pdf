# RC PDF service on Railway

This project runs as one long-lived Node.js service because it combines an Express API with a Telegram bot using long polling. Railway is the recommended host; Vercel's serverless functions do not suit this bot process or the app's writable local state.

## Deploy

1. Rotate the Telegram bot token with BotFather. The original source contained a bot token and Basic-auth credentials; consider both exposed and revoke/replace them. Do not commit secrets.
2. Put this folder in a private GitHub repository and connect that repository to Railway as a new project.
3. Add a Railway volume to the service and set its mount path to `/data`.
4. Add these service variables in Railway:
   - `BOT_TOKEN`: the replacement token from BotFather.
   - `ADMIN_ID`: your Telegram numeric user ID.
   - `DATA_DIR`: `/data` (so credit data survives redeploys).
   - `RAZORPAY_PAYMENT_URL`: optional; defaults to the payment link already used in the app.
   - `NBINSURANCE_SEC` and `NBINSURANCE_AUTHORIZATION`: optional, replacement credentials for that data source. Without both, that integration is skipped.
5. Deploy. Railway detects the Node app and uses `npm start` from `package.json`. In the service settings, set the healthcheck path to `/health`. Generate a public domain in the service's Networking settings and open `/health` to check the API.

Railway injects `PORT`; the server now listens on it. Railway's current free allowance is a $5 trial credit for 30 days followed by $1 of included usage per month, so an always-on service can exceed the included allowance. The free tier lists 0.5 GB volume storage. Check Railway's current pricing before relying on it as permanently free.

## Local run

Copy `.env.example` to `.env`, fill in the replacement bot token and admin ID, then run:

```sh
npm install
npm start
```

The service needs `rc.pdf` and `rc_chip.pdf` beside `server.js`. User credits are stored in `DATA_DIR/users.json`.
