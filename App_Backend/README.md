# NexaChat Backend

The NexaChat REST API and Socket.IO server: Node.js, Express 5, TypeScript, MongoDB (Mongoose).

## Run locally

```bash
npm install
cp .env.example .env      # then fill in Mongo_Uri and JWT_SECRET
npm run dev               # http://localhost:3000
```

Run the tests with `npm test`. They use an in-memory MongoDB, so they don't need a database.

## Deploy

The server needs a host that keeps a process running, because Socket.IO holds long-lived connections. Render, Railway, Fly.io or a VPS work. Serverless hosts such as Vercel or Netlify functions do not.

| Setting       | Value                       |
| ------------- | --------------------------- |
| Build command | `npm ci && npm run build`   |
| Start command | `npm start`                 |
| Node version  | 20 or newer                 |
| Health check  | `GET /health`               |

Set these environment variables in the host's dashboard (see `.env.example`):

- `Mongo_Uri`: your MongoDB Atlas connection string. In Atlas, under Network Access, allow the host's IP address, or `0.0.0.0/0`.
- `JWT_SECRET` and `JWT_REFRESH_SECRET`: two different long random strings.
- `NODE_ENV=production`
- `MONGO_DNS_SERVERS=system`
- `GOOGLE_CLIENT_ID` / `GOOGLE_ANDROID_CLIENT_ID`: only if you use Google sign-in.
- Leave `PORT` unset; the host provides it.

Never upload a `.env` file or commit it; `.gitignore` already excludes it.

## Point the app at the live server

In the frontend (`Frontend/Nexachat`), set `EXPO_PUBLIC_API_URL` in its `.env` to the deployed address, for example `https://nexachat-api.onrender.com`, or change `HOSTED_API_URL` in `constants/config.ts`. That constant currently defaults to `https://nexachat-backend.vercel.app`, and live chat can't run on Vercel (see Deploy). Socket.IO uses the same address.

## Endpoints

- `GET /` and `GET /health`: status checks
- `/auth/*`: register, login, refresh, Google sign-in
- `/api/messages/*`
- `/api/notifications/*`
