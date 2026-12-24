// Where the "@" list's names come from: the computer's own search, or, on a phone or browser (which may not call
// it), the folder listing it already reads for the Files tab, filtered here.
import { isSuggestable, rankFiles } from '../../../shared/file-mention';

export interface FoundFiles {
  files: string[];
  truncated: boolean;
}

interface Listing { paths: string[]; partial: boolean }

async function listFolder(folder: string): Promise<Listing> {
  const all = await window.claude.artifacts.listAllFiles(folder);
  if (!all || all.ok === false) throw new Error('listing refused');
  // A home-sized folder is not walked without being asked: offer the files at its top.
  const gated = 'gated' in all && !!all.gated;
  let records = all.files;
  if (gated) {
    const top = await window.claude.artifacts.listFolder(folder, '', { namesOnly: true, limit: 1000 });
    if (!top.ok) throw new Error('listing refused');
    records = top.files;
  }
  // Records kept outside the folder carry a full path; only files under it are offered.
  const paths = records.filter((r) => r.status === 'active' && !/^([a-zA-Z]:|[\\/])/.test(r.path)).map((r) => r.path).filter(isSuggestable);
  return { paths, partial: gated || !!all.truncated };
}

/** One search per opening of the list: the fallback listing is read once, then filtered as the word grows. */
export function createFileSearch(folder: string): (query: string) => Promise<FoundFiles> {
  let listing: Promise<Listing> | null = null;
  return async (query) => {
    if (!listing) {
      // A refused or missing channel rejects; a computer that cannot run the search answers ok:false.
      // benign: the folder listing below answers instead, and says so itself if it fails too
      const found = await window.claude.fs.findFiles(folder, query).catch(() => null);
      if (found?.ok) return { files: found.files, truncated: found.truncated };
      listing = listFolder(folder);
    }
    const { paths, partial } = await listing.catch((e) => { listing = null; throw e; });
    const ranked = rankFiles(paths, query);
    return { files: ranked, truncated: partial };
  };
}
