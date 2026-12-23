import type { EventEmitter } from 'node:events';
import { NoSecureStorageError } from './keychain-launch';

export type KeychainRequest = { operation: 'available' } | { operation: 'encrypt' | 'decrypt'; value: string };
export type KeychainFailure = 'unavailable' | 'encrypt' | 'decrypt';
export type KeychainResponse = { ok: true; value: string | boolean } | { ok: false; code: KeychainFailure };

// Only this module's fixed, credential-free messages cross the store boundary.
export class KeychainTransportError extends Error {
  /** As keychainError (secret-storage-errors.ts). */
  readonly errorCode = 'keychain';
}

export class KeychainHelperError extends KeychainTransportError {
  constructor(public readonly code: KeychainFailure) {
    super(`YouCoded could not ${code === 'unavailable' ? 'open secure storage for' : code === 'encrypt' ? 'lock' : 'unlock'} the saved key or sign-in. Try again.`);
  }
}

type Child = Pick<EventEmitter, 'on' | 'removeListener'> & {
  send(message: KeychainRequest, callback?: (error: Error | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
};
type Pending = {
  request: KeychainRequest;
  resolve(value: string | boolean): void;
  reject(error: Error): void;
};

/** One request at a time. A failed helper is never reused (Chromium caches a failed Linux key
 *  setup for the process lifetime); a successful one is kept warm. */
export class KeychainClient {
  private child: Child | null = null;
  private queue: Pending[] = [];
  private active: Pending | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly start: () => Child, private readonly timeoutMs = 60_000) {}

  request(request: KeychainRequest): Promise<string | boolean> {
    if (this.closed) return Promise.reject(new KeychainTransportError('YouCoded’s password storage has closed.'));
    return new Promise((resolve, reject) => {
      this.queue.push({ request, resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    if (this.active || this.closed || !this.queue.length) return;
    this.active = this.queue.shift()!;
    try {
      if (!this.child) {
        this.child = this.start();
        this.child.on('message', this.onMessage);
        this.child.on('error', this.onError);
        this.child.on('exit', this.onExit);
        this.child.on('disconnect', this.onDisconnect);
      }
      const child = this.child;
      const active = this.active;
      this.timer = setTimeout(() => this.fail(new KeychainTransportError('Your computer’s password storage took too long to answer. Unlock your system keychain and try again.')), this.timeoutMs);
      // A retired child's callback must not fail a later request.
      child.send(active.request, (error) => {
        if (error && this.child === child && this.active === active) this.onError();
      });
    } catch (error) {
      // A known reason is shown as itself; never invent a cause.
      this.fail(error instanceof NoSecureStorageError
        ? new KeychainTransportError(error.message)
        : new KeychainTransportError('YouCoded could not reach your computer’s password storage. Try again.'));
    }
  }

  private onMessage = (message: unknown): void => {
    if (!this.active) return;
    if (!message || typeof message !== 'object') return this.fail(new KeychainTransportError('YouCoded could not understand the answer from your computer’s password storage.'));
    const response = message as Partial<KeychainResponse>;
    if (response.ok === false && 'code' in response && ['unavailable', 'encrypt', 'decrypt'].includes(response.code!)) {
      return this.fail(new KeychainHelperError(response.code!));
    }
    if (response.ok !== true || !('value' in response) || typeof response.value !== (this.active.request.operation === 'available' ? 'boolean' : 'string')) {
      return this.fail(new KeychainTransportError('YouCoded could not understand the answer from your computer’s password storage.'));
    }
    const active = this.active;
    this.clearActive();
    if (response.value === false) {
      this.retire();
      for (const pending of this.queue.splice(0)) {
        if (pending.request.operation === 'available') pending.resolve(false);
        else pending.reject(new KeychainHelperError('unavailable'));
      }
    }
    active.resolve(response.value!);
    this.pump();
  };

  // Never echo native error payloads: the transport carries credentials.
  private onError = (): void => this.fail(new KeychainTransportError('YouCoded lost its connection to your computer’s password storage. Try again.'));
  private onExit = (): void => this.fail(new KeychainTransportError('Password storage stopped before it finished. Try again.'));
  private onDisconnect = (): void => this.fail(new KeychainTransportError('Password storage disconnected. Try again.'));

  private clearActive(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.active = null;
  }

  private fail(error: Error): void {
    const active = this.active;
    this.clearActive();
    this.retire();
    active?.reject(error);
    // Fail all waiters, so one failure does not open a wallet prompt per waiter.
    for (const pending of this.queue.splice(0)) pending.reject(error);
  }

  private retire(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.removeListener('message', this.onMessage);
    child.removeListener('error', this.onError);
    child.removeListener('exit', this.onExit);
    child.removeListener('disconnect', this.onDisconnect);
    // A final asynchronous send error can arrive after teardown.
    child.on('error', () => undefined);
    // SIGKILL: a synchronous wallet call can block graceful exit, and the helper owns no files.
    child.kill('SIGKILL');
  }

  /** Stop an idle helper (it would hold memory all session); a later request starts a fresh one.
   *  Never interrupts a request in flight. */
  release(): void {
    if (!this.active && !this.queue.length) this.retire();
  }

  dispose(): void {
    this.closed = true;
    this.fail(new KeychainTransportError('YouCoded’s password storage has closed.'));
  }
}
