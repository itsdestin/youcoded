// Workbench stand-in for the Connect Four room (wecoded-marketplace worker/src/games/relay-room.ts), so
// the game is playable with no socket or server. It speaks the real room's wire protocol, so
// usePartyGame.ts runs unmodified against a fake opponent, "Jake".
// 
// FakeConnectFourServer holds the board and Jake's replies; FakePartySocket is injected in place of
// `PartySocket` via __setPartySocketFactory (install-mock.ts).

import { createBoard, dropPiece, checkWin, checkDraw, type Board } from '../../game/connect-four';

export const JAKE_USERNAME = 'Jake';
// The same "Jake" is the friend, online user and opponent (mock/social.ts).
export const JAKE_ID = 'jake';

// Long enough to read as a real opponent.
const BOT_MOVE_DELAY_MS = 1200;
// Keeps a brief "Connecting…" flash: a 0ms mock hides loading-state bugs.
const OPEN_DELAY_MS = 80;

const RED = 1;   // player 1, always the human
const YELLOW = 2; // player 2, Jake

export type BotPicker = (board: Board, botPlayer: number, humanPlayer: number) => number;

/** Win if possible, else block, else random. One move of lookahead on purpose: occasionally beatable. */
export function defaultPickColumn(board: Board, botPlayer: number, humanPlayer: number): number {
  const legalCols = board.reduce<number[]>((acc, col, i) => {
    if (col.some((cell) => cell === 0)) acc.push(i);
    return acc;
  }, []);

  const winningMove = (player: number): number | null => {
    for (const c of legalCols) {
      const result = dropPiece(board, c, player);
      if (result && checkWin(result.board, { col: c, row: result.row })) return c;
    }
    return null;
  };

  return winningMove(botPlayer) ?? winningMove(humanPlayer) ?? legalCols[Math.floor(Math.random() * legalCols.length)]!;
}

/** `?bot=passive`: never blocks or wins, always drops in the rightmost legal column, so four clicks in one
 * column win and the review rig can reach the end-of-match screens. */
export function passivePickColumn(board: Board): number {
  for (let c = board.length - 1; c >= 0; c--) if (board[c]!.some((cell) => cell === 0)) return c;
  return 0;
}

export function workbenchBotPicker(): BotPicker | undefined {
  if (typeof location === 'undefined') return undefined;
  return new URLSearchParams(location.search).get('bot') === 'passive'
    ? passivePickColumn
    : undefined;
}

export interface FakeMessage {
  type: string;
  [key: string]: unknown;
}

/** One game against Jake; never invents a message shape the real room doesn't use. */
export class FakeConnectFourServer {
  private board: Board = createBoard();
  private ended = false;
  private pickColumn: BotPicker;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts?: { pickColumn?: BotPicker }) {
    this.pickColumn = opts?.pickColumn ?? defaultPickColumn;
  }

  /** Jake is always already there; the real room tells a new arrival about every player. */
  join(): FakeMessage {
    return { type: 'player-joined', username: JAKE_USERNAME };
  }

  getBoard(): Board {
    return this.board;
  }

  /** `deliver` gets Jake's reply once, after the think delay; the sender's own move is never echoed, as in
   * the real room. */
  receive(raw: string, deliver: (msg: FakeMessage) => void): void {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg?.type !== 'move' || this.ended) return;
    // Chess moves use this socket too and have no `column`; dropPiece(undefined) threw inside send(), before
    // the client's own dispatch. Ignore moves this server does not understand.
    if (!Number.isInteger(msg.column)) return;

    const result = dropPiece(this.board, msg.column, RED);
    if (!result) return; // illegal column: drop it
    this.board = result.board;

    const winLine = checkWin(this.board, { col: msg.column, row: result.row });
    const draw = !winLine && checkDraw(this.board);
    if (winLine || draw) {
      // Game over on the human's move: nothing for Jake to answer.
      this.ended = true;
      return;
    }

    this.timer = setTimeout(() => {
      const col = this.pickColumn(this.board, YELLOW, RED);
      const botResult = dropPiece(this.board, col, YELLOW);
      if (!botResult) { this.ended = true; return; }
      this.board = botResult.board;
      const botWin = checkWin(this.board, { col, row: botResult.row });
      const botDraw = !botWin && checkDraw(this.board);
      if (botWin || botDraw) this.ended = true;
      deliver({ type: 'move', username: JAKE_USERNAME, column: col });
    }, BOT_MOVE_DELAY_MS);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

// The subset of PartySocket that party-client.ts calls. Structural, so ReconnectingWebSocket internals
// need not be faked.
export interface PartySocketLike {
  addEventListener(type: string, cb: (ev: any) => void): void;
  removeEventListener?(type: string, cb: (ev: any) => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readyState: number;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;

/** Only `query.username` matters. */
export interface FakePartySocketOptions {
  host?: string;
  room?: string;
  party?: string;
  // The real client passes a function (it fetches a room pass); the fake only gets the plain form.
  query?: Record<string, string | undefined | null> | (() => Promise<Record<string, string | undefined | null>>);
}

export class FakePartySocket implements PartySocketLike {
  readyState = WS_CONNECTING;
  private listeners: Record<string, Set<(ev: any) => void>> = {
    open: new Set(), message: new Set(), close: new Set(), error: new Set(),
  };
  private server: FakeConnectFourServer;
  private openTimer: ReturnType<typeof setTimeout> | null;

  constructor(_options: FakePartySocketOptions, serverOverride?: FakeConnectFourServer) {
    this.server = serverOverride ?? new FakeConnectFourServer({ pickColumn: workbenchBotPicker() });
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      this.readyState = WS_OPEN;
      this.emit('open', {});
      // As the real room's onConnect does.
      this.emit('message', { data: JSON.stringify(this.server.join()) });
      // `?roomEnd=<code>`: the server's numbered room closes are otherwise unreachable here.
      const roomEnd = typeof location === 'undefined' ? 0 : Number(new URLSearchParams(location.search).get('roomEnd'));
      if (roomEnd >= 4000) setTimeout(() => this.serverClose(roomEnd), 400);
    }, OPEN_DELAY_MS);
  }

  addEventListener(type: string, cb: (ev: any) => void): void {
    this.listeners[type]?.add(cb);
  }

  removeEventListener(type: string, cb: (ev: any) => void): void {
    this.listeners[type]?.delete(cb);
  }

  private emit(type: string, ev: any): void {
    for (const cb of this.listeners[type] ?? []) cb(ev);
  }

  send(data: string): void {
    if (this.readyState !== WS_OPEN) return;
    this.server.receive(data, (msg) => this.emit('message', { data: JSON.stringify(msg) }));
  }

  /** No cleanup of ours ran, so the client must see the code. */
  private serverClose(code: number): void {
    if (this.readyState === WS_CLOSED) return;
    this.server.dispose();
    this.readyState = WS_CLOSED;
    this.emit('close', { code, reason: '' });
  }

  close(code = 1000, reason = ''): void {
    if (this.openTimer) { clearTimeout(this.openTimer); this.openTimer = null; }
    this.server.dispose();
    if (this.readyState === WS_CLOSED) return;
    this.readyState = WS_CLOSED;
    this.emit('close', { code, reason });
  }
}

// Read by install-mock.ts and GameLobby.tsx. `__workbenchStore` exists only after installMock(), so this
// is never true in the shipped app.
export function isWorkbenchAutoplay(): boolean {
  if (!isWorkbenchFakeParty()) return false;
  // `?autoplay=0` opts out: autoplay gives the film a live board at once, but makes the lobby unreachable.
  return new URLSearchParams(location.search).get('autoplay') !== '0';
}

// The fake socket follows `?signedIn=1` alone, so with autoplay off the lobby's Challenge button still
// never opens a production WebSocket.
export function isWorkbenchFakeParty(): boolean {
  if (typeof window === 'undefined' || !(window as any).__workbenchStore) return false;
  if (typeof location === 'undefined') return false;
  // Same switch as the mock `account` namespace.
  return new URLSearchParams(location.search).get('signedIn') === '1';
}
