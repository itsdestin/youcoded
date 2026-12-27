// Which kind of device the headless backend is running on. WHY a file of its own: headless-boot.ts used to say "android" in three places
// (analytics, the sync device list, the Mesh roster), which would list a desktop or Raspberry Pi super-host as a phone (design 5.10).
// Default is unchanged: a phone says 'android' (or 'ios' when the iPhone host says so). ONLY 'linux' can be asked for by the super-host launcher;
// Windows and macOS super-hosts are unproven (design phase table, row 8), so any other word is ignored and the phone answer stands.
export type HostOs = 'android' | 'ios' | 'linux';
export function hostOs(env: NodeJS.ProcessEnv = process.env): HostOs {
  if (env.YOUCODED_HEADLESS_PLATFORM === 'linux') return 'linux';
  return env.YOUCODED_HOST_OS === 'ios' ? 'ios' : 'android';
}
