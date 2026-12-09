import { useEffect, useRef } from "react";
import type { EChartsOption } from "echarts";
import { echarts, type ChartInstance } from "../../../utils/echarts";

export default function EChartCanvas({
  option,
  empty,
}: {
  option: EChartsOption | null;
  empty: boolean;
}) {
  const elRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ChartInstance | null>(null);

  useEffect(() => {
    const el = elRef.current;
    if (!el) return undefined;
    const chart = echarts.init(el);
    chartRef.current = chart;
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (empty || !option) {
      chart.clear();
      return;
    }
    chart.setOption(option, { notMerge: true });
  }, [option, empty]);

  return <div ref={elRef} className="lr-chart__canvas" />;
}
