import type { Goal } from './goal-loop-core.js';
import { outcomeClaimAdmissible, outcomeClaimLimit, type OutcomeClaim } from './durable-solution.js';

export interface SubmissionIssue { field: string; expected: string; reason: string }
export interface SubmissionRecovery {
  goalId: string;
  revision: number;
  issues: SubmissionIssue[];
  attempts: number;
}

export function outcomeIssues(claims: OutcomeClaim[] = []): SubmissionIssue[] {
  return claims.flatMap((claim, index) => {
    if (outcomeClaimAdmissible(claim)) return [];
    const path = `outcomeClaims[${index}]`;
    const issues: SubmissionIssue[] = [];
    if (!claim.evidence.trim()) issues.push({ field: `${path}.evidence`, expected: 'nonempty target, revision and observation', reason: 'Missing evidence' });
    if (!outcomeClaimAdmissible({ ...claim, evidence: 'present' })) issues.push({
      field: `${path}.kind`, expected: claim.required === 'executed' ? 'behavioral-check' : 'runtime-observation or behavioral-check',
      reason: `${claim.kind} for ${claim.required}: ${outcomeClaimLimit(claim, claim.required)}`,
    });
    return issues;
  });
}

export function currentRecovery(goal: Goal) {
  const saved = goal.submissionRecovery;
  return saved?.goalId === goal.id && saved.revision === (goal.revision ?? 0) ? saved : undefined;
}

// Evidence prose and array positions can change without correcting the mismatch.
function signature(issues: SubmissionIssue[]) {
  return JSON.stringify(issues.map(i => [i.field.replace(/\[\d+\]/g, '[]'), i.expected]).sort());
}
export function nextRecovery(goal: Goal, issues: SubmissionIssue[]): SubmissionRecovery {
  const prior = currentRecovery(goal);
  return { goalId: goal.id, revision: goal.revision ?? 0, issues,
    attempts: prior && signature(prior.issues) === signature(issues) ? prior.attempts + 1 : 1 };
}

export function guidance(saved: SubmissionRecovery): string {
  return [
    `Completion claim refused locally${saved.attempts > 1 ? ` (repeated ×${saved.attempts})` : ''}. No audit was dispatched. This is not an audit verdict.`,
    ...saved.issues.map(i => `${i.field}: expected ${i.expected}. ${i.reason}`),
    'Repair complete_goal and resubmit under the same contract. Reuse current valid evidence; do not repeat unchanged checks. Only classify a behavioral check if it actually tested behavior. Obtain missing proof; never upgrade weak evidence by relabeling it. Do not pause or amend scope for this refusal.',
  ].join('\n');
}
export function recoveryLines(goal: Goal): string[] {
  const saved = currentRecovery(goal);
  return goal.status === 'active' && saved ? [guidance(saved)] : [];
}
