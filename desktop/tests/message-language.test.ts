// Which language a message is in (card 267, owner 2026-12-22: automatic). A wrong answer offers a download in the wrong language, so "not sure" (null) must win when it is close.
import { describe, it, expect } from 'vitest';
import { messageLanguage } from '../src/renderer/components/read-aloud/message-language';
import { sentencesOf } from '../src/renderer/components/read-aloud/speakable';

describe('messageLanguage', () => {
  it.each([
    ['en', 'I went through your budget and found three expenses you can cut this month. Do you want me to make a list?'],
    ['es', 'He revisado tu presupuesto y encontré tres gastos que puedes recortar este mes.'],
    ['fr', "J'ai vérifié ton budget et j'ai trouvé trois dépenses que tu peux réduire ce mois-ci."],
    ['de', 'Ich habe dein Budget geprüft und drei Ausgaben gefunden, die du diesen Monat kürzen kannst.'],
    ['it', 'Ho controllato il tuo bilancio e ho trovato tre spese che puoi ridurre questo mese.'],
    ['pt', 'Revisei o seu orçamento e encontrei três gastos que você pode cortar este mês.'],
    ['ru', 'Я проверил твой бюджет и нашёл три расхода.'],
    ['hi', 'मैंने आपका बजट देखा और तीन खर्च मिले।'],
  ])('knows %s', (lang, text) => expect(messageLanguage(text)).toBe(lang));

  it('knows Spanish with English product names and file names in it', () => {
    expect(messageLanguage('He abierto el archivo budget-final.xlsx en Google Sheets y la suma de la columna está mal, por eso no se ve en el dashboard.')).toBe('es');
  });
  it.each([
    ['nothing much', 'OK.'], ['a name', 'Sofia Pablo'], ['a list of files', 'package.json, README.md, index.html, style.css'], ['numbers', '12 + 30 = 42'], ['empty', ''],
    ['Dutch', 'Ik heb je begroting bekeken en drie uitgaven gevonden die je deze maand kunt schrappen.'],
    ['Polish', 'Sprawdziłem twój budżet i znalazłem trzy wydatki, które możesz obciąć w tym miesiącu.'],
    ['Catalan', 'He revisat el teu pressupost i he trobat tres despeses que pots retallar aquest mes.'],
    ['Romanian', 'Am verificat bugetul și am găsit trei cheltuieli pe care le poți reduce în această lună.'],
    ['Danish', 'Jeg har kigget på dit budget og fundet tre udgifter, som du kan skære ned på denne måned.'],
    ['Swedish', 'Jag har gått igenom din budget och hittat tre utgifter som du kan skära ner den här månaden.'],
    ['Ukrainian', 'Я перевірив твій бюджет і знайшов три витрати.'], ['Japanese', '予算を確認して、今月減らせる支出を三つ見つけました。'],
  ])('is not sure about %s', (_n, text) => expect(messageLanguage(text)).toBeNull());
});

describe('short English with letters and flags in it (review, 2026-12-22)', () => {
  it.each(['Yes — use a flag, e.g. -i or -o.', 'Set it in vite.config.ts, i.e. under server.', 'It is a no-op, so no change.', 'Run `npm i` in a folder, e.g. src.', 'No, a or e, i or o, no.', 'Come in, die son, me no per se.'])('%s', (t) => {
    expect([null, 'en']).toContain(messageLanguage(t));
  });
});

describe('sentences in other alphabets', () => {
  it('cuts before accented and Cyrillic capitals, Spanish opening marks, and after the Hindi bar', () => {
    expect(sentencesOf('Es tarde. ¿Vienes? Él no.')).toEqual(['Es tarde.', '¿Vienes?', 'Él no.']);
    expect(sentencesOf('Уже поздно. Я иду.')).toEqual(['Уже поздно.', 'Я иду.']);
    expect(sentencesOf('मैं आया। वह गया।')).toEqual(['मैं आया।', 'वह गया।']);
  });
});
