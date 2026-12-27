// Share the frame budget across groups, including rapid successive opens.
const pending = new Set<() => void>();
const rowsPerFrame = 3;
let frame: number;

function revealRows() {
  let remaining = rowsPerFrame;
  for (const reveal of pending) {
    pending.delete(reveal);
    reveal();
    if (--remaining === 0) break;
  }
  if (pending.size) frame = requestAnimationFrame(revealRows);
}

// Row layout effects enqueue work before the table's passive effect.
// The table queues its open callback behind those rows, so the first visible
// frame includes even tall, stacked cells. Empty tables can open immediately.
export function afterGroupedRows(ready: () => void) {
  if (pending.size) return enqueueGroupedRow(ready);
  ready();
}

export function enqueueGroupedRow(task: () => void) {
  if (!pending.size) frame = requestAnimationFrame(revealRows);
  pending.add(task);
  return () => {
    pending.delete(task);
    if (!pending.size) cancelAnimationFrame(frame);
  };
}
