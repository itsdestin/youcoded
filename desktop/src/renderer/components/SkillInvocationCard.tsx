import { NoteIcon } from './Icons';
import { FilepathToken } from './FilepathToken';
import { Tooltip } from './ui';

/**
 * A user-invoked /skill in the timeline: shows what the user did, not the whole SKILL.md. A right-aligned bubble;
 * `in-view` + `bg-inset` opts into wallpaper glass (the theme engine targets `.in-view .bg-inset`). The skill
 * name links to its SKILL.md.
 */
export default function SkillInvocationCard({
  skillId, displayName, args, skillPath, sessionId,
}: {
  skillId: string;
  displayName: string;
  args?: string;
  skillPath?: string;
  sessionId: string;
}) {
  // Strip the plugin namespace.
  const bare = skillId.includes(':') ? skillId.split(':').slice(-1)[0] : skillId;

  return (
    <div className="flex justify-end px-4 py-1.5 in-view">
      <div className="max-w-[80%] bg-inset rounded-2xl rounded-br-sm px-4 py-2.5">
        <div className="flex items-center gap-2">
          <NoteIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
          <Tooltip text={displayName}>
            <span className="text-sm text-fg-2">
              Invoked skill:{' '}
              {skillPath
                ? <FilepathToken path={skillPath} sessionId={sessionId} variant="inline" label={bare} />
                : bare}
            </span>
          </Tooltip>
        </div>
        {args && (
          <div className="mt-1 text-xs text-fg-dim break-words whitespace-pre-wrap">{args}</div>
        )}
      </div>
    </div>
  );
}
