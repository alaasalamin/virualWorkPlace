import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, normalize, sep } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ROOT, EFFORTS, MODELS, load, flush, agents, chats, createTeam, findAgentByName, getAgent, removeAgent, statuses, teamAt, teams,
  removeTeam, isOn, isTrusted, teamMembers, updateAgent, updateTeam,
} from './store.ts';
import type { Effort, ModelKey } from './store.ts';
import { catalog, ensureOfficePlugin, resolveSkills } from './skills.ts';
import { approveWaiting, decide, onApprovalChange, pendingApprovals } from './approvals.ts';
import { cardTitle, createTask, fireSecurity, hireSecurity, onRuntimeEvent, resetTeamMemory, resumeInterrupted, resumeTeam, revertTask, scrubHistory, send, setTeamPower, startRound, stop, triageTask } from './runtime.ts';
import { validHost, validSsh } from './security.ts';
import { diffBetween } from './snapshots.ts';
import { changesFor, flushChanges, loadChanges } from './changes.ts';
import { latestUsage, onUsage, refreshUsage, startUsagePolling, stopUsagePolling } from './usage.ts';
import { latestSystem, onSystem, startSystemPolling, stopSystemPolling } from './system.ts';
import { allRuns, describeRun, onRunChange, onRunOutput, runLog, stopAllRuns, stopRun, toggleRun } from './run.ts';
import { checkName, checkVaultAccess, deleteKey, exportJson, importJson, listKeys, readValue, retireVault, setValue } from './vault.ts';
import { PROJECTS_DIR, getTeam, orchestratorOf, removeTask, removeVision, tasks, visions } from './store.ts';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 4545);
// Previews of the teams' sites run on their own port, so pages agents write can't reach the office.
const PREVIEW_PORT = PORT + 1;
const PUBLIC = join(ROOT, 'public');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

load();
loadChanges();
try {
  checkVaultAccess();
} catch (e) {
  console.warn(`The team safes are unavailable: couldn't reach the macOS Keychain (${e instanceof Error ? e.message : e}).`);
}
ensureOfficePlugin();
for (const t of teams()) describeRun(t.id);

// Save everything before exiting so no conversation is lost.
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    flush();
    flushChanges();
    stopAllRuns();
    process.exit(0);
  });
}

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  if (url.pathname === '/api/changes') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(changesFor(url.searchParams.get('agent') ?? '')));
    return;
  }
  if (url.pathname === '/api/task-diff') {
    // Everything a task changed in its folder, from the snapshots taken before and after it.
    const t = tasks().find((x) => x.id === url.searchParams.get('task'));
    let body: object = { error: 'There are no recorded changes for this task.' };
    if (t?.folder && t.baseTree && t.endTree) {
      try {
        body = await diffBetween(t.folder, t.baseTree, t.endTree);
      } catch {
        body = { error: 'The snapshot of this task is gone.' };
      }
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
    return;
  }
  const rel = normalize(url.pathname === '/' ? '/index.html' : url.pathname);
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
});

// Only pages served by this server may connect; stops other websites from driving the agents.
const allowedOrigins = new Set([`http://${HOST}:${PORT}`, `http://localhost:${PORT}`]);
const wss = new WebSocketServer({
  server: http,
  path: '/ws',
  verifyClient: ({ origin }: { origin: string }) => allowedOrigins.has(origin),
});

function broadcast(event: unknown) {
  const data = JSON.stringify(event);
  for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(data);
}

onRuntimeEvent(broadcast);
onUsage((usage) => broadcast({ type: 'usage', usage }));
onSystem((system) => broadcast({ type: 'system', system }));
onRunChange((run) => broadcast({ type: 'run', run }));
onRunOutput((teamId, service, line) => broadcast({ type: 'run_out', teamId, service, line }));
onApprovalChange(broadcast);

wss.on('connection', (ws) => {
  // Keep the usage meter fresh only while someone has the office open.
  startUsagePolling();
  startSystemPolling();
  ws.on('close', () => {
    if (![...wss.clients].some((c) => c.readyState === WebSocket.OPEN)) {
      stopUsagePolling();
      stopSystemPolling();
    }
  });
  ws.send(
    JSON.stringify({
      type: 'snapshot',
      teams: teams(),
      agents: agents(),
      chats: chats(),
      statuses: Object.fromEntries(statuses),
      approvals: pendingApprovals(),
      tasks: tasks(),
      visions: visions(),
      usage: latestUsage(),
      system: latestSystem(),
      runs: allRuns(),
      previewPort: PREVIEW_PORT,
      // Exact model behind each choice, so the page can show its version.
      models: MODELS,
      // Tells the page which newer controls this server understands.
      caps: ['check', 'rules', 'resume', 'diff', 'trust', 'hiring', 'security', 'power', 'resume-team', 'team-trust', 'effort'],
      skills: catalog().map(({ id, name, description, plugin }) => ({ id, name, description, plugin })),
    }),
  );

  ws.on('message', (raw) => {
    let m: any;
    try {
      m = JSON.parse(String(raw));
    } catch {
      return;
    }
    switch (m.type) {
      case 'chat': {
        const text = String(m.text ?? '').trim();
        const a = getAgent(m.agentId);
        // Nobody answers in an office that's switched off.
        if (!text || !a || !isOn(a.teamId)) break;
        // Asking a worker directly puts a card on their team's board.
        // The security duo's work lives on their own scoreboard instead.
        const card = a.isOrchestrator || a.security
          ? undefined
          : createTask({ teamId: a.teamId, kind: 'task', title: cardTitle(undefined, text), detail: text, assigneeId: a.id, createdBy: 'owner' });
        send(a.id, text, { kind: 'user' }, card).catch(() => {});
        break;
      }
      case 'decide':
        decide(String(m.id), { approved: !!m.approved, always: !!m.always, team: !!m.team, note: m.note ? String(m.note) : undefined });
        break;
      case 'stop':
        stop(String(m.agentId));
        break;
      case 'delete_team': {
        const teamId = String(m.teamId);
        if (!getTeam(teamId)) break;
        for (const a of teamMembers(teamId)) stop(a.id);
        stopRun(teamId);
        removeTeam(teamId);
        retireVault(teamId);
        broadcast({ type: 'team_removed', teamId });
        break;
      }
      case 'set_power': {
        // The office's switch. Off stops everyone on the team and whatever the play button started.
        const teamId = String(m.teamId);
        if (!getTeam(teamId)) break;
        setTeamPower(teamId, !!m.on);
        if (!m.on) stopRun(teamId);
        break;
      }
      case 'reset_team': {
        const teamId = String(m.teamId);
        if (getTeam(teamId)) resetTeamMemory(teamId);
        break;
      }
      case 'rename': {
        const name = String(m.name ?? '').trim().slice(0, 40);
        const a = name && updateAgent(String(m.agentId), { name });
        if (a) broadcast({ type: 'agent', agent: a });
        break;
      }
      case 'create_team': {
        const col = Math.trunc(Number(m.col));
        const row = Math.trunc(Number(m.row));
        const name = String(m.name ?? '').trim().slice(0, 40);
        const project = String(m.project ?? '').trim().slice(0, 48);
        const orchestratorName = String(m.orchestratorName ?? '').trim().slice(0, 30);
        const model = (String(m.model) in MODELS ? String(m.model) : 'opus') as ModelKey;
        let error = '';
        if (!name || !project || !orchestratorName) error = 'Fill in the team name, project and orchestrator name.';
        else if (!Number.isFinite(col) || !Number.isFinite(row) || Math.abs(col) > 50 || Math.abs(row) > 50) error = 'That spot is off the map.';
        else if (teamAt(col, row)) error = 'Another team already works on that spot.';
        else if (teams().some((t) => t.name.toLowerCase() === name.toLowerCase())) error = `There's already a team called ${name}.`;
        else if (findAgentByName(orchestratorName)) error = `Someone named ${orchestratorName} already works in the office.`;
        if (error) {
          ws.send(JSON.stringify({ type: 'team_error', error }));
          break;
        }
        const { team, boss } = createTeam({ name, project, orchestratorName, model, col, row });
        broadcast({ type: 'team', team });
        broadcast({ type: 'agent', agent: boss });
        broadcast({ type: 'run', run: describeRun(team.id) });
        ws.send(JSON.stringify({ type: 'team_created', teamId: team.id, orchestratorId: boss.id }));
        break;
      }
      case 'rename_team': {
        const name = String(m.name ?? '').trim().slice(0, 40);
        const t = name && updateTeam(String(m.teamId), { name });
        if (t) broadcast({ type: 'team', team: t });
        break;
      }
      case 'set_check': {
        // The command a worker's task has to pass before its card counts as done; empty turns it off.
        const t = updateTeam(String(m.teamId), { check: String(m.command ?? '').trim().slice(0, 300) });
        if (t) broadcast({ type: 'team', team: t });
        break;
      }
      case 'set_trust': {
        // Let a worker use its tools without asking first, or go back to asking.
        const a = getAgent(String(m.agentId));
        if (!a || a.isOrchestrator) break;
        const updated = updateAgent(a.id, { trusted: !!m.on });
        if (updated) broadcast({ type: 'agent', agent: updated });
        if (m.on) approveWaiting(a.id);
        break;
      }
      case 'set_team_trust': {
        // The same for everyone on the team, and for whoever joins later. Agents ticked on their own stay ticked.
        const t = updateTeam(String(m.teamId), { trusted: !!m.on });
        if (!t) break;
        broadcast({ type: 'team', team: t });
        if (m.on) for (const a of teamMembers(t.id)) if (isTrusted(a)) approveWaiting(a.id);
        break;
      }
      case 'set_hiring': {
        // Let a team's orchestrator hire, choose models and skills, and release its own hires without asking.
        const t = updateTeam(String(m.teamId), { freeHiring: !!m.on });
        if (t) broadcast({ type: 'team', team: t });
        break;
      }
      case 'remove_rule': {
        // Take back an "always allow", from one agent or from a whole team.
        const rule = String(m.rule ?? '');
        const a = m.agentId ? getAgent(String(m.agentId)) : undefined;
        const team = m.teamId ? getTeam(String(m.teamId)) : undefined;
        if (a) {
          const updated = updateAgent(a.id, { alwaysAllow: a.alwaysAllow.filter((r) => r !== rule) });
          if (updated) broadcast({ type: 'agent', agent: updated });
        } else if (team) {
          const t = updateTeam(team.id, { allowRules: (team.allowRules ?? []).filter((r) => r !== rule) });
          if (t) broadcast({ type: 'team', team: t });
        }
        break;
      }
      // ---------- the VPS security duel ----------
      case 'hire_security': {
        const teamId = String(m.teamId);
        const host = String(m.host ?? '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, '');
        const ssh = String(m.ssh ?? '').trim().replace(/^ssh\s+/, '');
        const notes = String(m.notes ?? '').trim().slice(0, 600);
        let error: string | null = null;
        if (!m.authorised) error = 'Tick the box to confirm this is your server and you allow the test.';
        else if (!validHost(host)) error = "Enter the server's address as a host name or IP, like example.com or 203.0.113.7.";
        else if (!validSsh(ssh)) error = 'The SSH login should look like user@host, or an alias from your ~/.ssh/config.';
        else error = hireSecurity(teamId, { host, ssh, notes });
        ws.send(JSON.stringify(error ? { type: 'security_error', teamId, error } : { type: 'security_ok', teamId }));
        break;
      }
      case 'security_round': {
        const teamId = String(m.teamId);
        const error = getTeam(teamId) ? startRound(teamId) : 'That team is gone.';
        if (error) ws.send(JSON.stringify({ type: 'security_error', teamId, error }));
        break;
      }
      case 'fire_security': {
        if (getTeam(String(m.teamId))) fireSecurity(String(m.teamId));
        break;
      }
      case 'resume_tasks': {
        if (isOn(String(m.teamId))) resumeInterrupted(String(m.teamId));
        break;
      }
      case 'resume_team': {
        resumeTeam(String(m.teamId)).catch((e) => console.error('resume failed', e));
        break;
      }
      case 'revert_task': {
        const taskId = String(m.taskId);
        revertTask(taskId)
          .then((r) => ws.send(JSON.stringify({ type: 'revert_result', taskId, ...r })))
          .catch((e) => ws.send(JSON.stringify({ type: 'revert_result', taskId, error: String(e?.message ?? e), reverted: [], skipped: [] })));
        break;
      }
      case 'refresh_usage':
        refreshUsage();
        break;
      // ---------- the play button: run or stop the team's project ----------
      case 'run_toggle': {
        const teamId = String(m.teamId);
        // Stopping always works; starting needs the office switched on.
        if (getTeam(teamId) && (isOn(teamId) || allRuns()[teamId]?.running)) toggleRun(teamId);
        break;
      }
      case 'run_check': {
        // Look at the project again, e.g. after an agent scaffolded it.
        const run = getTeam(String(m.teamId)) && describeRun(String(m.teamId));
        if (run) broadcast({ type: 'run', run });
        break;
      }
      case 'run_log': {
        const teamId = String(m.teamId);
        const service = String(m.service);
        if (getTeam(teamId)) ws.send(JSON.stringify({ type: 'run_log', teamId, service, lines: runLog(teamId, service) }));
        break;
      }
      case 'add_task': {
        const team = getTeam(String(m.teamId));
        const title = String(m.title ?? '').trim().slice(0, 120);
        const detail = String(m.detail ?? '').trim().slice(0, 8000);
        const boss = team && orchestratorOf(team.id);
        if (!team || !title || !boss) break;
        // The orchestrator owns the card until they hand parts of it to teammates.
        const task = createTask({ teamId: team.id, kind: 'task', title, detail: detail || title, assigneeId: boss.id, createdBy: 'owner' });
        triageTask(task);
        break;
      }
      // ---------- the team safes (owner only; values go to this tab, never broadcast) ----------
      case 'vault_open':
      case 'vault_reveal':
      case 'vault_export':
      case 'vault_save_json':
      case 'vault_set':
      case 'vault_delete': {
        const teamId = String(m.teamId);
        const reply = (o: object) => ws.send(JSON.stringify({ teamId, ...o }));
        if (!getTeam(teamId)) break;
        try {
          const env = String(m.env ?? '');
          const key = String(m.key ?? '');
          if (m.type === 'vault_reveal') {
            reply({ type: 'vault_value', env, key, value: readValue(teamId, env, key) ?? '' });
            break;
          }
          if (m.type === 'vault_export') {
            reply({ type: 'vault_json', json: JSON.stringify(exportJson(teamId), null, 2) });
            break;
          }
          if (m.type === 'vault_save_json') {
            let parsed: unknown;
            try {
              parsed = JSON.parse(String(m.json ?? ''));
            } catch {
              throw new Error("That isn't valid JSON. Check for missing quotes or commas.");
            }
            importJson(teamId, parsed, 'you');
          } else if (m.type === 'vault_set') {
            const err = checkName(env, key);
            if (err) throw new Error(err);
            setValue(teamId, env, key, String(m.value ?? ''), 'you');
          } else if (m.type === 'vault_delete') {
            deleteKey(teamId, env, key);
          }
          if (m.type !== 'vault_open') {
            scrubHistory(teamId);
            broadcast({ type: 'vault_changed', teamId });
          }
          reply({ type: 'vault', envs: listKeys(teamId) });
        } catch (e) {
          reply({ type: 'vault_error', error: e instanceof Error ? e.message : String(e) });
        }
        break;
      }
      case 'task_action': {
        const t = tasks().find((x) => x.id === String(m.taskId));
        if (!t || t.status !== 'blocked') break;
        // Parts of a split card go with it.
        for (const id of [t.id, ...tasks().filter((x) => x.parentId === t.id).map((x) => x.id)]) {
          removeTask(id);
          broadcast({ type: 'task_removed', taskId: id });
        }
        const a = getAgent(t.assigneeId);
        if (m.action === 'retry' && a?.isOrchestrator && !t.parentId) {
          // A board task goes back to the orchestrator to pick who does it.
          triageTask(createTask({ teamId: t.teamId, kind: 'task', title: t.title, detail: t.detail, assigneeId: a.id, createdBy: 'owner' }));
        } else if (m.action === 'retry' && a) {
          const card = createTask({ teamId: t.teamId, kind: t.kind, title: t.title, detail: t.detail, assigneeId: a.id, createdBy: 'owner' });
          send(a.id, t.detail, { kind: 'user' }, card).catch(() => {});
        }
        break;
      }
      case 'set_skills': {
        const a = getAgent(String(m.agentId));
        if (!a || a.isOrchestrator || !Array.isArray(m.skills)) break;
        const updated = updateAgent(a.id, { skills: resolveSkills(m.skills.map(String)).ids });
        if (updated) broadcast({ type: 'agent', agent: updated });
        break;
      }
      case 'remove_vision': {
        const v = visions().find((x) => x.id === String(m.visionId));
        if (!v) break;
        removeVision(v.id);
        broadcast({ type: 'vision_removed', visionId: v.id, teamId: v.teamId });
        break;
      }
      case 'set_model': {
        // Takes effect from the agent's next turn; the session carries over.
        if (!(String(m.model) in MODELS)) break;
        const updated = updateAgent(String(m.agentId), { model: String(m.model) as ModelKey });
        if (updated) broadcast({ type: 'agent', agent: updated });
        break;
      }
      case 'set_effort': {
        // From the agent's next turn. Anything but a known level means the model's default.
        const a = getAgent(String(m.agentId));
        if (!a) break;
        const effortChoice = EFFORTS.includes(m.effort) ? (m.effort as Effort) : undefined;
        // What the last turn ran at no longer says what the next one will.
        const updated = updateAgent(a.id, { effortChoice, effort: undefined });
        if (updated) broadcast({ type: 'agent', agent: updated });
        break;
      }
      case 'dismiss': {
        const a = getAgent(String(m.agentId));
        if (a && !a.isOrchestrator) {
          stop(a.id);
          removeAgent(a.id);
          broadcast({ type: 'removed', agentId: a.id });
        }
        break;
      }
    }
  });
});

// ---------- site previews ----------

const PREVIEW_TYPES: Record<string, string> = {
  ...TYPES,
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mjs': 'text/javascript; charset=utf-8',
};

const preview = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  let file = join(PROJECTS_DIR, normalize(decodeURIComponent(url.pathname)));
  if (!file.startsWith(PROJECTS_DIR + sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': PREVIEW_TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<div style="font:16px/1.5 system-ui;padding:2em;max-width:60ch">
      <p><b>There's no index.html here.</b></p>
      <p>If this project runs its own server, type its address in the bar above, for example
      <code>localhost:8000</code> for <code>php artisan serve</code> or <code>localhost:5173</code> for <code>npm run dev</code>.
      The office remembers it for this team.</p></div>`);
  }
});
preview.listen(PREVIEW_PORT, HOST);

http.listen(PORT, HOST, () => {
  console.log(`Agent Office running at http://localhost:${PORT}`);
});
