-- GameWars 热点查询复合覆盖索引优化（作者粉丝统计、创作者游戏与版本时间倒序、信息流画幅筛选、版本发布关联）

CREATE INDEX IF NOT EXISTS game_creator_follows_creator
  ON game_creator_follows(creator_id);

CREATE INDEX IF NOT EXISTS games_owner_active_created
  ON games(owner, state, created_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS game_versions_game_created
  ON game_versions(game_id, created_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS game_versions_state_orientation
  ON game_versions(id, state, orientation);

CREATE INDEX IF NOT EXISTS game_publications_version
  ON game_publications(version_id);
