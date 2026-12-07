import React from 'react';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, Dialog, FoldRow, Pill, Radio, SectionLabel, Select, SettingRow } from '../../../components/ui';
import { LocalModelRow } from '../../../components/LocalModelsSection';
import type { InstalledLocalModel } from '../../../../shared/model-manager-types';

/** WHY (card #333, 2026-12-07, design stage): Destin chose "add several folders", "downloads go
 *  to one chosen folder", "Delete names the drive and lists the files" and "an unplugged drive's
 *  models stay listed, greyed". These are the drawn layouts for him to pick between. Every part is
 *  the app's own (LocalModelRow, SettingRow, FoldRow, Pill, Callout, Button, the card levels);
 *  only the ARRANGEMENT is new. Dev-only: shown in place on Settings → Local models through `?edm=` (workbench-mode.ts). */

const GB = 1024 ** 3;
const model = (id: string, gb: number, quant: string): InstalledLocalModel => ({
  id, sizeBytes: gb * GB, quant, quantDescription: null, parts: 1, status: 'complete',
  partsPresent: 1, totalSizeBytes: null, repo: null, vision: 'none',
});
const HOME_MODELS = [model('gemma-4-E4B-it-Q4_K_M', 5.1, 'Q4_K_M')];
const DRIVE_MODELS = [model('Qwen3.8-27B-Uncensored-Q4_K_M', 16.4, 'Q4_K_M'), model('GLM-5.3-Flash-Q4_K_M', 18.9, 'Q4_K_M')];
const noop = async () => {};

const HOME = { name: 'This computer', path: '~/.youcoded/models', count: 1 };
const DRIVE = { name: 'SanDisk SSD', path: '/run/media/destin/SanDisk SSD/ai-models', count: 9 };

/** One folder as a row: its name, where it is, how many models, and its two actions. */
function FolderRow({ f, target }: { f: typeof HOME; target: boolean }) {
  return (
    <div className={`${CARD_LEVEL_2} px-3 py-2 flex items-center gap-3`}>
      <div className="min-w-0 flex-1">
        <p className="text-xs text-fg font-medium flex items-center gap-1.5">
          <span className="truncate">{f.name}</span>
          {target && <Pill tone="info">Downloads go here</Pill>}
        </p>
        <p className="text-3xs text-fg-muted truncate">{f.path} · {f.count} {f.count === 1 ? 'model' : 'models'}</p>
      </div>
      {!target && <Button variant="secondary" size="sm" className="shrink-0">Download here</Button>}
      {f !== HOME && <Button variant="secondary" size="sm" className="shrink-0">Remove</Button>}
    </div>
  );
}

function ModelsCardHead() {
  return <p className="text-xs text-fg font-medium mb-2.5">Models</p>;
}

/** Screen 1, design A: a card of its own between the engine card and Models. */
function FoldersCard() {
  return (
    <div className="space-y-3">
      <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
        <p className="text-xs text-fg font-medium mb-2.5">Model folders</p>
        <div className="space-y-1.5">
          <FolderRow f={HOME} target />
          <FolderRow f={DRIVE} target={false} />
        </div>
        <Button variant="secondary" size="sm" className="mt-2.5">Add folder</Button>
      </div>
      <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
        <ModelsCardHead />
        <div className="space-y-2">
          <SectionLabel>Installed</SectionLabel>
          {[...HOME_MODELS, ...DRIVE_MODELS].map((m) => <LocalModelRow key={m.id} model={m} onRefresh={noop} />)}
        </div>
      </div>
    </div>
  );
}

/** Screen 1, design B: inside the engine card's Advanced fold, where the one folder is named today. */
function FoldersInAdvanced() {
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <p className="text-xs text-fg font-medium mb-2.5">Local engine</p>
      <FoldRow title="Advanced" open onToggle={() => {}}>
        <div className="space-y-1.5">
          <SettingRow variant="item" title="Speculative decoding" value="On" />
          <SettingRow variant="item" title="Context length" value="32k" />
          <SectionLabel className="pt-1.5">Model folders</SectionLabel>
          <FolderRow f={HOME} target />
          <FolderRow f={DRIVE} target={false} />
          <Button variant="secondary" size="sm">Add folder</Button>
        </div>
      </FoldRow>
    </div>
  );
}

/** Screen 1, design C: no separate list — Installed is grouped by folder, each group headed by
 *  its folder, and Add folder sits at the foot of the list. */
function FoldersAsGroups() {
  const Head = ({ f, target }: { f: typeof HOME; target: boolean }) => (
    <div className="flex items-center gap-2">
      <SectionLabel>{f.name}</SectionLabel>
      {target && <Pill tone="info">Downloads go here</Pill>}
      <span className="flex-1" />
      {!target && <Button variant="secondary" size="sm">Download here</Button>}
      {f !== HOME && <Button variant="secondary" size="sm">Remove</Button>}
    </div>
  );
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <ModelsCardHead />
      <div className="space-y-3">
        <div className="space-y-2"><Head f={HOME} target />{HOME_MODELS.map((m) => <LocalModelRow key={m.id} model={m} onRefresh={noop} />)}</div>
        <div className="space-y-2"><Head f={DRIVE} target={false} />{DRIVE_MODELS.map((m) => <LocalModelRow key={m.id} model={m} onRefresh={noop} />)}</div>
        <Button variant="secondary" size="sm">Add folder</Button>
      </div>
    </div>
  );
}

/** A model on a drive that is not plugged in: the row's own card, dimmed, no buttons. */
function AwayRow({ m, pill }: { m: InstalledLocalModel; pill: boolean }) {
  return (
    <div className={`${CARD_LEVEL_2} px-3 py-2 opacity-60`}>
      <p className="text-xs text-fg font-medium flex items-center gap-1.5">
        <span className="truncate">{m.id.replace(`-${m.quant}`, '')}</span>
        {pill && <Pill tone="warning" dot>SanDisk SSD not connected</Pill>}
      </p>
      <p className="text-3xs text-fg-muted">{(m.sizeBytes / GB).toFixed(1)} GB</p>
      <p className="text-3xs text-fg-muted">{m.quant}</p>
    </div>
  );
}

/** Screen 2, design A: each model stays in place in the list, dimmed, with a pill saying why. */
function UnpluggedPerRow() {
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <ModelsCardHead />
      <div className="space-y-2">
        <SectionLabel>Installed</SectionLabel>
        {HOME_MODELS.map((m) => <LocalModelRow key={m.id} model={m} onRefresh={noop} />)}
        {DRIVE_MODELS.map((m) => <AwayRow key={m.id} m={m} pill />)}
      </div>
    </div>
  );
}

/** Screen 2, design B: the drive's models fold into one row that says the drive is away. */
function UnpluggedFolded({ open = false }: { open?: boolean }) {
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <ModelsCardHead />
      <div className="space-y-2">
        <SectionLabel>Installed</SectionLabel>
        {HOME_MODELS.map((m) => <LocalModelRow key={m.id} model={m} onRefresh={noop} />)}
        <FoldRow title="SanDisk SSD is not connected" description={open ? undefined : '9 models · plug it in to use them'} open={open} onToggle={() => {}}>
          <div className="space-y-1.5">{DRIVE_MODELS.map((m) => <AwayRow key={m.id} m={m} pill={false} />)}</div>
        </FoldRow>
      </div>
    </div>
  );
}

const FILES = ['Qwen3.8-27B-Uncensored-Q4_K_M.gguf · 16.4 GB', 'mmproj-Qwen3.8-27B-F16.gguf · 0.9 GB'];

/** Screen 3, design A: today's confirm inside the row, now naming the drive and listing the files. */
function DeleteInRow() {
  return (
    <div className={CARD_LEVEL_2}>
      <div className="px-3 pt-2 pb-2">
        <p className="text-xs text-fg font-medium">Qwen3.8-27B-Uncensored</p>
        <p className="text-3xs text-fg-muted">17.3 GB</p>
        <div className="mt-2 space-y-2">
          <Callout tone="danger">
            This removes 2 files (17.3 GB) from <strong>SanDisk SSD</strong>, in /run/media/destin/SanDisk SSD/ai-models:
            <ul className="mt-1 list-disc pl-4">{FILES.map((f) => <li key={f}>{f}</li>)}</ul>
          </Callout>
          <div className="flex gap-2">
            <Button variant="secondary" className="flex-1">Keep</Button>
            <Button variant="danger" className="flex-1">Delete from SanDisk SSD</Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Screen 3, design B: a popup over the list. Drawn as the popup's contents (the compare view's
 *  'panel' frame), because the real fixed-position Dialog would stack panes on each other. */
function DeletePopup() {
  return (
    <div className={`${CARD_LEVEL_1} px-4 py-4 space-y-3`}>
      <p className="text-sm text-fg font-medium">Delete this model from SanDisk SSD?</p>
      <p className="text-xs text-fg-2">These files will be removed from the drive, in /run/media/destin/SanDisk SSD/ai-models:</p>
      <ul className="text-xs text-fg-2 list-disc pl-4">{FILES.map((f) => <li key={f}>{f}</li>)}</ul>
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="secondary" size="md">Keep</Button>
        <Button variant="danger" size="md">Delete 17.3 GB</Button>
      </div>
    </div>
  );
}

/** The delete ask (design A) inside the Models card, beside an ordinary row. */
function DeleteInRowInPlace() {
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <ModelsCardHead />
      <div className="space-y-2">
        <SectionLabel>Installed</SectionLabel>
        {HOME_MODELS.map((m) => <LocalModelRow key={m.id} model={m} onRefresh={noop} />)}
        <DeleteInRow />
      </div>
    </div>
  );
}

/** Design B as the app's real popup over the Models card. */
function DeletePopupInPlace() {
  return (
    <>
      <FoldersCard />
      <Dialog open onClose={() => {}} title="Delete this model from SanDisk SSD?" destructive noScreen="design-stage drawing for card #333; photographed through its ?edm= switch"
        footer={<div className="flex justify-end gap-2"><Button variant="secondary" size="md">Keep</Button><Button variant="danger" size="md">Delete 17.3 GB</Button></div>}>
        <p className="text-xs text-fg-2">These files will be removed from the drive, in /run/media/destin/SanDisk SSD/ai-models:</p>
        <ul className="mt-2 text-xs text-fg-2 list-disc pl-4">{FILES.map((f) => <li key={f}>{f}</li>)}</ul>
      </Dialog>
    </>
  );
}

/** WHY: the deck takes only real screenshots of the app (Destin, 2026-11-23), so each design is drawn IN PLACE on the
 *  real Local models screen, behind the workbench-only `?edm=<design>` switch (workbench-mode.ts). Returns what goes
 *  where the engine card and the Models card normally sit; null keeps the real one. */
export function ExternalDriveDesign({ which, engine, browser }: { which: string; engine: React.ReactNode; browser: React.ReactNode }) {
  const models: Record<string, React.ReactNode> = {
    card: <FoldersCard />, 'card-radio': <FoldersCard2 how="radio" />, 'card-select': <FoldersCard2 how="select" />, groups: <FoldersAsGroups />, 'per-row': <UnpluggedPerRow />, folded: <UnpluggedFolded />,
    'folded-open': <UnpluggedFolded open />, 'in-row': <DeleteInRowInPlace />, popup: <DeletePopupInPlace />,
  };
  if (which === 'advanced') return <>{<FoldersInAdvanced />}{browser}</>;
  return <>{engine}{models[which] ?? browser}</>;
}

/** Revised card (Destin's marks on the first drawings: "full width" Add folder, "remove download here button").
 *  Two ways to choose where downloads go without that button: a radio on each folder, or one choice at the foot. */
function FoldersCard2({ how }: { how: 'radio' | 'select' }) {
  const Row = ({ f, on }: { f: typeof HOME; on: boolean }) => (
    <div className={`${CARD_LEVEL_2} px-3 py-2 flex items-center gap-3`}>
      {how === 'radio' && <Radio checked={on} onChange={() => {}} aria-label={`Download new models to ${f.name}`} />}
      <div className="min-w-0 flex-1">
        <p className="text-xs text-fg font-medium flex items-center gap-1.5">
          <span className="truncate">{f.name}</span>
          {on && <Pill tone="info">Downloads go here</Pill>}
        </p>
        <p className="text-3xs text-fg-muted truncate">{f.path} · {f.count} {f.count === 1 ? 'model' : 'models'}</p>
      </div>
      {f !== HOME && <Button variant="secondary" size="sm" className="shrink-0">Remove</Button>}
    </div>
  );
  return (
    <div className="space-y-3">
      <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
        <p className="text-xs text-fg font-medium mb-2.5">Model folders</p>
        <div className="space-y-1.5">
          <Row f={HOME} on />
          <Row f={DRIVE} on={false} />
        </div>
        {/* Destin's marks on the drop-down drawing: Add model folder under the folder list, then a
            "Default download location" heading with a full-width drop-down of the folders. */}
        <Button variant="secondary" size="sm" className="mt-2.5 w-full">Add model folder</Button>
        {how === 'select' && (
          <div className="mt-3 space-y-1.5">
            <SectionLabel>Default download location</SectionLabel>
            <Select size="sm" className="w-full" value="home" onChange={() => {}} aria-label="Default download location"
              options={[{ value: 'home', label: 'This computer' }, { value: 'drive', label: 'SanDisk SSD' }]} />
          </div>
        )}
      </div>
      <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
        <ModelsCardHead />
        <div className="space-y-2">
          <SectionLabel>Installed</SectionLabel>
          {[...HOME_MODELS, ...DRIVE_MODELS].map((m) => <LocalModelRow key={m.id} model={m} onRefresh={noop} />)}
        </div>
      </div>
    </div>
  );
}
