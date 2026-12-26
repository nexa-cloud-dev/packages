#!/bin/bash
# Runs the installed test app and does what it asks for. Needs a running emulator.
set -u
adb logcat -c
adb shell am start -W -n com.nexatest.emutest/.MainActivity
adb logcat -v raw -s flutter:I > device.log &
trap 'kill %1' EXIT
done_lines=0
all=
# Before Android 9 the switches do not work on emulators, so the networks themselves are taken down.
off() { adb shell svc wifi disable; adb shell svc data disable; [ "$API" -lt 28 ] && adb shell 'su 0 ip link set eth0 down; su 0 ip link set radio0 down; su 0 ip link set wlan0 down'
  sleep 3; if adb shell ping -c 1 -W 2 10.0.2.2 | grep -q ' 0% packet loss'; then echo "::error title=Android $API::The network could not be switched off, so this says nothing about the SDK: $(adb shell ip addr | grep -E '^[0-9]|inet ' | tr '\n' ' ')"; fi; }
on() { [ "$API" -lt 28 ] && adb shell 'su 0 ip link set eth0 up; su 0 ip link set radio0 up; su 0 ip link set wlan0 up'; adb shell svc data enable; adb shell svc wifi enable; }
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
