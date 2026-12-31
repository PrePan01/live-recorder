import { Spin, Typography, type SpinProps } from "antd";

export function LoadingSpin(props: SpinProps) {
  return <Spin delay={150} {...props} />;
}

interface Props {
  label?: string;
  title?: string;
}

export default function RouteLoading({ label, title }: Props) {
  return (
    <div role="status" aria-label={label ?? "正在加载页面"} className="lr-route-loading">
      {title && (
        <div className="lr-page-header" aria-hidden="true">
          <Typography.Title level={4}>{title}</Typography.Title>
        </div>
      )}
      <div className="lr-route-placeholder" aria-hidden="true">
        {!label && (
          <div className="lr-route-skeleton">
            <span />
            <span />
            <span />
          </div>
        )}
        <LoadingSpin />
      </div>
    </div>
  );
}
