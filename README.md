# Switchyard

<a href="https://github.com/cyruspastelero/switchyard/releases/download/demo/switchyard-demo.mp4">
  <img src="docs/img/switchyard-demo-v3.gif" alt="Switchyard sorting every window onto its project's desktop, switching projects with Option 1 to 3, and the dashboard" width="960">
</a>

[Watch the full demo (36 s, with music)](https://github.com/cyruspastelero/switchyard/releases/download/demo/switchyard-demo.mp4)

Switchyard gives each of your projects its own macOS desktop. A small menu bar app reads your Chrome, Arc, Ghostty and editor windows, a local server works out which project each one belongs to, and Sort puts every window on its project's desktop. You switch projects with one key. The same server runs a dashboard for your Claude Code agents: what each one is doing, what it costs, and which ones are waiting on you.

Everything runs on your Mac. Nothing is sent anywhere.

## Requirements

- macOS 14 or newer, on Apple silicon or Intel.
- Node.js 22.18 or newer. The server has no runtime dependencies.
- [Claude Code](https://docs.claude.com/en/docs/claude-code), if you want the agent dashboard. Window sorting works without it.
- To build from source: Xcode or the Xcode Command Line Tools.

## Install

### Download

The app is signed with a Developer ID but not notarized yet, so macOS blocks the first open. After step 1, open **System Settings → Privacy & Security** and click **Open Anyway** next to Switchyard (or run `xattr -dr com.apple.quarantine /Applications/Switchyard.app`).

1. Download `Switchyard-<version>.dmg` from [Releases](https://github.com/cyruspastelero/switchyard/releases), open it and drag Switchyard to Applications.
2. Open Switchyard from Applications and click its menu bar icon. The panel says the server isn't reachable and shows the command that starts it. Click **Copy command**, then paste it into Terminal and run it. It looks like this:

   ```bash
   node "/Applications/Switchyard.app/Contents/Resources/server/src/index.ts" install-service
   ```

   That installs a login service that runs the server bundled inside the app on `127.0.0.1:4280`, using the `node` from your Terminal.
3. If you use Claude Code, add its hooks with the same path and `install` instead of `install-service`.

The server lives inside the app, so drag Switchyard to Applications before you run the command, not from the mounted disk image. Installing a newer `.dmg` over the old app keeps the service working, because the path stays the same.

### Build from source

```bash
git clone https://github.com/cyruspastelero/switchyard.git
cd switchyard
npm test                                 # optional; needs no npm install
node src/index.ts install                # add the Claude Code hooks (skip if you don't use Claude Code)
node src/index.ts install-service        # run the server at login, on 127.0.0.1:4280
bash macos/build-app.sh                  # build macos/build/Switchyard.app
open macos/build/Switchyard.app
```

A source build is signed ad hoc, so macOS asks for Accessibility again after every rebuild. To keep the grant, set `SWITCHYARD_SIGN_IDENTITY` to a code-signing identity from your keychain (a self-signed one works) before running `build-app.sh`.

### Either way

`install` edits `~/.claude/settings.json` and keeps a backup next to it. If you installed an earlier version, run `install` again to register the hook for failed tool calls. To undo the steps, run the same command with `uninstall` and `uninstall-service`.

If you'd rather not run a background service, start the server by hand (`node src/index.ts`, or the bundled path without `install-service`) and leave the terminal open.

### After an update

Restart the server to load the updated dashboard. For a server set up with `install-service`, use this command.

```bash
launchctl kickstart -k gui/$(id -u)/ph.pastelero.switchyard.server
```

If you started the server in Terminal, stop it with Ctrl+C and start it again. Reopen the updated Mac app, reload the dashboard and sign in with the new access code. If Contexts says **View only**, check that you restarted the server for the copy you updated.

## Use

| Key or place | What it does |
|---|---|
| <kbd>⌥</kbd><kbd>1</kbd> to <kbd>⌥</kbd><kbd>9</kbd> | Switch to the project on that desktop. |
| <kbd>⌥</kbd><kbd>Space</kbd> | Search your projects and switch. |
| <kbd>⌥</kbd><kbd>T</kbd> | Tidy the current desktop: lay its windows out side by side. |
| Menu bar icon | Sort windows, tidy, open the dashboard, copy the access code. |
| <http://localhost:4280> | The dashboard. |

**Contexts** shows each project's desktop, windows and agents. **Activity** shows live agent activity, a timeline, alerts and usage estimates. See [the dashboard guide](docs/dashboard.md) for shortcuts and settings.

The dashboard asks for a 6-digit access code. It changes every time the server starts. Copy it from the menu bar icon, or run `node src/index.ts access-code`. It is printed when you start the server in a terminal, but never written to `~/.switchyard/server.log`; that log is trimmed to about 512 KB on each start.

### Organize windows

1. Use **New context** to make a project and choose its windows. Claude Code sessions also create projects automatically.
2. Search by project, app or window title. **Unsorted** shows windows without a project. Click a window title to bring it forward.
3. Use **Move** or **Assign to…**, or drag a window to a project card or its desktop tile. For several windows, choose **Select windows**, check the rows, pick a destination and click **Move**. Your selection stays when you change the search.
4. **Undo** restores the previous assignments and desktops for that move. The dashboard shows it for 20 seconds. A newer move or a display change replaces the undo history. Move a window to **Unsorted** to leave it out of future sorts until you assign it again.
5. **Review sort** shows the proposed desktop moves before you start. Sort keeps your manual assignments. It can return assigned windows to their project's desktop and move unmatched windows off project desktops to the shared desktop. It skips system windows. Leave the mouse still during the move. Press Esc to stop.

**Park** saves the tabs of a project's Chrome windows and asks Chrome to close them. If Switchyard can't reopen every URL, it stops before closing any windows. It checks the tabs again before closing. Arc and other apps stay open. **Restore** reopens the saved windows. Use Chrome's own save or bookmark controls for unsaved work.

**Remove** frees the shortcut and leaves the windows open in Unsorted. Restore parked Chrome tabs first if you want to keep them. Confirming removal deletes the saved tabs and the project’s learned rules. A new Claude Code session in that folder can create a fresh context.

### Desktops

The **Desktops** strip shows which project owns each desktop, how many windows it has and which desktop is on screen. Click a tile to go there. Drag a project onto another tile to swap the two, or pick a desktop on its project card. Only those projects' windows move. Auto-tidy can lay them out after the move.

The last desktop is shared. A project on Desktop 1 through 9 has the matching <kbd>⌥</kbd> shortcut. Desktops 10 through 15 can also hold projects when available. Use <kbd>⌥</kbd><kbd>Space</kbd> or the dashboard to switch to them. Choose **No desktop (shared)** to release a dedicated desktop.

Switchyard remembers desktop assignments, per-project layouts and the default layout for each display setup. It recognizes the order of built-in and external displays and the number of desktops on each. Two setups with the same arrangement share settings. Reconnecting a display restores those choices. Review Sort to move the windows.

**+ Add desktop** adds a desktop at the end of a screen's row. **Close desktops…** lets you select several, then confirm once. Switchyard closes them from the highest number down. It protects project desktops, the only desktop on each screen and a shared desktop with windows. Changes that would renumber a project desktop are blocked.

macOS has no public way to add or remove a desktop, so Switchyard opens Mission Control and uses its buttons through Accessibility. Mission Control flashes on screen for a moment. Before closing, the app checks that the desktop is still the one you picked and stops if anything changed.

### Layout presets

Tidy lays out windows on its own, but you can teach it your own arrangement.

1. Arrange the windows on a desktop by hand. Say Ghostty on the laptop screen and Chrome on the monitor.
2. Choose **Save layout…** in the menu bar or **Save layout** under Layouts in the dashboard. Give it a name.
3. Pick where it applies. **Default layout** in the dashboard is used for every project. A project card's **Layout** select overrides it for that project. Pick a preset, or Auto for the automatic layout.

From then on Tidy (<kbd>⌥</kbd><kbd>T</kbd>, the panel, the dashboard, and the tidy after Sort) puts each app's windows back in their saved spots. Apps the preset doesn't know get the automatic layout. Undo tidy still works.

A preset that spans two screens needs one desktop across both. Turn off **System Settings → Desktop & Dock → Displays have separate Spaces**, then log out and back in. With it on, each screen has its own desktops and a preset only places windows on the desktop's own screen.

## Permissions

| Permission | Why |
|---|---|
| Accessibility | To read window titles, and to move and resize windows. macOS has no public API for moving a window to another desktop, so Sort drags it there: you'll see the pointer grab each window's title bar for about a second. |
| Automation (Chrome, Arc) | To read tab titles and URLs, and to name Chrome windows. Asked the first time the app talks to each browser. |
| Notifications | One notice when an agent starts waiting on you. Optional. |

The keyboard shortcuts need no permission. The app never records the screen.

## Security

The server listens on `127.0.0.1` only, refuses requests from other websites, and keeps its data in `~/.switchyard` with owner-only file modes. Tool calls are stored as short summaries with secrets redacted, and deleted after 7 days. See [SECURITY.md](SECURITY.md) for the full list of checks and how to report a problem. The HTTP API is in [docs/API.md](docs/API.md).

## Limitations

- Desktops on every display count, numbered in <kbd>Ctrl</kbd>+number order. Only the first 16 are used.
- Ghostty has no scripting interface, so its windows are matched by title (the folder or the Claude session name).
- Chrome can't move a tab between windows through AppleScript. Moving a tab reopens its URL, so page state is lost.
- Arc windows can't be named.

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Switchyard was called Claude Mission Control before; data in `~/.claude-mission-control` and old `MC_*` environment variables are picked up automatically.
