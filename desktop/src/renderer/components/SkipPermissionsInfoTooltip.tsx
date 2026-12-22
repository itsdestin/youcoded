import { AnchorTip } from './ui';

// Plain-language explanation of Claude Code's permissions for the "Skip permissions" toggle. A
// named component so its two call sites share one copy of this safety text. Hover trigger: the
// panel is pointer-events-none, so it can't swallow a click on the toggle.
export function SkipPermissionsInfoTooltip() {
  return (
    <AnchorTip
      label="About skip permissions"
      trigger="hover"
      placement="top"
      widthClass="w-80"
      className="ml-1"
    >
      <p className="text-xs font-semibold text-fg mb-1.5">Normally, your assistant asks first</p>
      <p>
        Before Claude does anything that could change your device — like editing a file, running a command, or going online — a little box pops up asking you to approve it. Reading files in your project is safe and doesn't need approval.
      </p>

      <p className="text-xs font-semibold text-fg mt-2.5 mb-1.5">What this toggle does</p>
      <p>
        Flipping it on tells Claude to stop asking. It will edit files, run commands, and use the internet on its own, without checking with you first.
      </p>

      {/* State only what Claude Code really still stops under --dangerously-skip-permissions
          (a delete aimed at the project or a system folder). Never advertise a safety net
          that isn't there. */}
      <p className="text-xs font-semibold text-fg mt-2.5 mb-1.5">What still gets stopped</p>
      <p>
        Almost nothing. The only refusal we have measured is a command that would delete your whole project folder or a system folder. Everything else we tested went through without asking — reading private files, changing files outside your project, and editing your project's saved history or your assistant's own settings.
      </p>

      {/* Heading in text colour: no red titles. */}
      <p className="text-xs font-semibold text-fg mt-2.5 mb-1.5">What could go wrong</p>
      <div className="space-y-1">
        <div className="flex items-start gap-1.5">
          <span className="shrink-0 mt-px">·</span>
          <span>Your assistant can make mistakes, just like anyone. Normally the approval box gives you a chance to catch one. Without it, a wrong command could delete or overwrite your work before you see it happen.</span>
        </div>
        <div className="flex items-start gap-1.5">
          <span className="shrink-0 mt-px">·</span>
          <span>Your assistant reads a lot of outside stuff — websites, documents, the output of commands. Sometimes that content contains sneaky instructions trying to trick it into doing something you didn't ask for. The approval box is what normally stops that.</span>
        </div>
        <div className="flex items-start gap-1.5">
          <span className="shrink-0 mt-px">·</span>
          <span>Safest to use this only in a test folder or a project you wouldn't mind redoing — somewhere a mistake can't hurt anything important.</span>
        </div>
      </div>
    </AnchorTip>
  );
}
