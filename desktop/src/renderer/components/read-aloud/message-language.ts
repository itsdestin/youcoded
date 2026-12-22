// Which of the basic voice's languages a message is written in (card 267, owner 2026-12-22: "automatic language selection is probably fine").
// WHY our own few lines and not a library: only eight languages matter, a wrong answer costs a download offer in the wrong language, and "not sure" is a fine answer (the
// person's own voice then reads it). So it counts everyday little words, which every real sentence is full of, and answers only when one language clearly leads.
import type { BasicLang } from '../../../shared/tts-types';

const WORDS: Partial<Record<BasicLang, string>> = {
  en: 'the and of to is that it for you with this are be on not have was your from can will what we they but or if would there i my do has by an at which',
  es: 'el la los las de que y en un una es por con para se no lo su del al como más pero sus le ya este esta sí porque cuando muy sin sobre también hay puedes está son tu si qué te',
  fr: 'le la les des de et un une est que qui dans pour pas sur vous je ce il elle au aux du avec ne se sont plus mais nous cette ou votre être tu fait comme peut si ces en vos leur',
  de: 'der die das und ist nicht ein eine zu den mit von für auf sie es im dem auch ich wir als wird sind oder aber wie bei nach werden kann haben einen sich dass wenn du ihr noch nur aus',
  it: 'il la le di che e un una è per con non in del della sono si ma come più anche i gli al nel questo questa se lo da puoi ha alla dei delle hai tuo tua perché cosa ti',
  pt: 'o a os as de que e em um uma é para com não se do da por mais como mas ao dos das na no você isso está são ou seu sua foi também já este esta pode ser muito tem',
};
/** Neighbours the basic voice does not speak. WHY counted at all: Dutch shares "je" and "en" with French, and without its own list it passed for French. When one of these leads, the answer is "not sure". */
const NEIGHBOURS = [
  'de het een en van ik je dat is niet op te zijn met voor die er heb hij ze we aan maar om ook als dan nog bij deze naar kan wat door hebt mijn uit wel kunt', // Dutch
  'och att det som en på är av för med den till inte har jag de ett om du var kan så men från vi han hon din dig denna när eller ska', // Swedish
  'og at det som en på er af for med den til ikke har jeg de et om du var kan så men fra vi han hun din dig denne når eller skal av', // Danish, Norwegian
  'și de la în a cu pe că nu este un o să din care mai pentru ce sunt fi au am dar sau ai acest această poți', // Romanian
  'el la els les de que i en un una és per amb no es al del més però com pots aquest aquesta són o si ha he teu', // Catalan
  'w i na z do nie się że to jest o jak po co za ale od czy tak przez dla są tym które twój możesz', // Polish
  've bir bu için ile da de ne o çok daha gibi var ama olarak en mi ben sen senin', // Turkish
];
const SETS = [...Object.entries(WORDS), ...NEIGHBOURS.map((w) => [null, w] as const)].map(([lang, w]) => ({ lang: lang as BasicLang | null, set: new Set(w!.split(' ')) }));
/** English's little words, and the ones other languages share with everyday English. */
const ENGLISH = new Set(`${WORDS.en} no me so in as do on he use set per con come die son sin more no-op via`.split(' '));
/** WHY a cut: a few hundred words settle it, and a long reply is not worth reading twice. */
const LOOK_AT = 4000;

/** The message's language, or null when it is too short, mixed, or in a language the basic voice does not have. */
export function messageLanguage(text: string): BasicLang | null {
  const s = text.slice(0, LOOK_AT).toLowerCase();
  const letters = s.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 2) return null;
  // Two alphabets settle it by themselves. Ukrainian and Belarusian letters mean it is not Russian; Marathi and Nepali share Hindi's alphabet and are read as Hindi.
  if ((s.match(/\p{Script=Cyrillic}/gu)?.length ?? 0) > letters / 2) return /[іїєґў]/.test(s) ? null : 'ru';
  if ((s.match(/\p{Script=Devanagari}/gu)?.length ?? 0) > letters / 2) return 'hi';
  // WHY single letters never count: "e.g.", "i.e.", "-o" and "npm i" are ordinary in English messages, and e, i, o, a are whole words in Portuguese and Italian.
  const words = (s.match(/\p{L}+/gu) ?? []).filter((w) => w.length > 1);
  const scores = SETS.map(({ lang, set }) => ({ lang, set, n: words.reduce((n, w) => n + (set.has(w) ? 1 : 0), 0) })).sort((a, b) => b.n - a.n);
  const [first, second] = scores;
  // WHY a smaller lead over a neighbour: Spanish and Catalan share most little words, and Catalan read as Spanish is a small mistake.
  // At least three little words, a fifth of the text, and a clear lead: Spanish and Portuguese share many, and Dutch or Swedish must not pass for German.
  // Another language must also show two different words English does not have ("no", "me", "in" prove nothing).
  if (first.lang !== 'en' && new Set(words.filter((w) => first.set.has(w) && !ENGLISH.has(w))).size < 2) return null;
  return first.n >= 3 && first.n >= words.length * 0.2 && first.n >= second.n * (second.lang ? 1.3 : 1.1) ? first.lang : null;
}
