-- 公开资源逐请求核验版本绑定、审批状态和两个修订号，避免回读含大清单的版本行。
CREATE INDEX IF NOT EXISTS game_versions_play_cover
  ON game_versions(id, game_id, state, game_revision, revision);
