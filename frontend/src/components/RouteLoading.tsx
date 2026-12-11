import { Spin } from "antd";

export default function RouteLoading({ label = "正在加载页面" }: { label?: string }) {
  return (
    <div role="status" aria-label={label} className="lr-route-loading">
      <Spin />
    </div>
  );
}
