const paths = {
  search: 'M20.5 20.5 16 16 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
  plus: 'M12 5v14M5 12h14',
  menu: 'M3 6h18M3 12h18M3 18h18',
  settings: 'M10 3 9 5.2l-1.7 1L5 6 3 9.5l1.4 1.9v1.2L3 14.5 5 18l2.3-.2 1.7 1L10 21h4l1-2.2 1.7-1 2.3.2 2-3.5-1.4-1.9v-1.2L21 9.5 19 6l-2.3.2-1.7-1L14 3Z M15.2 12a3.2 3.2 0 1 1-6.4 0 3.2 3.2 0 0 1 6.4 0Z',
  down: 'm6 9 6 6 6-6', right: 'm9 6 6 6-6 6', arrow: 'M5 12h14m-6-6 6 6-6 6',
  external: 'M7 17 18 6M7 6h11v11', check: 'm5 12 4 4 10-10',
  edit: 'm15 5 4 4M4 20l4.5-1L21 6.5 17.5 3 5 15.5Z',
  refresh: 'M20 10a8 8 0 1 0-.5 6M20 4v6h-6',
  layout: 'M3 3h7v10H3zM14 3h7v6h-7zM3 17h7v4H3zM14 13h7v8h-7z',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5',
  moon: 'M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10Z',
  sort: 'M8 4v16m-4-4 4 4 4-4M16 20V4m-4 4 4-4 4 4',
  history: 'M3 11a9 9 0 1 1 2.6 7.4M3 5v6h6m3-4v5l3 2',
  send: 'M3 10 21 3l-6 18-4-7-8-4ZM11 14 21 3',
  backup: 'M4 14v6h16v-6M12 3v12m-5-5 5 5 5-5',
  pve: 'm12 2 10 5-10 5L2 7ZM2 12l10 5 10-5M2 17l10 5 10-5',
  fnos: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 12h18M7 8h.1M7 16h.1M14 8h3m-3 8h3',
  localdns: 'M3 10a8 8 0 1 0 16 0 8 8 0 1 0-16 0ZM3 10h16M11 2c-4 4-4 12 0 16 4-4 4-12 0-16Zm6 14 5 6',
  linux: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM7 9l3 3-3 3m6 0h4',
  ros: 'M4 13h16a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2ZM6 17h.1M10 17h.1M16 17h2M12 13V9m-3-1a4.5 4.5 0 0 1 6 0M6 5a9 9 0 0 1 12 0',
  host: 'M3 4h18v13H3zM8 21h8m-4-4v4M7 9l2 2-2 2m5 0h4',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  play: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM10 8l6 4-6 4Z',
  cloud: 'M7 19a5 5 0 1 1 .5-10 6 6 0 0 1 11.7 2A4 4 0 0 1 18 19Z',
  home: 'm2 11 10-8 10 8M5 9v12h5v-7h4v7h5V9',
};

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}
