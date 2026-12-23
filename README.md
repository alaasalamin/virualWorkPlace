# Agent Office

A local virtual office where AI agents work as characters at desks. The office is a map
of teams. Each team has its own building, project and orchestrator. You talk to an
orchestrator, who hires teammates only with your approval and hands them tasks.
Teammates review each other's work and message each other, and you watch them walk
over and talk in speech bubbles. Every agent is a Claude Code session running on your
Max login.

Drag or scroll to move around the map, and ctrl+scroll or the +/− buttons to zoom.
Click an empty lot to build a new team, or click a team's sign to rename it.

Each office has a power switch above its top-left corner, and starts switched off. While it's off the
room is dark and nobody on the team runs, the orchestrator included: no Claude sessions start, chat is
closed and the play button won't start anything. Switching an office off stops everyone mid-task and
whatever the play button started; cards that were cut short, or added while it was off, wait on the board
under "Resume interrupted tasks" for when it's back on.

When a team has stopped with visions or cards unfinished, a "Resume work" button appears next to its power
switch. It switches the office on if needed, hands interrupted cards back to whoever had them, and has the
orchestrator pick up the open visions and stopped cards and assign the next steps. It doesn't count as approval
for anything that was waiting on you, such as a deploy.

Each building has a whiteboard: click it for the team's task board, which fills in on
its own as work is assigned, reviewed and finished. Stopped tasks can be retried.
Cards show how many files a task changed: click that for the full diff, including what shell
commands did, and a button to revert it (files changed again since are left alone). The diffs come
from snapshots the office keeps in `data/snapshots`; the project's own git is never touched.
Set a "check before done" command on the board (tests, type check): it runs after each worker's task,
and a failure goes back to them to fix, twice, before the card is marked stopped. After a restart,
"Resume interrupted tasks" on the board hands unfinished cards back to whoever had them.
Click a worker's laptop to see the files they changed as diffs, and the TV for a live
preview of the team's site. Previews are served on the next port (4546), sandboxed so
pages agents write can't control the office. For projects with their own server, type
its address in the preview bar. Turn on alerts for a chime and notifications when
someone needs your OK.

Each office has a play button (bottom-right). It runs the project the way you would in a
terminal and shows a row per process with its address: for a Laravel project `php artisan serve`,
`npm run dev` (Vite), `queue:listen` when `.env` has a queue connection, and `reverb:start` when
the app uses Reverb; for a Next.js, Vite or other Node project, `npm run dev`. Dots turn green once
a process prints its address and the port answers, red if it exits or stops answering. Click a row
for its output. Click the button again to stop everything it started; stopping the office stops
them too. The preview opens on the running server's address.

Each building has a "Hire VPS security" button. It asks for the address of the server the project runs
on and, optionally, an SSH login, then seats two Fable agents in the corners of the office: an attacker in
a black hood on the left and a defender in a white hat on the right. "Start round" has the attacker test the
server from outside and report each weakness it can prove; the defender then fixes them over SSH and hardens
the server; the attacker retests the fixes. Findings score points (critical 8, high 5, medium 3, low 1) for
the attacker when found and for the defender once the fix is verified, and the score sits under each desk.
The attacker may only test that one server, and neither may flood it, delete data or lock you out: commands
that touch the firewall, SSH settings, services, users or packages, and scans aimed at any other host, ask
you every time, even with "Work without asking me" ticked. Only point it at a server you own or rent.

Give a worker the `chrome-browser` skill (in their chat panel, or when the orchestrator hires them) and they
can use your real Chrome through the Claude in Chrome extension: open tabs, click, type, read pages and the
console, take screenshots. It needs Chrome running with the extension signed in. Each Chrome action shows an
approval memo ("Always allow" remembers one kind of action, such as navigate), and Chrome asks you once per
site. A worker with "Work without asking me" ticked skips the memos, so tick it with care for someone who has
this skill: they act with your sign-ins. Workers without the skill have no Chrome tools, and the security duo
never gets them.

Each team has a safe (bottom-left of its office) for environment variables per
environment (local, prod, …). It's encrypted with AES-256-GCM in `data/vaults/`, with
the key in your macOS Keychain under "agent-office-vault". Team members can list keys,
save values and write `.env` files straight from the safe; anything outside `local`,
and reading a value into an agent's context, needs your OK. Safe values are replaced
with `[secret env:KEY]` in chats, task cards and messages between agents. Open
`/#demo` to watch a pretend conversation without using any usage.

## Run

    npm install
    npm start          # http://localhost:4545

Or make a Mac app for it with `scripts/make-app.sh`. It puts "Agent Office" in
`~/Applications` and pins it to the Dock: click it to start the office and open it in
Safari, and click it again to open or stop it. From a terminal, `scripts/agent-office.sh start|stop|status`
does the same. The server's output goes to `data/server.log`.

Requires Node 24+ and Claude Code logged in (`claude` → `/login`). Don't set
`ANTHROPIC_API_KEY`; the server strips it so agents use your subscription.

## How it works

- `server/runtime.ts`: runs each agent through the Claude Agent SDK. The orchestrator
  gets three tools: `list_team`, `propose_agent` (blocks until you approve) and
  `assign_task`.
- Workers can read anything and edit files inside their own project folder
  (`../projects/<project>`). Anything else, such as commands that change things,
  shows an approval memo. "Always allow" on a shell command remembers only commands that start the
  same way (`npm run test …`), for that agent or the whole team; commands that chain or redirect, and
  risky ones like `rm`, are asked about every time. Remove rules from the agent's chat panel.
  Tick "Work without asking me" there to let a worker use its tools without memos at all; it still
  asks before system commands such as `sudo`, and deleting whole top-level folders.
- The "Work without asking me" switch above an office does the same for the whole team, new hires included, but
  not for the security duo. Members ticked in their own panel stay ticked when it's switched off.
- Next to the model in a chat panel you can pick each agent's effort, from low to max. It applies from their next
  turn; "Default effort" leaves it to the model.
- Tick "Hire and let go without asking me" in an orchestrator's chat panel and it hires on its own when
  more hands would speed the work up, choosing each hire's model and skills, and releases those hires
  (`release_agent`) once they're idle and no longer needed. It stops at 8 teammates
  (`AGENT_OFFICE_MAX_TEAM`); past that, and for people you approved yourself, you're still asked.
- `server/store.ts`: agents and chat history in `data/state.json`. Sessions resume
  after a restart.
- When an agent's conversation passes 100k tokens, its next task starts a fresh
  session, which keeps turns fast and cheap. Before the reset the agent writes itself handoff
  notes, which open the new session. Set `AGENT_OFFICE_CLEAR_AT` to change
  the limit. A team's Reset button clears everyone's session at once.
- `public/`: the office UI. Characters are generated from each agent's name.

The usage figure in the chat header is the API-equivalent estimate. On Max it
counts against your usage limits, not money.
