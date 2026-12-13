/** The same artwork as the tab and installed app. The adjacent wordmark provides its name. */
export function BrandMark({ size = 44 }: { size?: number }) {
  return <img className="brand-mark" src={`${import.meta.env.BASE_URL}icon.svg`} width={size} height={size} alt="" />;
}

export default function Brand({ compact = false }: { compact?: boolean }) {
  return <span className="brand-lockup"><BrandMark size={compact ? 22 : 42} />Convault</span>;
}
