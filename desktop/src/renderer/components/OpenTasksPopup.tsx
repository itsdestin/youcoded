import { useState } from 'react';
import { memoWhileClosed } from './memo-while-closed';
import type { TaskState } from '../state/task-state';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Dialog, FoldRow, Pill, SectionLabel, SettingRow } from './ui';

// The Open tasks popup (from OpenTasksChip): this session's to-do list (state/task-state.ts).
// Built from shared pieces: narrow panel, labelled cards, one box per task, the shared fold; only
// the running task carries a "Working" pill.

interface Props {
  open: boolean;
  tasks: TaskState[];                      // pre-sorted by orderIndex ascending
  onClose: () => void;
  onMarkInactive: (taskId: string) => void;
  onUnhide: (taskId: string) => void;
}

type Group = 'in_progress' | 'pending' | 'completed' | 'inactive';

function groupOf(t: TaskState): Group {
  if (t.markedInactive) return 'inactive';
  if (t.status === 'in_progress') return 'in_progress';
  if (t.status === 'completed' || t.status === 'deleted') return 'completed';
  return 'pending';
}

/** The "-ing" words while running, else the name. */
function taskTitle(t: TaskState, group: Group): string {
  return (group === 'in_progress' && t.activeForm) ? t.activeForm : (t.subject ?? 'Untitled task');
}

/** The running task's words with its status pill. */
function RunningTitle({ title }: { title: string }) {
  return (
    <span className="flex items-baseline gap-1.5">
      <span>{title}</span>
      {/* Pill centred on the title's first line. */}
      <span className="self-start flex items-center h-4 shrink-0"><Pill tone="ok" dot>Working</Pill></span>
    </span>
  );
}

/** One open task: its own box with the shared setting row. */
function OpenRow({ t, group, onMarkInactive }: { t: TaskState; group: Group; onMarkInactive: (id: string) => void }) {
  const title = taskTitle(t, group);
  return (
    <li className={`${CARD_LEVEL_2} px-3 py-1`}>
      <SettingRow
        header
        variant="item"
        title={group === 'in_progress' ? <RunningTitle title={title} /> : title}
        // Two lines at most.
        description={t.description ? <span className="line-clamp-2">{t.description}</span> : undefined}
        control={(
          <Button variant="secondary" size="sm" onClick={() => onMarkInactive(t.id)} aria-label={`Mark "${title}" inactive`}>
            Mark inactive
          </Button>
        )}
      />
    </li>
  );
}

/** A task inside a fold: a plain row in the shared box. Hidden ones keep Unhide. */
function FoldedRow({ t, onUnhide }: { t: TaskState; onUnhide?: (id: string) => void }) {
  const title = taskTitle(t, groupOf(t));
  return (
    <li>
      <SettingRow
        header
        variant="item"
        title={title}
        control={onUnhide ? (
          <Button variant="secondary" size="sm" onClick={() => onUnhide(t.id)} aria-label={`Unhide "${title}"`}>
            Unhide
          </Button>
        ) : undefined}
      />
    </li>
  );
}

const countWords = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'}`;

function OpenTasksPopup({ open, tasks, onClose, onMarkInactive, onUnhide }: Props) {
  // No useEscClose: the Dialog takes Escape.

  // Initial open state from the first render only, so it never fights the user.
  const initialCompleted = tasks.filter(t => groupOf(t) === 'completed');
  const initialInactive = tasks.filter(t => groupOf(t) === 'inactive');
  const [completedOpen, setCompletedOpen] = useState(() => initialCompleted.length > 0 && initialCompleted.length <= 5);
  const [inactiveOpen, setInactiveOpen] = useState(() => initialInactive.length > 0 && initialInactive.length <= 5);

  if (!open) return null;

  // Running first, then waiting, each in Claude's order.
  const openTasks = [
    ...tasks.filter(t => groupOf(t) === 'in_progress'),
    ...tasks.filter(t => groupOf(t) === 'pending'),
  ];
  const completed = tasks.filter(t => groupOf(t) === 'completed');
  const inactive = tasks.filter(t => groupOf(t) === 'inactive');

  return (
    <Dialog screen="chat/open-tasks" open onClose={onClose} title="Open tasks" size="panel">
      {/* One "To do" group: the Working pill already marks the running task. */}
      <section>
        <SectionLabel className="mb-2">To do</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3`}>
          {openTasks.length === 0 ? (
            <p className="text-sm text-fg-muted">No open tasks.</p>
          ) : (
            <ul className="flex flex-col gap-2" aria-label="Open tasks">
              {openTasks.map(t => (
                <OpenRow key={t.id} t={t} group={groupOf(t)} onMarkInactive={onMarkInactive} />
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Shared folds in a labelled card; the count stays in the hint. */}
      {(completed.length > 0 || inactive.length > 0) && (
        <section>
          <SectionLabel className="mb-2">Other tasks</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
            {completed.length > 0 && (
              <FoldRow title="Completed" description={countWords(completed.length)}
                open={completedOpen} onToggle={setCompletedOpen}>
                <ul className="flex flex-col">
                  {completed.map(t => <FoldedRow key={t.id} t={t} />)}
                </ul>
              </FoldRow>
            )}
            {inactive.length > 0 && (
              <FoldRow title="Marked inactive" description={countWords(inactive.length)}
                open={inactiveOpen} onToggle={setInactiveOpen}>
                <ul className="flex flex-col">
                  {inactive.map(t => <FoldedRow key={t.id} t={t} onUnhide={onUnhide} />)}
                </ul>
              </FoldRow>
            )}
          </div>
        </section>
      )}
    </Dialog>
  );
}

// Always mounted, so memoWhileClosed skips re-renders while closed.
export default memoWhileClosed(OpenTasksPopup);
