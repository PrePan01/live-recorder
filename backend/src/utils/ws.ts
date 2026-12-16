import { createRequire } from 'node:module';

// ws 的 require 入口直接加载 lib，避免安装目录里的 ESM 包装文件
// wrapper.mjs 损坏时，所有功能都在后端启动阶段被阻断。
const { WebSocket, WebSocketServer }: typeof import('ws') = createRequire(import.meta.url)('ws');
type WebSocket = import('ws').WebSocket;
export default WebSocket;
export { WebSocketServer };
export type { RawData, WebSocketServer as WSS } from 'ws';
