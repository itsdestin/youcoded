import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, TextInput, LoadingState, ErrorState, OneJobCard, OneJobLabel, OneJobHint } from './ui';
import { namingApi } from './assistant-settings/naming-api';

type Props = { id: string; name: string; onClose: () => void };
export default function SessionRenameDialog(props: Props) {
  // Keyed on the id ALONE: main sends session:renamed before rename() returns, so a name in the
  // key would remount mid-save (dialog stays open, typed text is lost).
  return <RenameForm key={props.id} {...props} />;
}
function RenameForm({ id, name, onClose }: Props) {
  const alive = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const api = namingApi();
  const [draft, setDraft] = useState(name);
  const [manual, setManual] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState<() => void>(() => () => {});
  const request = useRef(0);
  const load = () => {
    const token = ++request.current;
    setError(null);
    void api?.title(id, name).then((v) => {
      if (!alive.current || token !== request.current) return;
      setDraft(v.title); setManual(v.manual); setLoaded(true);
    }).catch(() => {
      if (!alive.current || token !== request.current) return;
      setError('The session name could not be loaded.'); setRetry(() => load);
    });
  };
  // Not keyed on `name`: a rename from elsewhere must not reload over a draft.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [api, id]);
  const save = async () => {
    if (!api || saving) return;
    setSaving(true); setError(null);
    try {
      const saved = draft.trim();
      await api.rename(id, saved);
      // Renaming a saved conversation sends no broadcast, so tell this window's lists directly.
      window.dispatchEvent(new CustomEvent('youcoded:session-renamed', { detail: { id, title: saved } }));
      if (alive.current) onClose();
    }
    catch (e) { if (alive.current) { setError(e instanceof Error ? e.message : 'The name was not saved.'); setRetry(() => () => { void save(); }); } }
    finally { if (alive.current) setSaving(false); }
  };
  // This dialog saves protected manual names; it never clears ownership. The screen mark waits
  // for the loaded name.
  return <Dialog open screen={loaded ? 'chat/rename-session' : undefined} title="Rename session" size="panel" layer={3} onClose={() => { if (!saving) onClose(); }}>
    {error && <ErrorState message={error} onRetry={retry} variant="inline" />}
    {!loaded ? (!error && <LoadingState what="the session name" />) : <form className="space-y-3" onSubmit={(e) => {
      e.preventDefault(); if (draft.trim()) void save();
    }}>
      <OneJobCard actions={<>
        <Button type="submit" disabled={saving || !draft.trim()}>{saving ? 'Saving…' : 'Save'}</Button>
        <Button variant="secondary" type="button" disabled={saving} onClick={onClose}>Cancel</Button>
      </>}>
        <div>
          <OneJobLabel htmlFor="session-name">Session name</OneJobLabel>
          <TextInput id="session-name" value={draft} disabled={saving} onChange={(e) => setDraft(e.target.value)} autoFocus onFocus={(e) => e.target.select()} maxLength={160} className="w-full" />
          <OneJobHint>{manual ? 'You named this session. Automatic naming won’t replace it.' : 'Automatic naming won’t change this name.'}</OneJobHint>
        </div>
      </OneJobCard>
    </form>}
  </Dialog>;
}
