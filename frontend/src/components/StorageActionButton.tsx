import {
  CheckOutlined,
  CloseOutlined,
  EditOutlined,
  ReloadOutlined,
  UndoOutlined,
} from "@ant-design/icons";
import { Button, Tooltip, type ButtonProps } from "antd";

const actions = {
  edit: { icon: EditOutlined, label: "修改存储上限" },
  apply: { icon: CheckOutlined, label: "应用修改" },
  remove: { icon: CloseOutlined, label: "从清理列表移除并保护录像" },
  restore: { icon: UndoOutlined, label: "恢复自动清理" },
  review: { icon: ReloadOutlined, label: "重新核对" },
};

type Props = Pick<ButtonProps, "loading" | "disabled" | "onClick"> & {
  action: keyof typeof actions;
  target: string;
};

export function StorageActionButton({ action, target, ...props }: Props) {
  const { icon: Icon, label } = actions[action];
  return (
    <Tooltip title={label}>
      <Button
        {...props}
        type="text"
        size="small"
        className={`lr-storage-action lr-storage-action--${action}`}
        aria-label={`${label}，${target}`}
        icon={<Icon aria-hidden="true" />}
      />
    </Tooltip>
  );
}
