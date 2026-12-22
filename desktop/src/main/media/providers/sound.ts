// Picks the sound client by the maker's service. Each makeSound makes ONE request, no retry (design §6).
import type { SoundRequest, SoundResult } from '../types';
import { makeSound as googleSound } from './google-speech';
import { makeSound as openaiSound } from './openai-speech';
import { makeSound as openrouterSound } from './openrouter-speech';

export const makeSound = (service: 'openai' | 'google' | 'openrouter', req: SoundRequest): Promise<SoundResult> =>
  (service === 'google' ? googleSound(req) : service === 'openrouter' ? openrouterSound(req) : openaiSound(req));
