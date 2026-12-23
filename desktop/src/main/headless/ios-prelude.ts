// Loaded before every module of every iPhone bundle (the backend and each worker thread).
// The fills in ios-compat.ts must be in place before ANY module evaluates (a library building a `\p{…}`
// regex while loading fails the whole bundle), and a worker is a separate bundle with its own globals.
// ios/runtime/build-backend.mjs injects this file into every entry.
import { installIosCompat } from './ios-compat';

installIosCompat();
