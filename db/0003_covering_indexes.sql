-- GameWars v0.7.0 信息流文件清单与在架作品查询覆盖索引（Index-Only Scan，保数据纯新增）

CREATE INDEX IF NOT EXISTS game_version_files_feed_cover
  ON game_version_files(version_id, path ASC, sha256, size);

CREATE INDEX IF NOT EXISTS game_publications_published_cover
  ON game_publications(id, state, game_id, version_id, version_revision, published_at);
