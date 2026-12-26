#!/bin/bash
# Runs the installed test app and does what it asks for. Needs a running emulator.
set -u
adb logcat -c
adb shell am start -W -n com.nexatest.emutest/.MainActivity
adb logcat -v raw -s flutter:I > device.log &
trap 'kill %1' EXIT
done_lines=0
all=
# Flight mode, as a person would do it: with the two switches alone some Android versions bring the network back by themselves.
flight() {
  if [ "$API" -ge 30 ]; then adb shell cmd connectivity airplane-mode "$3"; return; fi
  adb shell settings put global airplane_mode_on "$1"; adb shell su 0 am broadcast -a android.intent.action.AIRPLANE_MODE --ez state "$2" > /dev/null
}
reaches() { adb shell ping -c 1 -W 2 10.0.2.2 | grep -q ' 0% packet loss'; }
wrong() { echo "::error title=Android $API::TEST $1, so this says nothing about the SDK: $(adb shell ip addr | grep -E '^[0-9]|inet ' | tr '\n' ' ')"; }
off() {
  reaches || wrong 'ping does not work even with a network'
  if [ "$API" = 28 ]; then adb shell svc wifi disable; adb shell svc data disable; else flight 1 true enable; fi
  sleep 4; reaches && wrong 'the network is still there after switching it off'
}
on() {
  reaches && wrong 'the network came back by itself'
  if [ "$API" = 28 ]; then adb shell svc data enable; adb shell svc wifi enable; else flight 0 false disable; fi
}
for _ in $(seq 600); do
  mapfile -t lines < <(grep -o 'NEXA .*' device.log | tr -d '\r')
  for ((; done_lines < ${#lines[@]}; done_lines++)); do
    line="${lines[$done_lines]#NEXA }"
    echo "$(date +%T) $line"
    case "$line" in
      'ASK OFFLINE') off ;;
      'ASK ONLINE') on ;;
      'ASK DOWN') curl -s http://127.0.0.1:8787/control/down ;;
      'ASK UP') curl -s http://127.0.0.1:8787/control/up ;;
      # Read without opening the log. GitHub keeps only ten notices of a step, so they go together.
      PASS*) all+="$line%0A" ;;
      FAIL*) echo "::error title=Android $API::$line" ;;
      RESULT*) echo "::notice title=Android $API::$all$line"; [[ "$line" == *' 0 failed' ]]; exit ;;
    esac
  done
  sleep 0.5
done
echo "::error title=Android $API::the app did not finish"
adb logcat -d -t 200 | tail -100
exit 1
