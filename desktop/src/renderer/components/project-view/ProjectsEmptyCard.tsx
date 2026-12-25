// Shown when there are NO projects at all, instead of the hero and tabs (three "0" tabs read as
// broken): says what a project is and offers one action. An in-flow card, not .layer-surface,
// whose popup shadow would read as an overlay.
import { Button } from '../ui';
import { deviceNoun } from '../../platform';

interface ProjectsEmptyCardProps {
    /** Opens AddProjectModal. */
  onAdd: () => void;
}

export function ProjectsEmptyCard({ onAdd }: ProjectsEmptyCardProps) {
  return (
    <div className="flex-1 flex items-center justify-center px-4 py-8 min-h-0">
      <div
        className="w-full max-w-[34rem] bg-panel border border-edge rounded-lg p-5 sm:p-6 flex flex-col gap-3 text-left"
        // The first-run tour rings this card when there is no project yet.
        data-guide-anchor="projects-empty"
      >
        <h3 className="text-base font-semibold text-fg leading-snug">Projects keep your work together</h3>
        {/* "Files", never "artifacts". */}
        <p className="text-sm text-fg-2 leading-relaxed">
          A project is a folder on your {deviceNoun()} that you work in often: a class, a client,
          a hobby. The assistant remembers what you told it there, keeps those conversations
          together, and lists the files it made.
        </p>
        <p className="text-sm text-fg-2 leading-relaxed">
          Pick the folder you use most to start.
        </p>
        {/* The one primary button on this screen. */}
        <Button variant="primary" onClick={onAdd} data-guide-anchor="add-project" className="w-full">
          Add a project
        </Button>
      </div>
    </div>
  );
}
