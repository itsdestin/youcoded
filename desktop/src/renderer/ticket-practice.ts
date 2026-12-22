// Practice-app switches for the ticket screen. All return the shipped value outside the workbench (`isWorkbenchMode` folds
// to false in real builds).
import { isWorkbenchMode } from './workbench-mode';
import type { ReportContext } from './components/development/BugReportPopup';

const param = (k: string) => (isWorkbenchMode() ? new URLSearchParams(location.search).get(k) : null);

/** `?reportFrom=error` opens the ticket as an error's "Report bug" does, to photograph that state. */
export function workbenchReportContext(): ReportContext | null {
  return param('reportFrom') === 'error'
    ? { surface: 'Office', error: 'Could not save "Budget.xlsx": the file is open in another program (EBUSY).' }
    : null;
}
