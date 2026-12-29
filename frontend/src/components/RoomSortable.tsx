import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  createContext,
  useContext,
  useMemo,
  type CSSProperties,
  type HTMLAttributes,
  type PointerEvent,
  type ReactNode,
} from "react";
import type { Room } from "../types/room";
import { reorderVisibleRooms } from "../utils/room/roomOrder";

const INTERACTIVE_SELECTOR =
  "button, a, input, select, textarea, [role=button], [contenteditable=true], .ant-select, .ant-checkbox-wrapper, .ant-switch";

type SortMode = "card" | "table" | "management";
const SortContext = createContext(false);

type SortableProps = {
  allRooms: Room[];
  visibleRooms: Room[];
  mode: SortMode;
  disabled?: boolean;
  onReorder: (roomIds: string[]) => Promise<void>;
  children: ReactNode;
};

export function RoomSortableProvider({
  sortable = true,
  ...props
}: SortableProps & { sortable?: boolean }) {
  return sortable ? <ActiveRoomSortableProvider {...props} /> : props.children;
}

// New sensor options invalidate dnd-kit's activators for every draggable.
const pointerOptions = { activationConstraint: { distance: 3 } };
const keyboardOptions = { coordinateGetter: sortableKeyboardCoordinates };

function ActiveRoomSortableProvider({
  allRooms,
  visibleRooms,
  mode,
  disabled = false,
  onReorder,
  children,
}: SortableProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, pointerOptions),
    useSensor(KeyboardSensor, keyboardOptions),
  );
  // dnd-kit derives a suffix array for each item when the ID array changes.
  // Keep its identity across status updates, including IDs containing delimiters.
  const order = JSON.stringify(visibleRooms.map((room) => room.id));
  const visibleIds = useMemo<string[]>(() => JSON.parse(order), [order]);

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id || disabled) return;
    const sourceId = String(active.id);
    const targetId = String(over.id);
    const sourceIndex = visibleIds.indexOf(sourceId);
    const targetIndex = visibleIds.indexOf(targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const next = reorderVisibleRooms(
      allRooms,
      visibleIds,
      sourceId,
      targetId,
      sourceIndex < targetIndex ? "after" : "before",
    );
    if (next !== allRooms) void onReorder(next.map((room) => room.id));
  };

  return (
    <SortContext.Provider value={disabled}>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        autoScroll={{
          acceleration: 18,
          interval: 5,
          threshold: { x: 0.1, y: 0.1 },
        }}
        onDragEnd={handleDragEnd}
      >
        <SortableContext
          items={visibleIds}
          strategy={
            mode === "card" ? rectSortingStrategy : verticalListSortingStrategy
          }
        >
          {children}
        </SortableContext>
      </DndContext>
    </SortContext.Provider>
  );
}

// oxlint-disable-next-line react/only-export-components -- the hook shares this provider's private context
export function useRoomSortableItem(id: string, mode: SortMode) {
  const disabled = useContext(SortContext);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id,
    disabled,
    transition: { duration: 160, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
  });

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    const origin = event.target as HTMLElement;
    const interactive = origin.closest(INTERACTIVE_SELECTOR);
    if (interactive && interactive !== event.currentTarget) return;
    if (mode === "management" && !origin.closest(".lr-room-policy-drag"))
      return;
    if (mode === "card" && !origin.closest(".ant-card-head")) return;
    if (mode === "table" && !origin.closest("tr, td")) return;
    listeners?.onPointerDown?.(event);
  };

  const style: CSSProperties = {
    transform:
      mode === "card"
        ? CSS.Translate.toString(transform)
        : CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.38 : undefined,
    position: "relative",
    zIndex: isDragging ? 4 : undefined,
  };

  return {
    disabled,
    setNodeRef,
    style,
    attributes,
    listeners: listeners ? { ...listeners, onPointerDown } : { onPointerDown },
    isDragging,
  };
}

export function SortableRoomTableRow(
  props: HTMLAttributes<HTMLTableRowElement> & { "data-row-key"?: string },
) {
  const id = String(props["data-row-key"] ?? "");
  const sortable = useRoomSortableItem(id, "table");
  /* oxlint-disable react/refs -- dnd-kit exposes callback refs and reactive sortable values */
  return (
    <tr
      {...props}
      {...sortable.attributes}
      role="row"
      {...sortable.listeners}
      ref={sortable.setNodeRef}
      style={{ ...props.style, ...sortable.style }}
      className={`${props.className ?? ""} lr-sortable-row ${sortable.disabled ? "lr-sortable-row--disabled" : ""} ${sortable.isDragging ? "lr-sort-dragging" : ""}`}
    />
  );
  /* oxlint-enable react/refs */
}

export function StaticRoomTableRow(props: HTMLAttributes<HTMLTableRowElement>) {
  return (
    <tr
      {...props}
      role="row"
      tabIndex={0}
      aria-disabled
      className={`${props.className ?? ""} lr-sortable-row lr-sortable-row--disabled`}
    />
  );
}
