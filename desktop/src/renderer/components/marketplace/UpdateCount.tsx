// The number of waiting updates, pinned to the corner of a Marketplace or Library button.
export default function UpdateCount({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      aria-label={`${count} update${count === 1 ? '' : 's'} available`}
      className="absolute -top-1 -right-1 min-w-3.75 h-3.75 px-0.5 rounded-full bg-accent text-on-accent text-3xs font-medium leading-3.75 text-center pointer-events-none"
    >
      {count}
    </span>
  );
}
