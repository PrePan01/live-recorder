import { retryableLazy } from "../../../routes/retryableLazy";
import {
  Suspense,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { FolderViewOutlined, InboxOutlined } from "@ant-design/icons";
import {
  Alert,
  Button,
  Popconfirm,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  theme,
} from "antd";
import type { EChartsOption } from "echarts";
import {
  cleanRecordingCache,
  listRecordingCache,
  scanRecordingCache,
  type CacheBulkFilter,
  type CacheCleanResult,
  type CacheGroup,
  type CacheSnapshot,
  type CacheStatus,
} from "../../../api/recordingCache";
import { formatBytes } from "../../../utils/format";

const Chart = retryableLazy(async () => ({
  default: (await import("../../Stats/components/EChartCard")).EChartCard,
}));

const fileTypes: Record<CacheGroup["kind"], string> = {
  danmaku: "弹幕数据",
  markers: "标签",
  seek: "其他数据",
};
const statuses: Record<CacheStatus, string> = {
  cleanable: "可清理",
  review: "谨慎删除",
  keep: "建议保留",
};
const statusOrder = ["cleanable", "review", "keep"] as const;
const size = (bytes: number) => (bytes > 0 ? formatBytes(bytes) : "0 B");
const manualSelectionLimit = 100;

type Selection = {
  all?: CacheBulkFilter;
  // Explicit selections in manual mode, exceptions in select-all mode.
  groups: Map<number, CacheGroup>;
};

const cacheColumns = [
  {
    title: "录像数据文件",
    key: "paths",
    render: (_: unknown, row: CacheGroup) => (
      <div className="lr-settings-cache-paths">
        {row.paths.map((file) => (
          <div key={file}>{file}</div>
        ))}
      </div>
    ),
  },
  {
    title: "类型",
    key: "kind",
    width: 90,
    render: (_: unknown, row: CacheGroup) => fileTypes[row.kind],
  },
  {
    title: "大小",
    key: "bytes",
    width: 104,
    render: (_: unknown, row: CacheGroup) => size(row.bytes),
  },
  {
    title: "状态",
    key: "status",
    width: 180,
    render: (_: unknown, row: CacheGroup) => (
      <>
        <Tag
          color={
            row.status === "review"
              ? "warning"
              : row.status === "cleanable"
                ? "success"
                : "default"
          }
        >
          {statuses[row.status]}
        </Tag>
        <div className="lr-settings-note">{row.reason}</div>
      </>
    ),
  },
];

function CacheChart({
  bytesByStatus,
}: {
  bytesByStatus: Record<CacheStatus, number>;
}) {
  const { token } = theme.useToken();
  const option = useMemo<EChartsOption>(() => {
    const palette = {
      cleanable: token.colorSuccess,
      review: token.colorWarning,
      keep: token.colorPrimary,
    };
    return {
      animation: false,
      color: statusOrder.map((status) => palette[status]),
      textStyle: { color: token.colorText },
      aria: { enabled: true },
      legend: {
        type: "scroll",
        top: 0,
        itemWidth: 14,
        itemHeight: 9,
        textStyle: { color: token.colorText },
      },
      grid: { left: 16, right: 24, top: 24, bottom: 20 },
      tooltip: {
        trigger: "axis",
        confine: true,
        className: "lr-settings-cache-tooltip",
        backgroundColor: token.colorBgElevated,
        borderColor: token.colorText,
        borderWidth: 1,
        borderRadius: 0,
        padding: [4, 8],
        shadowColor: "transparent",
        textStyle: { color: token.colorText, fontSize: 11 },
        formatter: (params) =>
          (Array.isArray(params) ? params : [params])
            .flatMap(({ seriesIndex, marker, value }) => {
              const status = statusOrder[seriesIndex ?? -1];
              if (!status) return [];
              return [
                `<div class="lr-settings-cache-tooltip-row">${marker ?? ""}<span>${statuses[status]}</span><strong>${size(Number(value))}</strong></div>`,
              ];
            })
            .join(""),
      },
      xAxis: {
        type: "value",
        axisLabel: {
          formatter: size,
          color: token.colorTextSecondary,
          hideOverlap: true,
        },
      },
      yAxis: {
        type: "category",
        data: ["录像数据文件"],
        show: false,
      },
      series: statusOrder.map((status) => ({
        type: "bar",
        name: statuses[status],
        stack: "bytes",
        barMaxWidth: 18,
        data: [bytesByStatus[status]],
        itemStyle: { borderColor: token.colorText, borderWidth: 1 },
      })),
    };
  }, [token, bytesByStatus]);
  return (
    <Suspense fallback={<Spin aria-label="正在加载占用图表" />}>
      <Chart
        title={null}
        option={option}
        height={66}
        chartName="recording-cache-usage"
      />
    </Suspense>
  );
}

export function RecordingCachePanel({ directory }: { directory: string }) {
  const initialScanStarted = useRef(false);
  return (
    <RecordingCacheContent
      key={directory}
      directory={directory}
      initialScanStarted={initialScanStarted}
    />
  );
}

function RecordingCacheContent({
  directory,
  initialScanStarted,
}: {
  directory: string;
  initialScanStarted: RefObject<boolean>;
}) {
  const [snapshot, setSnapshot] = useState<CacheSnapshot>();
  const [selection, setSelection] = useState<Selection>(() => ({
    groups: new Map(),
  }));
  const [status, setStatus] = useState<CacheStatus | "all">("all");
  const [page, setPage] = useState(1);
  const [working, setWorking] = useState<"scan" | "list" | "clean">();
  const [result, setResult] = useState<CacheCleanResult>();
  const [error, setError] = useState<string>();

  const refresh = async () => {
    setSnapshot(undefined);
    setSelection({ groups: new Map() });
    setStatus("all");
    setPage(1);
    const data = await scanRecordingCache();
    if (data.directory !== directory)
      throw new Error("录像保存路径已更换，请重新扫描。");
    setSnapshot(data);
  };

  const scan = async () => {
    setWorking("scan");
    setError(undefined);
    setResult(undefined);
    try {
      await refresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : "扫描缓存失败");
    } finally {
      setWorking(undefined);
    }
  };

  const scanOnEntry = useEffectEvent(scan);
  useEffect(() => {
    if (!directory.trim() || initialScanStarted.current) return;
    initialScanStarted.current = true;
    void scanOnEntry();
  }, [directory, initialScanStarted]);

  const navigate = async (nextPage: number, nextStatus: typeof status) => {
    if (!snapshot) return;
    setWorking("list");
    setError(undefined);
    try {
      const data = await listRecordingCache(
        snapshot.id,
        nextPage,
        nextStatus === "all" ? undefined : nextStatus,
      );
      if (data.directory === directory) {
        setSnapshot(data);
        setPage(nextPage);
        setStatus(nextStatus);
        if (nextStatus !== status) {
          setSelection((current) =>
            current.all ? { groups: new Map() } : current,
          );
        }
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : "加载缓存清单失败");
    } finally {
      setWorking(undefined);
    }
  };

  const selected = { files: 0, bytes: 0 };
  if (selection.all && snapshot) {
    selected.files = snapshot.selectable.files;
    selected.bytes = snapshot.selectable.bytes;
  }
  for (const group of selection.groups.values()) {
    selected.files += selection.all ? -group.files : group.files;
    selected.bytes += selection.all ? -group.bytes : group.bytes;
  }
  const isSelected = (group: CacheGroup) =>
    group.status !== "keep" &&
    Boolean(selection.all) !== selection.groups.has(group.id);

  const clean = async () => {
    if (!snapshot || !selected.files || working) return;
    setWorking("clean");
    setError(undefined);
    setResult(undefined);
    try {
      const groupIds = [...selection.groups.keys()];
      const report = await cleanRecordingCache(
        snapshot.id,
        selection.all
          ? { all: selection.all, except: groupIds }
          : { groups: groupIds },
      );
      setResult(report);
      await refresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : "清理缓存失败");
    } finally {
      setWorking(undefined);
    }
  };

  const cacheUsage = snapshot?.usage;
  const totals = useMemo(() => {
    if (!cacheUsage) return undefined;
    const bytesByStatus: Record<CacheStatus, number> = {
      cleanable: 0,
      review: 0,
      keep: 0,
    };
    let files = 0;
    let bytes = 0;
    for (const usage of Object.values(cacheUsage)) {
      for (const state of statusOrder) {
        files += usage[state].files;
        bytes += usage[state].bytes;
        bytesByStatus[state] += usage[state].bytes;
      }
    }
    return { files, bytes, bytesByStatus };
  }, [cacheUsage]);

  return (
    <div className="lr-storage-panel">
      <div className="lr-storage-toolbar">
        <div className="lr-storage-context">
          <span className="lr-settings-note">扫描路径</span>
          <strong>{directory || "请先设置录像保存路径"}</strong>
        </div>
        <Button
          icon={<FolderViewOutlined aria-hidden="true" />}
          loading={working === "scan"}
          disabled={!directory || !!working}
          onClick={() => void scan()}
        >
          {snapshot ? "重新扫描" : "扫描缓存"}
        </Button>
      </div>
      {error && <Alert type="error" showIcon title={error} />}
      {result && (
        <Alert
          type={
            result.skipped.length || result.failed.length
              ? "warning"
              : "success"
          }
          showIcon
          title={`已清理 ${result.removed.files} 个文件（${size(result.removed.bytes)}），跳过 ${result.skipped.length} 个，失败 ${result.failed.length} 个`}
          description={
            (result.skipped.length > 0 || result.failed.length > 0) && (
              <details>
                <summary>查看跳过和失败的文件</summary>
                <ul className="lr-settings-cache-paths">
                  {result.skipped.map((file) => (
                    <li key={file}>跳过 · {file}</li>
                  ))}
                  {result.failed.map((file) => (
                    <li key={file}>失败 · {file}</li>
                  ))}
                </ul>
              </details>
            )
          }
        />
      )}
      {snapshot && totals && (
        <>
          <div className="lr-settings-cache-overview">
            <div className="lr-storage-occupancy">
              <div>
                <span>总占用</span>
                <strong>{size(totals.bytes)}</strong>
              </div>
              <div>
                <span>可清理</span>
                <strong>{size(totals.bytesByStatus.cleanable)}</strong>
              </div>
              <div>
                <span>{statuses.review}</span>
                <strong>{size(totals.bytesByStatus.review)}</strong>
              </div>
            </div>
            {totals.bytes > 0 && (
              <div
                className="lr-settings-cache-chart"
                role="group"
                aria-label="录像数据文件占用"
              >
                <CacheChart bytesByStatus={totals.bytesByStatus} />
              </div>
            )}
          </div>
          {snapshot.unreadableDirectories > 0 && (
            <Alert
              type="warning"
              showIcon
              title={`有 ${snapshot.unreadableDirectories} 处目录读取不完整，统计可能不完整。`}
            />
          )}
          {totals.files === 0 ? (
            <div className="lr-storage-empty">
              <InboxOutlined aria-hidden="true" />
              <strong>{totals.files} 个录像数据文件</strong>
              <span className="lr-settings-note">
                当前目录没有找到可管理的录像数据文件。
              </span>
            </div>
          ) : (
            <>
              <div className="lr-storage-toolbar">
                <strong>{totals.files} 个录像数据文件</strong>
                <Select
                  className="lr-settings-cache-filter"
                  aria-label="按缓存状态筛选"
                  value={status}
                  disabled={!!working}
                  onChange={(value) => void navigate(1, value)}
                  options={[
                    { value: "all", label: "全部状态" },
                    ...statusOrder.map((state) => ({
                      value: state,
                      label: statuses[state],
                    })),
                  ]}
                />
                <Space wrap className="lr-storage-selection">
                  {selected.files > 0 && (
                    <span className="lr-storage-selected">
                      已选 {selected.files} 个文件（{size(selected.bytes)}）
                    </span>
                  )}
                  <Button
                    autoInsertSpace={false}
                    disabled={!!working || !snapshot.selectable.groups}
                    title="选择当前筛选结果中可勾选的文件，包括其他分页"
                    onClick={() => {
                      if (selection.all) setSelection({ groups: new Map() });
                      else if (status !== "keep")
                        setSelection({ all: status, groups: new Map() });
                    }}
                  >
                    {selection.all ? "取消全选" : "全选"}
                  </Button>
                  <Popconfirm
                    classNames={{ root: "lr-storage-popconfirm" }}
                    title={`永久清理 ${selected.files} 个文件？`}
                    description="清理后无法恢复。移到其他目录的录像可能仍需要这些数据文件。"
                    okText="确认清理"
                    okButtonProps={{ danger: true }}
                    cancelText="取消"
                    onConfirm={clean}
                  >
                    <Button
                      danger
                      disabled={!!working || !selected.files}
                      loading={working === "clean"}
                    >
                      清理所选
                    </Button>
                  </Popconfirm>
                </Space>
              </div>
              <Table<CacheGroup>
                className="lr-storage-cache-table"
                size="small"
                rowKey="id"
                columns={cacheColumns}
                dataSource={snapshot.groups}
                loading={working === "list"}
                locale={{ emptyText: "当前筛选条件下没有录像数据文件" }}
                scroll={{ x: 600, y: 240 }}
                pagination={{
                  current: page,
                  pageSize: snapshot.pageSize,
                  total: snapshot.total,
                  showSizeChanger: false,
                  disabled: !!working,
                  onChange: (next) => void navigate(next, status),
                }}
                rowSelection={{
                  hideSelectAll: true,
                  selectedRowKeys: snapshot.groups
                    .filter(isSelected)
                    .map(({ id }) => id),
                  getCheckboxProps: (group) => ({
                    disabled:
                      !!working ||
                      group.status === "keep" ||
                      (!selection.all &&
                        selection.groups.size >= manualSelectionLimit &&
                        !selection.groups.has(group.id)),
                    "aria-label": `选择 ${group.paths.join("、")}`,
                  }),
                  onSelect: (group, selected) =>
                    setSelection((current) => {
                      const groups = new Map(current.groups);
                      if (selected === Boolean(current.all))
                        groups.delete(group.id);
                      else if (
                        current.all ||
                        groups.size < manualSelectionLimit
                      )
                        groups.set(group.id, group);
                      return { ...current, groups };
                    }),
                }}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}
