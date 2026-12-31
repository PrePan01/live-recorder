import {
  Children,
  useLayoutEffect,
  useState,
  type ComponentProps,
} from "react";
import { enqueueGroupedRow } from "./groupedRowQueue";

export default function GroupedRecordingRow({
  children,
  ...props
}: ComponentProps<"tr"> & { "data-row-key"?: string }) {
  // Ant also uses this component for expanded warning rows.
  const [ready, setReady] = useState(props["data-row-key"] == null);
  useLayoutEffect(() => {
    if (!ready) return enqueueGroupedRow(() => setReady(true));
  }, [ready]);

  return (
    <tr {...props}>
      {ready ? (
        children
      ) : (
        <td colSpan={Children.count(children)} aria-busy="true" />
      )}
    </tr>
  );
}
