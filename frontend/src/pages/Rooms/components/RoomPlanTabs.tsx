import { useState } from "react";
import { Tabs, Typography } from "antd";
import { useRoomStore } from "../../../stores/roomStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import SchedulePanel from "./SchedulePanel";
import KeywordPlanPanel from "./KeywordPlanPanel";

export default function RoomPlanTabs({ roomId }: { roomId: string }) {
  const room = useRoomStore((s) => s.rooms.find((item) => item.id === roomId));
  const globalAutoRecord = useSettingsStore((s) => s.settings?.autoRecord);
  const autoRecord =
    room?.effective?.autoRecord.value ?? room?.autoRecord ?? globalAutoRecord;
  const [activeTab, setActiveTab] = useState("schedule");
  const [scheduleCount, setScheduleCount] = useState<number | null>(null);
  const [keywordCount, setKeywordCount] = useState<number | null>(null);
  return (
    <Tabs
      className="lr-room-plan-tabs"
      classNames={{
        header: "lr-room-plan-tabs-header",
        item: "lr-room-plan-tab",
        indicator: "lr-room-plan-tab-indicator",
      }}
      activeKey={activeTab}
      onChange={setActiveTab}
      tabBarGutter={0}
      renderTabBar={(props, TabBar) => (
        <div className="lr-room-plan-tab-row">
          <TabBar {...props} />
          {activeTab === "keyword" && autoRecord && (
            <Typography.Text type="danger" role="status">
              已开启自动录制，关键词计划将不会生效
            </Typography.Text>
          )}
        </div>
      )}
      items={[
        {
          key: "schedule",
          label: scheduleCount === null ? "定时计划" : `定时计划(${scheduleCount})`,
          forceRender: true,
          children: (
            <SchedulePanel roomId={roomId} onCountChange={setScheduleCount} />
          ),
        },
        {
          key: "keyword",
          label: keywordCount === null
            ? "关键词计划"
            : `关键词计划(${keywordCount})`,
          forceRender: true,
          children: (
            <KeywordPlanPanel
              roomId={roomId}
              onCountChange={setKeywordCount}
            />
          ),
        },
      ]}
    />
  );
}
