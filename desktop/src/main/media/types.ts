// Shared shapes for the picture providers (card 267 task 3, design §2).
/** The shapes the assistant may ask for (design D-shape). Each provider maps these to its own field. */
export type PictureAspect = '1:1' | '16:9' | '9:16' | '4:3' | '3:4';

export interface PictureRequest {
  key: string;
  model: string;
  prompt: string;
  aspect: PictureAspect;
  /** The attached picture to edit, when there is one. */
  inputImage?: { bytes: Uint8Array; mime: string };
  signal?: AbortSignal;
  /** Test seam; production uses the global fetch like provider-registry.ts does. */
  fetch?: typeof fetch;
}

export interface PictureResult {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
  /** Dollars. From the service (costComputed false) or computed from its token counts (true). */
  costUsd?: number;
  costComputed: boolean;
}
