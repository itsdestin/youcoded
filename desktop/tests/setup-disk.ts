// Every test runs on the same pretend disk: 1 TB with half free. WHY: the app keeps a tenth of the disk free before it copies anything (and needs room
// for a second copy of the history), so on a nearly full machine, where RAM-backed /tmp fills with test folders, correct code refused and tests failed.
// A test about a full disk sets its own numbers (a `freeBytes` option, or its own mock of statfs).
// YOUCODED_TEST_DISK="<free bytes>/<total bytes>" runs the suite on other numbers.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const [free, total] = (process.env.YOUCODED_TEST_DISK ?? '500000000000/1000000000000').split('/').map(Number);
const pretend = <S extends { bsize: number; blocks: number; bfree: number; bavail: number }>(s: S): S => {
  s.blocks = Math.floor(total / s.bsize); s.bfree = s.bavail = Math.floor(free / s.bsize);
  return s;
};
// (the real call still runs: a folder that does not exist is still refused)
const real = fs.promises.statfs.bind(fs.promises) as (p: fs.PathLike) => Promise<fs.StatsFs>;
const realSync = fs.statfsSync.bind(fs) as (p: fs.PathLike) => fs.StatsFs;
(fs.promises as { statfs: unknown }).statfs = async (p: fs.PathLike) => pretend(await real(p));
(fs as { statfsSync: unknown }).statfsSync = (p: fs.PathLike) => pretend(realSync(p));
syncBuiltinESMExports();
