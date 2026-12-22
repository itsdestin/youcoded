import { CARD_LEVEL_1, SectionLabel, Tooltip } from './ui';
/**
 * The "What is this?" explainer payload, rendered as a Dialog body; the host passes `title`
 * and `onBack` to its own Dialog. Plain language: this doubles as in-app help.
 */


export interface ExplainerBullet {
  term?: string;
  text: string;
}

export interface ExplainerSection {
  heading: string;
  paragraphs?: string[];
  bullets?: ExplainerBullet[];
  link?: React.ReactNode;
}

interface Props {
  intro: string;
  sections: ExplainerSection[];
}

export default function SettingsExplainer({ intro, sections }: Props) {
  // Each section is a label over one card, the opening summary labelled "Overview".
  return (
    <>
      <SectionLabel className="mb-2">Overview</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3`}>
        <p className="text-xs text-fg-2 leading-relaxed">{intro}</p>
      </div>

      {sections.map((section, i) => (
        <section key={i}>
          {/* h3 under the dialog's h2 title. */}
          <SectionLabel className="mb-2">
            {section.heading}
          </SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3`}>
            {section.paragraphs?.map((p, j) => (
              <p key={j} className="text-xs text-fg-2 leading-relaxed mb-2 last:mb-0">{p}</p>
            ))}
            {section.link && <p className="text-xs leading-relaxed">{section.link}</p>}
            {section.bullets && (
              <ul className={`space-y-1.5 ${section.paragraphs?.length ? 'mt-2' : ''}`}>
                {section.bullets.map((b, j) => (
                  <li key={j} className="text-xs text-fg-2 leading-relaxed pl-3 relative before:content-['•'] before:absolute before:left-0 before:text-fg-faint">
                    {b.term && <span className="font-semibold text-fg">{b.term}</span>}
                    {b.term && ' — '}
                    {b.text}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      ))}
    </>
  );
}

export function InfoIconButton({ onClick }: { onClick: () => void }) {
  return (
    <Tooltip text="What is this?">
    <button
      onClick={onClick}
      className="text-fg-muted hover:text-fg-2 leading-none w-6 h-6 flex items-center justify-center rounded-sm hover:bg-inset"
      aria-label="What is this?"
    >
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <circle cx="12" cy="12" r="9" />
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 11v5" />
        <circle cx="12" cy="8" r="0.5" fill="currentColor" />
      </svg>
    </button>
    </Tooltip>
  );
}
