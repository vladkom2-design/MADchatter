#!/usr/bin/env bash
set -euo pipefail

dc() {
  docker compose --profile chaos --env-file deploy/.env -f deploy/docker-compose.foundation.yml "$@"
}

run_worker() {
  dc run --rm --no-deps -T chaos-worker "$@"
}

start_worker() {
  local name="$1"
  shift
  dc run -d --no-deps --name "$name" chaos-worker "$@" >/dev/null
}

collect_worker() {
  local name="$1"
  docker wait "$name" >/dev/null || true
  local code
  code="$(docker inspect -f '{{.State.ExitCode}}' "$name" 2>/dev/null || echo 1)"
  local result
  result="$(docker logs "$name" 2>&1 | tail -n 1)"
  docker rm -f "$name" >/dev/null 2>&1 || true
  if [[ "$code" != "0" ]]; then
    echo "Chaos worker $name exited with code $code" >&2
    echo "$result" >&2
    return 1
  fi
  printf '%s' "$result"
}

sink_count() {
  dc exec -T chaos-sink node --input-type=module -e '
    const scenario = process.argv[1];
    const response = await fetch(
      "http://127.0.0.1:8099/snapshot?scenarioId=" + scenario,
      { headers: { authorization: "Bearer " + process.env.CHAOS_SINK_TOKEN } },
    );
    if (!response.ok) process.exit(1);
    const body = await response.json();
    process.stdout.write(String(body.count));
  ' "$scenario"
}

scenario="$(cat /proc/sys/kernel/random/uuid)"
compact="${scenario//-/}"
bot_user_id="chaos-bot-$compact"
parent_a="chaos-parent-a-$compact"
parent_b="chaos-parent-b-$compact"
child_a="chaos-media-a-$compact"
child_b="chaos-media-b-$compact"
sender_a="chaos-sender-a-$compact"
sender_b="chaos-sender-b-$compact"
redis_paused=0
seeded=0

cleanup() {
  if [[ "$redis_paused" == "1" ]]; then dc unpause redis >/dev/null 2>&1 || true; fi
  for name in "$parent_a" "$parent_b" "$child_a" "$child_b" "$sender_a" "$sender_b"; do
    docker rm -f "$name" >/dev/null 2>&1 || true
  done
  if [[ "$seeded" == "1" ]]; then
    run_worker cleanup "$scenario" >/dev/null 2>&1 || true
    seeded=0
  fi
}
trap cleanup EXIT

echo "[chaos] Start the isolated mock Twitch sink."
dc up -d chaos-sink
sink_ready=0
for attempt in $(seq 1 20); do
  if dc exec -T chaos-sink node -e "fetch('http://127.0.0.1:8099/health/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"; then
    sink_ready=1
    break
  fi
  sleep 1
done
test "$sink_ready" = "1"

echo "[chaos] Seed a unique bot identity and channel."
run_worker seed "$scenario" >/dev/null
seeded=1

echo "[chaos] Two independent containers race for one parent Runtime session."
start_worker "$parent_a" claim-parent "$scenario" "$parent_a"
start_worker "$parent_b" claim-parent "$scenario" "$parent_b"
docker wait "$parent_a" >/dev/null &
wait_a=$!
docker wait "$parent_b" >/dev/null &
wait_b=$!
wait "$wait_a"
wait "$wait_b"
parent_a_result="$(collect_worker "$parent_a")"
parent_b_result="$(collect_worker "$parent_b")"
parent_a_status="$(jq -r '.status' <<<"$parent_a_result")"
parent_b_status="$(jq -r '.status' <<<"$parent_b_result")"
if [[ "$parent_a_status" == "claimed" && "$parent_b_status" == "conflict" ]]; then
  parent_owner="$parent_a"
elif [[ "$parent_b_status" == "claimed" && "$parent_a_status" == "conflict" ]]; then
  parent_owner="$parent_b"
else
  echo "Expected exactly one parent Runtime claimant." >&2
  printf 'A=%s\nB=%s\n' "$parent_a_result" "$parent_b_result" >&2
  exit 1
fi

echo "[chaos] Two independent containers race for one media_capture child grant."
start_worker "$child_a" claim-media "$scenario" "$parent_owner" "$child_a"
start_worker "$child_b" claim-media "$scenario" "$parent_owner" "$child_b"
docker wait "$child_a" >/dev/null &
wait_a=$!
docker wait "$child_b" >/dev/null &
wait_b=$!
wait "$wait_a"
wait "$wait_b"
child_a_result="$(collect_worker "$child_a")"
child_b_result="$(collect_worker "$child_b")"
child_a_status="$(jq -r '.status' <<<"$child_a_result")"
child_b_status="$(jq -r '.status' <<<"$child_b_result")"
if [[ "$child_a_status" == "claimed" && "$child_b_status" == "conflict" ]]; then
  echo "[chaos] Replace the expired media child lease and validate stale grant fencing."
old_grant="$(jq -c '.grant' <<<"$child_a_result")"
elif [[ "$child_b_status" == "claimed" && "$child_a_status" == "conflict" ]]; then
  old_grant="$(jq -c '.grant' <<<"$child_b_result")"
else
  echo "Expected exactly one media child-lease claimant." >&2
  printf 'A=%s\nB=%s\n' "$child_a_result" "$child_b_result" >&2
  exit 1
fi

grant_id="$(jq -r '.id' <<<"$old_grant")"
old_fence="$(jq -r '.fencingToken' <<<"$old_grant")"
dc exec -T postgres psql -U madchatter -d madchatter -v ON_ERROR_STOP=1 -c \
  "UPDATE runtime_workload_lease_grants SET lease_until = clock_timestamp() - INTERVAL '1 second' WHERE id = '$grant_id' AND status = 'active';" >/dev/null
echo "[chaos] Claim replacement media grant after expiry."
replacement_media="$(run_worker claim-media "$scenario" "$parent_owner" chaos-media-replacement)"
new_fence="$(jq -r '.grant.fencingToken' <<<"$replacement_media")"
test "$new_fence" -gt "$old_fence"
echo "[chaos] Validate old media token cannot renew, release or authorize a frame."
stale_result="$(run_worker validate-stale-media "$scenario" "$old_grant")"
jq -e '.current == false and .renewed == false and .released == false and .frameAllowed == false' <<<"$stale_result" >/dev/null

echo "[chaos] Media child lease fencing passed."
echo "[chaos] Start a sender container and wait until the independent sink records its handoff."
first_send="$(run_worker seed-send "$scenario" "$parent_owner" 'Container sender survives a lost Runtime host')"
send_id="$(jq -r '.sendId' <<<"$first_send")"
start_worker "$sender_a" send "$scenario" "$parent_owner" "sender-a-$compact" 45000
first_side_effect=0
for attempt in $(seq 1 40); do
  count="$(sink_count)"
  if [[ "$count" == "1" ]]; then first_side_effect=1; break; fi
  sleep 0.5
done
test "$first_side_effect" = "1"

echo "[chaos] A second sender container must not overtake the active bot lane."
second_sender_result="$(run_worker send "$scenario" "$parent_owner" "sender-b-$compact" 0)"
count="$(sink_count)"
test "$count" = "1"

echo "[chaos] Remove the sender container's PostgreSQL/Redis network while preserving sink connectivity."
backend_network="$(docker network ls --filter label=com.docker.compose.project=madchatter --filter label=com.docker.compose.network=backend --format '{{.Name}}' | head -n 1)"
test -n "$backend_network"
docker network disconnect "$backend_network" "$sender_a"
for attempt in $(seq 1 22); do
  running="$(docker inspect -f '{{.State.Running}}' "$sender_a" 2>/dev/null || echo false)"
  [[ "$running" == "true" ]] || break
  sleep 1
done
running="$(docker inspect -f '{{.State.Running}}' "$sender_a" 2>/dev/null || echo false)"
if [[ "$running" == "true" ]]; then docker kill "$sender_a" >/dev/null; fi
docker wait "$sender_a" >/dev/null 2>&1 || true
docker rm -f "$sender_a" >/dev/null 2>&1 || true

echo "[chaos] Expire the orphaned sender claim; replacement must mark the post-handoff outcome unknown."
dc exec -T postgres psql -U madchatter -d madchatter -v ON_ERROR_STOP=1 -c \
  "UPDATE twitch_chat_send_queue SET lease_until = clock_timestamp() - INTERVAL '1 second' WHERE id = '$send_id' AND status = 'dispatching';" >/dev/null
dc exec -T postgres psql -U madchatter -d madchatter -v ON_ERROR_STOP=1 -c \
  "UPDATE twitch_chat_send_lanes SET lease_until = clock_timestamp() - INTERVAL '1 second' WHERE bot_user_id = '$bot_user_id' AND active_message_id = '$send_id';" >/dev/null
run_worker send "$scenario" "$parent_owner" "sender-replacement-$compact" 0 >/dev/null
post_handoff_state="$(dc exec -T postgres psql -U madchatter -d madchatter -Atqc \
  "SELECT status || ':' || coalesce(last_error_code, '') FROM twitch_chat_send_queue WHERE id = '$send_id';" | tr -d '\r')"
test "$post_handoff_state" = "unknown:dispatch_interrupted"
count="$(sink_count)"
test "$count" = "1"

echo "[chaos] Pause Redis before handoff; sender must retain a retryable queued item and not reach the sink."
second_send="$(run_worker seed-send "$scenario" "$parent_owner" 'Retry safely when Redis is unavailable before handoff')"
second_send_id="$(jq -r '.sendId' <<<"$second_send")"
dc pause redis
redis_paused=1
run_worker send "$scenario" "$parent_owner" "redis-outage-$compact" 0 >/dev/null
dc unpause redis
redis_paused=0
pre_handoff_state="$(dc exec -T postgres psql -U madchatter -d madchatter -Atqc \
  "SELECT status || ':' || (dispatch_started_at IS NULL)::text FROM twitch_chat_send_queue WHERE id = '$second_send_id';" | tr -d '\r')"
test "$pre_handoff_state" = "queued:true"
count="$(sink_count)"
test "$count" = "1"

echo "[chaos] Restore Redis and verify the pre-handoff item can be sent once."
for attempt in $(seq 1 10); do
  if dc exec -T redis redis-cli ping 2>/dev/null | grep -q PONG; then break; fi
  sleep 1
done
sleep 1
run_worker send "$scenario" "$parent_owner" "redis-recovered-$compact" 0 >/dev/null
final_state="$(dc exec -T postgres psql -U madchatter -d madchatter -Atqc \
  "SELECT status FROM twitch_chat_send_queue WHERE id = '$second_send_id';" | tr -d '\r')"
test "$final_state" = "sent"
count="$(sink_count)"
test "$count" = "2"

run_worker cleanup "$scenario" >/dev/null
seeded=0
trap - EXIT
cleanup
echo "Stage 9.4 container chaos passed: one parent owner, one media owner, stale media fence rejected, post-handoff partition not replayed, pre-handoff Redis outage safely retried."
