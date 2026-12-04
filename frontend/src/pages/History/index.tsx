import { useState } from "react";
import { Switch, Typography } from "antd";
import MemphisRadioGroup from "../../components/MemphisRadioGroup";
import RoomRecordingHistory from "./components/RoomRecordingHistory";
import WallRecordingHistory from "./components/WallRecordingHistory";

export default function History() {
  const [category, setCategory] = useState<"rooms" | "wall">("rooms");
  const [grouped, setGrouped] = useState(false);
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
          <label
            className="lr-history-header__group"
            htmlFor="recording-history-group"
          >
            按场次分组
            <Switch
              id="recording-history-group"
              aria-label="按场次分组"
              checked={grouped}
              onChange={setGrouped}
            />
          </label>
        )}
      </div>
      <RoomRecordingHistory grouped={grouped} hidden={category !== "rooms"} />
      {category === "wall" && <WallRecordingHistory />}
    </div>
  );
}
