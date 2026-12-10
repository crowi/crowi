/* The wordmark in two inks; global.css shows the one that suits the theme, so the choice needs no script. */
export function Logo({ className = 'h-6' }: { className?: string }) {
  return (
    <>
      <img src="/logo/crowi.png" alt="Crowi" width={500} height={121} className={`cw-logo-light w-auto ${className}`} />
      <img src="/logo/crowi-inverse.png" alt="" aria-hidden width={500} height={121} className={`cw-logo-dark w-auto ${className}`} />
    </>
  );
}
