import { retryableLazy } from "../../routes/retryableLazy";
import { Suspense, useCallback, useEffect, useState } from "react";
import { App, Button, Space, Typography } from "antd";
import { PlusOutlined } from "@ant-design/icons";
import { useLocation, useNavigate } from "react-router-dom";
import RouteLoading from "../../components/RouteLoading";
import { useDeferredContentRender } from "../../hooks/useDeferredContentRender";
import { getRouteLoader, preloadRoute } from "../../routes/preload";
import { useRoomStore } from "../../stores/roomStore";
import { useTagStore } from "../../stores/tagStore";
import type { Room } from "../../types/room";

const RoomList = retryableLazy(getRouteLoader("/rooms"));
const RoomEditorModal = retryableLazy(() => import("./components/RoomEditorModal"));
const BatchAddRoomsModal = retryableLazy(() => import("./components/BatchAddRoomsModal"));

export default function Rooms() {
  const { message } = App.useApp();
  const location = useLocation();
  const navigate = useNavigate();
  const canRenderContent = useDeferredContentRender();
  const [editor, setEditor] = useState<{ open: boolean; room: Room | null }>();
  const [batchOpen, setBatchOpen] = useState<boolean>();

  const openAdd = useCallback(() => setEditor({ open: true, room: null }), []);
  const openEdit = useCallback((room: Room) => setEditor({ open: true, room }), []);
  const closeEditor = useCallback(() => {
    setEditor((current) => current && { ...current, open: false });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    preloadRoute("/rooms");
    void useRoomStore.getState().fetchRooms(false, controller.signal).catch(() => {
      if (!controller.signal.aborted) message.error("直播间列表加载失败");
    });
    void useTagStore.getState().load(false, controller.signal).catch(() => undefined);
    return () => controller.abort();
  }, [message]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("add") !== "1") return;
    openAdd();
    params.delete("add");
    void navigate(
      { pathname: location.pathname, search: params.toString(), hash: location.hash },
      { replace: true, state: location.state },
    );
  }, [location, navigate, openAdd]);

  return (
    <div className="lr-page lr-rooms-page">
      <Space className="lr-page-header" wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>
          直播间管理
        </Typography.Title>
        <Space className="lr-page-actions" wrap>
          <Button icon={<PlusOutlined />} onClick={() => setBatchOpen(true)}>
            批量添加
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openAdd}>
            添加直播间
          </Button>
        </Space>
      </Space>
      <Suspense fallback={<RouteLoading />}>
        {canRenderContent ? <RoomList onAdd={openAdd} onEdit={openEdit} /> : <RouteLoading />}
      </Suspense>
      {editor && (
        <Suspense fallback={<RouteLoading label="正在加载直播间编辑窗口" />}>
          <RoomEditorModal open={editor.open} room={editor.room} onClose={closeEditor} />
        </Suspense>
      )}
      {batchOpen !== undefined && (
        <Suspense fallback={<RouteLoading label="正在加载批量添加窗口" />}>
          <BatchAddRoomsModal open={batchOpen} onClose={() => setBatchOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}
