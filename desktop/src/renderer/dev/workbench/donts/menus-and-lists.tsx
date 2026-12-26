/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Menus and pick lists
 * @picture dont/menus-and-lists
 * @mistake The add row looks like one more choice, and grey words sit beside bold ones on the same line.
 * @said “there should be some kinda divider between the listed options and the "add another option" button in the dropdown. i also don't like the bold text direclty to the right of light text.” (gt-r1#D-1)
 * @copy template/quick-picker
 */
export function DontMenusAndLists() {
  return (
    <div className="layer-surface w-72 max-w-full p-2 flex flex-col text-xs">
      {['Trip to Lisbon', 'Kitchen plans', 'Reading list'].map((name, i) => (
        <button key={name} type="button" style={{ borderRadius: 'calc(var(--radius-xl) - 1px - 0.5rem)' }} className={`w-full text-left px-2 py-2 text-fg ${i === 0 ? 'bg-inset' : ''}`}>
          <span className="text-fg-muted">Notebook · </span><b className="font-semibold">{name}</b>
        </button>
      ))}
      <button type="button" className="w-full text-left rounded-md px-2 py-2 text-fg">Add another notebook…</button>
    </div>
  );
}
