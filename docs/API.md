# API

All endpoints return JSON. Dashboard endpoints need the session cookie (`switchyard_session`, set by `POST /api/auth`; the old `mc_session` name is still accepted). Hook endpoints need `Authorization: Bearer <token>` where the token is in `~/.switchyard/hook-token`, and are answered only for requests from this machine (loopback), also with `--lan`; a valid token from another address gets 403. A WebSocket on the same port carries live updates.

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/auth` | None | `{ code }`, sets the session cookie |
| `GET` | `/api/dashboard` | Cookie | Agent, mission and event counts |
| `GET` | `/api/agents` | Cookie | List agents |
| `PATCH` | `/api/agents/:id` | Cookie | Rename an agent |
| `DELETE` | `/api/agents/:id` | Cookie | Delete an agent |
| `DELETE` | `/api/agents/disconnected` | Cookie | Delete all disconnected agents |
| `GET` | `/api/agents/:id/events` | Cookie | Event history for an agent |
| `GET` | `/api/missions` | Cookie | List missions (`?status=`) |
| `POST` | `/api/missions` | Cookie | `{ title, description, depends_on?, priority? }` |
| `PATCH` | `/api/missions/:id` | Cookie | Update status, assign an agent, complete or fail |
| `DELETE` | `/api/missions/:id` | Cookie | Delete a mission |
| `POST` | `/api/events` | Hook token | Receive a hook event |
| `GET` | `/api/events` | Cookie | Query events (`?limit=&offset=&agent_id=`). Optional agent filter applies before pagination. |
| `POST` | `/api/instructions` | Cookie | `{ target_agent_id, message }` |
| `GET` | `/api/instructions/:agentId` | Hook token | Pending instructions for an agent |
| `GET` | `/api/usage?hours=24` | Cookie | Tool calls, sessions and estimated costs. Add `agent=<id>` to filter by agent. `hours=0` for all time |
| `GET` | `/api/tokens?hours=24` | Cookie | Token usage and estimated costs by message time, UTC day and model. `hours=0` for all time. Accepts whole numbers through 87600. |

The dashboard receives `mission:update` and `mission:delete` messages over the WebSocket. Deletions include the mission ID so connected tabs can remove the row. Usage counts a tool once at start, even if its completion, failure or permission request also appears in the event feed.

## Contexts

Cookie, or the bearer token from loopback.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/contexts` | Contexts, unsorted windows, suggestions, waiting count |
| `POST` | `/api/contexts` | `{ name }`, create a topic context |
| `PATCH` | `/api/contexts/:id` | `{ name?, color?, key?, desktop?, layoutId? }` (`layoutId`: a preset id, `"auto"` for the automatic layout, or `null` to follow the default). See [Keys and desktops](#keys-and-desktops) |
| `DELETE` | `/api/contexts/:id` | Remove the context, leave its windows open and unsorted, and release its desktop. For a parked context, send `{ discardParked: number }` matching its current saved window count. A mismatch returns `409`. |
| `PATCH` | `/api/contexts/settings` | `{ autoTidy?, defaultLayoutId? }` |
| `GET` | `/api/contexts/layouts` | Layout presets `[{ id, name, slots, createdAt }]` |
| `POST` | `/api/contexts/layouts` | `{ name, slots }`, save a preset (the Mac app posts captures here). Each slot: `{ bundleId, app, screen: { uuid, builtin }, frame: { x, y, w, h } }`, frame as fractions 0–1 of the screen's visible area |
| `POST` | `/api/contexts/layouts/capture` | `{ name? }`, ask the Mac app to save the desktop on screen as a preset |
| `PATCH` / `DELETE` | `/api/contexts/layouts/:id` | `{ name }` to rename; delete clears it from contexts and the default |
| `POST` | `/api/contexts/:id/switch`, `/park`, `/restore` | Switch to, park or restore a context |
| `POST` | `/api/contexts/show-all` | Bring every hidden window back; no context is active afterwards |
| `POST` | `/api/contexts/sort` | Pass `{ revision }` from `sortPlan` to confirm the reviewed moves. A changed plan returns `409`. Pass `{}` for an immediate sort. |
| `POST` | `/api/contexts/move` | `{ windowKeys, contextId }` moves a group. Use `null` for Unsorted. Returns `{ moving, desktop, undoId }`. |
| `POST` | `/api/contexts/move/undo` | `{ undoId }` restores the latest manual move, including previous desktops and learned rules. |
| `POST` | `/api/contexts/assign` | `{ windowKey, contextId }`, the owner's choice; carries the window to the context's desktop. Answers `{ moving, desktop }` |
| `POST` | `/api/contexts/unassign` | `{ windowKey }`, back to Unsorted (and the shared desktop). Answers `{ moving, desktop }` |
| `POST` | `/api/contexts/windows/name` | `{ windowKey, name }` |
| `POST` | `/api/contexts/suggestions/:id/accept` | Move the suggested tab |
| `POST` | `/api/contexts/desktops` | `{ screen }`, add a desktop at the end of that screen's row |
| `POST` | `/api/contexts/desktops/:n/show` | `{}`, go to Desktop n |
| `POST` | `/api/contexts/desktops/:n/close` | `{ spaceCheck }` from the selected row's `space`. Returns 409 if Desktop n now points to a different Space. Older clients can still send `{}`. |

Used by the Mac app (bearer token):

| Method | Endpoint | Description |
|---|---|---|
| `PUT` | `/api/contexts/snapshot` | Full view of windows and browser tabs (max 8 MB; other request bodies max 1 MB) |
| `GET` | `/api/contexts/commands?since=<seq>` | Long-poll for commands to carry out |
| `POST` | `/api/contexts/commands/:seq/ack` | `{ ok, error?, failedKeys? }` |
| `GET` | `/api/contexts/access-code` | `{ accessCode }` for the menu bar's "Copy dashboard access code". Bearer token from loopback only |

`switch`, `park`, `restore`, `sort`, window actions and tab suggestions return `409` without a snapshot from the Mac app in the last 15 seconds. A successful request can mean the app command is queued. Check `lastFailure` for the most recent failure.

With a live app and real desktops, `GET /api/contexts` includes `sortPlan` with an opaque `revision`, the number of terminal tabs to separate in `splitting`, and `moves`. Each move lists `windowKey`, `from`, `desktop`, `contextId` and `reason`. A null context means the shared desktop. A later snapshot can change the plan.

A manual group move takes 1–500 distinct window keys. Switchyard validates the entire group, writes assignments together and queues one carry for windows that need it. The Mac may still fail to carry individual windows. The undo ID expires after 30 seconds, a newer move, parking, desktop reassignment, a display change or a server restart. Undo restores only the window move. It keeps a newly created context.

Park sends every saved URL with `closeWindow`. Moving a tab sends its original URL with `closeTab` after the app reports that the destination opened. The app checks those URLs against Chrome immediately before closing.

### Keys and desktops

A context's `key` (1–9 or `null`) is its ⌥ shortcut. Use `PATCH /api/contexts/:id` with either `key` or `desktop`. The last desktop is shared. A key at or above the desktop count keeps its shortcut on the shared desktop. A number in `desktop` must identify a dedicated desktop on the current setup, including 10–15 when available. Those higher desktops have no shortcut. Pass `null` to release the assignment.

Taking an occupied position swaps the projects in one transaction. If connected, Switchyard queues moves for the two projects and an optional tidy. Reconnecting a known display setup restores the saved positions and layout choices without starting a carry.

### Desktops list

When the Mac app reports its desktops in desktop mode or with a single desktop, `GET /api/contexts` carries `desktopList` (otherwise `null`):

```json
{
  "desktops": [
    { "number": 2, "screen": 1, "screenLabel": "Laptop", "showing": true, "shared": false,
      "owners": [{ "id": "…", "name": "aral" }], "windows": 3,
      "closeBlocked": "Desktop 2 belongs to aral. Give aral another desktop first." }
  ],
  "screens": [{ "screen": 1, "label": "Laptop", "addBlocked": null }]
}
```

`screenLabel` is `Laptop` or `Monitor` while each kind appears once, else `Screen N`. `owners` is empty for the shared desktop. `closeBlocked` and `addBlocked` are `null` when the action is allowed, else the reason.

The desktops routes take the same auth as the other dashboard routes. Each answers `{ ok: true }` once the command is queued; the Mac app carries it out, and a failure shows up as `lastFailure`.

| Status | When |
|---|---|
| `400` | `:n` or `screen` is not an integer 1–16, or the body has other fields |
| `404` | No such desktop or screen, or a non-numeric `:n` |
| `409` | The Mac app is not connected; desktops are not in use; the app is too old to report its desktops; or the rules refuse it |

Close is refused for a desktop a context owns, the shared (last) desktop while it holds windows (an empty one may close; the desktop before it becomes shared), the only desktop on its screen, and any desktop before a context's desktop (closing renumbers every later desktop). A desktop added after the last one becomes the new shared desktop. Add is refused for an unknown screen (`404`, checked first), at 16 desktops and on a screen whose new desktop would land before a context's desktop. The `409` body names the context to move, e.g. `"Desktop 3 belongs to aral. Give aral another desktop first."`

### Mac app snapshot and commands

`PUT /api/contexts/snapshot` may send `desktops.list`: one entry per usable desktop in Ctrl+N order, `{ number, space, screen, builtin, showing }`. `space` is the macOS space id, `screen` the 1-based display index (screens in order, never revisited), `builtin` whether that screen is the laptop's. The list must match `desktops.count`. Snapshots without `list` are still valid.

Commands for the desktops routes:

| Command | Fields | What the app does |
|---|---|---|
| `showDesktop` | `desktop` | Goes to that desktop |
| `addDesktop` | `screen` | Opens Mission Control and presses that screen's add button, then checks one more desktop exists |
| `closeDesktop` | `number`, `spaceCheck` | Re-reads the desktops and stops unless `number` is still space `spaceCheck`; steps to a neighbour if it is on screen; removes it in Mission Control; checks the space is gone |
