import { lazy, Suspense, useState } from "react";
import { Switch, Typography } from "antd";
import MemphisRadioGroup from "../../components/MemphisRadioGroup";
import RouteLoading from "../../components/RouteLoading";
import { useDeferredContentRender } from "../../hooks/useDeferredContentRender";
import { getRouteLoader } from "../../routes/preload";
import type { RecordingGrouping } from "./components/RoomRecordingHistory";

const RoomRecordingHistory = lazy(getRouteLoader("/history"));
const WallRecordingHistory = lazy(() => import("./components/WallRecordingHistory"));

export default function History() {
  const [category, setCategory] = useState<"rooms" | "wall">("rooms");
  const [grouping, setGrouping] = useState<RecordingGrouping>("none");
  const canRenderContent = useDeferredContentRender();
  return (
    <div className="lr-page lr-history-page">
      <div className="lr-page-header lr-history-header">
        <div className="lr-history-header__title">
          <Typography.Title level={4}>录制历史</Typography.Title>
          <MemphisRadioGroup
            aria-label="录像分类"
            name="recording-history-category"
            value={category}
            onChange={(event) => setCategory(event.target.value)}
            options={[
              { label: "直播间", value: "rooms" },
              { label: "直播墙", value: "wall" },
            ]}
          />
        </div>
        {category === "rooms" && (
          <div className="lr-history-header__groups">
            <label
              className="lr-history-header__group"
              htmlFor="recording-history-group"
            >
              按场次分组
              <Switch
                id="recording-history-group"
                aria-label="按场次分组"
                checked={grouping === "session"}
                disabled={grouping === "room"}
                onChange={(checked) => setGrouping(checked ? "session" : "none")}
              />
            </label>
            <label
              className="lr-history-header__group"
              htmlFor="recording-history-group-room"
            >
              按直播间分组
              <Switch
                id="recording-history-group-room"
                aria-label="按直播间分组"
                checked={grouping === "room"}
                disabled={grouping === "session"}
                onChange={(checked) => setGrouping(checked ? "room" : "none")}
              />
            </label>
          </div>
        )}
      </div>
      {canRenderContent ? (
        <>
          <Suspense fallback={category === "rooms" ? <RouteLoading /> : null}>
            <RoomRecordingHistory grouping={grouping} hidden={category !== "rooms"} />
          </Suspense>
          {category === "wall" && (
            <Suspense fallback={<RouteLoading />}>
              <WallRecordingHistory />
            </Suspense>
          )}
        </>
      ) : (
        <RouteLoading />
      )}
    </div>
  );
}
