#!/bin/bash
# Runs the installed test app and does what it asks for. Needs a running emulator.
set -u
adb logcat -c
adb shell am start -W -n com.nexatest.emutest/.MainActivity
adb logcat -v raw -s flutter:I > device.log &
trap 'kill %1' EXIT
done_lines=0
for _ in $(seq 600); do
  mapfile -t lines < <(grep -o 'NEXA .*' device.log | tr -d '\r')
  for ((; done_lines < ${#lines[@]}; done_lines++)); do
    line="${lines[$done_lines]#NEXA }"
    echo "$(date +%T) $line"
    case "$line" in
      'ASK OFFLINE') adb shell svc wifi disable; adb shell svc data disable ;;
      'ASK ONLINE') adb shell svc data enable; adb shell svc wifi enable ;;
      'ASK DOWN') curl -s http://127.0.0.1:8787/control/down ;;
      'ASK UP') curl -s http://127.0.0.1:8787/control/up ;;
      # Read without opening the log.
      PASS*) echo "::notice title=Android $API::$line" ;;
      FAIL*) echo "::error title=Android $API::$line" ;;
      RESULT*) echo "::notice title=Android $API::$line"; [[ "$line" == *' 0 failed' ]]; exit ;;
    esac
  done
  sleep 0.5
done
echo "::error title=Android $API::the app did not finish"
adb logcat -d -t 200 | tail -100
exit 1
