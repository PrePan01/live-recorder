export type Box = Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">;

export interface Move {
  from: Box;
  to: Box;
  resizeX?: boolean;
  resizeY?: boolean;
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;

// Map interpolated viewport coordinates into the moving parent's coordinate
// space. Counter-scale the content so letters and icons keep their proportions.
export function flipAt(move: Move, parent: Move | undefined, t: number) {
  const { from, to } = move;
  const px = parent?.resizeX
    ? mix(parent.from.width / parent.to.width, 1, t)
    : 1;
  const py = parent?.resizeY
    ? mix(parent.from.height / parent.to.height, 1, t)
    : 1;
  const x = mix(from.left, to.left, t);
  const y = mix(from.top, to.top, t);
  return {
    x: parent
      ? (x - mix(parent.from.left, parent.to.left, t)) / px -
        (to.left - parent.to.left)
      : x - to.left,
    y: parent
      ? (y - mix(parent.from.top, parent.to.top, t)) / py -
        (to.top - parent.to.top)
      : y - to.top,
    sx: (move.resizeX ? mix(from.width / to.width, 1, t) : 1) / px,
    sy: (move.resizeY ? mix(from.height / to.height, 1, t) : 1) / py,
  };
}

export function flipFrames(move: Move, parent?: Move) {
  const start = flipAt(move, parent, 0);
  if (
    Math.abs(start.x) < 0.5 &&
    Math.abs(start.y) < 0.5 &&
    Math.abs(start.sx - 1) < 0.005 &&
    Math.abs(start.sy - 1) < 0.005
  )
    return [];
  const steps =
    parent?.resizeX || parent?.resizeY ? [0, 0.25, 0.5, 0.75, 1] : [0, 1];
  return steps.map((t) => {
    const { x, y, sx, sy } = flipAt(move, parent, t);
    return {
      transformOrigin: "0 0",
      transform: `translate(${x}px, ${y}px) scale(${sx}, ${sy})`,
    };
  });
}
