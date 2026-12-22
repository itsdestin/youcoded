// The typesetter, its stylesheet and (through it) its fonts: one separate download, fetched the first time a formula is
// on screen (MathFormula.tsx). All of it ships inside the app, so it works offline. Import this only with `import()`.
import katex from 'katex';
import 'katex/dist/katex.min.css';

export default katex;
