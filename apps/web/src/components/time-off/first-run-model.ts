// Time off (ticket #1583) — the first-run setup as plain functions: what the four steps collect, and the writes they become.
// Nothing is saved until the last step: every Time off route refuses while the feature is off, so the answers are held and
// written in one go after it is turned on.
import type { TimeOffCountry } from '@storyos/schemas';

export interface FirstRun {
  allowance: number;
  carryOver: boolean;
  country: TimeOffCountry | null;
  approvals: boolean;
  /** Everyone's approver (a member or admin). Only used when approvals are on. */
  approverId: string | null;
}

export const FIRST_RUN_DEFAULT: FirstRun = { allowance: 24, carryOver: true, country: null, approvals: false, approverId: null };

export const allowanceValid = (n: number) => Number.isFinite(n) && n >= 0 && n <= 366 && Number.isInteger(n * 2);

/** The one line a finished step leaves behind, as in the prototype ("24 days, carry over on"). */
export function stepSummary(i: number, d: FirstRun, countryName: (c: TimeOffCountry) => string, approverName: string | null): string {
  if (i === 0) return `${d.allowance} days, carry over ${d.carryOver ? 'on' : 'off'}`;
  if (i === 1) return d.country ? countryName(d.country) : 'No public holidays';
  return d.approvals ? (approverName ? `Yes, ${approverName} approves` : 'Yes, no approver picked yet') : 'No approval';
}

export interface Plan {
  workspace: { time_off: true; time_off_approvals: boolean };
  terms: { country: TimeOffCountry | null; allowance_days: number; carry_over: boolean };
  /** People who get the chosen approver: everyone but the approver (nobody approves their own). */
  approverFor: string[];
}

export function planOf(d: FirstRun, everyone: string[]): Plan {
  return {
    workspace: { time_off: true, time_off_approvals: d.approvals },
    terms: { country: d.country, allowance_days: d.allowance, carry_over: d.carryOver },
    approverFor: d.approvals && d.approverId ? everyone.filter((id) => id !== d.approverId) : [],
  };
}
