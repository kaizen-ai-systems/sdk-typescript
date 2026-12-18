# TypeScript examples

## 1. Pick a starting point

Start with [Orders Sample](orders-sample.ts) for a first answer or [routing savings](routing-savings-audit.ts) for a read-only cost report. Both need just a dashboard API key.

## 2. Install

Use Node.js 24 to run these files directly. From the repository root, build the local package once.

```sh
npm ci --ignore-scripts
npm run build
```

Copying a file into your own project? Run `npm install @kaizen-ai-systems/sdk` there instead.

## 3. Set your key

```sh
export KAIZEN_API_KEY='your-dashboard-key'
```

Keep it on the server. For your own database, also export `KAIZEN_SOURCE_ID` from the dashboard. Hosted Kaizen needs an internet-reachable, read-only PostgreSQL or MySQL connection such as Neon, Supabase or RDS. It rejects `localhost` and `127.0.0.1`.

## 4. Run an example

```sh
node examples/orders-sample.ts
node examples/routing-savings-audit.ts
```

With a connected source, try [SQL only](quickstart.ts) with `node examples/quickstart.ts`. For [confirmed meanings](confirmed-meanings.ts), run `node examples/confirmed-meanings.ts` against **your own** `orders.status` column. Use PostgreSQL (`public` by default), or set `KAIZEN_DIALECT=mysql` and `KAIZEN_SCHEMA` to your MySQL 8.0.17+ database name.

## 5. Read the output

Orders Sample creates or reopens a read-only source. Choose a number if Kai asks for clarification. Only a completed query shows SQL, rows and any available table provenance. The audit compares seven days of model spend with a separate 30-day routing estimate. An empty history cannot establish savings.

## 6. Take the next step

Review the mapping and warnings. Only if the labels match your data, run `CONFIRM_DECODE=true node examples/confirmed-meanings.ts` to save them. The sample database uses different labels.

For [embedded Kai](embedded-multitenant-nextjs.ts), [set a PostgreSQL tenant policy](../README.md#tenant-scoping-postgresql-only-and-unanswered-questions), copy the file to `app/api/ask-kai/route.ts` and implement the session lookup. Until then, POST returns 401. Only `completed` with a verified `tenantScope` receipt carries an answer. Send JSON such as `{"prompt":"How many orders?"}` from a signed-in session.

For 403 or 404, check ownership and feature availability. A 503 when opening Orders Sample can mean the sample database is unavailable.
