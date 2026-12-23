// Picker tile art in theme tokens: --inset furniture, --fg-muted the other player, --accent
// you (as in chat). Flat and small.

const BOX = { width: 48, height: 36, viewBox: '0 0 48 36' } as const;

export function ConnectFourTile() {
  return (
    <svg {...BOX} aria-hidden="true">
      <rect x="2" y="6" width="44" height="24" rx="4" fill="var(--inset)" />
      {[10, 20, 30].map((cx) => (
        <circle key={cx} cx={cx} cy="18" r="5" fill="var(--fg-muted)" opacity="0.55" />
      ))}
      <circle cx="40" cy="18" r="5" fill="var(--accent)" />
    </svg>
  );
}

export function ChessTile() {
  return (
    <svg {...BOX} aria-hidden="true">
      <rect x="6" y="4" width="36" height="28" rx="3" fill="var(--inset)" />
      <rect x="6" y="4" width="18" height="14" fill="var(--fg-muted)" opacity="0.28" />
      <rect x="24" y="18" width="18" height="14" fill="var(--fg-muted)" opacity="0.28" />
      <circle cx="15" cy="11" r="4.5" fill="var(--fg-muted)" opacity="0.7" />
      <circle cx="33" cy="25" r="4.5" fill="var(--accent)" />
    </svg>
  );
}

export function FlappyTile() {
  return (
    <svg {...BOX} aria-hidden="true">
      <rect x="30" y="0" width="10" height="12" rx="2" fill="var(--fg-muted)" opacity="0.55" />
      <rect x="30" y="24" width="10" height="12" rx="2" fill="var(--fg-muted)" opacity="0.55" />
      <rect x="2" y="30" width="44" height="6" rx="2" fill="var(--inset)" />
      <circle cx="14" cy="16" r="5" fill="var(--accent)" />
    </svg>
  );
}

export function TwentyFortyEightTile() {
  return (
    <svg {...BOX} aria-hidden="true">
      <rect x="4" y="4" width="18" height="13" rx="2" fill="var(--fg-muted)" opacity="0.25" />
      <rect x="26" y="4" width="18" height="13" rx="2" fill="var(--accent)" opacity="0.4" />
      <rect x="4" y="19" width="18" height="13" rx="2" fill="var(--accent)" opacity="0.7" />
      <rect x="26" y="19" width="18" height="13" rx="2" fill="var(--accent)" />
    </svg>
  );
}
