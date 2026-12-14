import { randomUUID } from 'node:crypto';

export type Approval = {
  id: string;
  kind: 'hire' | 'tool' | 'skills' | 'vault';
  agentId: string;
  title: string;
  detail: string;
  // For hires: the proposed agent, so the UI can preview the character.
  data?: Record<string, unknown>;
  toolName?: string;
  createdAt: number;
};

// always: remember this for the agent; with team, for everyone on the agent's team.
export type Decision = { approved: boolean; always?: boolean; team?: boolean; note?: string };

type Pending = { approval: Approval; resolve: (d: Decision) => void };

const pending = new Map<string, Pending>();
let onChange: (event: { type: 'approval'; approval: Approval } | { type: 'approval_resolved'; id: string }) => void =
  () => {};

export function onApprovalChange(fn: typeof onChange) {
  onChange = fn;
}

export const pendingApprovals = () => [...pending.values()].map((p) => p.approval);

export function requestApproval(a: Omit<Approval, 'id' | 'createdAt'>, signal?: AbortSignal): Promise<Decision> {
  const approval: Approval = { ...a, id: randomUUID(), createdAt: Date.now() };
  return new Promise((resolve) => {
    const finish = (d: Decision) => {
      if (!pending.delete(approval.id)) return;
      onChange({ type: 'approval_resolved', id: approval.id });
      resolve(d);
    };
    pending.set(approval.id, { approval, resolve: finish });
    signal?.addEventListener('abort', () => finish({ approved: false, note: 'Cancelled.' }), { once: true });
    onChange({ type: 'approval', approval });
  });
}

// Says yes to the tool requests an agent already has waiting, once the owner lets it work without asking.
export function approveWaiting(agentId: string) {
  for (const p of [...pending.values()]) {
    if (p.approval.kind === 'tool' && p.approval.agentId === agentId && !p.approval.data?.risky) p.resolve({ approved: true });
  }
}

// Withdraws everything these agents are waiting on, e.g. when their office is switched off.
export function cancelApprovals(agentIds: string[], note: string) {
  for (const p of [...pending.values()]) {
    if (agentIds.includes(p.approval.agentId)) p.resolve({ approved: false, note });
  }
}

export function decide(id: string, d: Decision) {
  pending.get(id)?.resolve(d);
}
