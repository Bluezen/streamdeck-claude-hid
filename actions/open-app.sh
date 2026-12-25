#!/bin/bash
# @name Open app
# @desc Opens or brings forward an application.
# @icon app
# @interval once
# @param app:app=Safari Application
# @param label Key label (defaults to the app name)
app="$MINIDECK_PARAM_APP"
case "$1" in
  press) open -a "$app" ;;
  render)
    icon=app
    name="$(basename "$app" .app)"
    if info="$(../build/app-info icon "$app" "$MINIDECK_STATE_DIR")"; then
      icon="$(plutil -extract icon raw -o - - <<<"$info")" || icon=app
      name="$(plutil -extract name raw -o - - <<<"$info")"
    fi
    label="${MINIDECK_PARAM_LABEL:-$name}"
    label="${label//\\/}"
    printf '{"icon":"%s","iconSize":52,"title":"%s"}\n' "$icon" "${label//\"/}"
    ;;
esac
