import { saveXiaohongshuSource } from '../../platform/xiaohongshu/source-store.js';
import type { DB } from "../connection.js";

export interface Migration {
  version: number;
  /** 简单 SQL 迁移（原子执行）。 */
  sql?: string;
  /** 需要幂等/条件判断的迁移（如 ALTER 加列前 PRAGMA 判存在）。与 sql 二选一。 */
  up?: (db: DB) => void;
  /** Table rebuilds must disable FK actions before opening the transaction. */
  foreignKeysOff?: boolean;
}

/** 迁移脚本注册表：按版本号顺序执行，幂等（schema_version 记录已应用版本）。 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL CHECK(platform IN ('bilibili', 'douyin')),
  url TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  monitor_state TEXT NOT NULL DEFAULT 'idle',
  last_checked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(platform, url)
);

CREATE TABLE recordings (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  platform TEXT NOT NULL,
  stream_session_id TEXT,
  stream_title TEXT DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  file_path TEXT,
  file_size_bytes INTEGER DEFAULT 0,
  failure_reason TEXT,
  retry_count INTEGER DEFAULT 0,
  quality TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_recordings_room_id ON recordings(room_id);
CREATE INDEX idx_recordings_stream_session ON recordings(room_id, stream_session_id);
CREATE INDEX idx_recordings_state ON recordings(state);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL CHECK(level IN ('info', 'warning', 'error')),
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_alerts_resolved ON alerts(resolved);
`,
  },
  {
    version: 2,
    sql: `
ALTER TABLE rooms ADD COLUMN favorited INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    // #39：v2 在部分存量库（schema_version 已记录 2 但列缺失）被跳过，
    // 追加 v3 幂等补列，确保任意历史 DB 都具备 favorited 列。
    version: 3,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'favorited'`,
        )
        .get();
      if (!has) {
        db.exec(
          `ALTER TABLE rooms ADD COLUMN favorited INTEGER NOT NULL DEFAULT 0;`,
        );
      }
    },
  },
  {
    // #50：录制完整性校验列（ffprobe 结果），幂等加列。
    version: 4,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('recordings') WHERE name = 'integrity'`,
        )
        .get();
      if (!has) {
        db.exec(`ALTER TABLE recordings ADD COLUMN integrity TEXT;`);
      }
    },
  },
  {
    // #54：告警中心结构化字段——roomId/errorCode，供失败一键重试定位房间。幂等加列。
    version: 5,
    up: (db) => {
      const cols = db
        .prepare(`SELECT name FROM pragma_table_info('alerts')`)
        .all() as { name: string }[];
      const names = new Set(cols.map((c) => c.name));
      if (!names.has("room_id"))
        db.exec(`ALTER TABLE alerts ADD COLUMN room_id TEXT;`);
      if (!names.has("error_code"))
        db.exec(`ALTER TABLE alerts ADD COLUMN error_code TEXT;`);
    },
  },
  {
    // #75：房间级自动录制开关（覆盖全局 settings.autoRecord），幂等加列。
    version: 6,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'auto_record'`,
        )
        .get();
      if (!has) {
        db.exec(`ALTER TABLE rooms ADD COLUMN auto_record INTEGER;`);
      }
    },
  },
  {
    // #78：最近一次检测的直播状态（live/offline/restricted），幂等加列。
    version: 7,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'last_live_status'`,
        )
        .get();
      if (!has) {
        db.exec(`ALTER TABLE rooms ADD COLUMN last_live_status TEXT;`);
      }
    },
  },
  {
    // #92：删除直播间不再级联删录制历史——去掉 recordings.room_id 对 rooms 的外键
    // （SQLite 无法 DROP CONSTRAINT，需重建表），并新增 room_name 快照列
    // （创建录播时写入房间显示名，供删房后历史页展示房间名）。
    // 幂等保护：若列已存在且外键已移除则跳过。
    version: 8,
    up: (db) => {
      const hasRoomName = Boolean(
        db
          .prepare(
            `SELECT 1 AS x FROM pragma_table_info('recordings') WHERE name = 'room_name'`,
          )
          .get(),
      );
      const fkCount = (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM pragma_foreign_key_list('recordings')`,
          )
          .get() as { c: number }
      ).c;
      if (hasRoomName && fkCount === 0) return;
      db.exec(`
        CREATE TABLE recordings_new (
          id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL,
          platform TEXT NOT NULL,
          stream_session_id TEXT,
          stream_title TEXT DEFAULT '',
          state TEXT NOT NULL DEFAULT 'pending',
          started_at TEXT NOT NULL,
          ended_at TEXT,
          file_path TEXT,
          file_size_bytes INTEGER DEFAULT 0,
          failure_reason TEXT,
          retry_count INTEGER DEFAULT 0,
          quality TEXT,
          integrity TEXT,
          room_name TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO recordings_new (id, room_id, platform, stream_session_id, stream_title, state, started_at, ended_at, file_path, file_size_bytes, failure_reason, retry_count, quality, integrity, room_name, created_at)
          SELECT id, room_id, platform, stream_session_id, stream_title, state, started_at, ended_at, file_path, file_size_bytes, failure_reason, retry_count, quality, integrity, '', created_at FROM recordings;
        DROP TABLE recordings;
        ALTER TABLE recordings_new RENAME TO recordings;
        CREATE INDEX idx_recordings_room_id ON recordings(room_id);
        CREATE INDEX idx_recordings_stream_session ON recordings(room_id, stream_session_id);
        CREATE INDEX idx_recordings_state ON recordings(state);
      `);
    },
  },
  {
    version: 9,
    up: (db) => {
      const tagsExists = Boolean(
        db
          .prepare(
            `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'tags'`,
          )
          .get(),
      );
      if (!tagsExists) {
        db.exec(`
          CREATE TABLE tags (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            color TEXT NOT NULL DEFAULT '#1677ff',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE TABLE room_tags (
            room_id TEXT NOT NULL,
            tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
            PRIMARY KEY (room_id, tag_id)
          );
          CREATE INDEX idx_room_tags_tag_id ON room_tags(tag_id);
        `);
      }
      const cols = db
        .prepare(`SELECT name FROM pragma_table_info('rooms')`)
        .all() as { name: string }[];
      const names = new Set(cols.map((c) => c.name));
      if (!names.has("upload_enabled"))
        db.exec(`ALTER TABLE rooms ADD COLUMN upload_enabled INTEGER;`);
      if (!names.has("title_source"))
        db.exec(`ALTER TABLE rooms ADD COLUMN title_source TEXT;`);
      if (!names.has("title_updated_at"))
        db.exec(`ALTER TABLE rooms ADD COLUMN title_updated_at TEXT;`);
      if (!names.has("title_fallback_used"))
        db.exec(
          `ALTER TABLE rooms ADD COLUMN title_fallback_used INTEGER NOT NULL DEFAULT 0;`,
        );
    },
  },
  {
    // #93 V5 Phase 0：Recording 增加 processing 态与后处理管线字段
    // （pipeline_status、metadata JSON、cover_path）。幂等加列。
    version: 10,
    up: (db) => {
      const cols = db
        .prepare(`SELECT name FROM pragma_table_info('recordings')`)
        .all() as { name: string }[];
      const names = new Set(cols.map((c) => c.name));
      if (!names.has("pipeline_status"))
        db.exec(`ALTER TABLE recordings ADD COLUMN pipeline_status TEXT;`);
      if (!names.has("metadata"))
        db.exec(`ALTER TABLE recordings ADD COLUMN metadata TEXT;`);
      if (!names.has("cover_path"))
        db.exec(`ALTER TABLE recordings ADD COLUMN cover_path TEXT;`);
    },
  },
  {
    // #93 V5 Phase 0：诊断自愈工作台——诊断项与动作审计（幂等键防并发重复执行）。
    version: 11,
    up: (db) => {
      const exists = Boolean(
        db
          .prepare(
            `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'diagnostics'`,
          )
          .get(),
      );
      if (!exists) {
        db.exec(`
          CREATE TABLE diagnostics (
            id TEXT PRIMARY KEY,
            room_id TEXT,
            recording_id TEXT,
            code TEXT NOT NULL,
            severity TEXT NOT NULL CHECK(severity IN ('info', 'warning', 'error')),
            status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'processing', 'resolved', 'expired')),
            suggestion TEXT NOT NULL DEFAULT '',
            details TEXT,
            occurred_at TEXT NOT NULL,
            resolved_at TEXT
          );
          CREATE INDEX idx_diagnostics_status ON diagnostics(status);
          CREATE INDEX idx_diagnostics_room ON diagnostics(room_id);
          CREATE UNIQUE INDEX idx_diagnostics_active
            ON diagnostics(recording_id, code)
            WHERE status IN ('open', 'processing');

          CREATE TABLE diagnostic_actions (
            id TEXT PRIMARY KEY,
            diagnostic_id TEXT NOT NULL REFERENCES diagnostics(id) ON DELETE CASCADE,
            action TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            result TEXT NOT NULL,
            detail TEXT,
            performed_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX idx_diagnostic_actions_key ON diagnostic_actions(idempotency_key);
        `);
      }
    },
  },
  {
    // #114 V5 Batch2 后处理管线：PipelineRun + PipelineArtifact（步骤可独立判定与重试）。
    version: 12,
    up: (db) => {
      const runsExists = Boolean(
        db
          .prepare(
            `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'`,
          )
          .get(),
      );
      if (!runsExists) {
        db.exec(`
          CREATE TABLE pipeline_runs (
            id TEXT PRIMARY KEY,
            recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
            status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'ok', 'partial', 'failed')),
            config_snapshot TEXT NOT NULL,
            started_at TEXT,
            ended_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX idx_pipeline_runs_recording ON pipeline_runs(recording_id);

          CREATE TABLE pipeline_artifacts (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
            step TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'ok', 'failed', 'skipped')),
            path TEXT,
            size_bytes INTEGER,
            error TEXT,
            started_at TEXT,
            ended_at TEXT
          );
          CREATE INDEX idx_pipeline_artifacts_run ON pipeline_artifacts(run_id);
        `);
      }
    },
  },
  {
    // #116 V5 Batch2 OpenList 自动上传：UploadJob（状态/进度/重试/幂等键）。
    version: 13,
    up: (db) => {
      const exists = Boolean(
        db
          .prepare(
            `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'upload_jobs'`,
          )
          .get(),
      );
      if (!exists) {
        db.exec(`
          CREATE TABLE upload_jobs (
            id TEXT PRIMARY KEY,
            recording_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'ok', 'failed', 'cancelled')),
            progress INTEGER NOT NULL DEFAULT 0,
            remote_path TEXT,
            error TEXT,
            retry_count INTEGER NOT NULL DEFAULT 0,
            idempotency_key TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX idx_upload_jobs_recording ON upload_jobs(recording_id);
        `);
      }
    },
  },
  {
    // #125 V5 Batch3 定时录制计划：RecordingSchedule（周计划，按本地时区计算 nextRunAt）。
    version: 14,
    up: (db) => {
      const exists = Boolean(
        db
          .prepare(
            `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'recording_schedules'`,
          )
          .get(),
      );
      if (!exists) {
        db.exec(`
          CREATE TABLE recording_schedules (
            id TEXT PRIMARY KEY,
            room_id TEXT NOT NULL,
            days_of_week TEXT NOT NULL,
            start_time TEXT NOT NULL,
            end_time TEXT,
            timezone TEXT NOT NULL DEFAULT 'local',
            enabled INTEGER NOT NULL DEFAULT 1,
            next_run_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX idx_schedules_room ON recording_schedules(room_id);
          CREATE INDEX idx_schedules_next ON recording_schedules(next_run_at);
        `);
      }
    },
  },
  {
    // #127 V5 Batch3 录制备份与导出：ExportJob（单场/批量打包，manifest 含哈希/版本不含密钥）。
    version: 15,
    up: (db) => {
      const exists = Boolean(
        db
          .prepare(
            `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'export_jobs'`,
          )
          .get(),
      );
      if (!exists) {
        db.exec(`
          CREATE TABLE export_jobs (
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'ok', 'partial', 'failed', 'cancelled')),
            recording_ids TEXT NOT NULL,
            output_path TEXT,
            manifest_path TEXT,
            size_bytes INTEGER,
            error TEXT,
            progress INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX idx_export_jobs_status ON export_jobs(status);
        `);
      }
    },
  },
  {
    // QA 生产阻断级修复：历史 DB 曾因迁移脚本改版（v9 在部分库已记录版本号后才补 title_* 等列）
    // 导致版本号已记录但列缺失，runMigrations 跳过 → 检测/新建房间引用缺失列报
    // 「no such column」并卡死房间状态。v16 全表审计：对比各表期望列与 pragma_table_info 实际列，
    // 幂等补所有 ALTER 新增过的列（PRAGMA 判存在，任意历史 DB 都可自愈）。
    version: 16,
    up: (db) => {
      const ensureColumn = (
        table: string,
        column: string,
        ddl: string,
      ): void => {
        const has = db
          .prepare(
            `SELECT 1 AS x FROM pragma_table_info('${table}') WHERE name = '${column}'`,
          )
          .get();
        if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      };
      // rooms（v2/v3 favorited、v6 auto_record、v7 last_live_status、v9 upload_enabled + title_*）
      ensureColumn(
        "rooms",
        "favorited",
        "favorited INTEGER NOT NULL DEFAULT 0",
      );
      ensureColumn("rooms", "auto_record", "auto_record INTEGER");
      ensureColumn("rooms", "last_live_status", "last_live_status TEXT");
      ensureColumn("rooms", "upload_enabled", "upload_enabled INTEGER");
      ensureColumn("rooms", "title_source", "title_source TEXT");
      ensureColumn("rooms", "title_updated_at", "title_updated_at TEXT");
      ensureColumn(
        "rooms",
        "title_fallback_used",
        "title_fallback_used INTEGER NOT NULL DEFAULT 0",
      );
      // recordings（v4 integrity、v8 room_name、v10 pipeline_status/metadata/cover_path）
      ensureColumn("recordings", "integrity", "integrity TEXT");
      ensureColumn(
        "recordings",
        "room_name",
        "room_name TEXT NOT NULL DEFAULT ''",
      );
      ensureColumn("recordings", "pipeline_status", "pipeline_status TEXT");
      ensureColumn("recordings", "metadata", "metadata TEXT");
      ensureColumn("recordings", "cover_path", "cover_path TEXT");
      // alerts（v5 room_id/error_code）
      ensureColumn("alerts", "room_id", "room_id TEXT");
      ensureColumn("alerts", "error_code", "error_code TEXT");
    },
  },
  {
    // QA #165 性能建议：recordings 列表 ORDER BY started_at DESC 走临时 B-tree 排序
    // （idx_recordings_state 仅覆盖 state），录制量大时排序开销大。
    // v17 加复合索引 (state, started_at DESC) 消临时排序（幂等：索引不存在才建）。
    version: 17,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = 'idx_recordings_state_started'`,
        )
        .get();
      if (!has) {
        db.exec(
          `CREATE INDEX idx_recordings_state_started ON recordings(state, started_at DESC);`,
        );
      }
    },
  },
  {
    // 录制发起时设置的期望画质快照（settings.quality），历史页据此判断画质回退——不依赖当前设置（PrePan：当前设置不应影响已录制记录）。
    version: 18,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('recordings') WHERE name = 'expected_quality'`,
        )
        .get();
      if (!has) {
        db.exec(`ALTER TABLE recordings ADD COLUMN expected_quality TEXT;`);
      }
    },
  },
  {
    // QA #3 阻断：部分存量库 schema_version 已记录 18 但 expected_quality 列缺失（早前 WIP 迁移在 dev 跑过被记录、ALTER 未落库），
    // v18 因版本已记录被跳过 → 列永远补不上、recordings.create 带 expectedQuality 即报错。追加 v19 幂等 ensure-column（PRAGMA 判存→ALTER 补列）。
    version: 19,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('recordings') WHERE name = 'expected_quality'`,
        )
        .get();
      if (!has) {
        db.exec(`ALTER TABLE recordings ADD COLUMN expected_quality TEXT;`);
      }
    },
  },
  {
    // Stable CSV cursor pages and room insight aggregates both filter by room
    // then walk recording time. These append-only indexes avoid a temporary
    // sort at 10k+ history rows while preserving existing migration data.
    version: 20,
    up: (db) => {
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_recordings_room_started_id ON recordings(room_id, started_at DESC, id DESC);`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_recordings_started_id ON recordings(started_at DESC, id DESC);`,
      );
    },
  },
  {
    // 直播间全局手动顺序。按升级前管理页的 created_at DESC 顺序回填，
    // 相同时间用 id 稳定排序；新房间可用更小的值插入顶部。
    version: 21,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'sort_order'`,
        )
        .get();
      if (!has) db.exec(`ALTER TABLE rooms ADD COLUMN sort_order INTEGER`);
      const rows = db
        .prepare(`SELECT id FROM rooms ORDER BY created_at DESC, id DESC`)
        .all() as Array<{ id: string }>;
      const update = db.prepare(
        `UPDATE rooms SET sort_order = ? WHERE id = ? AND sort_order IS NULL`,
      );
      rows.forEach((row, index) => update.run(index, row.id));
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_rooms_sort_order ON rooms(sort_order, created_at DESC, id DESC)`,
      );
    },
  },
  {
    // OpenList 自动上传成功后的本地文件清理资格。存于任务，避免重启/重试丢失自动与手动的边界。
    version: 22,
    up: (db) => {
      const tableExists = Boolean(
        db
          .prepare(
            `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'upload_jobs'`,
          )
          .get(),
      );
      if (!tableExists) return;
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('upload_jobs') WHERE name = 'delete_source_after_success'`,
        )
        .get();
      if (!has)
        db.exec(
          `ALTER TABLE upload_jobs ADD COLUMN delete_source_after_success INTEGER NOT NULL DEFAULT 0;`,
        );
    },
  },
  {
    // 直播间级开播提醒。存量与新建房间均默认关闭，须由用户显式订阅。
    version: 23,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'live_notification_enabled'`,
        )
        .get();
      if (!has)
        db.exec(
          `ALTER TABLE rooms ADD COLUMN live_notification_enabled INTEGER NOT NULL DEFAULT 0;`,
        );
    },
  },
  {
    // 开播预测使用检测到的离线→开播事件，而不是录制会话时间；手动录制、重连分段不会污染样本。
    version: 24,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS live_events (
          id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL REFERENCES rooms(id),
          detected_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_live_events_room_detected ON live_events(room_id, detected_at DESC);
      `);
    },
  },
  {
    // 监控总览展示正在直播的房间标题，不能复用主播显示名或录制历史标题。
    version: 25,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'current_stream_title'`,
        )
        .get();
      if (!has)
        db.exec(`ALTER TABLE rooms ADD COLUMN current_stream_title TEXT;`);
    },
  },
  {
    // 开播观测保留来源和可确认的时间范围。旧事件仍可读取，避免升级后丢失预测历史。
    version: 26,
    up: (db) => {
      const hasSource = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('live_events') WHERE name = 'source'`,
        )
        .get();
      if (!hasSource)
        db.exec(
          `ALTER TABLE live_events ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy';`,
        );
      const hasLowerBound = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('live_events') WHERE name = 'lower_bound_at'`,
        )
        .get();
      if (!hasLowerBound)
        db.exec(`ALTER TABLE live_events ADD COLUMN lower_bound_at TEXT;`);
    },
  },
  {
    // 平台提供真实开播时间时单独保存，既保留本地检测时间，也能用于最高质量预测样本。
    version: 27,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('live_events') WHERE name = 'platform_started_at'`,
        )
        .get();
      if (!has)
        db.exec(`ALTER TABLE live_events ADD COLUMN platform_started_at TEXT;`);
    },
  },
  {
    // 本地预测命中校准：每天每房间最多一条预测；覆盖不足的日期不记为失败。
    version: 28,
    sql: `
      CREATE TABLE IF NOT EXISTS prediction_forecasts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        target_date TEXT NOT NULL,
        probability TEXT NOT NULL CHECK(probability IN ('high', 'medium', 'low')),
        generated_at TEXT NOT NULL,
        outcome TEXT CHECK(outcome IN ('hit', 'miss', 'unknown')),
        resolved_at TEXT,
        UNIQUE(room_id, target_date)
      );
      CREATE INDEX IF NOT EXISTS idx_prediction_forecasts_pending ON prediction_forecasts(outcome, target_date);
      CREATE INDEX IF NOT EXISTS idx_prediction_forecasts_room_date ON prediction_forecasts(room_id, target_date DESC);
      CREATE TABLE IF NOT EXISTS prediction_coverage (
        room_id TEXT NOT NULL,
        target_date TEXT NOT NULL,
        first_checked_at TEXT NOT NULL,
        last_checked_at TEXT NOT NULL,
        checks INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(room_id, target_date)
      );
    `,
  },
  {
    version: 29,
    sql: `
      ALTER TABLE prediction_forecasts ADD COLUMN raw_probability TEXT;
      ALTER TABLE prediction_forecasts ADD COLUMN window_start_at TEXT;
      ALTER TABLE prediction_forecasts ADD COLUMN window_end_at TEXT;
      CREATE TABLE prediction_coverage_intervals (
        room_id TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        PRIMARY KEY(room_id, start_at)
      );
      CREATE INDEX idx_prediction_coverage_intervals_end ON prediction_coverage_intervals(room_id, end_at);
    `,
  },
  {
    // A room may have multiple independently calibrated opening windows on
    // the same date. Preserve legacy rows while replacing the old room/day
    // uniqueness constraint with room/day/window uniqueness.
    version: 30,
    up: (db) => {
      db.exec(`
        CREATE TABLE prediction_forecasts_v30 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          target_date TEXT NOT NULL,
          probability TEXT NOT NULL CHECK(probability IN ('high', 'medium', 'low')),
          generated_at TEXT NOT NULL,
          outcome TEXT CHECK(outcome IN ('hit', 'miss', 'unknown')),
          resolved_at TEXT,
          raw_probability TEXT,
          window_start_at TEXT,
          window_end_at TEXT
        );
        INSERT INTO prediction_forecasts_v30
          (id, room_id, target_date, probability, generated_at, outcome, resolved_at, raw_probability, window_start_at, window_end_at)
        SELECT id, room_id, target_date, probability, generated_at, outcome, resolved_at, raw_probability, window_start_at, window_end_at
        FROM prediction_forecasts;
        DROP TABLE prediction_forecasts;
        ALTER TABLE prediction_forecasts_v30 RENAME TO prediction_forecasts;
        CREATE UNIQUE INDEX idx_prediction_forecasts_room_date_window
          ON prediction_forecasts(room_id, target_date, COALESCE(window_start_at, ''));
        CREATE INDEX idx_prediction_forecasts_pending ON prediction_forecasts(outcome, target_date);
        CREATE INDEX idx_prediction_forecasts_room_date ON prediction_forecasts(room_id, target_date DESC);
      `);
    },
  },
  {
    // 监控卡片要展示「最高可录」：未登录 B站 时平台只给低清晰度，存下来才能在录制前告知用户，
    // 而不是等录完翻历史才发现画质不符。与 current_stream_title 同为检测派生的缓存字段。
    version: 31,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'available_qualities'`,
        )
        .get();
      if (!has)
        db.exec(`ALTER TABLE rooms ADD COLUMN available_qualities TEXT;`);
    },
  },
  {
    // 告警消息不再拼接错误码（errorCode 已独立存储，UI 也不再展示），
    // 清理存量库里带 `CODE: ` 前缀的历史消息，避免升级后仍显示令人困惑的英文错误码。
    version: 32,
    up: (db) => {
      const rows = db
        .prepare(`SELECT id, message FROM alerts WHERE message LIKE '%: %'`)
        .all() as Array<{ id: string; message: string }>;
      const update = db.prepare("UPDATE alerts SET message = ? WHERE id = ?");
      for (const row of rows) {
        const stripped = row.message.replace(/^[A-Z][A-Z_]{4,}: /, "");
        if (stripped !== row.message) update.run(stripped, row.id);
      }
    },
  },
  {
    // 开播预测把「录制起点」当成弱开播证据参与计算，而录制起点来自录制历史。
    // 录制历史不能随配置搬运（会在历史页里造出假记录），所以单独存一份只服务预测的证据，
    // 换机/导入后预测才能和在原机器上算的一致。
    version: 33,
    sql: `
      CREATE TABLE IF NOT EXISTS prediction_recording_sessions (
        room_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        stream_session_id TEXT,
        PRIMARY KEY(room_id, started_at)
      );
      CREATE INDEX IF NOT EXISTS idx_prediction_recording_sessions_room ON prediction_recording_sessions(room_id, started_at DESC);
    `,
  },
  {
    // 中断恢复后同一次录制合并为同一个文件，需要记录"结束原因"和"累计缺失时长"：
    // 历史页据此标注"中途缺失 N 秒"；去重据此区分"网络中断（还能续录）"与"服务重启（不自动续录）"。
    version: 34,
    up: (db) => {
      const names = new Set(
        (
          db
            .prepare(`SELECT name FROM pragma_table_info('recordings')`)
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      if (!names.has("end_reason"))
        db.exec(`ALTER TABLE recordings ADD COLUMN end_reason TEXT;`);
      if (!names.has("missing_ms"))
        db.exec(`ALTER TABLE recordings ADD COLUMN missing_ms INTEGER;`);
    },
  },
  {
    // 自动录制的去重边界是「本次开播」，不能依赖平台可能跨场复用的 session id。
    // 持久化本地确认的开播起点，重启后仍能识别本次直播是否已手动停止过录制。
    version: 35,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'live_started_at'`,
        )
        .get();
      if (!has) db.exec(`ALTER TABLE rooms ADD COLUMN live_started_at TEXT;`);
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_recordings_room_started_at ON recordings(room_id, started_at);`,
      );
    },
  },
  {
    // 精彩时刻允许在文件复制完成前确认保留。把导出和决定持久化，避免崩溃恢复时把半成品当作普通待确认录像。
    version: 36,
    up: (db) => {
      const names = new Set(
        (
          db
            .prepare(`SELECT name FROM pragma_table_info('recordings')`)
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      if (!names.has("highlight_export_pending"))
        db.exec(
          `ALTER TABLE recordings ADD COLUMN highlight_export_pending INTEGER NOT NULL DEFAULT 0;`,
        );
      if (!names.has("highlight_confirmation_decision"))
        db.exec(
          `ALTER TABLE recordings ADD COLUMN highlight_confirmation_decision INTEGER;`,
        );
      if (!names.has("highlight_confirmation_file_name"))
        db.exec(
          `ALTER TABLE recordings ADD COLUMN highlight_confirmation_file_name TEXT;`,
        );
    },
  },
  {
    version: 37,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('recordings') WHERE name = 'origin'`,
        )
        .get();
      if (!has)
        db.exec(
          `ALTER TABLE recordings ADD COLUMN origin TEXT NOT NULL DEFAULT 'automatic';`,
        );
    },
  },
  {
    // 监控卡片主播头像：平台检测周期顺带写入的可空列；历史房间不回填（懒补），UI 需兑底 null。
    version: 38,
    up: (db) => {
      const has = db
        .prepare(
          `SELECT 1 AS x FROM pragma_table_info('rooms') WHERE name = 'avatar_url'`,
        )
        .get();
      if (!has) db.exec(`ALTER TABLE rooms ADD COLUMN avatar_url TEXT;`);
    },
  },
  {
    version: 39,
    sql: `
  ALTER TABLE alerts ADD COLUMN retryable INTEGER;
`,
  },

  {
    version: 40,
    sql: `
  ALTER TABLE rooms ADD COLUMN auto_record_stopped_session TEXT;
`,
  },

  {
    version: 41,
    sql: `
  ALTER TABLE alerts ADD COLUMN read INTEGER NOT NULL DEFAULT 0;
`,
  },

  {
    version: 42,
    up(db) {
      db.exec(`
  ALTER TABLE recordings ADD COLUMN integrity_state TEXT;
  ALTER TABLE recordings ADD COLUMN integrity_attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE recordings ADD COLUMN integrity_last_attempt TEXT;
  ALTER TABLE recordings ADD COLUMN integrity_error TEXT;
  ALTER TABLE recordings ADD COLUMN gap_count INTEGER;
  CREATE TABLE IF NOT EXISTS recording_gaps (
    id TEXT PRIMARY KEY,
    recording_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    missing_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    evidence TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_recording_gaps_rec ON recording_gaps(recording_id);
`);
      // 存量模拟库可能缺 pipeline_runs（历史迁移被跳过）：表存在才补进度列，保证老库可迁移。
      const hasRuns = db
        .prepare(
          "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'",
        )
        .get();
      if (hasRuns) {
        db.exec(`
  ALTER TABLE pipeline_runs ADD COLUMN progress_step TEXT;
  ALTER TABLE pipeline_runs ADD COLUMN progress_pct INTEGER;
  ALTER TABLE pipeline_runs ADD COLUMN heartbeat_at TEXT;
  ALTER TABLE pipeline_runs ADD COLUMN eta_seconds INTEGER;
`);
      }
    },
  },

  {
    version: 43,
    up: (db) => {
      ensureCriticalColumns(db);
    },
  },
  {
    // Timeline text markers belong to a recording, so each live session remains independent.
    version: 44,
    sql: `
      CREATE TABLE IF NOT EXISTS recording_markers (
        id TEXT PRIMARY KEY,
        recording_id TEXT NOT NULL,
        position_seconds INTEGER NOT NULL CHECK(position_seconds >= 0),
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_recording_markers_recording_position
        ON recording_markers(recording_id, position_seconds, created_at);
    `,
  },
  { version: 45, up: (db) => ensureColumn(db, "rooms", "live_cover_url", "live_cover_url TEXT") },
  { version: 46, up: (db) => ensureColumn(db, "rooms", "danmaku_enabled", "danmaku_enabled INTEGER") },
    {
    version: 48,
    sql: `
      CREATE TABLE IF NOT EXISTS clip_queue (
        id TEXT PRIMARY KEY,
        recording_id TEXT NOT NULL,
        start_second REAL NOT NULL,
        end_second REAL NOT NULL,
        file_name TEXT NOT NULL,
        encode_policy TEXT,
        state TEXT NOT NULL CHECK(state IN ('queued','running','done','failed','cancelled','interrupted')),
        sort_order INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        actual_encoder TEXT,
        fallback_reason TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_clip_queue_state ON clip_queue(state, sort_order);
    `,
  },
{ version: 47, up: (db) => {
    // 坑点：版本记录伪造/缺表的存量库上 ALTER 会炸整轮迁移——表在才补列。
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pipeline_artifacts'").get();
    if (hasTable) {
      ensureColumn(db, "pipeline_artifacts", "actual_encoder", "actual_encoder TEXT");
      ensureColumn(db, "pipeline_artifacts", "fallback_reason", "fallback_reason TEXT");
    }
  } },
  { version: 49, up: (db) => {
    ensureColumn(db, "recording_markers", "end_position_seconds", "end_position_seconds REAL");
    // An unreleased v48 database may contain selections awaiting submission.
    // Promote those to persistent range markers before replacing the task model.
    db.exec(`INSERT INTO recording_markers (id, recording_id, position_seconds, text, created_at, updated_at, end_position_seconds)
      SELECT 'mark_' || q.id, q.recording_id, q.start_second, substr(q.file_name, 1, 200), q.created_at, q.created_at, q.end_second
      FROM clip_queue q JOIN recordings r ON r.id = q.recording_id
      WHERE q.encode_policy IS NULL AND q.state = 'queued' AND q.end_second - q.start_second >= 1;
      CREATE TABLE clip_batches (id TEXT PRIMARY KEY, recording_id TEXT NOT NULL, request_id TEXT NOT NULL,
        created_at TEXT NOT NULL, UNIQUE(recording_id, request_id));
      INSERT INTO clip_batches SELECT 'legacy_' || recording_id, recording_id, 'legacy', MIN(created_at)
        FROM clip_queue WHERE encode_policy IS NOT NULL OR state <> 'queued' GROUP BY recording_id;
      ALTER TABLE clip_queue RENAME TO clip_queue_legacy;
      CREATE TABLE clip_queue (
        id TEXT PRIMARY KEY, recording_id TEXT NOT NULL, start_second REAL NOT NULL, end_second REAL NOT NULL,
        file_name TEXT NOT NULL, encode_policy TEXT NOT NULL, state TEXT NOT NULL
          CHECK(state IN ('queued','running','cancelling','done','failed','cancelled','interrupted')),
        sort_order INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, actual_encoder TEXT,
        fallback_reason TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT,
        batch_id TEXT NOT NULL, marker_id TEXT, output_recording_id TEXT);
      INSERT INTO clip_queue SELECT id, recording_id, start_second, end_second, file_name,
        COALESCE(encode_policy, '{"encodingMode":"auto"}'), state, sort_order, attempts, error, actual_encoder,
        fallback_reason, created_at, started_at, ended_at, 'legacy_' || recording_id, NULL, NULL
        FROM clip_queue_legacy WHERE encode_policy IS NOT NULL OR state <> 'queued';
      DROP TABLE clip_queue_legacy;
      CREATE INDEX idx_clip_queue_state ON clip_queue(state, sort_order);
      CREATE INDEX idx_clip_queue_recording ON clip_queue(recording_id, created_at);
      CREATE INDEX idx_clip_queue_batch ON clip_queue(batch_id);
      CREATE INDEX idx_clip_batches_recording ON clip_batches(recording_id, created_at, id);
      CREATE INDEX idx_clip_batches_created ON clip_batches(created_at, id);`);
  } },
  { version: 50, foreignKeysOff: true, up: db => {
    const original = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='rooms'").get() as { sql: string };
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='rooms' AND type IN ('index','trigger') AND sql IS NOT NULL").all() as Array<{ sql: string }>;
    const create = original.sql.replace(/^CREATE TABLE\s+["`\[]?rooms["`\]]?/i, 'CREATE TABLE rooms_xhs_upgrade')
      .replace(/CHECK\s*\(platform IN \('bilibili', 'douyin'\)\)/i, "CHECK(platform IN ('bilibili', 'douyin', 'xiaohongshu'))");
    if (create === original.sql || !create.includes("'xiaohongshu'")) throw new Error('rooms platform constraint could not be upgraded');
    const columns = (db.prepare('PRAGMA table_info(rooms)').all() as Array<{ name: string }>).map(column => `"${column.name.replaceAll('"', '""')}"`).join(',');
    db.exec(create);
    db.exec(`INSERT INTO rooms_xhs_upgrade (${columns}) SELECT ${columns} FROM rooms`);
    db.exec('DROP TABLE rooms; ALTER TABLE rooms_xhs_upgrade RENAME TO rooms');
    for (const index of indexes) db.exec(index.sql);
    db.exec('CREATE TABLE xiaohongshu_sources (profile_url TEXT PRIMARY KEY, room_url TEXT NOT NULL)');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Foreign key validation failed after rooms upgrade');
  } },
  { version: 51, up: db => ensureColumn(db, 'xiaohongshu_sources', 'profile_request_url', 'profile_request_url TEXT') },
  { version: 52, up: db => {
    db.exec('CREATE INDEX IF NOT EXISTS idx_xiaohongshu_source_room ON xiaohongshu_sources(room_url)');
    const sources = db.prepare('SELECT profile_url,room_url FROM xiaohongshu_sources').all() as Array<{ profile_url: string; room_url: string }>;
    for (const source of sources) saveXiaohongshuSource(db, source.profile_url, source.room_url);
  } },
  { version: 53, up: db => {
    ensureColumn(db, 'rooms', 'check_interval_sec', 'check_interval_sec INTEGER');
    ensureColumn(db, 'rooms', 'quality', 'quality TEXT');
  } },
  { version: 54, up: db => {
    ensureColumn(db, 'rooms', 'live_email_notification_enabled', 'live_email_notification_enabled INTEGER NOT NULL DEFAULT 0');
  } },
  { version: 55, up: db => {
    // 将旧版任一渠道订阅合并为开播提醒，并清空废弃渠道位，避免后续备份再次开启已关闭的提醒。
    db.exec(`UPDATE rooms SET
      live_notification_enabled = CASE WHEN live_notification_enabled = 1 OR live_email_notification_enabled = 1 THEN 1 ELSE 0 END,
      live_email_notification_enabled = 0`);
  } },
  { version: 56, foreignKeysOff: true, up: db => {
    const original = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='rooms'").get() as { sql: string };
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='rooms' AND type IN ('index','trigger') AND sql IS NOT NULL").all() as Array<{ sql: string }>;
    const create = original.sql.replace(/^CREATE TABLE\s+["`\[]?rooms["`\]]?/i, 'CREATE TABLE rooms_youtube_upgrade')
      .replace(/CHECK\s*\(platform IN \([^)]*\)\)/i, "CHECK(platform IN ('bilibili', 'douyin', 'xiaohongshu', 'youtube'))");
    if (!create.includes("'youtube'")) throw new Error('rooms platform constraint could not be upgraded');
    const columns = (db.prepare('PRAGMA table_info(rooms)').all() as Array<{ name: string }>).map(column => `"${column.name.replaceAll('"', '""')}"`).join(',');
    db.exec(create);
    db.exec(`INSERT INTO rooms_youtube_upgrade (${columns}) SELECT ${columns} FROM rooms`);
    db.exec('DROP TABLE rooms; ALTER TABLE rooms_youtube_upgrade RENAME TO rooms');
    for (const index of indexes) db.exec(index.sql);
    db.exec('CREATE TABLE youtube_sources (input_url TEXT PRIMARY KEY, channel_url TEXT NOT NULL)');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Foreign key validation failed after YouTube upgrade');
  } },
  { version: 57, sql: `
    CREATE TABLE recording_keyword_plans (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      include_keywords TEXT NOT NULL,
      exclude_keywords TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_keyword_plans_room ON recording_keyword_plans(room_id);
  ` },
  { version: 58, up: db => {
    // Some legacy databases skipped the migration that created pipeline_runs.
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'").get();
    if (table) ensureColumn(db, 'pipeline_runs', 'step_progress_pct', 'step_progress_pct INTEGER');
  } },
  { version: 59, foreignKeysOff: true, up: db => {
    const original = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='rooms'").get() as { sql: string };
    const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='rooms' AND type IN ('index','trigger') AND sql IS NOT NULL").all() as Array<{ sql: string }>;
    const constraint = /CHECK\s*\(platform IN \([^)]*\)\)/i;
    if (!constraint.test(original.sql)) throw new Error('rooms platform constraint could not be upgraded');
    const create = original.sql.replace(/^CREATE TABLE\s+["`\[]?rooms["`\]]?/i, 'CREATE TABLE rooms_platform_upgrade')
      .replace(constraint, "CHECK(platform IN ('bilibili', 'douyin', 'xiaohongshu', 'youtube', 'douyu', 'huya'))");
    const columns = (db.prepare('PRAGMA table_info(rooms)').all() as Array<{ name: string }>).map(column => `"${column.name.replaceAll('"', '""')}"`).join(',');
    db.exec(create);
    db.exec(`INSERT INTO rooms_platform_upgrade (${columns}) SELECT ${columns} FROM rooms`);
    db.exec('DROP TABLE rooms; ALTER TABLE rooms_platform_upgrade RENAME TO rooms');
    for (const object of objects) db.exec(object.sql);
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Foreign key validation failed after platform upgrade');
  } },
  { version: 60, sql: `
    CREATE TABLE wall_recordings (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      state TEXT NOT NULL,
      startedAt TEXT NOT NULL,
      endedAt TEXT,
      durationMs INTEGER NOT NULL DEFAULT 0,
      sizeBytes INTEGER NOT NULL DEFAULT 0,
      filePath TEXT NOT NULL,
      error TEXT
    );
    CREATE INDEX idx_wall_recordings_started ON wall_recordings(startedAt DESC);
  ` },
  { version: 61, up: db => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pipeline_artifacts'").get()) {
      ensureColumn(db, 'pipeline_artifacts', 'output_files', 'output_files TEXT');
    }
  } },
  { version: 62, up: db => {
    ensureColumn(db, 'rooms', 'recording_directory', 'recording_directory TEXT');
  } },
  { version: 63, up: db => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='upload_jobs'").get()) return;
    ensureColumn(db, 'upload_jobs', 'transfer', 'transfer TEXT');
    ensureColumn(db, 'upload_jobs', 'checkpoint', 'checkpoint TEXT');
    ensureColumn(db, 'upload_jobs', 'unconfirmed', 'unconfirmed INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS idx_upload_active ON upload_jobs(status, created_at)');
  } },
  { version: 64, up: db => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pipeline_artifacts'").get()) {
      ensureColumn(db, 'pipeline_artifacts', 'source_identity', 'source_identity TEXT');
    }
  } },
  { version: 65, sql: `
    CREATE TABLE IF NOT EXISTS recording_volumes (
      recording_id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
      root TEXT NOT NULL, volume_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wall_recording_volumes (
      recording_id TEXT PRIMARY KEY REFERENCES wall_recordings(id) ON DELETE CASCADE,
      root TEXT NOT NULL, volume_id TEXT NOT NULL
    );
  ` },
  { version: 66, up: db => {
    for (const table of ['recording_volumes', 'wall_recording_volumes']) {
      ensureColumn(db, table, 'fingerprint', 'fingerprint TEXT');
    }
    for (const [table, column] of [['recordings','file_path'], ['wall_recordings','filePath']] as const) {
      if (db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(table, column)) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_owner ON ${table}(${column} COLLATE NOCASE)`);
      }
    }
  } },
  { version: 67, sql: `
    CREATE TABLE IF NOT EXISTS storage_limits (
      scope TEXT PRIMARY KEY,
      limit_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_video_files (
      recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'primary',
      fingerprint TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      volume_root TEXT NOT NULL DEFAULT '',
      volume_id TEXT,
      state TEXT NOT NULL DEFAULT 'present',
      moved_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (recording_id, path)
    );
    CREATE INDEX IF NOT EXISTS idx_recording_video_files_path ON recording_video_files(path COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS recording_trash (
      recording_id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      hit_scope TEXT,
      moved_files TEXT NOT NULL DEFAULT '[]',
      trashed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_protected (
      recording_id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_cleanup_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      paused INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_trash_batches (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      remaining_ms INTEGER NOT NULL,
      last_seen_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      reason TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_trash_batch_items (
      batch_id TEXT NOT NULL REFERENCES storage_trash_batches(id) ON DELETE CASCADE,
      recording_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      room_id TEXT NOT NULL,
      room_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL DEFAULT '',
      primary_path TEXT NOT NULL DEFAULT '',
      primary_created_at TEXT,
      hit_scope TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      files TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (batch_id, recording_id)
    );
    CREATE TABLE IF NOT EXISTS storage_trash_ops (
      id TEXT PRIMARY KEY,
      batch_id TEXT,
      recording_id TEXT NOT NULL,
      path TEXT NOT NULL,
      fingerprint TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_cleanup_results (
      id TEXT PRIMARY KEY,
      batch_id TEXT,
      recording_id TEXT,
      room_id TEXT,
      status TEXT NOT NULL,
      moved_files INTEGER NOT NULL DEFAULT 0,
      total_files INTEGER NOT NULL DEFAULT 0,
      moved_bytes INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_storage_cleanup_results_created ON storage_cleanup_results(created_at DESC);
  ` },
  { version: 68, up: db => {
    ensureColumn(db, "storage_cleanup_results", "recording_title", "recording_title TEXT");
    ensureColumn(db, "storage_cleanup_results", "room_name", "room_name TEXT");
    ensureColumn(db, "storage_cleanup_results", "file_names", "file_names TEXT");
  } },
  { version: 69, up: db => {
    ensureColumn(db, "storage_cleanup_state", "enabled", "enabled INTEGER NOT NULL DEFAULT 0");
  } },
  { version: 70, up: db => {
    // 策略版本：任何上限/开关/暂停变更都会使旧批次与旧确认令牌失效。
    ensureColumn(db, "storage_cleanup_state", "policy_version", "policy_version INTEGER NOT NULL DEFAULT 0");
    // 旧批次与历史行保持 NULL（未绑定），兼容历史版本且不做额外校验。
    ensureColumn(db, "storage_trash_batches", "policy_version", "policy_version INTEGER");
    db.exec(`
      CREATE TABLE IF NOT EXISTS storage_confirmations (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        limit_bytes INTEGER NOT NULL,
        policy_version INTEGER NOT NULL,
        candidates TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  } },
  { version: 71, up: db => {
    ensureColumn(db, 'storage_trash_batches', 'revision', 'revision INTEGER NOT NULL DEFAULT 0');
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_storage_batch_state ON storage_trash_batches(status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_storage_batch_order ON storage_trash_batch_items(batch_id, position);
      CREATE INDEX IF NOT EXISTS idx_storage_op_batch ON storage_trash_ops(batch_id, status);
      CREATE INDEX IF NOT EXISTS idx_storage_op_recording ON storage_trash_ops(recording_id, status);
      CREATE INDEX IF NOT EXISTS idx_storage_op_status ON storage_trash_ops(status, recording_id);
      CREATE INDEX IF NOT EXISTS idx_video_restore ON recording_video_files(state);
      CREATE INDEX IF NOT EXISTS idx_storage_recording_owner ON recordings(file_path COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_storage_wall_owner ON wall_recordings(filePath COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS storage_batch_archive (
        id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, archived_at TEXT NOT NULL, payload BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_storage_archive_batch ON storage_batch_archive(batch_id);
      CREATE INDEX IF NOT EXISTS idx_storage_results_batch ON storage_cleanup_results(batch_id);
      CREATE TABLE IF NOT EXISTS storage_occupancy_revision (
        id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
      );
    `);
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const ref = op === 'DELETE' ? 'OLD' : 'NEW';
      db.exec(`CREATE TRIGGER IF NOT EXISTS storage_items_${op} AFTER ${op} ON storage_trash_batch_items
        BEGIN UPDATE storage_trash_batches SET revision=revision+1
        WHERE id=${ref}.batch_id${op === 'UPDATE' ? ' OR id=OLD.batch_id' : ''}; END;`);
      for (const table of ['recording_video_files', 'recording_trash', 'recordings']) {
        const columns = table === 'recordings' && op === 'UPDATE'
          ? ' OF file_path, room_id, state, ended_at, file_size_bytes' : '';
        db.exec(`CREATE TRIGGER IF NOT EXISTS storage_revision_${table}_${op}
          AFTER ${op}${columns} ON ${table}
          BEGIN INSERT INTO storage_occupancy_revision VALUES(1,1)
            ON CONFLICT(id) DO UPDATE SET revision=revision+1; END;`);
      }
    }
  } },
];

/** 条件补列：列在则跳过（幂等），ALTER 前唯一判据 pragma_table_info。 */
export function ensureColumn(
  db: DB,
  table: string,
  column: string,
  ddl: string,
): void {
  const has = db
    .prepare(
      `SELECT 1 AS x FROM pragma_table_info('${table}') WHERE name = '${column}'`,
    )
    .get();
  if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

/**
 * 「版本已标但列缺失」自愈（v16 教训、v42 复发的根治层）：42 批曾就地加列不升版本号
 * （gap_count 等），跑过中间版的库版本已标 42 被跳过，启动链写列即报「no such column」。
 * 覆盖 42 批就地补过的全集：recordings 4 列 + gap_count、recording_gaps 表、
 * pipeline_runs 进度 4 列（表可能不存在——历史迁移被跳过，表在才补）。
 * 三层共用：迁移 43、启动自愈（buildServices 开库后）、写点防御（recording.repo 写 gap_count 前）。
 * 幂等：列/表在则跳过。
 */
export function ensureCriticalColumns(db: DB): void {
  ensureColumn(db, "recordings", "integrity_state", "integrity_state TEXT");
  ensureColumn(
    db,
    "recordings",
    "integrity_attempts",
    "integrity_attempts INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "recordings",
    "integrity_last_attempt",
    "integrity_last_attempt TEXT",
  );
  ensureColumn(db, "recordings", "integrity_error", "integrity_error TEXT");
  ensureColumn(db, "recordings", "gap_count", "gap_count INTEGER");
  db.exec(`CREATE TABLE IF NOT EXISTS recording_gaps (
    id TEXT PRIMARY KEY,
    recording_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    missing_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    evidence TEXT
  )`);
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_recording_gaps_rec ON recording_gaps(recording_id)`,
  );
  const hasRuns = db
    .prepare(
      "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'",
    )
    .get();
  if (hasRuns) {
    ensureColumn(db, "pipeline_runs", "progress_step", "progress_step TEXT");
    ensureColumn(db, "pipeline_runs", "progress_pct", "progress_pct INTEGER");
    ensureColumn(db, "pipeline_runs", "heartbeat_at", "heartbeat_at TEXT");
    ensureColumn(db, "pipeline_runs", "eta_seconds", "eta_seconds INTEGER");
  }
}

/** 幂等保护：执行迁移前检查其依赖的列/表已存在，避免历史 DB 重复执行报错。 */
export function runMigrations(db: DB): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const applied = new Set(
    db
      .prepare("SELECT version FROM schema_version")
      .all()
      .map((r: unknown) => (r as { version: number }).version),
  );
  let count = 0;
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    const foreignKeys = db.pragma('foreign_keys', { simple: true });
    if (m.foreignKeysOff) db.pragma('foreign_keys = OFF');
    try { db.transaction(() => {
      if (m.up) {
        m.up(db);
      } else if (m.sql) {
        db.exec(m.sql);
      }
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(
        m.version,
      );
    })(); } finally { if (m.foreignKeysOff) db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`); }
    count += 1;
  }
  return count;
}

export function currentSchemaVersion(db: DB): number {
  const row = db
    .prepare("SELECT MAX(version) AS v FROM schema_version")
    .get() as { v: number | null };
  return row.v ?? 0;
}
