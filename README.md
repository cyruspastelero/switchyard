# Switchyard

**Give each project its own Mac desktop.** Find a terminal, move a group of windows together, or see exactly what Sort will move before you run it. Press **⌥2** to jump straight to your second project.

[Download Switchyard 0.3.0 for Mac](https://github.com/cyruspastelero/switchyard/releases/download/v0.3.0/Switchyard-0.3.0.dmg) · [Watch the 32-second demo with sound](https://github.com/cyruspastelero/switchyard/releases/download/v0.3.0/switchyard-demo.mp4) · [Release notes](https://github.com/cyruspastelero/switchyard/releases/tag/v0.3.0)

<a href="https://github.com/cyruspastelero/switchyard/releases/download/v0.3.0/switchyard-demo.mp4">
  <img src="docs/img/switchyard-0.3.0.gif" alt="Switchyard finds two map windows, moves them to the atlas project and previews a desktop sort." width="960">
</a>

Switchyard runs on your Mac. The menu bar app reads open windows and moves them between desktops. A local server matches them to projects and serves the dashboard. If you use Claude Code, the same dashboard shows which agents need you.

## Install

You need **macOS 14 or later** on Apple silicon or Intel and **[Node.js](https://nodejs.org/) 22.18 or later** (22 or 24 and up; not 23). Claude Code is optional.

**First open on macOS.** Switchyard is signed with Developer ID but hasn’t been notarized by Apple. If macOS blocks the app and you trust this download, try opening it once, then follow [Apple’s instructions for Open Anyway](https://support.apple.com/en-us/102445) in System Settings → Privacy & Security.

1. Open the [disk image](https://github.com/cyruspastelero/switchyard/releases/download/v0.3.0/Switchyard-0.3.0.dmg) and drag **Switchyard** to **Applications**. Open it from there so the login service can find the bundled server after you eject the disk.
2. Click the Switchyard menu bar icon. Choose **Copy command** and run it in Terminal. This starts the server at login. You can also run the command below.
3. Allow **Accessibility** when prompted. Choose **Copy code** in the menu, then **Dashboard**. Enter the six digits at [localhost:4280](http://localhost:4280).

```bash
node "/Applications/Switchyard.app/Contents/Resources/server/src/index.ts" install-service
```

### After an update

Quit Switchyard and replace the app in Applications. For a source installation, pull the changes and rebuild the app. Restart the login service to load the new code.

```bash
launchctl kickstart -k gui/$(id -u)/ph.pastelero.switchyard.server
```

If you run the server in Terminal, stop it with Ctrl+C and start it again. Reopen Switchyard, reload the dashboard and copy the new access code. If you still see **View only**, check that the running service points to the copy you updated.

### Connect Claude Code

To see agents and usage, run this once. Run it again when upgrading from 0.2.x to include failed tool calls.

```bash
node "/Applications/Switchyard.app/Contents/Resources/server/src/index.ts" install
```

The installer backs up `~/.claude/settings.json` before editing it. Use `uninstall` to remove the hooks and `uninstall-service` to stop the login service.

### Build from source

Install Xcode or the Xcode Command Line Tools. The server has no runtime dependencies.

```bash
git clone https://github.com/cyruspastelero/switchyard.git
cd switchyard
npm test
node src/index.ts install-service
bash macos/build-app.sh
open macos/build/Switchyard.app
```

Use `node src/index.ts install` for Claude Code and `node src/index.ts access-code` to print the current code. To run the server only while Terminal is open, use `node src/index.ts` in place of the service command.

The build script uses an ad hoc signature by default. Set `SWITCHYARD_SIGN_IDENTITY` to a signing identity from your keychain to keep the same identity across rebuilds and avoid repeated Accessibility prompts.

## Organize windows

A **context** is a project and its windows. Choose **New context** to start one, or let Switchyard create one when you work in a project with Claude Code.

![The Contexts dashboard with three projects, five desktops and a waiting agent in beacon](docs/img/contexts.png)

1. Search by app, window title or project. **Unsorted** shows windows without a project. Click a window title to bring it forward.
2. Choose **Move**, drag a window to a project or desktop, or choose **Select windows** to move a group. Your picks stay selected across searches.
3. **Undo** restores the previous assignments and desktops. It’s available for 20 seconds after a manual move. A new move or display change replaces that history.
4. **Review sort** shows the destination and reason for each proposed move. Switchyard respects manual assignments. Move a window to **Unsorted** to keep it out of automatic assignments.
5. Choose **Sort windows** to apply the plan. Unmatched windows on project desktops can go to the shared desktop. Keep the pointer still while Switchyard moves windows. Press **Esc** to stop.

<p>
  <img src="docs/img/review-sort.png" alt="Review window moves shows two windows, their current desktops, destinations and match reasons." width="57%">
  <img src="docs/img/menu-bar.png" alt="The Mac menu shows three projects, their shortcuts and which agent is waiting." width="36%">
</p>

| Shortcut | Action |
|---|---|
| **⌥1** through **⌥9** | Switch to the project on that desktop. |
| **⌥Space** | Search projects by name and switch. |
| **⌥T** | Tidy the windows on the current desktop. |

**Park** saves a project’s Chrome tabs and closes those windows after checking the URLs can be reopened. **Restore** reopens the URLs. Save unsent forms and other page state first. Other apps stay open.

**Remove** frees the shortcut and leaves open windows in Unsorted. Restore parked tabs first if you want to keep them. Confirming removal discards the saved tabs and learned rules. A new Claude Code session in the folder can recreate the project.

### Desktops

Click a desktop tile to switch. Drag a project between tiles to swap desktops, or use the menu on its card. The last desktop is shared. Desktops 10 through 15 can hold projects when available. Use **⌥Space** to reach them. **No desktop (shared)** releases a project’s dedicated desktop.

Use **+ Add desktop** or **Close desktops…** to change the list. Switchyard opens Mission Control briefly. It checks for changes before closing a desktop and protects project assignments, the last desktop on each screen and occupied shared desktops.

Switchyard remembers project assignments and layouts for each display setup. It identifies a setup by the order of built-in and external screens and the number of desktops on each. Two setups with the same arrangement share settings.

### Layout presets

Arrange your windows, choose **Save layout** and name the preset. Choose a **Default layout** in the dashboard or set a project’s **Layout** on its card. **Tidy** uses that preset and places other apps automatically. **Undo tidy** restores the previous arrangement.

A layout spanning two displays needs one desktop across both. Turn off **Displays have separate Spaces** under System Settings → Desktop & Dock, then log out and back in. With separate Spaces enabled, a preset stays on its desktop’s screen.

## Follow Claude Code activity

Open **Activity** and select an agent to filter the timeline and usage. Switchyard counts a tool call once, even when the timeline shows both when it started and how it ended. Cost estimates use session token counts when available and a configurable per-call estimate otherwise.

![Activity shows sample Claude Code agents, missions, tool counts and a timeline of calls](docs/img/activity.png)

The [dashboard guide](docs/dashboard.md) covers alerts, instructions, keyboard shortcuts, usage estimates and configuration.

## Permissions and privacy

| Permission | What Switchyard uses it for |
|---|---|
| Accessibility | Read window titles, resize windows, use Mission Control and drag windows between desktops. |
| Automation | Read Chrome and Arc tabs and name Chrome windows. macOS asks for each browser separately. |
| Notifications | Optionally let you know when an agent needs input. |

Switchyard never records the screen. The server listens on this Mac by default and stores data in `~/.switchyard`. It redacts tool summaries, keeps events for seven days by default and retains daily totals. See [security and reporting](SECURITY.md) and the [HTTP API](docs/API.md).

## Limitations

- Switchyard uses the first 16 desktops across all displays in Control-number order.
- Ghostty windows are matched by title. Arc windows cannot be renamed.
- Moving a Chrome tab between windows reopens its URL. Unsaved page state can be lost.

## License

[Apache 2.0](LICENSE) · [Notice](NOTICE). Switchyard was previously called Claude Mission Control. It still recognizes `~/.claude-mission-control` and the old `MC_` environment variables.
