// Settings → Sound: the row, its popup, and the list of notification sounds per category.
import { useState, useCallback, useEffect } from 'react';
import { getCapabilities } from '../platform';
import { useScreenOpen } from '../shoot-mode';
import { Toggle } from './settings-toggle';
import { Button, CARD_LEVEL_1, Slider, RadioGroup, SegmentedTabs, Dialog, SettingRow, SectionLabel } from './ui';
import {
  SOUND_MUTED_KEY, SOUND_VOLUME_KEY,
  STOCK_PRESETS, CUSTOM_SOUND_ID,
  getSelectedPresetId, setSelectedPresetId, playPreview,
  getCustomSoundPath, setCustomSoundPath, getCustomSoundDisplayName, canPlayCustomSound,
  isCategoryEnabled, setCategoryEnabled,
  type SoundCategory,
} from '../utils/sounds';

/** Stock sounds plus a custom file. Selecting a sound plays it, so there is no play button. */
function PresetSelector({ selectedId, onSelect, customName, customBroken }: {
  selectedId: string;
  onSelect: (id: string) => void;
  customName: string | null; // display name of the custom sound file, if set
  customBroken: boolean;
}) {
  // Ids in visual order, so arrow keys walk what the user sees.
  const optionIds = customName
    ? [...STOCK_PRESETS.map((p) => p.id), CUSTOM_SOUND_ID]
    : STOCK_PRESETS.map((p) => p.id);

  // One-of-N `item` rows with the Radio in the icon slot.
  return (
    <RadioGroup
      options={optionIds}
      value={selectedId}
      onChange={onSelect}
      aria-label="Notification sound"
      className="space-y-2"
    >
      {STOCK_PRESETS.map((p) => (
        <SettingRow
          key={p.id}
          variant="item"
          title={p.label}
          // Note names: mono keeps them aligned.
          description={p.desc}
          descriptionClassName="text-fg-muted font-mono"
          selected={selectedId === p.id}
          onSelect={() => onSelect(p.id)}
          radioTabIndex={selectedId === p.id ? 0 : -1}
        />
      ))}
      {customName ? (
        <SettingRow
          variant="item"
          title={customName}
          // The only unbounded title: a user's filename.
          truncateTitle
          description={customBroken ? 'Couldn’t play this file' : 'Custom sound'}
          selected={selectedId === CUSTOM_SOUND_ID}
          onSelect={() => onSelect(CUSTOM_SOUND_ID)}
          radioTabIndex={selectedId === CUSTOM_SOUND_ID ? 0 : -1}
        />
      ) : null}
    </RadioGroup>
  );
}

/** A single sound category section within the popout */
export function SoundCategorySection({ category, label, description, dotColor }: {
  category: SoundCategory;
  label: string;
  description: string;
  dotColor?: string; // Tailwind bg class for the status dot indicator
}) {
  const [enabled, setEnabled] = useState(() => isCategoryEnabled(category));
  const [presetId, setPresetId] = useState(() => getSelectedPresetId(category));
  const [customPath, setCustomPath] = useState(() => getCustomSoundPath(category));
  // The path found unreadable (moved or deleted since it was chosen).
  const [brokenPath, setBrokenPath] = useState<string | null>(null);
  useEffect(() => {
    if (!customPath) return;
    let live = true;
    void canPlayCustomSound(customPath).then((ok) => { if (live) setBrokenPath(ok ? null : customPath); });
    return () => { live = false; };
  }, [customPath]);

  const handleToggle = useCallback(() => {
    setEnabled((prev) => {
      const next = !prev;
      setCategoryEnabled(category, next);
      return next;
    });
  }, [category]);

  // Selecting auditions it.
  const handleSelect = useCallback((id: string) => {
    setPresetId(id);
    setSelectedPresetId(category, id);
    playPreview(id, category);
  }, [category]);

  // Pick a custom sound file via the system file picker
  const handlePickCustom = useCallback(async () => {
    try {
      const path = await window.claude.dialog.openSound();
      if (!path) return;
      setCustomSoundPath(category, path);
      setCustomPath(path);
      // Auto-select the custom sound after picking it
      setPresetId(CUSTOM_SOUND_ID);
      setSelectedPresetId(category, CUSTOM_SOUND_ID);
      playPreview(CUSTOM_SOUND_ID, category);
    } catch { /* dialog cancelled or not available */ }
  }, [category]);

  // Clear custom sound
  const handleClearCustom = useCallback(() => {
    setCustomSoundPath(category, null);
    setCustomPath(null);
    // If custom was selected, fall back to the first stock preset.
    if (presetId === CUSTOM_SOUND_ID) {
      const fallback = STOCK_PRESETS[0].id;
      setPresetId(fallback);
      setSelectedPresetId(category, fallback);
    }
  }, [category, presetId]);

  const customName = customPath ? getCustomSoundDisplayName(customPath) : null;

  return (
    <section>
      {/* The category name is in the tab above. */}
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2 min-w-0">
          {dotColor && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotColor}`} />}
          <p className="text-3xs text-fg-muted">{description}</p>
        </div>
        <Toggle enabled={enabled} onToggle={handleToggle} label={label} />
      </div>
      {enabled && (
        <>
          <PresetSelector
            selectedId={presetId}
            onSelect={handleSelect}
            customName={customName}
            customBroken={!!customPath && brokenPath === customPath}
          />
          {/* Gated on openInOs: the phone has no file dialog. */}
          {getCapabilities().openInOs && <div className="flex items-center gap-2 mt-2">
            <Button variant="secondary" size="sm" onClick={handlePickCustom}>
              <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
              {customName ? 'Change file' : 'Custom sound'}
            </Button>
            {/* ghost, not danger-outline: only clears a preference. */}
            {customName && (
              <Button
                variant="ghost"
                size="sm"
                onClick={handleClearCustom}
                title="Remove custom sound"
              >
                Remove
              </Button>
            )}
          </div>}
        </>
      )}
    </section>
  );
}

/** Per-category copy, keyed so tab, description and dot can't drift. */
const SOUND_CATEGORY_META: Record<SoundCategory, { label: string; description: string; dotColor: string }> = {
  attention: {
    label: 'Needs attention',
    description: 'Plays when a session needs approval',
    dotColor: 'bg-red-400',
  },
  ready: {
    label: 'Response ready',
    description: 'Plays when a background session has a new response',
    dotColor: 'bg-blue-400',
  },
};

/** Sound settings — compact row that opens a popout modal (matches ThemeButton pattern) */
export default function SoundButton() {
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/sound', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  // Which notification the shared sound list is currently editing.
  const [soundCategory, setSoundCategory] = useState<SoundCategory>('attention');
  const [muted, setMuted] = useState(() => {
    try { return localStorage.getItem(SOUND_MUTED_KEY) === '1'; } catch { return false; }
  });
  const [volume, setVolume] = useState(() => {
    try {
      const v = parseFloat(localStorage.getItem(SOUND_VOLUME_KEY) || '0.3');
      return isNaN(v) ? 0.3 : Math.max(0, Math.min(1, v));
    } catch { return 0.3; }
  });

  const handleToggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      try { localStorage.setItem(SOUND_MUTED_KEY, next ? '1' : '0'); } catch {}
      return next;
    });
  }, []);

  // The shared Slider hands over the number, not an event.
  const setVolumeValue = useCallback((v: number) => {
    setVolume(v);
    try { localStorage.setItem(SOUND_VOLUME_KEY, String(v)); } catch {}
  }, []);

  // Summary text for the compact row
  const summaryParts: string[] = [];
  if (muted) { summaryParts.push('Muted'); }
  else { summaryParts.push(`${Math.round(volume * 100)}%`); }

  return (
    <>
      <SettingRow
        icon={
          <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            {muted ? (
              <>
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <line x1="23" y1="9" x2="17" y2="15" />
                <line x1="17" y1="9" x2="23" y2="15" />
              </>
            ) : (
              <>
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                {volume > 0.5 && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
              </>
            )}
          </svg>
        }
        title="Sound"
        description={summaryParts.join(' · ')}
        onClick={() => setOpen(true)}
      />

      <Dialog screen="settings/sound"
        open={open}
        onClose={() => setOpen(false)}
        title="Sound & notifications"
        size="panel"
      >
                {/* Master volume */}
                <section>
                  <SectionLabel className="mb-2">Volume</SectionLabel>
                  <div className={`${CARD_LEVEL_1} px-3 py-2.5 flex items-center gap-3`}>
                    {/* Mute toggle */}
                    <button onClick={handleToggleMute} className="text-fg-muted hover:text-fg shrink-0">
                      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
                        {muted ? (
                          <>
                            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                            <line x1="23" y1="9" x2="17" y2="15" />
                            <line x1="17" y1="9" x2="23" y2="15" />
                          </>
                        ) : (
                          <>
                            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                            <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                          </>
                        )}
                      </svg>
                    </button>
                    <Slider min={0} max={1} step={0.05} value={volume} aria-label="Volume"
                      aria-valuetext={`${Math.round(volume * 100)}%`} onChange={setVolumeValue} />
                    <span className="text-3xs text-fg-muted w-8 text-right">{Math.round(volume * 100)}%</span>
                  </div>
                </section>

                {/* `key` remounts the list so it re-reads that category's saved values. */}
                <section>
                  <SectionLabel className="mb-2">Notification</SectionLabel><div className={`${CARD_LEVEL_1} p-3`}>
                  <SegmentedTabs
                    variant="contained"
                    aria-label="Notification type"
                    value={soundCategory}
                    onChange={(id) => setSoundCategory(id as SoundCategory)}
                    tabs={[
                      { id: 'attention', label: 'Needs attention' },
                      { id: 'ready', label: 'Response ready' },
                    ]}
                    className="mb-3"
                  />
                  <SoundCategorySection
                    key={soundCategory}
                    category={soundCategory}
                    label={SOUND_CATEGORY_META[soundCategory].label}
                    description={SOUND_CATEGORY_META[soundCategory].description}
                    dotColor={SOUND_CATEGORY_META[soundCategory].dotColor}
                  /></div>
                </section>
      </Dialog>
    </>
  );
}
