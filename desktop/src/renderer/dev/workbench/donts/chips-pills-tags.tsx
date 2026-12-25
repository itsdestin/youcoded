/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Chips, pills and tags in a row
 * @picture dont/chips-pills-tags
 * @mistake The filters are shorter than the search box, with no room above and below their words.
 * @said “the chips at the tope (work/idea) are a bit off. the top/bottom margins are too tight around the text.” (gt-r2#C-5a)
 * @copy template/chips-pills-tags
 */
import { SearchFilterPill } from '../../../components/ui';

export function DontSearchWithFilters() {
  return (
    <div className="flex items-center gap-2">
      <SearchFilterPill value="" onChange={() => {}} placeholder="Search projects…" inputAriaLabel="Search projects" className="flex-1" />
      {['Work', 'School', 'Home'].map((f, i) => (
        <button key={f} type="button" className={`rounded-control px-2 text-sm leading-none ${i === 0 ? 'bg-accent text-on-accent' : 'bg-inset text-fg-2 border border-edge'}`}>{f}</button>
      ))}
    </div>
  );
}
