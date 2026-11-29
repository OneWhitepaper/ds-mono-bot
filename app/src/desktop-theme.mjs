// The desktop's MoMo theme uses the existing ID so the appearance picker and saved choices agree.
export const MOMO_DESKTOP_THEME_ID = 'deepseek'
export const MOMO_SECONDARY_INK = 'color-mix(in srgb,var(--bt-ink) 70%,transparent)'
export const MOMO_DESKTOP_THEME = {
  label: 'MoMo',
  css: `html body,html body[data-ds-dark-theme]{--bt-ink-2:${MOMO_SECONDARY_INK}}`,
  light: {
    bg: '#fdfaff', sidebar: '#f3edf9', bubble: '#f2eafa', card: '#fffdfd',
    text: '#2e203b', user: '#ede1f8', userText: '#362547', accent: '#6942b0',
  },
  dark: {
    bg: '#1b1624', sidebar: '#251d31', bubble: '#332740', card: '#2c2338',
    text: '#f4edf8', user: '#422f59', userText: '#faf0ff', accent: '#c6a0ff',
  },
}
