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

wait_worker_output() {
  local name="$1"
  for attempt in $(seq 1 40); do
    local result
    result="$(docker logs "$name" 2>/dev/null | grep -F '{' | head -n 1 || true)"
    if [[ -n "$result" ]]; then
      printf '%s' "$result"
      return 0
    fi
    local running
    running="$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || echo false)"
    if [[ "$running" != "true" ]]; then
      docker logs "$name" >&2 2>&1 || true
      echo "Chaos worker $name exited before reporting its result." >&2
      return 1
    fi
    sleep 0.25
  done
  echo "Chaos worker $name did not report its result in time." >&2
  docker logs "$name" >&2 2>&1 || true
  return 1
}

wait_worker_status() {
  local name="$1"
  local status="$2"
  for attempt in $(seq 1 120); do
    local result
    result="$(docker logs "$name" 2>/dev/null | while IFS= read -r line; do
      if jq -e --arg expected "$status" '.status == $expected' <<<"$line" >/dev/null 2>&1; then
        printf '%s' "$line"
        break
      fi
    done || true)"
    if [[ -n "$result" ]]; then
      printf '%s' "$result"
      return 0
    fi
    local running
    running="$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || echo false)"
    if [[ "$running" != "true" ]]; then
      docker logs "$name" >&2 2>&1 || true
      echo "Chaos worker $name exited before reporting status $status." >&2
      return 1
    fi
    sleep 0.25
  done
  echo "Chaos worker $name did not report status $status in time." >&2
  docker logs "$name" >&2 2>&1 || true
  return 1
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
parent_c="chaos-parent-c-$compact"
child_a="chaos-media-a-$compact"
child_b="chaos-media-b-$compact"
child_c="chaos-media-c-$compact"
slow_lock="chaos-db-lock-$compact"
backend_probe="chaos-backend-probe-$compact"
sender_a="chaos-sender-a-$compact"
sender_b="chaos-sender-b-$compact"
redis_paused=0
seeded=0

cleanup() {
  if [[ "$redis_paused" == "1" ]]; then dc unpause redis >/dev/null 2>&1 || true; fi
  for name in "$parent_a" "$parent_b" "$parent_c" "$child_a" "$child_b" "$child_c" "$slow_lock" "$backend_probe" "$sender_a" "$sender_b"; do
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

echo "[chaos] Three independent containers race for one parent Runtime session."
start_worker "$parent_a" claim-parent "$scenario" "$parent_a" hold
start_worker "$parent_b" claim-parent "$scenario" "$parent_b" hold
start_worker "$parent_c" claim-parent "$scenario" "$parent_c" hold
parent_a_result="$(wait_worker_output "$parent_a")"
parent_b_result="$(wait_worker_output "$parent_b")"
parent_c_result="$(wait_worker_output "$parent_c")"
claimed_count="$(printf '%s\n' "$parent_a_result" "$parent_b_result" "$parent_c_result" | jq -s '[.[] | select(.status == "claimed")] | length')"
conflict_count="$(printf '%s\n' "$parent_a_result" "$parent_b_result" "$parent_c_result" | jq -s '[.[] | select(.status == "conflict")] | length')"
test "$claimed_count" = "1"
test "$conflict_count" = "2"
if [[ "$(jq -r '.status' <<<"$parent_a_result")" == "claimed" ]]; then
  parent_owner="$parent_a"; parent_result="$parent_a_result"
elif [[ "$(jq -r '.status' <<<"$parent_b_result")" == "claimed" ]]; then
  parent_owner="$parent_b"; parent_result="$parent_b_result"
else
  parent_owner="$parent_c"; parent_result="$parent_c_result"
fi
parent_session="$(jq -c '.session' <<<"$parent_result")"
parent_session_id="$(jq -r '.id' <<<"$parent_session")"
parent_generation="$(jq -r '.generation' <<<"$parent_result")"
for name in "$parent_a" "$parent_b" "$parent_c"; do
  if [[ "$name" != "$parent_owner" ]]; then
    docker wait "$name" >/dev/null || true
    docker rm -f "$name" >/dev/null 2>&1 || true
  fi
done

echo "[chaos] SIGKILL the active parent Runtime container and take over with a higher generation."
docker kill "$parent_owner" >/dev/null
parent_kill_code="$(docker wait "$parent_owner")"
test "$parent_kill_code" = "137"
docker rm -f "$parent_owner" >/dev/null 2>&1 || true
dc exec -T postgres psql -U madchatter -d madchatter -v ON_ERROR_STOP=1 -c \
  "UPDATE channel_sessions SET lease_until = clock_timestamp() - INTERVAL '1 second' WHERE id = '$parent_session_id' AND desired_state = 'running';" >/dev/null
replacement_parent="chaos-parent-replacement-$compact"
replacement_parent_result="$(run_worker claim-parent "$scenario" "$replacement_parent")"
test "$(jq -r '.status' <<<"$replacement_parent_result")" = "claimed"
test "$(jq -r '.generation' <<<"$replacement_parent_result")" -eq "$((parent_generation + 1))"
stale_parent_result="$(run_worker validate-stale-parent "$scenario" "$parent_session")"
jq -e '.heartbeat == false and .status == false' <<<"$stale_parent_result" >/dev/null
parent_owner="$replacement_parent"
parent_session="$(jq -c '.session' <<<"$replacement_parent_result")"
parent_generation="$(jq -r '.generation' <<<"$replacement_parent_result")"

echo "[chaos] Gracefully release the parent session and verify immediate generation handoff."
release_result="$(run_worker release-parent "$scenario" "$parent_session")"
jq -e '.released == true' <<<"$release_result" >/dev/null
graceful_stale_result="$(run_worker validate-stale-parent "$scenario" "$parent_session")"
jq -e '.heartbeat == false and .status == false' <<<"$graceful_stale_result" >/dev/null
graceful_parent="chaos-parent-graceful-$compact"
graceful_result="$(run_worker claim-parent "$scenario" "$graceful_parent")"
test "$(jq -r '.status' <<<"$graceful_result")" = "claimed"
test "$(jq -r '.generation' <<<"$graceful_result")" -eq "$((parent_generation + 1))"
parent_owner="$graceful_parent"
parent_session="$(jq -c '.session' <<<"$graceful_result")"

echo "[chaos] Hold a real PostgreSQL row lock; a competing Runtime claim must wait and then fail closed."
start_worker "$slow_lock" hold-channel-lock "$scenario" 2500
lock_result="$(wait_worker_output "$slow_lock")"
test "$(jq -r '.status' <<<"$lock_result")" = "lock-held"
slow_started="$(date +%s%N)"
slow_claim="$(run_worker claim-parent "$scenario" "slow-contender-$compact")"
slow_elapsed_ms="$((($(date +%s%N) - slow_started) / 1000000))"
lock_final="$(collect_worker "$slow_lock")"
test "$(jq -r '.status' <<<"$slow_claim")" = "conflict"
test "$slow_elapsed_ms" -ge 1000
test "$(jq -r '.status' <<<"$lock_final")" = "lock-released"

echo "[chaos] Three independent containers race for one media_capture child grant."
start_worker "$child_a" claim-media "$scenario" "$parent_owner" "$child_a" hold
start_worker "$child_b" claim-media "$scenario" "$parent_owner" "$child_b" hold
start_worker "$child_c" claim-media "$scenario" "$parent_owner" "$child_c" hold
child_a_result="$(wait_worker_output "$child_a")"
child_b_result="$(wait_worker_output "$child_b")"
child_c_result="$(wait_worker_output "$child_c")"
claimed_count="$(printf '%s\n' "$child_a_result" "$child_b_result" "$child_c_result" | jq -s '[.[] | select(.status == "claimed")] | length')"
conflict_count="$(printf '%s\n' "$child_a_result" "$child_b_result" "$child_c_result" | jq -s '[.[] | select(.status == "conflict")] | length')"
test "$claimed_count" = "1"
test "$conflict_count" = "2"
if [[ "$(jq -r '.status' <<<"$child_a_result")" == "claimed" ]]; then
  child_owner="$child_a"; child_result="$child_a_result"
elif [[ "$(jq -r '.status' <<<"$child_b_result")" == "claimed" ]]; then
  child_owner="$child_b"; child_result="$child_b_result"
else
  child_owner="$child_c"; child_result="$child_c_result"
fi
old_grant="$(jq -c '.grant' <<<"$child_result")"
for name in "$child_a" "$child_b" "$child_c"; do
  if [[ "$name" != "$child_owner" ]]; then
    docker wait "$name" >/dev/null || true
    docker rm -f "$name" >/dev/null 2>&1 || true
  fi
done
echo "[chaos] SIGKILL the active media worker, expire its grant, and validate stale fencing."
docker kill "$child_owner" >/dev/null
child_kill_code="$(docker wait "$child_owner")"
test "$child_kill_code" = "137"
docker rm -f "$child_owner" >/dev/null 2>&1 || true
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

echo "[chaos] A running worker must detect backend isolation and recover after network re-attachment."
start_worker "$backend_probe" probe-backend "$scenario"
probe_connected="$(wait_worker_status "$backend_probe" connected)"
jq -e '.status == "connected"' <<<"$probe_connected" >/dev/null
docker network disconnect "$backend_network" "$backend_probe"
probe_partitioned="$(wait_worker_status "$backend_probe" partitioned)"
jq -e '.postgresAvailable == false and .redisAvailable == false' <<<"$probe_partitioned" >/dev/null
docker network connect "$backend_network" "$backend_probe"
probe_recovered="$(wait_worker_status "$backend_probe" recovered)"
jq -e '.postgresAvailable == true and .redisAvailable == true' <<<"$probe_recovered" >/dev/null
probe_exit_code="$(docker wait "$backend_probe")"
test "$probe_exit_code" = "0"
docker rm -f "$backend_probe" >/dev/null 2>&1 || true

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
echo "Stage 9.4 container chaos passed: three-way parent and media contention, SIGKILL takeover and fencing, graceful release, slow PostgreSQL lock, sender partition with no replay, live backend disconnect/reconnect, and pre-handoff Redis outage recovery."
