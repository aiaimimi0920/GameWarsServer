export const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export async function seed(db) {
  await db.batch(
    [
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<250)
       INSERT INTO games SELECT printf('00000000-0000-4000-8000-%012d',n), 'author-'||n,
         'item-'||n, '作品', '', 'landscape', '[]', 'active', 1, 1, 1 FROM seq`,
      `INSERT INTO game_versions (id,game_id,label,game_revision,title,summary,orientation,controls_json,
         entry_path,total_bytes,file_count,boot_files_json,manifest_json,state,revision,created_at,updated_at)
       SELECT id,id,'v1',1,title,summary,orientation,controls_json,'0.bin',8,8,'["0.bin"]','{}',
         'approved',1,1,1 FROM games`,
      "INSERT INTO game_publications SELECT id,id,id,1,'published',1,1,1 FROM games",
      `WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<7)
       INSERT INTO game_version_files SELECT id,n||'.bin',lower(hex(randomblob(32))),1,
         'application/octet-stream' FROM games CROSS JOIN seq`,
      `INSERT INTO game_version_slices
       SELECT id,n,'slice-'||n,'挑战','[]','clip.mp4',12000,'["1.bin"]',1,'preset.json'
         FROM games CROSS JOIN (SELECT 2 AS n UNION ALL SELECT 0 UNION ALL SELECT 1)`,
    ].map((sql) => db.prepare(sql)),
  );
}

export async function seedLarge(db) {
  await seed(db);
  await db.batch([
    db
      .prepare(`WITH RECURSIVE seq(n) AS (SELECT 8 UNION ALL SELECT n+1 FROM seq WHERE n<511)
        INSERT INTO game_version_files SELECT id,n||'.bin',lower(hex(randomblob(32))),1,
          'application/octet-stream' FROM games CROSS JOIN seq WHERE id<=?`)
      .bind(id(20)),
    db.prepare("UPDATE game_versions SET file_count=512,total_bytes=512 WHERE id<=?").bind(id(20)),
  ]);
}
