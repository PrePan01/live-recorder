const layouts = [
  {
    mode: "wide",
    room: 373,
    time: 220,
    media: 164,
    status: 120,
    extras: 130,
    actions: 138,
  },
  {
    mode: "medium",
    room: 311,
    time: 211,
    media: 151,
    status: 111,
    extras: 130,
    actions: 138,
  },
  {
    mode: "compact",
    room: 259,
    time: 196,
    media: 141,
    status: 108,
    extras: 126,
    actions: 138,
  },
  {
    mode: "narrow",
    room: 199,
    time: 121,
    media: 126,
    status: 108,
    extras: 123,
    actions: 138,
  },
  {
    mode: "combined",
    room: 199,
    time: 0,
    media: 126,
    status: 108,
    extras: 123,
    actions: 138,
  },
  {
    mode: "vertical",
    room: 184,
    time: 0,
    media: 126,
    status: 108,
    extras: 118,
    actions: 94,
  },
  {
    mode: "stacked",
    room: 166,
    time: 0,
    media: 126,
    status: 0,
    extras: 118,
    actions: 94,
  },
] as const;

export const selectionWidth = 36;
export const groupInset = 34; // 16px padding and 1px border on each side

export function historyLayout(width: number) {
  const available = width - selectionWidth;
  return (
    layouts.find(
      ({ room, time, media, status, extras, actions }) =>
        room + time + media + status + extras + actions <= available,
    ) ?? layouts[layouts.length - 1]
  );
}
export type HistoryLayout = ReturnType<typeof historyLayout>;

// Let the browser allocate spare room without rebuilding every cell on resize.
// The minimum protects the title when other columns are manually enlarged.
export function fitTitleColumn<T extends { width?: string | number }>(
  columns: T[],
  inset: number,
): T[] {
  const [title, ...rest] = columns;
  if (!title) return columns;
  const reserved = rest.reduce((sum, col) => sum + Number(col.width), inset);
  return [
    { ...title, width: `max(${title.width}px, 100cqi - ${reserved}px)` },
    ...rest,
  ];
}
