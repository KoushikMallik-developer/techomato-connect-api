# techomato-connect-api

API for Techomato Connect, the internal chat. Staff sign in with their company mail address and password (checked against the mail server over IMAP). Channels, DMs, threads, reactions, mentions, search, files, and huddles with video and screen sharing. Node.js, Fastify, PostgreSQL, Redis, S3-compatible storage, LiveKit.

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
| `S3_ENDPOINT` | Object storage address, for files. Without the four `S3_*` values, file sharing is off | `http://techomato-s3:3900` |
| `S3_REGION` | Default `garage` (Techomato Cloud's store) | `garage` |
| `S3_BUCKET` | Bucket for files | `connect-files` |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | An access key allowed to read and write that bucket | |
| `LIVEKIT_URL` | LiveKit's address as browsers reach it, for huddles. Without the three `LIVEKIT_*` values, huddles are off | `wss://livekit.techomato.com` |
| `LIVEKIT_API_KEY` | Key name; the catalog app uses `techomato` | `techomato` |
| `LIVEKIT_API_SECRET` | The LiveKit app's secret | |
| `FCM_SERVICE_ACCOUNT_BASE64` | The Firebase service-account key (its JSON file), base64-encoded, for push notifications to the Android app. Without it the app is not notified while closed. Treat it like a password | `ewogICJ0eXBlIjog…` |

`.env.example` lists them all. The database tables are created automatically on start.

## Deploy on Techomato Cloud

1. Create a managed PostgreSQL (version 13 or newer: the migrations use `gen_random_uuid()`) and a managed Redis. Copy their connection strings into `DATABASE_URL` and `REDIS_URL`.
2. Create a new app: type **Node.js**, version **22** or **24**, from this repository.
3. Start command: `node dist/server.js` (not `npm start`, so the app shuts down cleanly on deploys). The build (`npm run build`) runs by itself.
4. Health check path: `/health`.
5. Set the variables above. `WEB_ORIGIN` is the web app's https address, `COOKIE_DOMAIN` empty, `MAIL_IMAP_HOST` your mail server.
6. Domain: `connect-api.<your domain>`. Add a DNS record of type **AAAA**, **not proxied** (the server is reached directly over IPv6).
7. Files: under **Object storage**, turn it on, create the bucket `connect-files` (give it a quota), then **New access key** with read and write on it. Use the internal endpoint `http://techomato-s3:3900`, region `garage`.
8. Huddles: install **LiveKit** from the catalog with the domain `livekit.<your domain>` (AAAA, not proxied). Under **Network → Custom ports**, open **7881 TCP** and **7882 UDP** over IPv6, and allow both in the router's IPv6 firewall. Set `LIVEKIT_URL=wss://livekit.<your domain>`, `LIVEKIT_API_KEY=techomato` and `LIVEKIT_API_SECRET` to the app's secret.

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

The compose file starts Postgres (54320), Redis (56379), a test mail server (3993), Garage object storage (53900) and a LiveKit dev server (7880–7882). The tests prepare Garage's bucket and key themselves (`test/garage-init.sh`).

## Retention and uploads

- Messages and their files are deleted 30 days after they were sent, checked hourly. Kept, pinned and saved messages stay, as do ones with a reminder still to come (and the thread a kept reply belongs to). Deletion is permanent, and applies to old messages as soon as this version first runs.
- Files can be any type, up to 50 MB each. A proxy in front of the API must accept request bodies a little larger than that.

## Native apps

An app that is not a browser signs in with the header `X-Client: app`. `POST /auth/login` then returns `{ user, token }` and sets no cookie. The app sends `Authorization: Bearer <token>` (and `X-Client: app`) on every request and on the `/ws` upgrade, and sign-out is `POST /auth/logout` the same way. The header replaces the `Origin` check: a browser cannot add it to a cross-origin request without a CORS preflight, which this API refuses.
