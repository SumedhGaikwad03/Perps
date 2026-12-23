import type React from "react";

interface TokenBadgeProps {
  symbol: string;
  size?: "sm" | "md";
}

export const TokenBadge: React.FC<TokenBadgeProps> = ({
  symbol,
  size = "md",
}) => {
  const base =
    symbol
      .replace(/-PERP$/i, "")
      .split(/[-_/]/)[0]
      ?.trim()
      .toUpperCase() || "";
  const dimensions = size === "sm" ? "h-5 w-5 text-[10px]" : "h-6 w-6 text-xs";

  if (base === "BTC") {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-full bg-[#f7931a] font-bold text-white shadow-sm ${dimensions}`}
        aria-hidden="true"
      >
        <svg
          viewBox="0 0 24 24"
          className="h-3.5 w-3.5 fill-current"
          aria-hidden="true"
        >
          <path d="M14.7 11.4c1-.5 1.6-1.3 1.4-2.6-.2-1.6-1.4-2.2-3.1-2.4V4.5h-1.3v1.8h-1V4.5H9.4v1.9H7v1.4h1c.5 0 .7.2.7.6v7.1c0 .3-.1.5-.6.5H7v1.5h2.4v1.9h1.3v-1.9h1v1.9H13v-1.9c2.2-.1 3.6-.8 3.9-2.8.2-1.4-.4-2.3-2.2-3.3zm-4-3.6c1 0 2.5.1 2.5 1.2s-1.5 1.3-2.5 1.3V7.8zm0 6.9v-2.8c1.2 0 3 .1 3 1.4s-1.8 1.4-3 1.4z" />
        </svg>
      </span>
    );
  }

  if (base === "ETH") {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-full bg-[#627eea] font-bold text-white shadow-sm ${dimensions}`}
        aria-hidden="true"
      >
        <svg
          viewBox="0 0 24 24"
          className="h-3.5 w-3.5 fill-current"
          aria-hidden="true"
        >
          <path d="M12 2.5 6.3 12l5.7 3.4L17.7 12 12 2.5zm0 14.3-5.7-3.4L12 21.5l5.7-8.1-5.7 3.4z" />
        </svg>
      </span>
    );
  }

  if (base === "SOL") {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#9945ff] via-[#14f195] to-[#00d1ff] font-bold text-[#0e0f14] shadow-sm ${dimensions}`}
        aria-hidden="true"
      >
        <svg
          viewBox="0 0 24 24"
          className="h-3.5 w-3.5 fill-current"
          aria-hidden="true"
        >
          <path d="M6.8 7.5h11.4l-1.5 1.9H5.3l1.5-1.9zm0 7.1h11.4l-1.5 1.9H5.3l1.5-1.9zm9.9-3.5H5.3l1.5 1.9h11.4l-1.5-1.9z" />
        </svg>
      </span>
    );
  }

  if (base === "USDC" || base === "USD") {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-full bg-[#2775ca] font-bold text-white shadow-sm ${dimensions}`}
        aria-hidden="true"
      >
        $
      </span>
    );
  }

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-full border border-white/10 bg-surface font-bold text-slate-200 ${dimensions}`}
      aria-hidden="true"
    >
      {base.slice(0, 2) || "?"}
    </span>
  );
};
