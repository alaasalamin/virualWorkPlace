// The VPS security duel: the button on each building, the score under each corner desk, and the dialog
// where the owner hires the attacker and the defender, starts rounds and reads the findings.

import { portraitSVG } from './characters.js';

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const POINTS = { critical: 8, high: 5, medium: 3, low: 1 };
const ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const STATUS = { open: 'Open', fixed: 'Fixed, waiting for retest', verified: 'Fixed and verified' };

let ctx = { send: () => {}, getTeam: () => undefined, getDuo: () => ({}), isBusy: () => false, onChat: () => {} };
let open = null; // team id while the dialog is showing
let editing = false; // the owner asked to change the server details of a team that already has its duo

function phaseText(sec, red, blue) {
  if (sec.phase === 'attack') return `Round ${sec.round}: ${red?.name ?? 'the attacker'} is attacking`;
  if (sec.phase === 'defend') return `Round ${sec.round}: ${blue?.name ?? 'the defender'} is fixing and hardening`;
  if (sec.phase === 'retest') return `Round ${sec.round}: ${red?.name ?? 'the attacker'} is retesting the fixes`;
  return sec.round ? `Round ${sec.round} is over` : 'No round played yet';
}

// The button above the building and the score plates under the two corner desks.
export function renderArena(room, team) {
  const { red, blue } = ctx.getDuo(team.id);
  const sec = team.security;
  const btn = room.querySelector('.sec-btn');
  const on = !!sec && (!!red || !!blue);
  room.classList.toggle('has-sec', on);
  room.dataset.phase = (on && sec.phase) || '';
  btn.textContent = !on ? 'Hire VPS security' : sec.phase ? `Security: round ${sec.round}` : 'VPS security';
  for (const [side, who] of [['red', red], ['blue', blue]]) {
    const plate = room.querySelector(`.sec-corner.sec-${side} .sec-plate`);
    plate.hidden = !on || !who;
    if (plate.hidden) continue;
    const pts = sec.score[side];
    const ahead = pts > sec.score[side === 'red' ? 'blue' : 'red'];
    plate.classList.toggle('ahead', ahead);
    plate.innerHTML = `<b>${pts}</b><span>${pts === 1 ? 'point' : 'points'}${ahead ? ' · ahead' : ''}</span>`;
    plate.setAttribute('aria-label', `${who.name}: ${pts} points. Open the security scoreboard`);
  }
}

function findingRow(f) {
  return `<details class="sec-finding" data-status="${f.status}">
      <summary>
        <span class="sev sev-${f.severity}">${esc(f.severity)}</span>
        <b>${esc(f.title)}</b>
        <span class="sec-state">${esc(STATUS[f.status])}</span>
        <span class="sec-pts">${POINTS[f.severity]} pts</span>
      </summary>
      <pre>${esc(f.detail)}</pre>
      ${f.fix ? `<p class="sec-fix"><b>Fix</b></p><pre>${esc(f.fix)}</pre>` : ''}
    </details>`;
}

function render() {
  const team = ctx.getTeam(open);
  if (!team) return $('sec-dialog').close();
  const sec = team.security;
  const { red, blue } = ctx.getDuo(team.id);
  const both = !!red && !!blue;
  $('sec-title').textContent = `VPS security · ${team.name}`;

  // Setup: shown until both are hired, and again when the owner wants to change the server.
  const setup = !sec || !both || editing;
  $('sec-setup').hidden = !setup;
  $('sec-arena').hidden = !sec || !both;
  if (setup && !$('sec-setup').dataset.for) {
    const f = $('sec-setup');
    f.dataset.for = team.id;
    f.host.value = sec?.host ?? '';
    f.ssh.value = sec?.ssh ?? '';
    f.notes.value = sec?.notes ?? '';
    f.authorised.checked = false;
    $('sec-error').hidden = true;
    $('sec-hire').textContent = both ? 'Save' : red || blue ? 'Hire the missing one' : 'Hire the attacker and the defender';
    $('sec-hire').disabled = false;
  }

  if (sec && both) {
    $('sec-vs').innerHTML = `
      <button class="sec-side red" data-chat="${red.id}" title="Open ${esc(red.name)}'s chat">${portraitSVG(red.name, false, 'red')}
        <span><b>${esc(red.name)}</b><small>Attacker</small></span><strong>${sec.score.red}</strong></button>
      <span class="sec-mid"><b>VS</b><small>${esc(sec.host)}</small></span>
      <button class="sec-side blue" data-chat="${blue.id}" title="Open ${esc(blue.name)}'s chat"><strong>${sec.score.blue}</strong>
        <span><b>${esc(blue.name)}</b><small>Defender</small></span>${portraitSVG(blue.name, false, 'blue')}</button>`;
    $('sec-phase').textContent = phaseText(sec, red, blue);
    const busy = !!sec.phase || ctx.isBusy(red.id) || ctx.isBusy(blue.id);
    $('sec-round').disabled = busy;
    $('sec-round').textContent = sec.phase ? 'Round in progress…' : `Start round ${sec.round + 1}`;
    $('sec-round-note').textContent = sec.phase
      ? 'Stop a round from the chat of whoever is working.'
      : `${red.name} attacks ${sec.host}, ${blue.name} fixes and hardens, then ${red.name} retests the fixes.`;
  }

  const findings = [...(sec?.findings ?? [])].sort((a, b) => (a.status === 'verified') - (b.status === 'verified') || ORDER[a.severity] - ORDER[b.severity] || b.createdAt - a.createdAt);
  const openCount = findings.filter((f) => f.status !== 'verified').length;
  $('sec-findings-head').hidden = !sec;
  $('sec-findings-head').textContent = findings.length ? `Findings: ${openCount} open, ${findings.length - openCount} closed` : 'Findings';
  // Keep the rows the owner has opened as they are while the list refreshes.
  const wasOpen = new Set([...$('sec-findings').querySelectorAll('details[open]')].map((d) => d.dataset.id));
  $('sec-findings').innerHTML = findings.length
    ? findings.map(findingRow).join('')
    : sec ? '<p class="hint">Nothing found yet. Start a round.</p>' : '';
  [...$('sec-findings').children].forEach((el, i) => {
    if (!findings[i]) return;
    el.dataset.id = findings[i].id;
    if (wasOpen.has(findings[i].id)) el.open = true;
  });
  const hard = sec?.hardening ?? [];
  $('sec-hardening').hidden = !hard.length;
  $('sec-hardening').innerHTML = hard.length
    ? `<summary>Hardening by the defender: ${hard.length}</summary>${hard.map((h) => `<p><b>${esc(h.title)}</b></p><pre>${esc(h.detail)}</pre>`).join('')}`
    : '';
  $('sec-foot').hidden = !(red || blue);
}

export function openSecurity(teamId) {
  open = teamId;
  editing = false;
  delete $('sec-setup').dataset.for;
  render();
  if (!$('sec-dialog').open) $('sec-dialog').showModal();
}

export function refreshSecurity(teamId) {
  if (open === teamId && $('sec-dialog').open) render();
}

export function onSecurityEvent(e) {
  if (e.teamId !== open) return;
  if (e.type === 'security_error') {
    $('sec-error').textContent = e.error;
    $('sec-error').hidden = false;
    $('sec-setup').hidden = false;
    $('sec-hire').disabled = false;
    $('sec-error').scrollIntoView({ block: 'nearest' });
  } else if (e.type === 'security_ok') {
    editing = false;
    delete $('sec-setup').dataset.for;
    render();
  }
}

export function initSecurity(c) {
  ctx = { ...ctx, ...c };
  $('sec-close').addEventListener('click', () => $('sec-dialog').close());
  $('sec-dialog').addEventListener('close', () => (open = null));
  $('sec-setup').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    $('sec-error').hidden = true;
    $('sec-hire').disabled = true;
    ctx.send({ type: 'hire_security', teamId: open, host: f.host.value, ssh: f.ssh.value, notes: f.notes.value, authorised: f.authorised.checked });
  });
  $('sec-round').addEventListener('click', () => {
    $('sec-round').disabled = true;
    ctx.send({ type: 'security_round', teamId: open });
  });
  $('sec-edit').addEventListener('click', () => {
    editing = !editing;
    delete $('sec-setup').dataset.for;
    render();
  });
  $('sec-vs').addEventListener('click', (e) => {
    const id = e.target.closest('[data-chat]')?.dataset.chat;
    if (!id) return;
    $('sec-dialog').close();
    ctx.onChat(id);
  });
  // Two clicks to let the duo go.
  let armed;
  const fire = $('sec-fire');
  const disarm = () => {
    armed = undefined;
    fire.textContent = 'Let both go';
  };
  fire.addEventListener('click', () => {
    if (!armed) {
      fire.textContent = 'Click again to let both go';
      armed = setTimeout(disarm, 4000);
      return;
    }
    clearTimeout(armed);
    disarm();
    ctx.send({ type: 'fire_security', teamId: open });
  });
}
