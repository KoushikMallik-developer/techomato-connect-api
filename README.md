# techomato-connect-api

API for Techomato Connect, the internal chat. Staff sign in with their company mail address and password (checked against the mail server over IMAP). Node.js, Fastify, PostgreSQL, Redis.

## Variables

| Variable | Meaning | Example |
|---|---|---|
| `PORT` | Port to listen on (Techomato Cloud sets it). Default 3000 | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | `postgres://user:password@host:5432/connect` |
| `REDIS_URL` | Redis connection string | `redis://default:password@host:6379` |
| `WEB_ORIGIN` | The web app's https origin; only it may call the API | `https://connect.techomato.com` |
| `COOKIE_DOMAIN` | Leave empty: the cookie then stays on the API host only. The web app and API are same-site, so it is still sent; a parent domain would hand every employee's session to every `*.techomato.com` app | (empty) |
| `MAIL_IMAP_HOST` | The mail server used to check passwords | `mail.techomato.com` |
| `MAIL_IMAP_PORT` | IMAP over TLS port. Default 993 | `993` |
| `ALLOWED_DOMAIN` | Only addresses ending in this can sign in. Default `techomato.com` | `techomato.com` |
| `ADMIN_EMAILS` | Comma-separated admin addresses | `ana@techomato.com,ben@techomato.com` |
| `TRUST_PROXY` | How many proxies sit in front of the API. Default 1; `0` or `false` for none | `1` |

`.env.example` lists them all. The database tables are created automatically on start.

## Deploy on Techomato Cloud

1. Create a managed PostgreSQL and a managed Redis. Copy their connection strings into `DATABASE_URL` and `REDIS_URL`.
2. Create a new app: type **Node.js**, version **22** or **24**, from this repository.
3. Start command: `node dist/server.js` (not `npm start`, so the app shuts down cleanly on deploys). The build (`npm run build`) runs by itself.
4. Health check path: `/health`.
5. Set the variables above. `WEB_ORIGIN` is the web app's https address, `COOKIE_DOMAIN` empty, `MAIL_IMAP_HOST` your mail server.
6. Domain: `connect-api.<your domain>`. Add a DNS record of type **AAAA**, **not proxied** (the server is reached directly over IPv6).

Warnings:

- The API port must only be reachable through Techomato Cloud's proxy while `TRUST_PROXY` is 1 or more. Otherwise clients can fake their IP and get around the sign-in rate limits.
- `TRUST_PROXY=true` is rejected on purpose; use a number.
- The server must be able to reach `MAIL_IMAP_HOST` on port 993.

## Run the tests locally

```
docker compose -f docker-compose.test.yml up -d
npm ci
npm test
```

The compose file starts Postgres (54320), Redis (56379) and a test mail server (3993). `npm test` also runs `npm run build`.
