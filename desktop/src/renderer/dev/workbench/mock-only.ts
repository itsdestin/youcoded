// Channels the workbench implements that have NO real backend, each naming its unbuilt feature, so a
// fake can't quietly ship as real and this list is the backend to-do.
// 
// Add a row when you design a channel ahead of its backend; delete the row, never the guard (in
// tests/mock-shim-window.test.ts), when it ships. The mock implementation stays.
export const MOCK_ONLY: ReadonlyArray<{ channel: string; feature: string }> = [
  // The workbench replays fixtures through the reducer and hands App the result; a real screen is filled
  // from the computer's record instead. Stays as long as the workbench does.
  { channel: 'on.seedChat', feature: 'Dev workbench: conversations seeded from fixtures' },
];
