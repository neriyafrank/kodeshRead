/**
 * In-session return stack of the Reader (model: shared/readerReturn.js): "פתח בספר" pushes the spot it leaves;
 * Android Back / the "חזרה" pill pop it. Not persisted.
 */
import { create } from 'zustand';

import { pushReturn, returnPlan, type ReturnEntry } from '../../shared/readerReturn';
import { useTabs } from './tabsStore';

interface ReturnState {
  stack: ReturnEntry[];
  push: (from: ReturnEntry, to: { bookId: number; line: number }) => void;
  clear: () => void;
}

export const useReaderReturns = create<ReturnState>()((set) => ({
  stack: [],
  push: (from, to) => set((s) => {
    const stack = pushReturn(s.stack, from, to);
    return stack === s.stack ? s : { stack };
  }),
  clear: () => set((s) => (s.stack.length ? { stack: [] } : s)),
}));

/** Returns to the latest origin tab / line. false when there is none (the caller lets Back do what it did before). */
export function returnToPreviousSource(): boolean {
  const tabs = useTabs.getState();
  const plan = returnPlan(useReaderReturns.getState().stack, tabs);
  if (!plan) {
    useReaderReturns.getState().clear();
    return false;
  }
  useReaderReturns.setState({ stack: plan.rest });
  tabs.activate(plan.tabId);
  if (plan.action === 'jump') tabs.requestJump(plan.tabId, plan.line, false);
  return true;
}
