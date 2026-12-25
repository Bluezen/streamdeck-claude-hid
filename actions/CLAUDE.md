# MiniDeck actions

Every file in this folder is an action that can be dragged onto a Stream Deck key in the MiniDeck UI (http://127.0.0.1:7357). The host picks up new and changed files automatically: no restart needed.

## Writing an action

- One file per action. Supported: `.sh`, `.zsh`, `.mjs`/`.js` (run with the host's Node), `.py`, `.rb`. Any other file must be executable and is run directly.
- Files starting with `.` or `_`, and `.md`/`.json`/image files, are ignored (use `_lib.mjs` style names for shared helpers).
- The file id (its name) is stored in the deck config. Renaming a file breaks the keys using it.

### Header

Metadata lives in comment lines (`#`, `//`, `--` or `;`) in the first 60 lines:

| Tag | Meaning |
|---|---|
| `@name Open app` | Name in the actions list |
| `@desc ...` | One-line description in the list |
| `@icon <name\|text\|file>` | Built-in icon name, 1-3 characters of text, or an `.svg`/`.png` path relative to this folder |
| `@title Label` | Text at the bottom of the key |
| `@color #hex` / `@fg #hex` / `@accent #hex` | Background, text, icon and progress color |
| `@interval 5` | Run `render` every 5 seconds. `@interval once`: render only when the key appears. Omitted: never render, the header alone draws the key |
| `@hold` | A press longer than 0.6s runs `hold` instead of `press` |
| `@updown` | Runs `down` when the key goes down and `up` when it is released, instead of `press` (push to talk). `up` always waits for `down` to finish |
| `@attention` | The key may report `attention` (see Output): it is then also rendered every 10 seconds while its page is not displayed |
| `@param id=default Label` | A per-key text setting shown in the UI, passed as `MINIDECK_PARAM_<ID>` (id uppercased) |
| `@param id:bool=true Label` | A per-key checkbox, passed as `true` or `false` |
| `@param id:app=Safari Label` | A per-key application, picked from the installed ones. Passed as the path of its `.app`, or as a name when typed or left to the default |
| `@param id:slack Label` | A per-key Slack conversation, picked from the sidebar. Passed as `<team id>/<conversation id>` |

Built-in icons: claude, folder, terminal, lock, next, prev, play, globe, bolt, app, mic, volume, sun, check, x, refresh, code, git, calendar, mail.

### Invocation

The script is run as `<script> <event>` with event `press`, `hold`, `down`, `up` or `render`. Working directory: this folder. Timeouts: 8s for render, 15s otherwise.

Environment:

- `MINIDECK_EVENT`, `MINIDECK_KEY` (0-5 on the Mini, 0-7 on the Neo, left to right, top to bottom), `MINIDECK_PAGE` (1-based)
- `MINIDECK_HIDDEN`: `1` when the key's page is not displayed, empty otherwise
- `MINIDECK_PARAM_<ID>` for each `@param` (default applied when empty)
- `MINIDECK_STATE_DIR`: a private folder per page and key, for state between runs (toggles, counters)
- `PATH` includes Homebrew and `~/.local/bin`

A script that only acts on `press` must ignore other events (`[ "$1" = "press" ] || exit 0`), because `render` and `hold` call the same file.

### Output (stdout, optional)

For `render` (and also `press`/`hold`, to update the key at once):

- A JSON object, all fields optional:
  - `icon`, `title`, `color`, `fg`, `accent`: as in the header. Output replaces the header look: only `color`, `fg` and `accent` from the header carry over when absent
  - `iconSize`: size of `icon` on the 80x80 canvas, default 32 above a bottom text and 40 alone
  - `value`: big centered text that replaces the icon, like `42%` or `12:30`
  - `text`: small text wrapped on up to 3-4 lines (cut with "…"), replaces the icon and `value`, like a thread or song name
  - `bgIcon`: icon (same forms as `icon`) drawn large and faint behind everything, in the accent color; `bgOpacity`: 0-1, default 0.22
  - `top`: small label at the top left
  - `footer`: bottom text, replaces `title`
  - `progress`: 0-100 bar above the bottom text; `marker`: 0-100 tick on that bar
  - `dim`: true to darken the key
  - `glow`: pulsing outline on the device, `true` (1.5s pulse), `"slow"` (2.4s) or `"fast"` (0.9s); `glowColor`: default `#ffffff`. The config UI shows it still
  - `attention`: `{ id, level, label, color }`, something worth a look. While its page is not displayed, the Neo lights the touch key leading there in `color` (`#rrggbb`) and shows `label` on its screen; `level` `"urgent"` makes it pulse, `"info"` stays steady. Displaying the page acknowledges the `id`; a new `id` signals again. Leave it out when there is nothing
  - `goto`: `"next"`, `"prev"` or a page number (1-based) to switch page
  - `brightness`: 0-100
- Raw SVG starting with `<svg` (drawn as is, scaled to 80x80)
- Plain text: shown as `value`

Each render output replaces the previous one (it is not merged). A non-zero exit on `press`/`hold` flashes a red border on the key; stderr goes to the host log (`~/Library/Logs/minideck.log`).

A key is drawn on an 80x80 canvas (scaled to 96x96 on the Neo): keep text short (about 8 characters for `title`).

### Permissions

Scripts run as children of `mini-hid`, so macOS permissions (Accessibility for sending keystrokes, Automation for AppleScript) are asked for and granted to `mini-hid` once, and cover every script.

## Example

```bash
#!/bin/bash
# @name Toggle Wi-Fi
# @desc Turns Wi-Fi on or off, shows its state.
# @icon globe
# @interval 10
dev=en0
state=$(networksetup -getairportpower $dev | awk '{print $NF}')
case "$1" in
  press) [ "$state" = "On" ] && networksetup -setairportpower $dev off || networksetup -setairportpower $dev on ;;
  render) [ "$state" = "On" ] && echo '{"title":"Wi-Fi on","accent":"#5fd38d"}' || echo '{"title":"Wi-Fi off","dim":true}' ;;
esac
```
