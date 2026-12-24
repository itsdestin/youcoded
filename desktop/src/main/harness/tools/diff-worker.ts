// Compares one large edit off the main thread (diffHunks in ./edit.ts). Plain JS, no project imports.
import { parentPort, workerData } from 'worker_threads';
import { structuredPatch } from 'diff';

export interface DiffJob { oldText: string; newText: string; filePath: string }

const { oldText, newText, filePath } = workerData as DiffJob;
parentPort?.postMessage(structuredPatch(filePath, filePath, oldText, newText).hunks);
