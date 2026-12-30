// Every per-chat value this screen holds, in one place: the open chats in tab order and what is remembered about each.
//
// One reducer so per-chat values cannot drift: a new one is a field plus its line in `drop`.
// A map per field keeps unchanged identities, so a permission change does not redraw the tab strip.
import type { PermissionMode } from '../../shared/types';
import { claudeAliasForModelId } from '../../shared/model-ids';
import type { NativePermissionMode } from '../../shared/permission-types';
import type { ModelAlias } from '../components/StatusBar';
import { withAnnouncedName } from './session-list-sync';

export type ViewMode = 'chat' | 'terminal';
/** What another device took over, and what Resume needs to bring it back. */
interface MovedInfo { device?: string; claudeSessionId?: string; projectSlug?: string; projectPath?: string; provider?: string }
/** A chat whose program crashed or could not start. `resume` is missing on a phone, which is not told the ids. */
export interface EndedInfo {
  talked: boolean; /** Messages are on screen: the way back sits under them instead of covering them. */ readable: boolean;
  /** The terminal's last lines when it ended: the program's own reason. */
  said?: string; /** It never started at this launch: the failed resume's sentence, shown instead of "ended". */ failed?: string; resume?: { claudeSessionId: string; projectSlug: string; projectPath: string } }

/** A raw model id as a status-bar alias. 'unknown', never a guess: the chip says so instead of naming a model. */
export function matchModelAlias(model?: string | null): ModelAlias | 'unknown' {
  return (model ? claudeAliasForModelId(model) : null) ?? 'unknown';
}

export const PERMISSION_MODES: PermissionMode[] = ['normal', 'auto-accept', 'plan', 'auto', 'bypass'];
/** Likewise for the permission mode: 'normal' by default would claim a posture that may not be real. */
export function matchPermissionMode(mode?: string | null): PermissionMode | 'unknown' {
  return PERMISSION_MODES.includes(mode as PermissionMode) ? (mode as PermissionMode) : 'unknown';
}

// In the chip's cycling order. Plan sits before Full auto, so reaching it never passes Full auto's warning.
export const NATIVE_MODES: NativePermissionMode[] = ['ask', 'auto-edit', 'plan', 'full-auto'];

export interface SessionRegistryState {
  sessions: any[];
  views: ReadonlyMap<string, ViewMode>;
  permissionModes: ReadonlyMap<string, PermissionMode | 'unknown'>;
  nativeModes: ReadonlyMap<string, NativePermissionMode | 'unknown'>;
  models: ReadonlyMap<string, ModelAlias | 'unknown'>;
  /** Chats whose assistant is up. Others are still starting: their first message waits (past-chat-reader.ts). */
  started: ReadonlySet<string>;
  moved: ReadonlyMap<string, MovedInfo>;
  ended: ReadonlyMap<string, EndedInfo>;
}

export const emptyRegistry: SessionRegistryState = {
  sessions: [], views: new Map(), permissionModes: new Map(), nativeModes: new Map(), models: new Map(),
  started: new Set(), moved: new Map(), ended: new Map(),
};

/** One chat arriving. Its values only fill gaps: whatever is already held for the id wins. */
export interface ArrivingSession {
  info: any;
  view?: ViewMode;
  permissionMode?: PermissionMode | 'unknown';
  model?: ModelAlias | 'unknown';
  started?: boolean;
}

/** A SessionInfo as it arrives: chat view, and the mode and model it names. */
export function arriving(info: any, extra: Omit<ArrivingSession, 'info'> = {}): ArrivingSession {
  return { info, view: 'chat', permissionMode: matchPermissionMode(info.permissionMode), model: matchModelAlias(info.model), ...extra };
}

export type SessionRegistryAction =
  /** `listed: false` remembers the values without adding a tab yet. `rename` takes the announced name for a tab already held. */
  | { type: 'add'; arriving: ArrivingSession[]; listed?: boolean; rename?: boolean }
  | { type: 'patch'; id: string; patch: Record<string, unknown> }
  /** A hand-off's placeholder tab becomes the admitted chat, in the same position. */
  | { type: 'admit'; tabId: string; info: any; permissionMode: PermissionMode | 'unknown'; model: ModelAlias | 'unknown'; started: boolean }
  | { type: 'reorder'; from: number; to: number }
  | { type: 'view'; id: string; view: ViewMode }
  | { type: 'permissionMode'; id: string; mode: PermissionMode | 'unknown' }
  | { type: 'nativeMode'; id: string; mode: NativePermissionMode | 'unknown'; ifAbsent?: boolean }
  | { type: 'model'; id: string; model: ModelAlias | 'unknown' | undefined }
  /** A switch of a Claude Code chat's model: the chip and the chat itself, which the chat list labels its row from. */
  | { type: 'switchedModel'; id: string; model: ModelAlias }
  | { type: 'started'; ids: readonly string[] }
  | { type: 'moved'; id: string; info: MovedInfo }
  /** Crashed or failed to start: the tab stays, to say so. */
  | { type: 'ended'; id: string; info: EndedInfo }
  /** An ended tab whose chat is running again under the same id. */
  | { type: 'revived'; id: string }
  /** Closed or ended: nothing about the id survives. */
  | { type: 'remove'; id: string }
  /** Now in another window of this app, still running. */
  | { type: 'release'; id: string }
  /** Ended because another device took it over: the tab stays, to say so. */
  | { type: 'takenOver'; id: string }
  /** This screen now talks to another computer. */
  | { type: 'reset' };

function put<V>(map: ReadonlyMap<string, V>, id: string, value: V): ReadonlyMap<string, V> {
  return map.get(id) === value && map.has(id) ? map : new Map(map).set(id, value);
}
function fill<V>(map: ReadonlyMap<string, V>, id: string, value: V | undefined): ReadonlyMap<string, V> {
  return value === undefined || map.has(id) ? map : new Map(map).set(id, value);
}
function without<V>(map: ReadonlyMap<string, V>, id: string): ReadonlyMap<string, V> {
  if (!map.has(id)) return map;
  const next = new Map(map);
  next.delete(id);
  return next;
}
function include(set: ReadonlySet<string>, ids: readonly string[]): ReadonlySet<string> {
  return ids.every((id) => set.has(id)) ? set : new Set([...set, ...ids]);
}
function exclude(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!set.has(id)) return set;
  const next = new Set(set);
  next.delete(id);
  return next;
}

/** The same object when no field changed, so a no-op draws nothing. */
function changed(state: SessionRegistryState, next: Partial<SessionRegistryState>): SessionRegistryState {
  return (Object.keys(next) as (keyof SessionRegistryState)[]).some((k) => next[k] !== state[k]) ? { ...state, ...next } : state;
}

/** `keepModel`: SessionInfo still says the STARTING model, so a chat returning from another
 *  window would show that. */
function drop(state: SessionRegistryState, id: string, keepModel = false): Partial<SessionRegistryState> {
  return {
    views: without(state.views, id),
    permissionModes: without(state.permissionModes, id),
    nativeModes: without(state.nativeModes, id),
    models: keepModel ? state.models : without(state.models, id),
    started: exclude(state.started, id),
  };
}

function unlist(sessions: any[], id: string): any[] {
  return sessions.some((s) => s.id === id) ? sessions.filter((s) => s.id !== id) : sessions;
}

const placeOf = (s: any): number | undefined => s.launchPlace ?? s.restored?.place;
/** A tab put back at launch goes before the ones listed after it and before any with no place; any other tab goes last. */
function atItsPlace<T>(sessions: T[], info: T): T[] {
  const place = placeOf(info);
  const at = place === undefined ? -1 : sessions.findIndex((s) => (placeOf(s) ?? Infinity) > place);
  return at < 0 ? [...sessions, info] : [...sessions.slice(0, at), info, ...sessions.slice(at)];
}

export function sessionRegistryReducer(state: SessionRegistryState, action: SessionRegistryAction): SessionRegistryState {
  switch (action.type) {
    case 'add': {
      let { sessions, views, permissionModes, models, started } = state;
      for (const a of action.arriving) {
        const id = a.info.id;
        if (action.listed !== false) {
          if (!sessions.some((s) => s.id === id)) sessions = atItsPlace(sessions, a.info);
          else if (action.rename) sessions = withAnnouncedName(sessions, a.info);
        }
        views = fill(views, id, a.view);
        permissionModes = fill(permissionModes, id, a.permissionMode);
        models = fill(models, id, a.model);
        if (a.started) started = include(started, [id]);
      }
      return changed(state, { sessions, views, permissionModes, models, started });
    }
    case 'patch': {
      const hit = state.sessions.find((s) => s.id === action.id);
      if (!hit || Object.entries(action.patch).every(([k, v]) => hit[k] === v)) return state;
      return { ...state, sessions: state.sessions.map((s) => (s.id === action.id ? { ...s, ...action.patch } : s)) };
    }
    case 'admit': {
      const { tabId, info } = action;
      const at = state.sessions.findIndex((s) => s.id === tabId);
      const sessions = state.sessions.filter((s) => s.id !== tabId && s.id !== info.id);
      sessions.splice(at < 0 ? sessions.length : Math.min(at, sessions.length), 0, info);
      const freed = changed(state, drop(state, tabId));
      return {
        ...freed,
        sessions,
        views: put(freed.views, info.id, 'chat'),
        // Fill only: the mode read off the terminal can arrive before this reply.
        permissionModes: fill(freed.permissionModes, info.id, action.permissionMode),
        models: put(freed.models, info.id, action.model),
        started: action.started ? include(freed.started, [info.id]) : freed.started,
      };
    }
    case 'reorder': {
      const sessions = [...state.sessions];
      const [moved] = sessions.splice(action.from, 1);
      sessions.splice(action.to, 0, moved);
      return { ...state, sessions };
    }
    case 'view': return changed(state, { views: put(state.views, action.id, action.view) });
    case 'permissionMode': return changed(state, { permissionModes: put(state.permissionModes, action.id, action.mode) });
    case 'nativeMode': return changed(state, { nativeModes: (action.ifAbsent ? fill : put)(state.nativeModes, action.id, action.mode) });
    case 'model': return changed(state, { models: action.model === undefined ? without(state.models, action.id) : put(state.models, action.id, action.model) });
    case 'switchedModel': return changed(sessionRegistryReducer(state, { type: 'patch', id: action.id, patch: { model: action.model } }), { models: put(state.models, action.id, action.model) });
    case 'started': return changed(state, { started: include(state.started, action.ids) });
    case 'moved': return { ...state, moved: new Map(state.moved).set(action.id, action.info) };
    // Marked on the row too: the header's menu and drag read it there.
    case 'ended': return { ...state, sessions: state.sessions.map((s) => (s.id === action.id ? { ...s, ended: true } : s)), ended: new Map(state.ended).set(action.id, action.info) };
    case 'revived': return { ...state, sessions: state.sessions.map((s) => (s.id === action.id ? { ...s, ended: false } : s)), ended: without(state.ended, action.id) };
    case 'remove': return changed(state, { ...drop(state, action.id), sessions: unlist(state.sessions, action.id), moved: without(state.moved, action.id), ended: without(state.ended, action.id) });
    case 'release': return changed(state, { ...drop(state, action.id, true), sessions: unlist(state.sessions, action.id) });
    case 'takenOver': return changed(state, drop(state, action.id));
    case 'reset': return emptyRegistry;
  }
}
