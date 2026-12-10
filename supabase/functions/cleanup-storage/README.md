# cleanup-storage

Deletes private image files that are no longer referenced by any `friends.image_path`.

The browser never deletes Storage objects directly. Triggers enqueue removed or replaced paths in
`public.storage_cleanup_queue`; this function claims a batch, skips paths that are still referenced,
deletes the rest through the Storage API using the service role, and retries failures with backoff.

## Deploy

```bash
npx supabase link --project-ref <project-ref>
npx supabase functions deploy cleanup-storage --no-verify-jwt
npx supabase secrets set CLEANUP_SECRET="$(openssl rand -hex 32)"
```

Save the generated secret. The function is deployed with `verify_jwt = false` because the scheduler
uses a custom `x-cleanup-secret` header instead of a user JWT. Keep the secret server-side; never put
it in the Vite environment.

Optional tuning:

```bash
npx supabase secrets set CLEANUP_BATCH_SIZE=50 CLEANUP_MAX_BATCHES=5 CLEANUP_RECONCILE_BATCH=200
```

## Schedule

### Supabase Dashboard

Create a Cron job that runs every minute and sends `POST` to:

```text
https://<project-ref>.supabase.co/functions/v1/cleanup-storage
```

with header `x-cleanup-secret: <the secret from above>` and body `{}`.

### SQL (pg_cron + pg_net + Vault)

Store the same secret in Vault once:

```sql
select vault.create_secret('<the secret from above>', 'cleanup_secret');
```

Then replace `<project-ref>` in [`cron.sql.example`](./cron.sql.example) and run it in the SQL editor.
The example schedules normal cleanup every minute and an explicit reconciliation pass once a day.

## Reconciliation

Triggers only see changes made after the queue migration. To find files that were already orphaned,
invoke the worker in reconcile mode:

```bash
curl -X POST \
  -H "x-cleanup-secret: $CLEANUP_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"reconcile":true}' \
  "https://<project-ref>.supabase.co/functions/v1/cleanup-storage?reconcile=1"
```

The worker asks `enqueue_orphaned_storage_objects` to compare `storage.objects` with
`friends.image_path`, queue up to `CLEANUP_RECONCILE_BATCH` unreferenced objects, and then process
them in the same invocation. Call it again until `reconciled` is `0`; each pass skips paths that are
already pending. Reconciliation reads Storage metadata directly, so it does not paginate the Storage
API. Keep the same `x-cleanup-secret`; the mode is not public.

Run it once after deploying this migration, then daily or weekly if you want a safety net. Do not run
it every minute: the full bucket scan is unnecessary for normal cleanup.

## Manual check

```bash
curl -X POST \
  -H "x-cleanup-secret: $CLEANUP_SECRET" \
  -H "Content-Type: application/json" \
  -d '{}' \
  "https://<project-ref>.supabase.co/functions/v1/cleanup-storage"
```

Expected response:

```json
{ "reconciled": 0, "processed": 0, "deleted": 0, "skipped": 0, "failed": 0 }
```

## Monitoring

```sql
select
  count(*) filter (where processed_at is null) as pending,
  count(*) filter (where processed_at is null and attempts > 0) as retrying,
  count(*) filter (where processed_at is null and last_error is not null) as failing,
  count(*) filter (where processed_at is null and reason = 'orphan_reconciled') as reconciled_pending,
  max(last_error) filter (where processed_at is null) as latest_error
from public.storage_cleanup_queue;
```

Rows with an old `last_error` and `available_at` in the past are waiting for the next retry. Rows
with `attempts > 10` usually mean a missing bucket, permissions problem, or permanent Storage error.

## Limits

- The queue processes rows that were enqueued after this migration. Run a reconcile pass (above) to
  backfill pre-existing orphaned files.
- If the worker is not deployed or scheduled, the app still works; image files just remain in the
  private bucket after their rows are deleted.
- The worker only deletes paths in the queue. It never deletes a path that is still referenced by a
  friend at the moment it checks.
