/** The ShadowStack mark: data flowing through nodes into a dashed "shadow" node. */
export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg className="dr-logo" width={size} height={size} viewBox="0 0 48 48" aria-label="ShadowStack" role="img">
      <path d="M12 10h16a8 8 0 0 1 0 16H20a8 8 0 0 0 0 16h16" fill="none" stroke="var(--accent)" strokeWidth="3.2" strokeLinecap="round" />
      <circle cx="10" cy="10" r="5" fill="var(--accent)" />
      <circle cx="24" cy="26" r="4" fill="var(--hot)" />
      <circle cx="38" cy="42" r="4.6" fill="var(--panel)" stroke="var(--accent)" strokeWidth="2.4" strokeDasharray="3 2.4" />
    </svg>
  );
}

/** The same mark as an SVG string, for exports. */
export const logoSvg = (accent: string, hot: string, bg: string) =>
  `<path d="M12 10h16a8 8 0 0 1 0 16H20a8 8 0 0 0 0 16h16" fill="none" stroke="${accent}" stroke-width="3.2" stroke-linecap="round"/><circle cx="10" cy="10" r="5" fill="${accent}"/><circle cx="24" cy="26" r="4" fill="${hot}"/><circle cx="38" cy="42" r="4.6" fill="${bg}" stroke="${accent}" stroke-width="2.4" stroke-dasharray="3 2.4"/>`;
