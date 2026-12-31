import { retryableLazy } from "../../../routes/retryableLazy";
// 图表卡片组件
import { Suspense } from "react";
import type { ReactNode } from "react";
import { Card, Empty } from "antd";
import { LoadingSpin } from "../../../components/RouteLoading";
import type { EChartsOption } from "echarts";

const EChartCanvas = retryableLazy(() => import("./EChartCanvas"));

interface Props {
  title: ReactNode;
  extra?: ReactNode;
  option: EChartsOption | null;
  loading?: boolean;
  empty?: boolean;
  emptyText?: string;
  height?: number;
  /** 测试/走查定位用 */
  chartName: string;
}

export function EChartCard({
  title,
  extra,
  option,
  loading = false,
  empty = false,
  emptyText = "该区间暂无数据",
  height = 300,
  chartName,
}: Props) {
  return (
    <Card
      title={title}
      extra={extra}
      styles={{ body: { padding: 12 } }}
      data-chart={chartName}
    >
      <div className="lr-chart" style={{ height }}>
        <Suspense
          fallback={
            <div
              className="lr-chart__overlay lr-chart__overlay--loading"
              role="status"
              aria-label="正在加载统计图表"
            >
              <LoadingSpin />
            </div>
          }
        >
          <EChartCanvas option={option} empty={empty} />
          {empty ? (
            <div className="lr-chart__overlay">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={emptyText}
              />
            </div>
          ) : null}
          {loading ? (
            <div className="lr-chart__overlay lr-chart__overlay--loading">
              <LoadingSpin />
            </div>
          ) : null}
        </Suspense>
      </div>
    </Card>
  );
}
