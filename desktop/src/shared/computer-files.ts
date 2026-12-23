// Answers of fs:places, fs:list and fs:search: the computer's own disk, as the file picker shows it to a remote screen.

export interface ComputerFile {
  name: string;
  /** Absolute, in the computer's own spelling. */
  path: string;
  isFolder: boolean;
  /** Folders only; absent when it could not be counted quickly. */
  itemCount?: number;
  sizeBytes?: number;
  mtimeMs?: number;
  /** The containing folder's name, where rows come from different folders (recent, search). */
  folder?: string;
}

export type ComputerFilesError = 'bad-request' | 'not-found' | 'not-a-folder' | 'permission-denied' | 'kept-on-computer' | 'unavailable';

/** `truncated`: there is more than was sent. */
export type ComputerFilesAnswer =
  | { ok: true; path: string; name: string; trail: string; entries: ComputerFile[]; truncated: boolean }
  | { ok: false; error: ComputerFilesError };

export interface ComputerPlaces { places: ComputerFile[]; recent: ComputerFile[] }
