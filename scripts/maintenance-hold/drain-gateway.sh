#!/bin/sh
# Inside the dedicated notice gateway after closing its permit. The release owner
# must have exclusive control of the master and a verified, immutable config.
set -eu
fail() { echo "HTTP_DRAIN STOP $1" >&2; exit 1; }
log=/var/log/maintenance-nginx.log
children=/proc/1/task/1/children
[ "$(cat /proc/1/comm)" = nginx ] || fail wrong-master
[ ! -e /maintenance/open ] || fail admission-open
[ -f "$log" ] && [ ! -L "$log" ] || fail missing-notice-log
identity=$(stat -c '%d:%i' "$log")
offset=$(wc -c < "$log")
old=$(cat "$children")
[ -n "$old" ] || fail no-workers
for pid in $old; do
    tr '\000' ' ' < "/proc/$pid/cmdline" | grep -q '^nginx: worker process' || fail unknown-child
done
kill -HUP 1
deadline=$(( $(date +%s) + 120 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
    [ ! -e /maintenance/open ] || fail admission-reopened
    [ "$(stat -c '%d:%i' "$log")" = "$identity" ] || fail rotated-log
    [ "$(wc -c < "$log")" -ge "$offset" ] || fail truncated-log
    current=$(cat "$children")
    settled=true
    for pid in $old; do
        case " $current " in *" $pid "*) settled=false ;; esac
        if ! tail -c "+$((offset+1))" "$log" | grep -Eq "\[notice\] 1#[0-9]+: worker process ${pid} exited with code 0$"; then
            settled=false
        fi
    done
    if [ "$settled" = true ] && [ -n "$current" ]; then
        echo HTTP_DRAIN_RETIRED
        exit 0
    fi
    sleep 1
done
fail old-workers-unsettled
