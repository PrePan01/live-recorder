import { Button, Input, Select, Space } from "antd";
import type { ReactNode } from "react";
import { StarOutlined } from "@ant-design/icons";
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
    filterTagIds,
    setFilterTagIds,
    resetPage,
  } = list;

  return (
    <Space className="lr-filter-bar" wrap>
      <Input.Search
        allowClear
        placeholder="搜索显示名 / 链接"
        style={{ width: 220 }}
        value={keyword}
        onChange={(e) => {
          setKeyword(e.target.value);
          resetPage();
        }}
      />
      <Select
        allowClear
        placeholder="平台"
        style={{ width: 110 }}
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
        style={{ width: 130 }}
        value={state}
        onChange={(v) => {
          setState(v);
          resetPage();
        }}
        options={[
          { value: "idle", label: "空闲" },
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
        style={{ width: 120 }}
      />
      <Button
        type={favOnly ? "primary" : "default"}
        icon={<StarOutlined />}
        onClick={() => {
          setFavOnly((v) => !v);
          resetPage();
        }}
      >
        仅看收藏
      </Button>
      {children}
    </Space>
  );
}
