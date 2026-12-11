-- Presence privacy (WS3 / D3 A). Run after hardening.sql, which defines the
-- test_assert/test_raises helpers and their grants.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000e1', 'presence-owner@test.local'),
  ('00000000-0000-0000-0000-0000000000e2', 'presence-member@test.local'),
  ('00000000-0000-0000-0000-0000000000e3', 'presence-outsider@test.local'),
  ('00000000-0000-0000-0000-0000000000e4', 'presence-other-board@test.local')
on conflict (id) do nothing;

begin;
insert into public.boards (id, name, title, owner_id) values
  ('aaaaaaaa-0000-4000-8000-00000000000a', 'Presence Board A', 'Presence A',
   '00000000-0000-0000-0000-0000000000e1'),
  ('bbbbbbbb-0000-4000-8000-00000000000b', 'Presence Board B', 'Presence B',
   '00000000-0000-0000-0000-0000000000e4')
on conflict (id) do nothing;

insert into public.board_members (board_id, user_id, role, display_name) values
  ('aaaaaaaa-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-0000000000e1', 'owner', 'Ada'),
  ('aaaaaaaa-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-0000000000e2', 'viewer', 'Bea'),
  ('bbbbbbbb-0000-4000-8000-00000000000b', '00000000-0000-0000-0000-0000000000e4', 'owner', 'Dee')
on conflict (board_id, user_id) do nothing;
commit;

-- ------------------------------------------------------------ topic parser
select public.test_assert(
  public.board_topic_id('board:aaaaaaaa-0000-4000-8000-00000000000a')
    = 'aaaaaaaa-0000-4000-8000-00000000000a'::uuid,
  'board_topic_id accepts board:<uuid>');
select public.test_assert(
  public.board_topic_id('board:AAAAAAAA-0000-4000-8000-00000000000A')
    = 'aaaaaaaa-0000-4000-8000-00000000000a'::uuid,
  'board_topic_id accepts an uppercase uuid');
select public.test_assert(public.board_topic_id('board:not-a-uuid') is null,
  'board_topic_id rejects a non-uuid topic');
select public.test_assert(public.board_topic_id('board:aaaaaaaa-0000-4000-8000-00000000000a:extra') is null,
  'board_topic_id rejects a topic with a suffix');
select public.test_assert(public.board_topic_id('borad:aaaaaaaa-0000-4000-8000-00000000000a') is null,
  'board_topic_id rejects a different prefix');
select public.test_assert(public.board_topic_id('') is null, 'board_topic_id rejects an empty topic');
select public.test_assert(public.board_topic_id(null) is null, 'board_topic_id rejects null');
select public.test_assert(
  public.board_topic_id($$board:aaaaaaaa-0000-4000-8000-00000000000a'; drop table public.boards; --$$) is null,
  'board_topic_id never evaluates hostile text');

-- A presence row of the kind Realtime would write for a connected member.
insert into realtime.messages (topic, extension, event, payload) values
  ('board:aaaaaaaa-0000-4000-8000-00000000000a', 'presence', 'track',
   '{"userId":"00000000-0000-0000-0000-0000000000e2","name":"Bea"}'::jsonb);

-- ------------------------------------------------------- member of the board
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e2';
select set_config('realtime.topic', 'board:aaaaaaaa-0000-4000-8000-00000000000a', false);
select public.test_assert((select count(*) from realtime.messages) >= 1,
  'a board member can read presence on the board topic');
insert into realtime.messages (topic, extension, event, payload) values
  ('board:aaaaaaaa-0000-4000-8000-00000000000a', 'presence', 'track',
   '{"userId":"00000000-0000-0000-0000-0000000000e2","name":"Bea"}'::jsonb);
select public.test_assert((select count(*) from public.boards
  where id = 'aaaaaaaa-0000-4000-8000-00000000000a') = 1,
  'a board member still receives the board row used by Postgres Changes');
reset role;

-- ------------------------------------- non-member holding the board uuid
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e3';
select set_config('realtime.topic', 'board:aaaaaaaa-0000-4000-8000-00000000000a', false);
select public.test_assert((select count(*) from realtime.messages) = 0,
  'a non-member with the board uuid cannot read presence');
select public.test_raises(
  $sql$insert into realtime.messages (topic, extension, event, payload)
       values ('board:aaaaaaaa-0000-4000-8000-00000000000a', 'presence', 'track',
               '{"userId":"00000000-0000-0000-0000-0000000000e3","name":"Mallory"}'::jsonb)$sql$,
  'a non-member with the board uuid cannot spoof presence');
select public.test_assert((select count(*) from public.boards
  where id = 'aaaaaaaa-0000-4000-8000-00000000000a') = 0,
  'a non-member receives no board rows');
reset role;

-- -------------------------------------------- member of a different board
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e4';
select set_config('realtime.topic', 'board:aaaaaaaa-0000-4000-8000-00000000000a', false);
select public.test_assert((select count(*) from realtime.messages) = 0,
  'a member of another board cannot read this board''s presence');
select public.test_raises(
  $sql$insert into realtime.messages (topic, extension, event, payload)
       values ('board:aaaaaaaa-0000-4000-8000-00000000000a', 'presence', 'track',
               '{"userId":"00000000-0000-0000-0000-0000000000e4","name":"Dee"}'::jsonb)$sql$,
  'a member of another board cannot spoof this board''s presence');
reset role;

-- --------------------------------------------------- malformed topic safety
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e2';
select set_config('realtime.topic', 'board:not-a-uuid', false);
select public.test_assert((select count(*) from realtime.messages) = 0,
  'a malformed topic is denied without raising');
select public.test_raises(
  $sql$insert into realtime.messages (topic, extension, event, payload)
       values ('board:not-a-uuid', 'presence', 'track', '{}'::jsonb)$sql$,
  'a malformed topic cannot track presence');
reset role;

-- ---------------------------------------------------------- broadcast events
-- Cursors and drag previews are broadcast on the same private topic. RLS only
-- sees the broadcast extension, so any board member may publish any broadcast;
-- the payload is never an authorization input.
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e2';
select set_config('realtime.topic', 'board:aaaaaaaa-0000-4000-8000-00000000000a', false);
insert into realtime.messages (topic, extension, event, payload) values
  ('board:aaaaaaaa-0000-4000-8000-00000000000a', 'broadcast', 'cursor',
   '{"userId":"00000000-0000-0000-0000-0000000000e2","x":10,"y":20}'::jsonb);
select public.test_assert((select count(*) from realtime.messages
  where extension = 'broadcast') >= 1,
  'a board member can publish and read broadcast on the board topic');
reset role;

-- A non-member holding the board uuid cannot read or publish broadcasts.
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e3';
select set_config('realtime.topic', 'board:aaaaaaaa-0000-4000-8000-00000000000a', false);
select public.test_assert((select count(*) from realtime.messages
  where extension = 'broadcast') = 0,
  'a non-member with the board uuid cannot read broadcast');
select public.test_raises(
  $sql$insert into realtime.messages (topic, extension, event, payload)
       values ('board:aaaaaaaa-0000-4000-8000-00000000000a', 'broadcast', 'cursor',
               '{"userId":"00000000-0000-0000-0000-0000000000e3"}'::jsonb)$sql$,
  'a non-member with the board uuid cannot publish broadcast');
reset role;

-- A member of another board cannot read or publish this board's broadcasts.
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e4';
select set_config('realtime.topic', 'board:aaaaaaaa-0000-4000-8000-00000000000a', false);
select public.test_assert((select count(*) from realtime.messages
  where extension = 'broadcast') = 0,
  'a member of another board cannot read this board''s broadcast');
select public.test_raises(
  $sql$insert into realtime.messages (topic, extension, event, payload)
       values ('board:aaaaaaaa-0000-4000-8000-00000000000a', 'broadcast', 'cursor',
               '{"userId":"00000000-0000-0000-0000-0000000000e4"}'::jsonb)$sql$,
  'a member of another board cannot publish this board''s broadcast');
reset role;

-- A malformed topic stays denied for broadcasts too, without raising.
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e2';
select set_config('realtime.topic', 'board:not-a-uuid', false);
select public.test_assert((select count(*) from realtime.messages
  where extension = 'broadcast') = 0,
  'a malformed topic is denied for broadcast without raising');
select public.test_raises(
  $sql$insert into realtime.messages (topic, extension, event, payload)
       values ('board:not-a-uuid', 'broadcast', 'cursor', '{}'::jsonb)$sql$,
  'a malformed topic cannot publish broadcast');
reset role;

-- -------------------------------------- removed member loses access on reconnect
delete from public.board_members
  where board_id = 'aaaaaaaa-0000-4000-8000-00000000000a'
    and user_id = '00000000-0000-0000-0000-0000000000e2';

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e2';
select set_config('realtime.topic', 'board:aaaaaaaa-0000-4000-8000-00000000000a', false);
select public.test_assert((select count(*) from realtime.messages) = 0,
  'a removed member cannot read presence when the channel rejoins');
select public.test_raises(
  $sql$insert into realtime.messages (topic, extension, event, payload)
       values ('board:aaaaaaaa-0000-4000-8000-00000000000a', 'presence', 'track',
               '{"userId":"00000000-0000-0000-0000-0000000000e2","name":"Bea"}'::jsonb)$sql$,
  'a removed member cannot track presence when the channel rejoins');
reset role;

-- --------------------------------------------- posture of the installed policies
select public.test_assert(
  has_function_privilege('authenticated', 'public.board_topic_id(text)', 'execute'),
  'authenticated can execute the topic parser used by the policies');
select public.test_assert(
  not has_function_privilege('anon', 'public.board_topic_id(text)', 'execute'),
  'anon cannot execute the topic parser');
select public.test_assert(
  (select count(*) from pg_policies
    where schemaname = 'realtime' and tablename = 'messages'
      and policyname in ('ranked_presence_read', 'ranked_presence_track')) = 2,
  'both presence policies are installed on realtime.messages');
select public.test_assert(
  (select count(*) from pg_policies
    where schemaname = 'realtime' and tablename = 'messages'
      and policyname in ('ranked_broadcast_read', 'ranked_broadcast_write')
      and roles = '{authenticated}'::name[]) = 2,
  'both broadcast policies are installed on realtime.messages for authenticated');
