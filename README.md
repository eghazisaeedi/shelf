# Shelf

A macOS app for working with many Claude Code sessions at once. Each session runs the real `claude` CLI, on your
Mac or on a remote host over SSH.

![A session in chat view, with the sidebar of sessions](docs/shelf-chat.png)

<table>
  <tr>
    <td align="center"><a href="docs/shelf-terminal.png"><img src="docs/shelf-terminal.png" alt="A session in terminal view" width="220"></a><br>Terminal view</td>
    <td align="center"><a href="docs/shelf-cockpit.png"><img src="docs/shelf-cockpit.png" alt="The Cockpit: sessions, a bot, a scheduled job, sub-agents and messages between sessions" width="220"></a><br>Cockpit</td>
    <td align="center"><a href="docs/shelf-phone-list.png"><img src="docs/shelf-phone-list.png" alt="The session list on a phone" width="100"></a><br>Phone</td>
    <td align="center"><a href="docs/shelf-phone-chat.png"><img src="docs/shelf-phone-chat.png" alt="A session in chat view on a phone" width="100"></a><br>Phone chat</td>
  </tr>
</table>

<sub>The sessions in these pictures are made-up examples.</sub>

## What it does

- **Sidebar of sessions** — every Claude Code session, grouped by folder, with a live status dot (working, needs
  input, done). Open, continue, rename, archive.
- **Terminal or chat view** — see a session as Claude's terminal, or as a clean chat of messages and replies.
- **Split view** — up to 6 sessions side by side.
- **Keep running** — sessions run in `tmux`, so they go on when you quit Shelf or lose the connection.
- **Remote hosts** — run and see sessions on a cloud desktop or server over SSH, next to your local ones.
- **Bots** — named Claudes with their own folder and memory.
- **Cockpit** — a live graph of hosts, sessions, jobs and sub-agents, with a one-line status of each, and
  connections that let one session work with another.
- **Changes and files** — see git changes of the session's folder, and ⌘-click a path to open the file.
- **Phone access** — use your sessions from a phone's browser through a tunnel you choose; also from a server,
  without the app.
- **Talk** — speak with your sessions out loud (Amazon Nova Sonic on Bedrock), on the Mac or the phone.
- **Workspaces** — a window per Claude account.

## Download

From the [latest release](https://github.com/eghazisaeedi/shelf/releases/tag/latest):

| File | What it is |
|---|---|
| `Shelf.zip` | The app (Apple silicon Macs). |
| `Shelf.shelfupdate` | An update for an installed Shelf. |
| `Shelf-headless.tgz` | Phone access without the app, for a Linux server or a cloud desktop. |

## Requirements

- macOS on Apple silicon
- The `claude` CLI on your `PATH`
- Optional: `tmux` (`brew install tmux`), to keep sessions running

## Install

1. Unzip `Shelf.zip` and move `Shelf.app` to `~/Applications`.
2. The app is not signed by Apple, so macOS blocks it the first time. Run this one time:

   ```
   xattr -dr com.apple.quarantine ~/Applications/Shelf.app
   ```

   Or open the app, click **Done**, then click **Open Anyway** in **System Settings > Privacy & Security**.

## Updates

Shelf updates itself from this repository's latest release. It checks at start and every 6 hours, shows **↑ Update**
in the top bar when a newer version is there, and asks before it installs. **Shelf > Check for Updates…** checks now.

On a server: `shelf-server update`.

## Headless (server)

```
tar -xzf Shelf-headless.tgz && ./shelf-headless/shelf-server start --tunnel "<your tunnel command>"
```

The full guide is in the app: **Help**.
