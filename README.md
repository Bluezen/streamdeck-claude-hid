# MiniDeck

Drives an Elgato Stream Deck Mini or Neo without the Stream Deck app. Every key action is a script in `actions/`, mapped to keys by drag and drop in a local web UI.

## Parts

- `native/mini-hid.swift`: opens the deck in exclusive mode, starts the host and relays key presses and images. It is the process launchd starts, so macOS permissions granted to it cover every script.
- `native/claude-allow.swift`: presses "Allow once" in the Claude app, for the second press on a Claude session key.
- `native/app-info.swift`: lists the installed applications and exports their icons.
- `host/`: Node host. Runs scripts, draws keys, serves the config UI on http://127.0.0.1:7357.
- `ui/index.html`: the config UI (pages, drag and drop, per-key parameters, test press).
- `actions/`: the action scripts. `actions/CLAUDE.md` describes the script contract.

Config lives in `~/.minideck/config.json`, logs in `~/Library/Logs/minideck.log`.

On the Neo, the info screen shows the page name and the time, and the two touch keys go to the previous and next page.

## Setup

```bash
./install.sh install    # build mini-hid, npm install, start the login agent
./install.sh restart    # after changing the host
./install.sh build      # after changing native/ (then restart)
./install.sh uninstall
```

The Stream Deck app must not run: it takes the device exclusively.

To keep permissions across `mini-hid` rebuilds, create a self-signed code signing certificate in Keychain Access and build with `MINIDECK_SIGN_IDENTITY="<certificate name>"`.

To test the UI and scripts without the device: `MINIDECK_STANDALONE=1 node host/main.mjs`.
