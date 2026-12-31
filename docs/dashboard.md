# Dashboard guide

Open <http://localhost:4280>. Copy the access code from the Switchyard menu, or run `node src/index.ts access-code` from a source checkout.

## Organize windows

1. Open **Contexts**. Search for a project, app or window. Use **Unsorted** to see windows without a project.
2. Choose **Move** on a window, or **Select windows** to move several together. The selection stays as you search. You can also drag a window onto a card or desktop tile. To start a project with a set of windows, use **New context**.
3. Pick a desktop on a card, or drag the project name between tiles. An occupied destination swaps the projects. Desktop shortcuts cover 1 through 9. **⌥Space** finds the rest. The last desktop is shared.
4. Choose **Review sort** to see which windows would move and why. If desktops or destinations change, review the new list. Press Esc on the Mac to stop a move. **Undo** is available for 20 seconds after a manual window move.
5. Use **Move here** to gather one project's windows. **Tidy** lays out the windows on a desktop. **Show all windows** brings back windows hidden by Switchyard.

**Park** saves and closes Chrome windows whose tabs Switchyard can reopen. **Restore** reopens them. **Remove** frees a project's desktop and leaves its open windows in Unsorted. Restore any saved tabs you want to keep before removing the project.

Switchyard remembers your desktop and layout choices when you switch display setups. See [Desktops](../README.md#desktops) for how it identifies a setup and how to add or close desktops.

## Activity

| Panel | What you can do |
|---|---|
| Agents | Choose Recent (last 24 hours), Idle or All. Select an agent to filter Timeline and Usage. Clear old removes disconnected agents. |
| Missions | Open a mission to finish it, reopen it or delete it. Clear completed removes finished missions. Clear all includes open missions. |
| Usage | Choose 24h, 7d, 30d or All. Clear the agent filter for token and model breakdowns across sessions. Each API response is counted once, and a session's total includes its subagents. |
| Timeline | Select an agent to load up to 100 of its recent events. The live list keeps the latest 500 rows. Expand a row to read the recorded input or output. Started, Finished and Failed are stages of a tool call. Switchyard limits and redacts the details it stores. |
| Instruction | Select an agent, enter a message and choose Send or press Enter. |

An agent goes idle when a turn ends or after one minute without an event. It disconnects after five minutes. An instruction stays queued until the agent's next tool call. An idle agent receives it when work resumes. Delivery means the hook retrieved the instruction. The agent may still be working on it.

## Alerts

| Alert | Trigger |
|---|---|
| STUCK | No events for 2 minutes. |
| LOOP | 3 identical write-type tool calls in a row (Edit, Write, Bash). Read-only tools are ignored. |
| SPIRAL | The same file edited 3 or more times in the last 6 tool calls. |
| ERRORS | 5 or more tool failures in a session. |
| MARATHON | A session running for 30 minutes or more. |

Alerts also raise browser notifications if you allow them.

## Costs

Switchyard estimates costs from the token counts in `~/.claude/projects/<project>/*.jsonl` and [standard Claude API rates](https://platform.claude.com/docs/en/about-claude/pricing). Each message counts in the period, UTC day and model that produced it. Actual charges depend on your plan and provider.

With an agent selected, or when session logs are unavailable, Switchyard uses `SWITCHYARD_COST_PER_TOOL_CALL`. A call counts once when it starts. Permission requests and completion events add no extra calls. Daily totals survive event cleanup. Older totals can include duplicate counts where the original events have already expired.

## Security panel

Press `s` for the security panel. It lists the request checks the server applies (origin, path traversal, WebSocket origin, connection and payload limits, field limits) and a scan of tool calls for dangerous commands, sensitive file access and leaked secrets.

## Keyboard shortcuts

| Key | Action |
|---|---|
| `Tab` | Move through controls and rows |
| `[` / `]` | Focus the previous or next Activity panel |
| `j` / `k` | Move down or up in the focused panel |
| `Enter` | Select an agent or expand a mission or event |
| `i` | Focus the instruction box |
| `/` | Clear the agent filter |
| `s` | Toggle the security panel |
| `?` | Show help |
| `Esc` | Cancel or unfocus |

## Configuration

For settings with a legacy `MC_` name, the `SWITCHYARD_` value takes precedence.

| Variable | Default | What it does |
|---|---|---|
| `SWITCHYARD_DATA_DIR` | `~/.switchyard` | Where the database, hook token and server log live. |
| `SWITCHYARD_CLAUDE_HOME` | `~/.claude` | Where the server looks for Claude session logs. |
| `SWITCHYARD_EVENT_RETENTION_DAYS` | `7` | Days to keep events. Daily totals are kept longer. |
| `SWITCHYARD_COST_PER_TOOL_CALL` | `0.003` | Cost estimate per tool call when session logs aren't available. |
| `SWITCHYARD_HOST`, `SWITCHYARD_PORT` | `127.0.0.1`, `4280` | Where the hook script sends events. Old names: `CLAUDE_MC_HOST`, `CLAUDE_MC_PORT`. |
| `SWITCHYARD_URL` | `http://127.0.0.1:4280` | Server address the Mac app uses. Must be a loopback address. Old name: `MC_URL`. |

Run `node src/index.ts --help` from your checkout to see the commands or `node src/index.ts --version` to check the version. Both leave your settings alone.

Use `--port <n>` to change the server port and `--open` to open the dashboard in your browser. The server listens on this Mac by default. Use `--lan` only on a trusted network. It makes the server reachable over plain HTTP.
