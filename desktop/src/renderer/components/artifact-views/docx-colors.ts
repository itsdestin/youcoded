import JSZip from 'jszip';

// The Word converter drops text colours and can only map a highlight to a class. So each run's colour and highlight
// travel through it as ONE made-up highlight name, and paintDocxColors turns the class that comes out into a style.
const HIGHLIGHTS: Record<string, string> = {
  yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff', blue: '#0000ff', red: '#ff0000',
  darkBlue: '#000080', darkCyan: '#008080', darkGreen: '#008000', darkMagenta: '#800080', darkRed: '#800000',
  darkYellow: '#808000', darkGray: '#808080', lightGray: '#c0c0c0', black: '#000000', white: '#ffffff',
};
const LIGHT_INK = new Set(['blue', 'darkBlue', 'darkCyan', 'darkGreen', 'darkMagenta', 'darkRed', 'black']);
// Each distinct pair becomes a rule the converter checks on every run; a crafted file could hold thousands.
const MAX_PAIRS = 200;

export async function carryDocxColors(bytes: ArrayBuffer): Promise<{ bytes: ArrayBuffer; styleMap: string[] }> {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const file = zip.file('word/document.xml');
    if (!file) return { bytes, styleMap: [] };
    const names = new Set<string>();
    // A tracked change repeats the OLD formatting inside the new.
    const xml = (await file.async('string')).replace(/<w:rPrChange\b[\s\S]*?<\/w:rPrChange>/g, '')
      .replace(/<w:rPr>([\s\S]*?)<\/w:rPr>/g, (whole, props: string) => {
        const color = /<w:color\b[^>]*\bw:val="([0-9a-fA-F]{6})"/.exec(props)?.[1].toLowerCase();
        const mark = /<w:highlight\b[^>]*\bw:val="(\w+)"/.exec(props)?.[1];
        // Black is the ordinary ink, which the theme supplies.
        const ink = color && color !== '000000' ? color : '';
        const back = mark && Object.hasOwn(HIGHLIGHTS, mark) ? mark : '';
        if (!ink && !back) return whole;
        const name = `yc-ink-${ink || 'none'}-${back || 'none'}`;
        if (!names.has(name) && names.size >= MAX_PAIRS) return whole;
        names.add(name);
        return `<w:rPr>${props.replace(/<w:highlight\b[^>]*\/>/g, '')}<w:highlight w:val="${name}"/></w:rPr>`;
      });
    if (!names.size) return { bytes, styleMap: [] };
    zip.file('word/document.xml', xml);
    return { bytes: await zip.generateAsync({ type: 'arraybuffer' }), styleMap: [...names].map((n) => `highlight[color='${n}'] => span.${n}`) };
  } catch {
    // Unreadable here: the converter gets the file as it is and reports what is wrong with it.
    return { bytes, styleMap: [] };
  }
}

export function paintDocxColors(html: string): string {
  return html.replace(/<span class="yc-ink-([0-9a-f]{6}|none)-(\w+)">/g, (_all, ink: string, mark: string) => {
    const back = HIGHLIGHTS[mark];
    // Off a highlight the page may be dark, so the colour leans toward the theme's own ink to stay readable.
    const color = back ? (ink !== 'none' ? `#${ink}` : LIGHT_INK.has(mark) ? '#ffffff' : '#000000') : `color-mix(in oklab, #${ink} 80%, var(--fg))`;
    return `<span style="color:${color}${back ? `;background-color:${back}` : ''}">`;
  });
}
