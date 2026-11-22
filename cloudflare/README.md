Cloudflare migration notes for this project.

1. Create a D1 database and a private Backblaze B2 bucket with an S3-compatible application key.
2. Put the real `database_id` into `wrangler.toml`. Configure B2 only through Worker environment variables; do not add its key to this file.
3. Apply schema:
   `npx wrangler d1 execute electricpmr --local --file=cloudflare/schema.sql`
4. Run the Worker:
   `npx wrangler dev`
5. Run the frontend:
   `npm run dev`

## Backblaze B2 storage

The Worker uses Backblaze's private S3-compatible bucket for `work-examples`. It proxies reads through the existing `/files/work-examples/<path>` route, so the B2 bucket itself must not be made public.

Deploy the Worker code once before creating its secrets. Running `wrangler secret put` for a Worker that does not exist can create Wrangler's placeholder Worker instead of this project's `cloudflare/worker.ts`.

```bash
npx wrangler deploy --dry-run
npx wrangler deploy
```

Then add the B2 settings to the deployed Worker without putting them in source code or `wrangler.toml`:

```bash
npx wrangler secret put B2_ENDPOINT
# Paste: https://s3.<your-b2-region>.backblazeb2.com
npx wrangler secret put B2_REGION
# Paste: your B2 S3 region, for example us-west-004
npx wrangler secret put B2_BUCKET
# Paste: electricpmr-work-examples
npx wrangler secret put B2_KEY_ID
# Paste the B2 application key ID
npx wrangler secret put B2_APPLICATION_KEY
# Paste the B2 application key value
```

For local Worker development, place the same names in `.dev.vars` (which must remain untracked). The B2 key needs read, write, and delete permissions limited to `electricpmr-work-examples`.

The Worker accepts only JPG, PNG, and WebP work-example images up to 5 MB. It uses S3 path-style requests, which are supported by B2's S3-compatible endpoint. `nodejs_compat` and the `@aws-sdk/xml-builder` alias in `wrangler.toml` are required by AWS SDK v3 because Workers does not provide `DOMParser` for S3 XML responses.

Optional env vars for webhooks and bootstrap:
- `SUPER_ADMIN_EMAIL`
- `REQUEST_EMAIL_WEBHOOK_URL`
- `REQUEST_EMAIL_WEBHOOK_TOKEN`
- `ESTIMATE_EMAIL_WEBHOOK_URL`
- `ESTIMATE_EMAIL_WEBHOOK_TOKEN`
- `B2_ENDPOINT`, `B2_REGION`, `B2_BUCKET`, `B2_KEY_ID`, `B2_APPLICATION_KEY` (required for work-example images)
