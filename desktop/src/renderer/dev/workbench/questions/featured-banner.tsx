// Four designs of the Marketplace's Featured banner, drawn inside the real Marketplace in place of its own
// (`?featuredBanner=`, read by TemplateScreens).
import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, Chip } from '../../../components/ui';
import { ChevronIcon } from '../../../components/Icons';

const LOOKS = ['whole-banner', 'title-line', 'side-card', 'three-cards'] as const;
type BannerLook = (typeof LOOKS)[number];
export const FEATURED_LOOKS: readonly string[] = LOOKS;

const PICKS = [
  { name: 'Civic Report', text: 'Source-linked report on your federal reps, tuned to your angle and depth.' },
  { name: 'Encyclopedia', text: 'Your personal knowledge graph — facts, notes, and memories that persist across sessions.' },
  { name: 'Superpowers', text: 'Teach Claude brainstorming, planning, TDD, and subagent-driven development — built-in.' },
];
const [first] = PICKS;

const Arrow = () => <span aria-hidden="true" className="shrink-0 inline-flex w-7 h-7 items-center justify-center rounded-full bg-inset text-fg-2"><ChevronIcon className="w-4 h-4 -rotate-90" /></span>;
const Name = () => <h2 className="text-base sm:text-2xl font-semibold text-fg">{first.name}</h2>;
const Words = () => <p className="text-sm text-fg-2 text-pretty">{first.text}</p>;
const Dots = ({ className = '' }: { className?: string }) => (
  <div className={`flex gap-1.5 ${className}`}>
    {PICKS.map((p, i) => <button key={p.name} type="button" aria-label={`Show ${p.name}`} className={`w-2 h-2 rounded-full ${i ? 'bg-fg-dim opacity-40' : 'bg-fg opacity-90'}`} />)}
  </div>
);
const label = <p className="text-xs text-fg-dim">Featured</p>;

const BANNERS: Record<BannerLook, ReactNode> = {
  'whole-banner': <>
    <button type="button" className="w-full space-y-1 text-left">
      {label}
      <span className="flex items-center justify-between gap-3"><Name /><Arrow /></span>
      <Words />
    </button>
    <Dots className="justify-center" />
  </>,
  'title-line': <>
    <div className="space-y-1">
      {label}
      <div className="flex items-center justify-between gap-3"><Name /><Button>View details</Button></div>
      <Words />
    </div>
    <Dots className="justify-center" />
  </>,
  'side-card': <>
    <div className="grid sm:grid-cols-3 items-end gap-4">
      <div className="sm:col-span-2 space-y-1">{label}<Name /><Words /></div>
      <div className="rounded-lg bg-inset/50 border border-edge-card p-3 space-y-3">
        <div className="flex gap-1.5"><Chip>Plugin</Chip><Chip>YouCoded</Chip></div>
        <Button className="w-full">View details</Button>
      </div>
    </div>
    <Dots className="justify-center" />
  </>,
  'three-cards': <>
    {label}
    <div className="scroll-mask-x flex gap-3 overflow-x-auto">
      {PICKS.map((p) => (
        <button key={p.name} type="button" className="shrink-0 w-64 sm:w-auto sm:flex-1 min-w-0 rounded-lg bg-inset/50 border border-edge-card p-4 flex flex-col gap-1 text-left">
          <span className="w-full flex items-center justify-between gap-3"><span className="min-w-0 truncate text-base font-semibold text-fg">{p.name}</span><Arrow /></span>
          <span className="text-xs text-fg-2 line-clamp-3 sm:line-clamp-2">{p.text}</span>
        </button>
      ))}
    </div>
  </>,
};

export function FeaturedBanner({ look }: { look: string }) {
  const [banner, setBanner] = useState<Element | null>(null);
  // The Marketplace draws its banner once its list has loaded.
  useEffect(() => {
    const find = () => setBanner(document.querySelector('[aria-label="Featured"]'));
    find();
    const seen = new MutationObserver(find);
    seen.observe(document.body, { childList: true, subtree: true });
    return () => seen.disconnect();
  }, []);
  return (
    <>
      <style>{'[aria-label="Featured"] > :not([data-featured-look]) { display: none; } [aria-label="Featured"] { min-height: 0; }'}</style>
      {banner && createPortal(<div data-featured-look={look} className="space-y-3">{BANNERS[look as BannerLook]}</div>, banner)}
    </>
  );
}
