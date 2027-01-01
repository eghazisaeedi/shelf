# Shelf help

Shelf is a macOS app for Claude Code sessions.
The sidebar shows your sessions, and each session runs in a terminal in the app.
This document tells you how to use each function of Shelf.
It is for persons and for AI agents.

To open this document in Shelf, select **Help > Shelf Help**.
To search it, type in the field at its top. Enter goes to the next match, and ⇧Enter to the one before. Esc clears the field, and Esc again closes the help.

Key symbols: ⌘ is Command, ⌥ is Option, ⇧ is Shift, and ⌃ is Control.

## Contents

- [Terms](#terms)
- [The window](#the-window)
- [Sessions](#sessions)
- [The new-session page](#the-new-session-page)
- [Split view](#split-view)
- [The session terminal](#the-session-terminal)
- [The Terminal panel](#the-terminal-panel)
- [The Changes panel](#the-changes-panel)
- [The file panel](#the-file-panel)
- [Search](#search)
- [Hosts](#hosts)
- [Workspaces](#workspaces)
- [Phone access](#phone-access)
- [The Cockpit](#the-cockpit)
- [Settings](#settings)
- [Updates](#updates)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Mouse actions](#mouse-actions)
- [Information for AI agents](#information-for-ai-agents)

## Terms

| Term | Meaning |
|---|---|
| Session | One Claude Code conversation in a project folder. |
| Chat | A Claude that does not load your setup. Use it for a short question. |
| Host | A remote computer that Shelf connects to with SSH. |
| Local | This Mac: the computer where Shelf runs. |
| Workspace | A Shelf window for one Claude account. |
| Config folder | The folder where Claude keeps the login, the settings, and the sessions of an account. The default is `~/.claude`. |
| Cockpit | A page with a graph of all hosts and live sessions of the workspace. |
| Connection | An agreement in the Cockpit that one session sends messages to a different session. |
| Sub-agent | An agent that a session starts for a part of its work. |
| Scheduled job | A task that Claude starts again at set times (a cron job). |

## The window

The window has these parts:

- **Sidebar** (left): the list of sessions of one host.
- **Top bar**: the name and the folder of the open session, and the **Terminal** and **Changes** buttons.
- **Primary area**: the terminal of the open session, the new-session page, or the Cockpit.
- **Right panel**: the Terminal panel, the Changes panel, or the file panel.

### The sidebar

- **New** opens the new-session page.
  A dot on a button shows that a different view has an item for you.
- **⌕** (⌘K) opens the search window.
- The workspace button at the top shows the list of workspaces.
- The Cockpit button opens the Cockpit. Click it again to go back.
- The host list at the bottom shows **Local** (this Mac) and each host.
  The sidebar shows the sessions of the host that you select.
- **▤** at the bottom shows the archived sessions and the hidden folders.

The sessions view has these groups:

| Group | Contents |
|---|---|
| On screen | The sessions in the split view. |
| Active | The sessions that run. A new active session goes to the top. |
| Pinned | The sessions that you pinned. The most recent pin is at the top. |
| Projects | All other sessions, in one group for each project folder. |

- To change the sequence in **Active** or **Pinned**, drag a session up or down.
- To open or collapse a folder, click its name.
- To start a session in a folder, click **+** on the folder name.
- To hide a folder or delete all its sessions, right-click the folder name.
- To show or hide the sidebar, push ⌘\\.

### Status dots

Each session that runs has a dot.

| Dot | Meaning |
|---|---|
| Orange ring that turns | Claude works. While its chat is on the screen, the ring shows in the chat and not in the sidebar. |
| Grey, solid | Work continues in the background (agents, shells, monitors, or scheduled jobs). |
| Sand, with a ring | Claude needs your input. |
| Blue | Claude completed its work, and you did not look at the result. |
| Blue with a small grey dot | The same as blue, and work continues in the background. |
| Empty circle | Claude runs and waits for your next message. |

A row can also show these symbols:

- **∞**: the session continues when Shelf closes.
- **Cup**: the session keeps the Mac awake while it runs.

The host list and the view buttons show the same dots. These dots are for the items that you do not see.
When the connection button at the bottom of the sidebar shows a host, a small server picture with a light is next to its name: green when Shelf is connected to it, red when it cannot connect, and grey while it connects. A red dot next to it shows that Shelf cannot connect to another host.
On the Mac, Shelf does not send notifications: the dots give the status. The phone page can send them (refer to [Phone access](#phone-access)).

## Sessions

### Start a session

1. Click **New** or push ⌘N.
2. Select the host, the folder, and the options. Refer to [The new-session page](#the-new-session-page).
3. Type a task.
4. Push Enter.

### Open, continue, and stop a session

- To open a session, click it in the sidebar.
- A session that stopped starts again when you open it. Claude continues the same conversation.
- If the terminal shows that the session stopped, push Enter to start it again.
- To stop a session, push ⌘S.
- When you quit Shelf, the sessions stop. A session with **Keep running** continues.

### The session menu

To open the session menu, click **⋯** on a session or right-click the session.
The **Session** menu in the menu bar has the same actions for the open session.

| Action | Shortcut | Result |
|---|---|---|
| Pin, Unpin | ⇧⌘P | Puts the session in the **Pinned** group, or removes it. |
| Rename | ⇧⌘R | Changes the name in Shelf and in Claude (`/rename`). |
| Archive, Unarchive | ⇧⌘A | Hides the session, or shows it again. |
| Stop session | ⌘S | Stops Claude for this session. |
| Delete… | ⌘D | Stops the session and deletes its conversation files. |
| Open side by side | ⌘-click | Shows the session to the right of the open session. |
| Open below | ⌥⌘-click | Shows the session below the open session. |
| Remove from split view | | Removes the session from the screen. The session continues to run. |
| New session in this folder | ⇧⌘N | Opens the new-session page with the folder of this session. |
| Copy resume command | ⇧⌘C | Copies the `claude --resume` command for a terminal. |
| Copy session ID | ⌥⇧⌘C | Copies the Claude ID of the session. |
| Show folder in Finder | ⇧⌘O | Opens the folder (sessions of This Mac only). |
| Keep running after Shelf quits, Keep running after disconnect | ⇧⌘L | Refer to [Keep a session running](#keep-a-session-running). |
| Keep Mac awake while it runs | | The Mac does not sleep while the session runs, also with the lid closed. |
| Continue on a host…, Continue on this Mac… | | Refer to [Move a session](#move-a-session). |
| Hide from Cockpit, Show in Cockpit | | Removes the session from the Cockpit, or shows it again. |
| Redraw screen | | Draws the terminal again. Use it when the text is not correct. |
| Disconnect (keep running) | | Closes the terminal. Claude continues in the background. |

You can also click the name in the top bar to change it.

### Keep a session running

With **Keep running**, Claude runs in `tmux`. The session continues when you quit Shelf or when the connection to a host stops.
This function is available only if `tmux` is installed on the computer where the session runs.

- To set it for a session, push ⇧⌘L or use the session menu. If Shelf must start Claude again, approve it. The conversation stays.
- To set it for a new session, select **keep running** on the new-session page or push ⌘J. Shelf remembers your choice for each host and for this Mac.
- When you open the session again, Shelf connects to the same Claude.
- To stop a session that keeps running, select **Stop session**.
- When This Mac sleeps, its sessions stop until it wakes. Select **Keep Mac awake while it runs** to prevent this.

### Move a session

You can continue a session on a different computer.

1. Open the session menu.
2. Select **Continue on a host…** or **Continue on this Mac…**.
3. Give the folder on the other computer.

- Shelf copies only the conversation. The folder on the other computer must contain the same project files.
- The copy is a new session with a new ID. The initial session does not change.
- In the Cockpit, you can also drag a session onto a host.

### Archive and delete

- **Archive** hides a session. Click **▤** to see archived sessions.
- **Delete…** removes the conversation files. You cannot get them back.
- Claude Code also deletes conversations after 30 days, by default.

## The new-session page

The page shows one line of options and a prompt.

| Option | Shortcut | Function |
|---|---|---|
| Host | ⌘O | The computer where Claude runs. |
| Folder | ⌘F | The project folder. For a host, type the path. |
| Permission mode | ⌘P | default, ask permissions, accept edits, plan mode, auto mode, or bypass permissions. |
| Model | ⌘L | default, or the newest model of a family by its exact name (for example **opus 5.6**). |
| Effort | ⌘E | default, low, medium, high, xhigh, or max. For this session only. |
| Agent | ⌘U | An agent of the account, the project, or a plugin. Shown only if agents are available. |
| keep running | ⌘J | Refer to [Keep a session running](#keep-a-session-running). |

- Push Enter to start. Push ⇧Enter for a new line.
- Push ⌃C to clear the prompt.
- Drag a file onto the page to add its path to the prompt.
- Paste an image to add it. Shelf saves the image in a file and adds the path.
- ⌘-click **New** to open the new session to the right of the open session. ⌥⌘-click **New** to open it below.
- If the session starts on a different host, the sidebar changes to that host.

## Split view

The split view shows a maximum of 6 sessions at the same time.

- To add a session to the right, ⌘-click it in the sidebar.
- To add a session below, ⌥⌘-click it in the sidebar.
- To make a part larger or smaller, drag the line between 2 parts.
- To swap 2 sessions, drag the title of one session onto the middle of the other session.
- To move a session to one side of a different session, drag its title near that edge.
- To remove a session from the split view, select **Remove from split view** in the session menu.

## The session terminal

- Drag a file onto the terminal to type its path. For a session on a host, Shelf copies the file to `~/.cache/shelf/uploads` on the host first.
- ⌘-click a file path to open the file in the file panel.
- ⌥⌘-click a file path to show the changes of the file that are not committed.
- ⌘-click a web address to open it in the browser.
- Push ⌘↑ to go to the start of the conversation. Push ⌘↓ to go to the end.
- Push ⌘F to find text. Push ⌘G for the next result and ⇧⌘G for the result before it. Push Esc to close.
- With **Claude fullscreen rendering** on, the mouse wheel moves the view of Claude, and ⌘F uses the search of Claude.

### Chat view

A session can show as a chat, as on the phone. With **Chat view** on (in **Settings** > **Sessions**), sessions start as a chat. With it off, they start as a terminal. Either way, the two icons beside the session's name (chat and **</>**) switch a session between the two. With sessions side by side, each one's bar has its own.

- You see your messages, and all that Claude writes. The tool calls between its notes show as one line, for example **Edited 2 files, ran 1 command +12 −1** (the lines added and removed). One tool call shows the same way (**Ran 1 command**). Click the line to see each step, and click a step to see what it was (**Request**: the command, the changed lines) and what came back (**Response**). A long text shows its first and last lines. When a call failed, the line says so in red, for example **Ran 3 commands, 1 failed**.
- **Transcript view** in the **⋯** menu sets how much shows, for all sessions in the windows of this Mac (the phone has its own): **Normal** (as above), **Thinking** (Claude's thinking too), **Verbose** (each step, and Claude's thinking), or **Replies only** (only Claude's last text of each turn, with no steps).
- When a turn ends with no reply text (only thinking, as the terminal's "· summary"), its thinking shows instead, dimmed. Scroll up for earlier messages.
- Claude's text shows line by line as Claude writes it. For a session started before Shelf 1.493, restart it to see this; until then each message shows when it is complete.
- A reply taller than the chat shows from its start: read down. **↓** (bottom center) goes to the end. While Claude works, it shows the ring that turns.
- A message that you send stays where it is when half the page or more is free under it. If not, it moves to the top. Claude's reply fills in under it; a longer one moves the page until your message is at the top. A message that you send while Claude works shows at the end.
- While Claude works, its current step and the time it has worked show, for example **Reading main.js 5s**. Click it to see the steps since your last message. The summary of the steps (**Ran 2 commands**) shows when Claude goes on to something else. When only background work runs, **Working in the background…** shows.
- When you stop Claude (■, Esc in the chat, or Esc in the terminal), the line says **Interrupted**, with a red dot, until your next message.
- When you stop Claude before it starts on your message, Claude gives the message back: it goes into the box again, to change or send again.
- When sub-agents or shells run, the Working line counts them, for example **Working in the background · 2 agents, 1 shell**.
- The **⋯** menu starts with how full the context of the session is, for example **Context: 15% used (60k of 400k)** (for sessions that Shelf started). The second number is the limit that Claude Code uses: it compacts the conversation when that is almost full, before the full size of the model (for example 1M). The ring around the send button shows the same: it fills with the context, orange from 70% and red from 90%. Point at the button to see the numbers.
- A code block in a reply has **Copy** at its top right (it shows when you point at the block): it copies all of the block. Its language shows at its top left, and common languages have colors.
- The copy button under a reply copies all of its text. It shows when Claude is done.
- A shell command (`! <command>`) shows as your message, and its output as a line under it.
- ⌘-click a file path in a message (for example `main.js:120`) to open it in the file panel. ⌘⌥-click it to see its changes. This works as in the terminal.
- A side question (`/btw`) shows as a card with its answer, until you click **Close** (or push Esc in the box) or send a message. The Cockpit's own `/btw` questions do not show: Shelf closes their box.
- `/cost`, `/status`, `/stats`, `/usage` and `/config` open a panel of Claude Code's. It shows as a card with its tabs, its text and **Close** (or push Esc in the box). Click a tab to switch to it. To change a setting in Config, use the terminal.
- Voice: if Claude's voice dictation is on (`/voice`), hold Space in the empty box to speak, as in Claude's terminal. The line says **Listening…**. When you let go, the text that Claude writes goes into the box: read it, then push Enter. In tap mode (`/voice tap`), push Space once to start and once to stop. This works only for a session on this Mac, because Claude uses the microphone of the Mac.
- When Claude asks a question, its choices show as buttons. For a question with several answers, click the choices to tick them, then click **Submit** (or **Next**). The **Review your answers** step shows your answers, with **Submit answers** and **Cancel**.
- Type in the box at the bottom. Push Enter to send, and Shift-Enter for a new line. While Claude works, push Esc (or click **■**) to stop Claude.
- Type `/` to see commands (for example `/compact`, `/clear`, `/goal`). Push Tab or Enter to complete the first one, and Esc to close the list. Push ↑ in an empty box to bring back your earlier messages.
- Paste an image (for example a screenshot), or drop a file onto the session. It shows above the box (an image as a small picture). Click × to remove it. It goes with your next message. For a session on a host, Shelf copies the file to the host first.
- The images of your messages show as small pictures above their text, also for images sent from the terminal. Click one to see it whole; Esc or a click closes it. On a headless server, a large image shows as a grey tile until you click it.
- If the session's connection dropped (Disconnected in the terminal), a message you send connects it again first, then goes to Claude. If a message does not get to Claude, it shows **Not sent** (only after Shelf has read the conversation again, at least 30 seconds after you sent it). Click it to put the text back in the box.
- A message that you send while Claude works shows **Waiting** under it until Claude takes it. Click **Send now**, or push ⌘⏎ in the empty box, to give it to Claude at once (as Ctrl-X Ctrl-S in the terminal). Click **Edit** to take the queued messages back into the box to change them (as ↑ in the terminal). With several, it shows how many wait, with **Edit all** and **Send all now**: Claude gets them together, in order.
- While Claude compacts the conversation, the chat says **Compacting conversation…**. A message that you send meanwhile shows **Queued · sends after compacting**, and goes when compacting is done.
- Important events show as colored lines: the output of a command (for example **Goal set** after `/goal`), **Goal met**, **Interrupted**, a compacted conversation, the recap of Claude, and errors. A background task that ends (a shell, an agent) shows its summary with ✓ (done), ✗ (failed) or ■ (stopped). When Claude sets a check-back (`/loop`), the line says when (for example **Will check back in 20 min (at 2:35 PM)**) and why; when it comes, **Woke up**.
- The **⋯** button in the box (on the phone, at the top) opens a menu with Claude's mode, model and effort, a ✓ on the current ones. Shelf reads them from Claude's status line, so a change made only for this session shows too. For a session started before Shelf 1.365, restart it to see this. When Shelf cannot tell, it ticks Claude's default, greyed and marked **default**. Shelf runs your own status line after it, so the terminal looks the same; a status line set in a project's settings does not show in sessions Shelf starts. Click one to change Claude's mode (**manual**, **accept edits**, **plan**, or **auto**), model, or effort. For a mode, Shelf pushes Shift-Tab until Claude shows that mode. For a model or effort, Shelf types `/model` or `/effort`, as you would in the terminal. The models are the newest of each family (Opus, Sonnet, Haiku, Fable) by exact name, for example **Opus 5.6**. Shelf reads the names from Claude Code on that computer, so a new release needs no update of Shelf; when it cannot read them, it shows the families alone. For an older model, type its name: `/model claude-opus-5-5`. The change is for this session only: Claude Code saves it as the default for new sessions too, and Shelf then puts your default back. A `/model` or `/effort` that you type in the terminal is not changed: Claude Code saves it as your default. When you type `/model` or `/effort` alone in the box and push Enter, this menu opens, because Claude's own picker for them is a full screen that the chat cannot show. With a value (for example `/effort high`), the command goes to Claude, also for this session only. In the terminal, Claude's own picker has **s** for this session only.
- Push Shift-Tab in the box to change to the next mode, as in the terminal. Ctrl-C also stops Claude.
- While a goal (`/goal`) is on, **◎ Goal:** and its condition show above the box. Each check that finds it not met yet shows a short line with the reason. **Goal met** or **Goal cleared** shows when it ends.
- Replies show as formatted text: paragraphs, lists, headings, tables, quotes, rules, struck-out text, and code.
- The text follows **Chat font size** in **Settings** > **Sessions** (the phone has its own size).
- Click the chat icon or **</>** beside the session's name (the one shown is lit) to switch a session between its chat and its terminal, also with **Chat view** off. Shelf remembers the choice for each session. **Chat view** sets where the other sessions start.
- The terminal of the session continues to run under the chat.
- If Claude asks something that has no choices to show as buttons, the session shows its terminal until you answer.

## The Terminal panel

The Terminal panel has shell terminals in tabs.

- To open the panel, click **Terminal** in the top bar or push ⌘T.
- When the panel is open, ⌘T or **＋** opens a new tab in the folder of the open session.
- All sessions of one host use the same tabs. For a session on a host, the shells run on the host.
- The name of a tab is the folder where its shell is.
- The shells stop when you close the tab or quit Shelf.
- To change the width of the panel, drag its left edge.

## The Changes panel

The Changes panel shows the changes in the git repositories of the session folder.

- To open or close the panel, click **Changes** in the top bar or push ⇧⌘D.
- Each repository has one section. Each file shows the text before the change on the left and the new text on the right.
- The arrows in the panel go to the difference before and the next difference.
- **↻** reads the changes again.

## The file panel

The file panel shows a file or a folder. ⌘-click a path in a session terminal to open it.

- A Markdown file shows with its format. The button in the panel shows the source text.
- An image file shows the image.
- A folder shows a list. Click an item to open it.
- **↑** opens the folder that contains the file. **↻** reads the file again.
- A link to a web page opens in the browser. A link to a file opens in the panel.

## Search

1. Push ⌘K or click **⌕**. A small search window opens in the middle, and the rest of Shelf is blurred behind it.
2. Type the text.

- Before you type, the window lists the latest sessions.
- Shelf finds the sessions with that text in their names or folders.
- With 3 or more characters, Shelf also finds text in the conversations. These sessions show below **In conversation**.
- The results include the sessions of the other hosts, below the name of each host.
- Push ↑ and ↓ to select a session, and Enter to open it. You can also click it. The window closes.
- Push ⌃C to clear the box. Push Esc, click outside the window, or push ⌘K again to close it.
- The sidebar does not change while you search.

## Hosts

Shelf can show and run the Claude sessions of a remote computer, for example a cloud desktop.

The host must have these items:

- `python3`
- The `claude` command
- `tmux`, only for **Keep running**

To add a host:

1. Make sure that `ssh <host>` works in a terminal without a password prompt.
2. Select **Shelf > Settings** (⌘,).
3. In the workspace, click **Add host**.
4. Type the SSH host name or alias.
5. Optional: type the config folder, the start folder, and the Claude command for the host.
6. Click **Save**.

- To see the sessions of a host, select the host in the host list at the bottom of the sidebar.
- New sessions start on the host that you select there, unless you select a different host on the new-session page.
- If a host does not connect, select it and select **Reconnect now** in the host list.
- A session on a host stops when the connection stops, unless **Keep running** is on.
- When the connection to a host drops, its open sessions connect again by themselves: after 2 seconds, then 5, 10 and 30, then every minute. Press Enter in the terminal to connect at once.
- Shelf shows only the sessions of a host that started with the `claude` command.

## Workspaces

A workspace is a Shelf window for one Claude account. You can have a maximum of 5 workspaces.

To add a workspace:

1. Select **Shelf > Settings** (⌘,).
2. Click **Add workspace** and type a name.
3. In **Local**, type the config folder of the account, for example `~/.claude-work`. Keep the field empty to show only hosts.
4. Optional: add hosts.
5. Click **Save**.

Each workspace has these settings for This Mac and for each host:

| Setting | Function |
|---|---|
| Claude config folder | The folder of the Claude account. |
| New sessions start in | The folder that the new-session page shows first. Empty: the home folder. |
| Claude command | The command that Shelf runs to start Claude. Empty: `claude`. |

- To open a workspace, click the workspace name at the top of the sidebar and select it, or push ⌥⌘1 to ⌥⌘5.
- To open a second window of a workspace, select **File > New Window**.
- To move a session to a window of its own, drag its title (at the top, or on its bar when sessions are side by side) out of the window. Drop it on another Shelf window to move it there.
- When a workspace has more than one window, the workspace menu at the top of the sidebar lists each one ("Work", "Work 2"). The window you are in shows **this window**. Click one to bring it to the front.
- A session runs in one window only. If you open it in a different window, it moves to that window and keeps running. The other window no longer shows it.
- When you close the window of a workspace, its sessions stop. A session with **Keep running** continues.

## Phone access

You can see and use your sessions in the browser of a phone. Shelf has a small page for this, and a tunnel connects the phone to the page.

- Shelf serves the page only on This Mac (`127.0.0.1`).
- Shelf has no login of its own. The tunnel does the login.
- You supply the tunnel command. Shelf works with each tunnel tool that gives a local port an https link and prints the link.

**CAUTION: Use only a tunnel that has a login. Each person who can open the tunnel link can use your sessions.**

To set up phone access:

1. Select **Shelf > Settings** (⌘,).
2. In **Phone access**, select **Show the sessions on a phone, through a tunnel**.
3. In **Tunnel command**, type the command that starts your tunnel, for example `tailscale serve {port}`.
4. Click **Apply**.
5. Scan the QR code with the phone, or open the link that shows next to it in the browser of the phone.

- Shelf puts the port in the position of `{port}`. The default port is 7717.
- Shelf runs the command while phone access is on. Shelf stops the command when phone access goes off and when Shelf quits.
- Shelf uses the latest https link that the command prints as the tunnel link.
- If the command stops, Shelf starts it again after a short time.

The page on the phone has these parts:

| Part | Function |
|---|---|
| **＋ New** | At the top. Pick one of your project folders, and a new session opens there. |
| Session menu | Touch and hold a session in the list: **Keep running** (✓ when on), **Pin** or **Unpin**, **Rename**, **Stop session** (for one that runs), and **Delete…** (after you confirm, its conversation is removed for good, as on the Mac). |
| Session list | As the sidebar: **Active** (the sessions that run), **Pinned**, and **Projects** (touch a folder to show or hide its sessions, or its **＋** to start a new session in it). Each session has its status dot, and **∞** if it keeps running. Touch a session to open it. |
| Update (↑) | At the top, only when a newer Shelf is in its GitHub release. Touch it, then confirm: Shelf installs the update where it runs and starts again, and the phone connects again. Shelf that runs from a source folder does not show it. |
| Talk (wave) | At the top, only when **Talk** is on in **Settings**. Touch it to start a conversation in speech with Shelf. Touch it again to stop. Refer to [Talk](#talk). |
| Search | The magnifier at the top. Type to see the sessions whose name or folder has the text. From 3 letters, Shelf also searches the conversations. Touch **✕** to close it. |
| Workspace list | At the bottom. Shows only if you have more than one workspace. |
| Machine list | At the bottom: this Mac (a laptop picture) and the hosts of the workspace (a server picture). The lights of the host shown are green when Shelf is connected to it, red when it cannot connect, and grey while it connects. |
| Terminal (>_) | At the top of the list: a shell on the machine the list shows, in the folder where new sessions start there. `claude` typed in it uses the workspace's account. It keeps running when you leave (in tmux); the button opens it again, with its earlier output. Type `exit` or touch **✕** at the top to end it; **‹** goes back and leaves it running. The keys under it have **Tab** and **Paste**. |
| **⚙** | At the bottom, beside the machine list: **Notifications** (✓ when on; refer to the notes below), and **Usage**: your Claude plan limits (for example the 5-hour and weekly ones) for each workspace's account on each machine, with when each resets. They come from Claude's last status line on that account, so they are as recent as the last session that ran there. Workspaces are changed only in **Settings** on the Mac. |
| **‹** | Goes back to the session list. So does a swipe from the left edge of the screen (on the Home Screen), or Safari's back. |
| Chat | A session opens as a chat: your messages, and all that Claude writes. The tool calls between its notes show as one line (for example **Edited 2 files, ran 1 command**): touch it to see each step, and touch a step to see what it was (**Request**) and what came back (**Response**). A failed call shows in red. A message that you send stays where it is when half the page or more is free under it; if not, it moves to the top. The reply fills in under it. The copy button under a finished reply copies it. **Transcript view** in the **⋯** menu sets how much shows: **Normal**, **Thinking**, **Verbose** or **Replies only**. A side question (`/btw`) shows as a card with its answer and **Close**. The panel of `/cost`, `/status`, `/stats`, `/usage` and `/config` shows as a card too, with its tabs and **Close**. Scroll up for earlier messages. A reply taller than the screen shows from its start; **↓** goes to the end. While Claude works, **↓** shows the ring that turns. Important events (for example **Goal set**, **Interrupted**, errors, a background task that ends, a check-back Claude set) show as colored lines. A message that waits for Claude shows **Waiting** under it, with **Send now** (give it to Claude at once) and **Edit** (back into the box). While Claude works, **Working ·** and its current step show (for example, **Working · Edit phone.html**). Touch it to see the steps since your last message. While Claude has sub-agents, the line ends with **›**: touch it for a card with each agent, what it does now and for how long, and **✓** (done) or **✗** (failed) when it ends. The steps are under them. To close the card, pull its top down or touch outside it. When only background work runs (agents, shells, scheduled jobs), **Working in the background…** shows. When you stop Claude with ■, the line says **Interrupted** until your next message. Your photos show as small pictures in your messages; touch one to see it whole. When Claude asks a question, its choices show as buttons. For a question with several answers, touch the choices to tick them, then touch **Submit** (or **Next**). A wide table scrolls sideways. |
| Chat box | Type or dictate, then touch **↑**. Type `/` for buttons of commands (for example `/compact`). After `/clear` the chat shows the new conversation. While Claude works and the box is empty, **■** stops Claude. While Claude asks a question, text that you send goes instead of an answer. **＋** (choose or take a photo), or a photo pasted into the box, adds it to your next message: it shows above the box as a small picture (touch × to remove it). |
| **Show the terminal** | Shows when Claude asks something that the chat cannot show as buttons, and when a session ended. It opens the terminal of the session. **Chat** at the top goes back to the chat. |
| **A−**, **A+** | Change the font size of the terminal. |
| Terminal | Touch it to show the keyboard, then type or dictate at Claude's prompt. The keyboard's return key sends. |
| Key bar | One row: the photo icon, **Esc** (stop Claude, or cancel), **↑** and **↓** (move through Claude's choices), **↵** (Enter: picks the choice that Claude marks), **⇧Tab** (change the mode), and **^C**. |
| Photo icon | Choose photos, or take one. Shelf saves each photo where the session runs and types its path at Claude's prompt. Add your words, then send. |

- To open the page like an app, touch **Share** in Safari, then **Add to Home Screen**. The icon is the Shelf icon. In the app, a link opens in iOS's browser: touch **Done** to come back. If you added the icon before Shelf 1.407, remove it and add it again.
- Notifications: open Shelf from its Home Screen icon, touch **⚙**, then **Notifications**, and allow them. Shelf then tells you when a session finishes or asks you something, while no Shelf page is in front on a phone and you have not used a Shelf window on the Mac in the last 10 minutes (or a Shelf on another computer that has this Mac as a host). A notification shows the session's name and the start of Claude's reply or question. Touch it to open that session. Notifications come only from the Shelf app on a Mac, not from a server.
- A session that you read on the phone is not blue afterwards. This works across Shelfs too: when your phone uses the Shelf of another Mac or a server, a session that you read there is not blue in this Shelf a few seconds later, and the other way around. Shelf keeps what you read in `~/.cache/shelf/seen.json` on the computer where the session runs.
- To scroll, move a finger up or down on the terminal.
- The page always has the Graphite theme. **Settings** > **Colors** changes only the Mac.
- The Mac must be awake, and Shelf must be open.
- The phone shows a second view of the session. A Shelf window that shows the same session can then show it at the size of the phone, with empty space around it. When you type in the window, the session takes the size of the window again.
- While a phone shows a session, the Cockpit does not ask that session for its status.
- A session that the phone starts gets **Keep running**, so that it continues when the phone disconnects. This needs `tmux`.
- If `tmux` is not installed where the session runs, the phone cannot show a session that a Shelf window shows.
- Shelf accepts a connection only from a page of the tunnel link. If **Settings** shows "Refused a page of …", the link that the command printed is not the address that the phone uses.
- A maximum of 8 phone pages can connect at one time.

### Talk

With Talk, you speak with Claude, in a window of the app on the Mac or on the phone. A speech model (Amazon Nova Sonic, in Amazon Bedrock) hears you and speaks to you.

- It is a conversation with one assistant. You speak, and the voice answers.
- A question or a task about your code or your work goes to Claude in the open session. The voice tells you the answer of Claude as its own answer.
- The voice answers a general question immediately, without Claude.
- The voice opens a session by its name, and starts a new session in a project folder.
- The voice can tell you which sessions you have, tell you what Claude does now, and stop Claude.
- If you speak while the voice speaks, the voice stops and listens.

Talk uses your AWS account, and AWS bills that account for the speech model. Shelf does not keep an AWS key.

To set up Talk:

1. Make sure that your AWS account can use the model `amazon.nova-2-sonic-v1:0` of Amazon Bedrock in your region.
2. Make sure that the computer where Shelf runs has AWS credentials: a profile in the AWS config file (`~/.aws/config`), or default credentials.
3. In **Settings** > **Talk**, select the box at the top of the card.
4. In **AWS profile**, type the name of the profile. Keep the field empty to use the default credentials.
5. In **AWS region**, type the region, for example `us-east-1`.
6. Click **Apply**.

To use Talk:

1. In a Shelf window, click the Talk button (a sound wave) at the top right. On the phone page, touch the sound wave at the top. The first time, the Mac or the browser asks for access to the microphone.
2. Speak. The Talk button has a color while the conversation continues, it pulses while the voice speaks, and its bars rise and fall slowly while the voice works (it thinks, or waits for the answer of Claude). The chat of the session shows the requests and the answers.
3. Click or touch the Talk button again to stop.

- The role of the profile needs only the permission `bedrock:InvokeModel` for the model. For the bill (below), it also needs `ce:GetCostAndUsage`.
- To see what AWS billed for the speech model, click **Get the bill** in **Settings** > **Talk**. Shelf shows the cost of each month (this month and the two months before), and the speech and text that make it. The bill comes from AWS Cost Explorer with the profile of Talk. Cost Explorer shows a cost approximately one day after the use, and AWS bills $0.01 for each request.
- One conversation is for the full window or page. It continues when you go to a different session.
- In a window, the conversation uses the microphone and the speakers of the Mac. If the Mac does not give access to the microphone, permit Shelf in **System Settings** > **Privacy & Security** > **Microphone**.
- In a window, the voice cannot open a session that runs in a different window, a different Shelf, or a terminal. Shelf asks you before it opens such a session, so open it yourself.
- A request for Claude needs an open session. If no session is open, the voice asks you which one. When the session opens, your request goes to it.
- You can say "Wait" or "Stop" while the voice speaks, "Say that again", or "How is it going?". The voice answers these itself.
- The voice remembers the conversation. When it opens a session, it also reads the last messages of that session.
- To go to a different session, say its name, for example "Open the billing one". To start a session, say for example "Start a new session in the billing folder".
- When a request goes to Claude, the voice says "Working on it." or almost the same. Then it waits for the answer.
- The voice says a short answer almost as Claude wrote it, and the primary points of a long answer. It does not read code blocks, folder paths, or tables aloud. The full answer is in the chat.
- After 1 minute of work, the voice tells you one time what Claude does at that moment. After 2 minutes, it says "Still working." It tells you the answer when Claude completes the work.
- You can speak again while Claude works. Your words then wait in the queue of Claude, and each answer comes in its turn.
- While Claude works, the voice tells you what Claude writes, when Claude writes it. At the end, it tells you the answer.
- If you open a different session on the screen while you talk, your next request goes to that session. An answer that you wait for from the session before still comes.
- If Claude asks you a question, the voice tells you. Answer the question on the screen.
- A session that does not run starts when the voice opens it. The voice waits until Claude is ready there.
- The speech model can hear a word incorrectly. The chat of the session shows the words that went to Claude.
- The connection to the speech model stops after 8 minutes, or after 5 minutes in which you say nothing. Shelf then starts a new connection, and the conversation continues.
- Shelf writes what the speech model heard and said, and what it did, to the file `talk.log` in its data folder (on the Mac: `~/Library/Application Support/Shelf`). If the voice does not do what you said, this file shows what it heard. The file stays on your computer.
- On the phone, the page must stay open, with the screen on. Shelf keeps the screen on during a conversation if the browser permits it.
- **Model** in **Settings** changes the speech model. The default is `amazon.nova-2-sonic-v1:0`.
- The voice is `matthew`, a voice of the model.
- If the code folder had no AWS SDK when Shelf was built, Shelf has no Talk. **Settings** tells you this. To get Talk, run `npm install` in the code folder, then build Shelf again.

### Phone access without the app (a server)

On a computer that has no screen, for example a Linux server or a cloud desktop, the headless package gives phone access without the Shelf app. No window opens. The phone shows the sessions of that computer, also when your Mac is off.

The computer must have these items:

- Node.js 18 or a later version
- `python3`
- The `claude` command
- `tmux`

To install it:

1. On the Mac, run `./build-app.sh --headless` in the Shelf code folder. The script puts `Shelf-headless.tgz` in that folder.
2. Copy `Shelf-headless.tgz` to the computer.
3. On the computer, run `tar -xzf Shelf-headless.tgz` in the folder where you want it, for example `~/.local/share`. This makes the folder `shelf-headless`.
4. Optional: make a link to `shelf-headless/shelf-server` in a folder of your `PATH`, for example `ln -s ~/.local/share/shelf-headless/shelf-server ~/.local/bin/`.

To start it:

1. Run `shelf-server start --tunnel "<command>"`, with the command that starts your tunnel.
2. Scan the QR code that the terminal shows with the phone, or open the link that shows above it.

| Command | Function |
|---|---|
| `shelf-server start` | Starts Shelf in the background, then shows the link and the QR code. Shelf continues when you log out. |
| `shelf-server stop` | Stops Shelf. Sessions with **Keep running** continue. |
| `shelf-server status` | Shows if Shelf runs, and the link and the QR code again. |
| `shelf-server log` | Shows all that Shelf wrote since the last start. |
| `shelf-server run` | Runs Shelf in the terminal. Push Control-C to stop it. |
| `shelf-server enable` | Makes Shelf start when the computer starts, with the saved options. This adds one line to your crontab. |
| `shelf-server disable` | Removes that line. |
| `shelf-server update` | Installs a newer version of Shelf, then starts Shelf again if it runs (without the QR code: `shelf-server status` shows it). Refer to the steps below. |
| `shelf-server version` | Shows the version that a start runs. |

`start` and `run` have these options:

| Option | Function |
|---|---|
| `--tunnel "<command>"` | The tunnel command. Shelf puts the port in the position of `{port}`. |
| `--port <number>` | The port of the page. The default port is 7717. |
| `--config <folder>` | The Claude config folder. The default folder is `~/.claude`. |
| `--start <folder>` | The folder that a new session starts in. |
| `--data <folder>` | The folder for the settings of Shelf. The default folder is `~/.config/Shelf`. |
| `--talk on` or `--talk off` | Talk on the phone page. Refer to [Talk](#talk). The default is off. |
| `--profile <name>` | The AWS profile for Talk. `--profile ""` uses the default AWS credentials of the computer. |
| `--region <name>` | The AWS region for Talk. The default region is `us-east-1`. |

- Shelf saves the options. The next start without options uses the same values.
- Without `--tunnel`, the page is available only on the computer itself (`127.0.0.1`).
- When the computer starts again, Shelf does not run until you start it, unless you ran `shelf-server enable`. The sessions that ran stop then. You can open them again from the phone.
- On Linux, Shelf accepts a connection to the port only from a program of your user account.
- A Shelf app on your Mac can show the same sessions at the same time, if the computer is a host of the app. Pins, the archive list, and the names that Shelf gives are different in the two.

To update Shelf on the computer, run `shelf-server update`. Shelf gets the update from its GitHub release, the same file that updates the app.

- While Shelf runs, it examines the release when it starts and then at intervals of 6 hours. If a more recent version is there, `shelf-server status` tells you. Shelf installs it only when you run `shelf-server update`.
- If the new version does not start, Shelf goes back to the version before it.
- Sessions with **Keep running** continue through an update.
- An update does not change `shelf-server` and `headless.js`. To change them, download `Shelf-headless.tgz` from the release again and replace the folder `shelf-headless`. The settings stay.

## The Cockpit

The Cockpit is a graph of the workspace. It shows each host, each live session, their scheduled jobs, and their sub-agents.

To open the Cockpit, click the Cockpit button in the sidebar or in the top bar. Click the button again to go back.

### Nodes

| Node | Meaning |
|---|---|
| Large grey circle | A host. A red dotted edge shows that Shelf cannot connect to it. |
| Circle with a prompt symbol | A session. Its color is the color of its status dot. |
| Ring around a blue session | The session completed its work, and work continues in the background. |
| Small orange circle with a clock | A scheduled job. A dashed edge shows a job that lives only while its session runs. |
| Small circle with a prompt symbol and a name below it | A sub-agent. Green with a ring that pulses: it runs. Blue: done (shown for 1 minute). Red: failed or stopped (shown for 5 minutes). |

Sub-agents show for the sessions of This Mac and of other hosts.

### Actions in the Cockpit

| Action | Result |
|---|---|
| Put the pointer on a session | Shows its status and its one-sentence summary. |
| Click a session | Opens the session. |
| Right-click a session | Opens the session menu. |
| Click a host | The sidebar shows that host. New sessions and terminals start on it. |
| Drag a session onto a host | Moves the session to that host. |
| ⌘-drag from one session onto a different session | Makes a connection. Refer to [Connections](#connections). |
| Click an arrow between sessions | Shows the connection and the **Remove** button. |
| Put the pointer on an arrow | Shows the last message. |
| Click or put the pointer on a job | Shows its schedule, its task, and its session. |
| Right-click a job | Deletes the job, if its session was deleted. If the session is there, ask the session to delete the job. |
| Click or put the pointer on a sub-agent | Shows its type, its task, its time, its model, and its last step. |
| Drag a node | Moves the node. The nodes keep their positions when you open the Cockpit again. |
| **Ask all** | Gets the status of each session. |

### Summaries

Shelf gets a one-sentence status from a session with the `/btw` command of Claude.
`/btw` is a side question. It does not add text to the conversation.

- Shelf sends the question when you click **Ask all**.
- With **Cockpit: update each one when it finishes work** on (in **Settings**), Shelf also sends it each time a session completes work.
- Shelf does not type into a session that is on a screen: a window or a phone, of this Mac, another Mac or a server.
- If a session does not answer in 30 seconds, Shelf closes the box, and the session shows **No reply**.
- If you see the box of a `/btw` answer in a session, push Esc to close it.
- Claude keeps a history of `/btw` questions. When all the questions in the history are from Shelf, Shelf clears the history as it closes the box. If you asked a `/btw` question, Shelf keeps the history.

### Connections

A connection tells one session to work with a different session.

To make a connection:

1. Push and hold ⌘.
2. Drag from the first session onto the second session.
3. Type how the first session must work with the second session, for example "ask for a review".
4. Push Enter.

Shelf gives the instruction to the first session, and tells it how to send text to the second session.
If the text is for the 2 directions (for example "keep each other updated"), Shelf makes one arrow for each direction.
Shelf also shows a connection that 2 sessions agree in their conversation.

| Arrow | Meaning |
|---|---|
| Grey, solid | A message went between the sessions in the last minute. No connection. |
| Dim grey, dotted | A message went between the sessions 1 to 6 minutes ago. |
| Yellow, dotted | A connection that is not confirmed. No message went that way. |
| Blue, solid | A confirmed connection that continues. |
| Blue, dashed | A confirmed connection for one task. It goes away when the task is done. |
| Purple | A confirmed connection through a window. One session writes in its own window, and the other session reads it there. |
| Red, dotted | A connection that cannot work. It goes away after 5 minutes. |
| Thin dashed line, no arrowhead | A scheduled job and its session. |
| Thin solid line, no arrowhead | A sub-agent and its session. |

- A dot that moves along an arrow shows a message.
- Each direction is a different connection, with its own color.
- To remove a connection, click the arrow and click **Remove**. Shelf tells the session to stop.

## Settings

To open **Settings**, select **Shelf > Settings** or push ⌘,.

| Section | Setting | Function |
|---|---|---|
| Workspaces | | Refer to [Workspaces](#workspaces). |
| Sessions | Terminal font size | 11 px to 18 px (14 px by default), for terminals and the new-session page. |
| Sessions | Chat font size | 11 px to 18 px (14 px by default), for the chat view. |
| Sessions | Chat view | Off at first. On: sessions show as a chat. Refer to [Chat view](#chat-view). |
| Sessions | Cockpit: update each one when it finishes work | Refer to [Summaries](#summaries). |
| Sessions | Claude fullscreen rendering | On: the mouse wheel moves the view of Claude, and there is no scroll bar. Off: the terminal keeps the history and has a scroll bar. Applies to sessions that start after the change. |
| Sessions | Scroll speed | The speed of the mouse wheel with fullscreen rendering. |
| Sidebar | Folders start | Open or Collapsed. |
| Sidebar | Sort folders | Most recent or Manual. With Manual, drag a folder name to move it. |
| Colors | Theme, Background, Text | Graphite, Slate, Dark, or your own colors. |
| Phone access | | Refer to [Phone access](#phone-access). |

## Updates

- Shelf gets updates only from its GitHub release (github.com/eghazisaeedi/shelf). It examines the release when it starts, and then at intervals of 6 hours.
- If a more recent version is available, **↑ Update** shows in the top bar. Click it to install the update.
- **Shelf > Check for Updates…** examines the release immediately.
- You must approve the installation. The update starts the next time Shelf opens.
- After an update, Shelf shows the changes of the new version one time.
- Sessions with **Keep running** do not stop for an update.
- A Shelf that runs from its code folder has **Shelf > Restart Shelf** (⌥⌘R) and no update commands.

## Keyboard shortcuts

### General

| Shortcut | Action |
|---|---|
| ⌘N | New session |
| ⌘K | Search |
| ⌘\\ | Show or hide the sidebar |
| ⌘T | Terminal panel (a new tab if the panel is open) |
| ⇧⌘D | Changes panel |
| ⌘R | Read the session lists again |
| ⌘, | Settings |
| ⌥⌘1 to ⌥⌘5 | Open a workspace |
| ⌘W | Close the window |
| ⌘+, ⌘−, ⌘0 | Zoom in, zoom out, and no zoom (for each window) |

### Open session

| Shortcut | Action |
|---|---|
| ⇧⌘P | Pin or unpin |
| ⇧⌘R | Rename |
| ⇧⌘A | Archive or unarchive |
| ⇧⌘N | New session in this folder |
| ⇧⌘C | Copy the resume command |
| ⌥⇧⌘C | Copy the session ID |
| ⇧⌘O | Show the folder in Finder |
| ⇧⌘L | Keep running, on or off |
| ⌘S | Stop the session |
| ⌘D | Delete the session |
| ⌘F | Find text |
| ⌘G, ⇧⌘G | The next result, the result before it |
| ⌘↑, ⌘↓ | Start and end of the conversation |

### New-session page

| Shortcut | Action |
|---|---|
| ⌘O | Host |
| ⌘F | Folder |
| ⌘P | Permission mode |
| ⌘L | Model |
| ⌘E | Effort |
| ⌘U | Agent |
| ⌘J | Keep running, on or off |
| Enter | Start |
| ⇧Enter | New line |
| ⌃C | Clear the prompt |

## Mouse actions

| Action | Result |
|---|---|
| ⌘-click a session in the sidebar | Opens it to the right of the open session. |
| ⌥⌘-click a session in the sidebar | Opens it below the open session. |
| Right-click a session | Opens the session menu. |
| Right-click a folder name | Hides the folder, or deletes all its sessions. |
| Drag a session in **Active** or **Pinned** | Changes the sequence. |
| Drag the title of a session in the split view | Swaps or moves the session. |
| Drag a file onto a terminal or onto the new-session page | Adds the path of the file. |
| ⌘-click a path in a terminal | Opens the file panel. |
| ⌥⌘-click a path in a terminal | Shows the changes of the file. |
| ⌘-click a web address in a terminal | Opens the browser. |
| ⌘-drag between 2 sessions in the Cockpit | Makes a connection. |
| Drag a session onto a host in the Cockpit | Moves the session. |

## Information for AI agents

This section is for a Claude that runs in Shelf or that helps a user with Shelf.

### How Shelf runs Claude

- Shelf starts Claude with the Claude command of the workspace (the default is `claude`), in a login shell.
- Shelf sets `CLAUDE_CONFIG_DIR` when the config folder of the workspace is not `~/.claude`.
- If `tmux` is installed where the session runs, Claude runs in the tmux server `shelf` (`tmux -L shelf`).
- The tmux session name is `shelf-<session ID>` with **Keep running** on, and `shelfx-<session ID>` with it off.
- For a session on a host, Shelf uses `ssh <host>`.
- On a Mac host, `tmux` can be at `/opt/homebrew/bin/tmux`, which is not always on the SSH `PATH`.
- With phone access on, Shelf listens on `127.0.0.1:<port>` (HTTP and a WebSocket at `/ws`). Each phone page has a tmux client of its own for the session that it shows.
- With Talk on, the sound of the phone's microphone goes through that WebSocket to Shelf, and from Shelf to Amazon Bedrock (`InvokeModelWithBidirectionalStream`) with the credentials of your AWS profile. Shelf does not save the sound.

### Send text to a different session

Obey these rules when you type into a different session with `tmux send-keys`:

1. Make sure that the prompt of that session is empty. `tmux -L shelf capture-pane -p -t <name>` must show an empty `❯` line and no open box.
2. Send the full message as one line with `send-keys -l`.
3. If the message has more than 500 characters, send it in parts. Each part has a maximum of 500 characters. Wait 0.3 seconds between the parts. If you send more at one time, the start of the message can go missing.
4. Wait for 1 second.
5. Send only `Enter` with `send-keys`.
6. Send one message for each prompt.

Tell the user the text before you send it.

### Where Shelf keeps data

| Data | Location |
|---|---|
| Pins, names, archive list, workspaces | `~/Library/Application Support/Shelf/state.json` on This Mac |
| This document | `~/Library/Application Support/Shelf/HELP.md` on This Mac |
| Conversations | `<config folder>/projects/<project>/<session ID>.jsonl` |
| Sub-agents of a session | `<config folder>/projects/<project>/<session ID>/subagents/` |
| Status of each Claude that runs | `<config folder>/sessions/<process ID>.json` |
| Scheduled jobs that stay | `.claude/scheduled_tasks.json` in the project folder or in the config folder |
| The text that Claude writes, for the chat view | `~/.cache/shelf/live` on the machine of the session (deleted after 7 days without use) |
| Files that you drag onto a session on a host | `~/.cache/shelf/uploads` on the host (deleted after 30 days) |

Claude does not document the status files. A Claude update can change them.

### Limits

- Shelf operates on macOS only.
- A session that started in a different terminal shows in Shelf. If you open it in Shelf, a second Claude starts on the same conversation.
