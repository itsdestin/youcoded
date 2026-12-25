/** The YouCoded name with its tagline under it: setup's logo. */
export function BrandWordmark({ size, tagline }: { size: number | string; tagline: 'stack' | 'none' }) {
  // em units: the size follows the window.
  return (
    <div className="flex flex-col items-center select-none" style={{ fontSize: size, lineHeight: 'normal' }} aria-label="YouCoded" role="img">
      <span className="brand-name" style={{ fontSize: '1em' }}>
        <span className="brand-name__you">you</span>coded
      </span>
      {/* The tagline has its own line with a pull-up, or it sits on the "y". */}
      {tagline === 'stack' && (
        <div style={{ marginTop: `${-6 / 36}em`, fontSize: `${16 / 36}em`, lineHeight: 'normal' }}>
          <span className="brand-tagline inline-block" style={{ fontSize: `${0.34 * 36 / 16}em` }}>open source everything</span>
        </div>
      )}
    </div>
  );
}
