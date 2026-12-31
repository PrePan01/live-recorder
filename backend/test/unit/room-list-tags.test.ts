import { expect, it, vi } from 'vitest';
import { openDatabase } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { RoomRepository } from '../../src/db/repositories/room.repo.js';
import { TagRepository } from '../../src/db/repositories/tag.repo.js';

it('keeps the same room order, enabled filter and per-room tags across batch boundaries', () => {
  const db = openDatabase(':memory:');
  try {
    runMigrations(db);
    const tags = new TagRepository(db);
    const repo = new RoomRepository(db, tags);
    const plain = new RoomRepository(db);
    expect(repo.list()).toEqual([]);
    db.exec("INSERT INTO tags(id,name) VALUES ('c','Beta'), ('b','alpha'), ('a','Alpha'), ('d','中文')");
    const add = db.prepare("INSERT INTO rooms(id,platform,url,enabled,sort_order) VALUES (?,'bilibili',?,?,?)");
    for (let i = 0; i < 503; i++) {
      add.run('r' + i, 'https://live.bilibili.com/' + i, i === 1 ? 0 : 1, 503 - i);
      if (i % 3) tags.setRoomTags('r' + i, i % 2 ? ['d', 'a', 'b', 'c'] : ['c']);
    }
    const prepare = vi.spyOn(db, 'prepare');
    for (const method of ['list', 'listEnabled'] as const) {
      const expected = plain[method]().map(({ id }) => repo.get(id));
      prepare.mockClear();
      expect(repo[method]()).toEqual(expected);
      expect(prepare).toHaveBeenCalledTimes(3);
    }
    tags.setRoomTags('r502', []);
    expect(repo.list()[0]?.tags).toEqual([]);
  } finally {
    db.close();
  }
});
