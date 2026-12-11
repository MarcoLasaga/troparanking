#!/usr/bin/env bash
# Runs the SQL suite against a disposable PostgreSQL container with
# Supabase-compatible auth/storage stubs. Requires Docker and psql.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TESTS="$ROOT/supabase/tests"
IMAGE=${PG_IMAGE:-postgres:16-alpine}
NAME="ranked-sql-test-$$"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required to run the SQL suite" >&2
  exit 1
fi

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# Keep setup.sql generated from the current migrations.
node "$ROOT/scripts/build-setup-sql.mjs"

docker run -d --rm --name "$NAME" \
  -e POSTGRES_PASSWORD=test \
  -p 127.0.0.1::5432 \
  "$IMAGE" >/dev/null
PORT=$(docker port "$NAME" 5432/tcp | awk -F: '{print $NF}')

export PGPASSWORD=test
PSQL=(psql -h 127.0.0.1 -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -X -q)

for _ in $(seq 1 60); do
  if pg_isready -h 127.0.0.1 -p "$PORT" -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.5
done
pg_isready -h 127.0.0.1 -p "$PORT" -U postgres >/dev/null

echo "== bootstrap"
"${PSQL[@]}" -f "$TESTS/bootstrap.sql"

for f in "$ROOT"/supabase/migrations/*.sql; do
  echo "== applying $(basename "$f")"
  "${PSQL[@]}" -f "$f"
done

echo "== applying setup.sql (idempotence pass 1)"
"${PSQL[@]}" -f "$ROOT/supabase/setup.sql"
echo "== applying setup.sql (idempotence pass 2)"
"${PSQL[@]}" -f "$ROOT/supabase/setup.sql"

echo "== queue/worker assertions"
"${PSQL[@]}" -f "$TESTS/storage_cleanup.sql"

echo "== idempotency assertions"
"${PSQL[@]}" -f "$TESTS/idempotency.sql"

echo "== invitation assertions"
"${PSQL[@]}" -f "$TESTS/invitations.sql"

echo "== invitation lock races"
"${PSQL[@]}" <<'SQL'
-- Board + owner membership must commit together under the deferred ownership
-- invariant, so seed both in one transaction.
begin;
insert into public.boards (id, name, title, owner_id)
values ('11111111-1111-4111-8111-111111111111', 'Lock Race Board', 'Lock',
        '00000000-0000-0000-0000-000000000008')
on conflict (id) do nothing;
insert into public.board_members (board_id, user_id, role, display_name)
values ('11111111-1111-4111-8111-111111111111',
        '00000000-0000-0000-0000-000000000008', 'owner', 'Owner')
on conflict (board_id, user_id) do nothing;
insert into public.board_invitations (id, board_id, token_hash, role, expires_at)
values
  ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111',
   encode(extensions.digest('invitation-race-revoke-token-000001', 'sha256'), 'hex'),
   'editor', now() + interval '1 hour'),
  ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111',
   encode(extensions.digest('invitation-race-redeem-token-000001', 'sha256'), 'hex'),
   'editor', now() + interval '1 hour')
on conflict (id) do nothing;

insert into public.boards (id, name, title, owner_id)
values ('44444444-4444-4444-8444-444444444444', 'Max Use Race Board', 'Max',
        '00000000-0000-0000-0000-000000000008')
on conflict (id) do nothing;
insert into public.board_members (board_id, user_id, role, display_name)
values ('44444444-4444-4444-8444-444444444444',
        '00000000-0000-0000-0000-000000000008', 'owner', 'Owner')
on conflict (board_id, user_id) do nothing;
insert into public.board_invitations (id, board_id, token_hash, role, expires_at, max_uses)
values
  ('55555555-5555-4555-8555-555555555555', '44444444-4444-4444-8444-444444444444',
   encode(extensions.digest('invitation-race-max-use-token-000001', 'sha256'), 'hex'),
   'viewer', now() + interval '1 hour', 1)
on conflict (id) do nothing;
commit;
SQL

# Revoke holds the row lock; a concurrent redeem must block, then fail.
(
  "${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-000000000008\';\nbegin;\nselect public.revoke_invitation(\'22222222-2222-4222-8222-222222222222\', false);\nselect pg_sleep(3);\ncommit;' >/dev/null
) &
REVOKE_PID=$!
sleep 1
REDEEM_OUT=$("${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-000000000009\';\nselect public.redeem_invitation(\'invitation-race-revoke-token-000001\', \'Late\');' 2>&1 || true)
wait "$REVOKE_PID"
if ! grep -q 'invitation_revoked' <<<"$REDEEM_OUT"; then
  echo "FAIL: redeem did not fail after a concurrent revoke: $REDEEM_OUT" >&2
  exit 1
fi
JOINED=$("${PSQL[@]}" -tAc "select count(*) from public.board_members where board_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-0000-0000-000000000009';")
if [ "$JOINED" != "0" ]; then
  echo "FAIL: a revoke-blocked redeem created $JOINED membership(s)" >&2
  exit 1
fi

# Redeem holds the row lock; revoke blocks, commits, and a later redeem fails.
(
  "${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-000000000009\';\nbegin;\nselect public.redeem_invitation(\'invitation-race-redeem-token-000001\', \'First\');\nselect pg_sleep(3);\ncommit;' >/dev/null
) &
REDEEM_PID=$!
sleep 1
"${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-000000000008\';\nselect public.revoke_invitation(\'33333333-3333-4333-8333-333333333333\', false);' >/dev/null
REVOKED_REDEEM_OUT=$("${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-00000000000a\';\nselect public.redeem_invitation(\'invitation-race-redeem-token-000001\', \'Third\');' 2>&1 || true)
wait "$REDEEM_PID"
if ! grep -q 'invitation_revoked' <<<"$REVOKED_REDEEM_OUT"; then
  echo "FAIL: a redeem after the serialized revoke did not fail: $REVOKED_REDEEM_OUT" >&2
  exit 1
fi
FIRST_JOINED=$("${PSQL[@]}" -tAc "select count(*) from public.board_members where board_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-0000-0000-000000000009';")
if [ "$FIRST_JOINED" != "1" ]; then
  echo "FAIL: the first redeem did not commit exactly one membership (got $FIRST_JOINED)" >&2
  exit 1
fi
USE_COUNT=$("${PSQL[@]}" -tAc "select use_count from public.board_invitations where id = '33333333-3333-4333-8333-333333333333';")
if [ "$USE_COUNT" != "1" ]; then
  echo "FAIL: use_count is $USE_COUNT, expected 1" >&2
  exit 1
fi
LATE_JOINED=$("${PSQL[@]}" -tAc "select count(*) from public.board_members where board_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-0000-0000-00000000000a';")
if [ "$LATE_JOINED" != "0" ]; then
  echo "FAIL: a redeem after the serialized revoke joined the board" >&2
  exit 1
fi

# Two concurrent redeems of a max_uses=1 link: the lock makes one win and the
# other fail with invitation_exhausted. Neither path may exceed the cap.
(
  "${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-00000000000b\';\nbegin;\nselect public.redeem_invitation(\'invitation-race-max-use-token-000001\', \'First\');\nselect pg_sleep(3);\ncommit;' >/dev/null
) &
MAX_PID=$!
sleep 1
MAX_OUT=$("${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-00000000000c\';\nselect public.redeem_invitation(\'invitation-race-max-use-token-000001\', \'Second\');' 2>&1 || true)
wait "$MAX_PID"
if ! grep -q 'invitation_exhausted' <<<"$MAX_OUT"; then
  echo "FAIL: the second concurrent redeem did not fail with invitation_exhausted: $MAX_OUT" >&2
  exit 1
fi
MAX_JOINED=$("${PSQL[@]}" -tAc "select count(*) from public.board_members where board_id = '44444444-4444-4444-8444-444444444444' and role <> 'owner';")
MAX_USE_COUNT=$("${PSQL[@]}" -tAc "select use_count from public.board_invitations where id = '55555555-5555-4555-8555-555555555555';")
if [ "$MAX_JOINED" != "1" ] || [ "$MAX_USE_COUNT" != "1" ]; then
  echo "FAIL: concurrent max-use redeem joined $MAX_JOINED people with use_count $MAX_USE_COUNT (expected 1/1)" >&2
  exit 1
fi

echo "== hardening assertions"
"${PSQL[@]}" -f "$TESTS/hardening.sql"

echo "== board concurrency assertions"
"${PSQL[@]}" -f "$TESTS/board_concurrency.sql"

echo "== ownership assertions"
"${PSQL[@]}" -f "$TESTS/ownership.sql"

echo "== presence/broadcast privacy assertions"
"${PSQL[@]}" -f "$TESTS/presence.sql"

echo "== activity assertions"
"${PSQL[@]}" -f "$TESTS/activity.sql"

echo "== respace vs concurrent move"
"${PSQL[@]}" <<'SQL'
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000f', 'respace-race@test.local')
on conflict (id) do nothing;
begin;
insert into public.boards (id, name, title, owner_id)
values ('77777777-7777-4777-8777-777777777777', 'Respace Race', 'Race',
        '00000000-0000-0000-0000-00000000000f')
on conflict (id) do nothing;
insert into public.board_members (board_id, user_id, role, display_name)
values ('77777777-7777-4777-8777-777777777777',
        '00000000-0000-0000-0000-00000000000f', 'owner', 'Owner')
on conflict (board_id, user_id) do nothing;
insert into public.tiers (id, board_id, name, label, color, position)
values ('88888888-8888-4888-8888-888888888888',
        '77777777-7777-4777-8777-777777777777', 'S', '', '#8A8A8A', 1)
on conflict (id) do nothing;
insert into public.friends (id, board_id, name, tier_id, position) values
  ('99999999-9999-4999-8999-999999999991', '77777777-7777-4777-8777-777777777777',
   'Race One', '88888888-8888-4888-8888-888888888888', 1),
  ('99999999-9999-4999-8999-999999999992', '77777777-7777-4777-8777-777777777777',
   'Race Two', '88888888-8888-4888-8888-888888888888', 1.0001),
  ('99999999-9999-4999-8999-999999999993', '77777777-7777-4777-8777-777777777777',
   'Race Three', '88888888-8888-4888-8888-888888888888', 1.0002)
on conflict (id) do nothing;
commit;
SQL

# Respace holds the container's row locks. A move issued meanwhile must wait,
# then still apply its own target; the other rows keep the new spacing.
(
  "${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-00000000000f\';\nbegin;\nselect public.respace_tier(\'77777777-7777-4777-8777-777777777777\', \'88888888-8888-4888-8888-888888888888\', null);\nselect pg_sleep(3);\ncommit;' >/dev/null
) &
RESPACE_PID=$!
sleep 1
"${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-00000000000f\';\nupdate public.friends set tier_id = null, position = 42 where id = \'99999999-9999-4999-8999-999999999992\';' >/dev/null
wait "$RESPACE_PID"
MOVED=$("${PSQL[@]}" -tAc "select coalesce(tier_id::text, 'null') || ':' || position from public.friends where id = '99999999-9999-4999-8999-999999999992';")
if [ "$MOVED" != "null:42" ]; then
  echo "FAIL: a concurrent move was erased by respace (got $MOVED)" >&2
  exit 1
fi
ONE_POS=$("${PSQL[@]}" -tAc "select position from public.friends where id = '99999999-9999-4999-8999-999999999991';")
if [ "$ONE_POS" != "1024" ]; then
  echo "FAIL: respace did not rewrite the locked rows (got $ONE_POS)" >&2
  exit 1
fi

echo "== quota assertions"
"${PSQL[@]}" -f "$TESTS/quotas.sql"

# Two concurrent adds at 499 friends must not produce 501. The advisory lock in
# assert_friend_capacity serializes the count-then-insert; exactly one call wins.
echo "== friend cap race"
FRIEND_A=$(mktemp)
FRIEND_B=$(mktemp)
(
  "${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-0000000000d1\';\nselect public.add_friends(\'aaaaaaaa-0000-4000-8000-0000000000f1\', jsonb_build_array(jsonb_build_object(\'name\', \'Race A\', \'image_path\', null, \'position\', 9001)), \'cccccccc-0000-4000-8000-000000000001\');' >"$FRIEND_A" 2>&1
) &
FRIEND_A_PID=$!
(
  "${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-0000000000d1\';\nselect public.add_friends(\'aaaaaaaa-0000-4000-8000-0000000000f1\', jsonb_build_array(jsonb_build_object(\'name\', \'Race B\', \'image_path\', null, \'position\', 9002)), \'cccccccc-0000-4000-8000-000000000002\');' >"$FRIEND_B" 2>&1
) &
FRIEND_B_PID=$!
wait "$FRIEND_A_PID" || true
wait "$FRIEND_B_PID" || true
FRIEND_ERRORS=$(cat "$FRIEND_A" "$FRIEND_B" | grep -c 'friend_limit_reached' || true)
FRIEND_TOTAL=$("${PSQL[@]}" -tAc "select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f1';")
rm -f "$FRIEND_A" "$FRIEND_B"
if [ "$FRIEND_ERRORS" != "1" ] || [ "$FRIEND_TOTAL" != "500" ]; then
  echo "FAIL: friend cap race produced $FRIEND_TOTAL friends and $FRIEND_ERRORS limit errors (expected 500 and 1)" >&2
  exit 1
fi

# Same check for tiers: one of two concurrent calls may take slot 30.
echo "== tier cap race"
TIER_A=$(mktemp)
TIER_B=$(mktemp)
(
  "${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-0000000000d1\';\nselect public.add_tier(\'aaaaaaaa-0000-4000-8000-0000000000f2\', \'Race T30a\', \'\', \'#8A8A8A\', 30, \'cccccccc-0000-4000-8000-000000000003\');' >"$TIER_A" 2>&1
) &
TIER_A_PID=$!
(
  "${PSQL[@]}" -tAc $'set request.jwt.claim.sub = \'00000000-0000-0000-0000-0000000000d1\';\nselect public.add_tier(\'aaaaaaaa-0000-4000-8000-0000000000f2\', \'Race T30b\', \'\', \'#8A8A8A\', 31, \'cccccccc-0000-4000-8000-000000000004\');' >"$TIER_B" 2>&1
) &
TIER_B_PID=$!
wait "$TIER_A_PID" || true
wait "$TIER_B_PID" || true
TIER_ERRORS=$(cat "$TIER_A" "$TIER_B" | grep -c 'tier_limit_reached' || true)
TIER_TOTAL=$("${PSQL[@]}" -tAc "select count(*) from public.tiers where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f2';")
rm -f "$TIER_A" "$TIER_B"
if [ "$TIER_ERRORS" != "1" ] || [ "$TIER_TOTAL" != "30" ]; then
  echo "FAIL: tier cap race produced $TIER_TOTAL tiers and $TIER_ERRORS limit errors (expected 30 and 1)" >&2
  exit 1
fi

echo "== concurrent-claim check"
"${PSQL[@]}" -c "delete from public.storage_cleanup_queue;"
"${PSQL[@]}" -c "select public.enqueue_image_cleanup('concurrency/' || g || '.jpg', null, 'test') from generate_series(1, 4) g;"
(
  "${PSQL[@]}" -tAc $'begin;\nselect public.claim_storage_cleanup(2);\nselect pg_sleep(3);\ncommit;' >/dev/null
) &
A_PID=$!
sleep 1
B_COUNT=$("${PSQL[@]}" -tAc "select count(*) from public.claim_storage_cleanup(10)")
wait "$A_PID"
if [ "$B_COUNT" != "2" ]; then
  echo "FAIL: second worker claimed $B_COUNT rows, expected 2 (SKIP LOCKED)" >&2
  exit 1
fi

echo "== activity copy guard"
node "$ROOT/scripts/check-activity-copy.mjs"

echo "== all SQL checks passed on $IMAGE"
