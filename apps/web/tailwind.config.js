/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        canvas: "#0e0f14",
        panel: "#14151b",
        surface: "#202127",
        surfaceHover: "#2a2d36",
        borderDark: "rgba(255, 255, 255, 0.06)",
        bid: "#00c278",
        "bid-dim": "rgba(0, 194, 120, 0.14)",
        ask: "#fd4b4e",
        "ask-dim": "rgba(253, 75, 78, 0.14)",
        accent: "#3b82f6",
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "sans-serif"],
        mono: [
          "JetBrains Mono",
          "SF Mono",
          "Roboto Mono",
          "Menlo",
          "monospace",
        ],
      },
    },
  },
  plugins: [],
};
