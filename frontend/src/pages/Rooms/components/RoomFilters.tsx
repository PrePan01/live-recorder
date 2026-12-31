import { Button, Checkbox, Input, Popover, Select, Space } from "antd";
import { useState, type ReactNode } from "react";
import { DownOutlined, UndoOutlined } from "@ant-design/icons";
import TagFilterSelect from "../../../components/TagFilterSelect";
import { PLATFORM_OPTIONS } from "../../../constant/platformDisplayConstants";
import type { Tag } from "../../../types/tag";
import type { useRoomList } from "../hooks/useRoomList";

export default function RoomFilters({
  list,
  tags,
  children,
}: {
  list: ReturnType<typeof useRoomList>;
  tags: Tag[];
  children: ReactNode;
}) {
  const {
    keyword,
    setKeyword,
    platform,
    setPlatform,
    state,
    setState,
    favOnly,
    setFavOnly,
    autoRecordOnly,
    setAutoRecordOnly,
    filterTagIds,
    setFilterTagIds,
    resetPage,
  } = list;
  const [open, setOpen] = useState(false);
  const activeCount = Number(favOnly) + Number(autoRecordOnly);

  return (
    <div className="lr-filter-bar lr-room-filters">
      <Input.Search
        allowClear
        placeholder="搜索显示名 / 链接"
        value={keyword}
        onChange={(e) => {
          setKeyword(e.target.value);
          resetPage();
        }}
      />
      <div className="lr-room-filter-fields">
        <Select
          allowClear
          placeholder="平台"
          value={platform}
          onChange={(v) => {
            setPlatform(v);
            resetPage();
          }}
          options={PLATFORM_OPTIONS}
        />
        <Select
          allowClear
          placeholder="状态"
          value={state}
          onChange={(v) => {
            setState(v);
            resetPage();
          }}
          options={[
            { value: "idle", label: "空闲" },
            { value: "live", label: "直播中" },
            { value: "checking", label: "检测中" },
            { value: "recording", label: "录制中" },
            { value: "reconnecting", label: "重连中" },
            { value: "completed", label: "已完成" },
            { value: "failed", label: "失败" },
            { value: "disabled", label: "已停用" },
          ]}
        />
        <TagFilterSelect
          tags={tags}
          value={filterTagIds}
          onChange={(nextTagIds) => {
            setFilterTagIds(nextTagIds);
            resetPage();
          }}
          placeholder="标签"
          style={{ width: "100%" }}
        />
        <div className="lr-room-more-trigger">
          <Popover
            trigger="click"
            placement="bottomRight"
            arrow={false}
            classNames={{
              root: "lr-room-filter-popover",
              container: "lr-room-filter-panel",
            }}
            open={open}
            onOpenChange={setOpen}
            getPopupContainer={(trigger) => trigger.parentElement ?? document.body}
            content={
              <div className="lr-room-more-filters" role="group" aria-label="更多筛选">
                <Checkbox
                  checked={favOnly}
                  onChange={(event) => {
                    setFavOnly(event.target.checked);
                    resetPage();
                  }}
                >
                  仅看收藏
                </Checkbox>
                <Checkbox
                  checked={autoRecordOnly}
                  onChange={(event) => {
                    setAutoRecordOnly(event.target.checked);
                    resetPage();
                  }}
                >
                  自动录制
                </Checkbox>
                <div role="separator" />
                <Button
                  type="text"
                  icon={<UndoOutlined />}
                  size="small"
                  disabled={!activeCount}
                  onClick={() => {
                    setFavOnly(false);
                    setAutoRecordOnly(false);
                    resetPage();
                  }}
                >
                  重置筛选
                </Button>
              </div>
            }
          >
            <Button type={activeCount ? "primary" : "default"} aria-expanded={open}>
              更多筛选
              {activeCount ? (
                <span className="lr-room-filter-count">{activeCount}</span>
              ) : (
                <DownOutlined style={{ width: 16 }} />
              )}
            </Button>
          </Popover>
        </div>
      </div>
      <Space wrap>{children}</Space>
    </div>
  );
}
