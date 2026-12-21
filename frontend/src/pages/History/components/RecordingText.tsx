import { useRef, useState, type HTMLAttributes } from "react";
import { Tooltip } from "antd";

type Props = HTMLAttributes<HTMLSpanElement> & {
  children: string;
  roomName?: boolean;
};

// Only measure the hovered/focused text. Watching every title and room name
// with a ResizeObserver makes resizing a full history page expensive.
export default function RecordingText({ children, roomName, ...props }: Props) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);

  function onOpenChange(next: boolean) {
    const node = ref.current;
    setOpen(
      !!node &&
        next &&
        (node.scrollWidth > node.clientWidth ||
          node.scrollHeight > node.clientHeight),
    );
  }

  return (
    <Tooltip
      title={children}
      open={open}
      onOpenChange={onOpenChange}
      trigger={["hover", "focus"]}
    >
      <span
        {...props}
        ref={ref}
        className={
          roomName ? "lr-history-room-name" : "lr-history-recording-title"
        }
      >
        {children}
      </span>
    </Tooltip>
  );
}
