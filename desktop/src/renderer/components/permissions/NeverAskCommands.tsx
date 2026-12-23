import { FoldRow } from '../ui/FoldRow';
import { SectionLabel } from '../ui';
import { READONLY_COMMAND_GROUPS } from '../../../shared/safe-readonly-commands';

// The built-in look-only commands that run without a card in Ask first and Auto edit. Not a
// control; a closed fold. The list is the one the engine decides with. `agySetUp` adds the
// Antigravity sentence.
export function NeverAskCommands({ agySetUp = false }: { agySetUp?: boolean } = {}) {
  return (
    <div>
      <SectionLabel className="mb-2">Commands that never ask</SectionLabel>
      <FoldRow
        title="Look-only commands"
        // Antigravity decides for itself; this list does not apply there.
        description={`Used in Ask first and Auto edit. Checking things never interrupts you.${agySetUp ? " Antigravity chats ask by Antigravity's own rules." : ''}`}
      >
        <div className="space-y-2.5">
          <p className="text-2xs text-fg-2 leading-relaxed">
            These only look; they never change, delete, send or run anything else. If a command is not on this list, or is used in any other way, you are asked. Looking at passwords, keys or saved logins always asks.
          </p>
          {READONLY_COMMAND_GROUPS.map((g) => (
            <div key={g.title}>
              <p className="text-2xs font-medium text-fg">{g.title}</p>
              <p className="text-2xs text-fg-2 leading-relaxed font-mono break-words">{g.commands.join(', ')}</p>
              {g.note && <p className="text-3xs text-fg-muted leading-relaxed">{g.note}</p>}
            </div>
          ))}
        </div>
      </FoldRow>
    </div>
  );
}
