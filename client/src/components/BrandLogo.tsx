interface BrandLogoProps {
  size?: number;
}

/**
 * Taobao-inspired rounded squircle SVG emblem in crisp Apple HIG white-on-blue style:
 * Pure white squircle (#FFFFFF) with subtle Apple Blue hairline border,
 * featuring Apple System Blue (#0071E3) 「淘」 mark and express-courier smile arc.
 */
export function BrandLogo({ size = 30 }: BrandLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
      className="kv-brand-logo"
    >
      <rect
        x="1.25"
        y="1.25"
        width="33.5"
        height="33.5"
        rx="9.5"
        fill="#FFFFFF"
        stroke="#0071E3"
        strokeOpacity="0.28"
        strokeWidth="1.5"
      />
      <text
        x="18"
        y="22.8"
        textAnchor="middle"
        fill="#0071E3"
        fontSize="18.5"
        fontWeight="700"
        fontFamily="'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei', sans-serif"
      >
        淘
      </text>
      <path
        d="M9.5 27.6C13.8 31.1 21.6 31.1 26.6 27.4"
        stroke="#0071E3"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M24.2 26.5L27 27.2L25.8 29.8"
        stroke="#0071E3"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
