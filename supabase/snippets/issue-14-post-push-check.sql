-- RANKED :: issue #14 post-push verification (read-only)
--
-- Run against the linked hosted project after `supabase db push --remote`:
--   npx supabase db query --remote --read-only \
--     -f supabase/snippets/issue-14-post-push-check.sql
--
-- Every row should read PASS. A FAIL is a structural mismatch between the
-- hosted schema and the committed migration set; stop and investigate before
-- recording the push in docs/TESTING.md.

with checks as (
  select 'migration 14 recorded' as item,
         exists (
           select 1 from supabase_migrations.schema_migrations
            where version = '20261210000014'
         ) as ok
  union all
  select 'migration 15 recorded',
         exists (
           select 1 from supabase_migrations.schema_migrations
            where version = '20261210000015'
         )
  union all
  select 'browser image DELETE policy is gone',
         not exists (
           select 1
             from pg_policy p
             join pg_class c on c.oid = p.polrelid
             join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'storage'
              and c.relname = 'objects'
              and p.polname = 'ranked_images_delete'
         )
  union all
  select 'service_role can still delete Storage objects',
         has_table_privilege('service_role', 'storage.objects', 'DELETE')
  union all
  select 'reorder_tiers no-op branch is installed',
         exists (
           select 1
             from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and p.proname = 'reorder_tiers'
              and pg_get_function_identity_arguments(p.oid) =
                  'p_board uuid, p_order uuid[], p_expected_order uuid[], p_request_id uuid'
              and position('is not distinct from coalesce(p_order' in p.prosrc) > 0
         )
  union all
  select 'reorder_tiers still enforces the write rate limit',
         exists (
           select 1
             from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and p.proname = 'reorder_tiers'
              and pg_get_function_identity_arguments(p.oid) =
                  'p_board uuid, p_order uuid[], p_expected_order uuid[], p_request_id uuid'
              and position('enforce_write_rate_limit' in p.prosrc) > 0
         )
  union all
  select 'prune_mutation_log exists',
         to_regprocedure('public.prune_mutation_log(integer)') is not null
  union all
  select 'prune_mutation_log is service-role only',
         not has_function_privilege('anon', 'public.prune_mutation_log(integer)', 'EXECUTE')
         and not has_function_privilege('authenticated', 'public.prune_mutation_log(integer)', 'EXECUTE')
  union all
  select 'prune_mutation_log retention job is scheduled',
         exists (select 1 from cron.job where jobname = 'prune-mutation-log')
)
select item,
       case when ok then 'PASS' else 'FAIL' end as result
  from checks
 order by item;
