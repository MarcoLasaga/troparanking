/** @type {import('tailwindcss').Config} */
const token = (name) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg: token('bg'),
        fg: token('fg'),
        muted: token('muted'),
        line: token('line'),
        surface: token('surface'),
        sunken: token('sunken'),
        accent: token('accent'),
        'accent-fg': token('accent-fg'),
        danger: token('danger'),
      },
      fontFamily: {
        sans: ['"Geist Variable"', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'sans-serif'],
      },
      boxShadow: {
        pop: '0 12px 40px -12px rgb(0 0 0 / 0.28)',
        card: '0 1px 2px rgb(0 0 0 / 0.06)',
      },
      keyframes: {
        rise: { '0%': { transform: 'translateY(0)', opacity: '0' }, '15%': { opacity: '.7' }, '100%': { transform: 'translateY(-220px)', opacity: '0' } },
        drift: { '0%': { transform: 'translateX(0)' }, '100%': { transform: 'translateX(-50%)' } },
        pulseSoft: { '0%,100%': { opacity: '1' }, '50%': { opacity: '.35' } },
        shimmer: { '0%': { backgroundPosition: '-200% 0' }, '100%': { backgroundPosition: '200% 0' } },
      },
      animation: {
        rise: 'rise 9s ease-in infinite',
        drift: 'drift 14s linear infinite',
        pulseSoft: 'pulseSoft 1.4s ease-in-out infinite',
        shimmer: 'shimmer 1.6s linear infinite',
      },
    },
  },
  plugins: [],
};
